import type { FlameEncoderOptions } from "./index.js";
import { concatChunks, DEFAULT_MAX_SEGMENT_FRAMES, planSegments, type SegmentPlan } from "./segments.js";
import type { WorkerEncodeRequest, WorkerEncodeResponse } from "./worker.js";

export type FlameConcurrency = number | "auto";

export interface ParallelEncodeProgress {
  readonly completedSegments: number;
  readonly totalSegments: number;
  /** 0 から 1 までの進捗率 */
  readonly ratio: number;
}

export interface PcmRangeResult<T extends Float32Array | Int16Array> {
  readonly left: T;
  readonly right?: T;
}

export type PcmRangeReader<T extends Float32Array | Int16Array> = (
  startSample: number,
  endSample: number,
) => PcmRangeResult<T> | Promise<PcmRangeResult<T>>;

export interface FlamePoolOptions {
  /** 並列実行する Worker 数の上限 ("auto" で論理コア数を自動検出・最大 8、デフォルト: "auto") */
  concurrency?: FlameConcurrency;
  /** 独立配置した flame.wasm の URL */
  wasmUrl?: string | URL;
  /** 独立配置した worker.js の URL */
  workerUrl?: string | URL;
}

export interface FlamePoolEncodeOptions extends FlameEncoderOptions {
  /** 1 セグメントあたりの最大フレーム数。長尺音声のピークメモリを抑えるときに指定する */
  maxSegmentFrames?: number;
  /** セグメント完了ごとの進捗コールバック */
  onProgress?: (progress: ParallelEncodeProgress) => void;
}

export interface ParallelEncodeOptions extends FlamePoolEncodeOptions {
  /** 並列実行する Worker 数の上限 ("auto" で論理コア数を自動検出・最大 8、デフォルト: "auto") */
  concurrency?: FlameConcurrency;
  /** 独立配置した flame.wasm の URL */
  wasmUrl?: string | URL;
  /** 独立配置した worker.js の URL */
  workerUrl?: string | URL;
}

interface WorkerHandle {
  postMessage(message: WorkerEncodeRequest, transfer: ArrayBuffer[]): void;
  onMessage(handler: (response: WorkerEncodeResponse) => void): void;
  onError(handler: (error: Error) => void): void;
  terminate(): Promise<void>;
}

interface PreparedTaskPayload {
  readonly request: WorkerEncodeRequest;
  readonly transfer: ArrayBuffer[];
}

interface PendingTask {
  readonly id: number;
  readonly prepare: () => Promise<PreparedTaskPayload>;
  readonly resolve: (bytes: Uint8Array) => void;
  readonly reject: (error: Error) => void;
}

interface WorkerSlot {
  readonly handle: WorkerHandle;
  current: PendingTask | null;
  failed: boolean;
}

function isNodeRuntime(): boolean {
  return typeof process !== "undefined" && Boolean(process.versions?.node);
}

async function detectDefaultConcurrency(): Promise<number> {
  if (typeof globalThis.navigator?.hardwareConcurrency === "number") {
    return Math.max(1, Math.min(8, globalThis.navigator.hardwareConcurrency));
  }
  if (isNodeRuntime()) {
    const os = await import("node:os");
    return Math.max(1, Math.min(8, os.availableParallelism()));
  }
  return 1;
}

async function resolveConcurrency(concurrency: FlameConcurrency | undefined): Promise<number> {
  if (concurrency === undefined || concurrency === "auto") {
    return detectDefaultConcurrency();
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new RangeError(`concurrency は 1 以上の整数である必要があります (concurrency=${concurrency})`);
  }
  return concurrency;
}

async function spawnWorker(workerUrl: URL): Promise<WorkerHandle> {
  if (isNodeRuntime()) {
    const { Worker } = await import("node:worker_threads");
    const worker = new Worker(workerUrl);
    return {
      postMessage(message, transfer) {
        worker.postMessage(message, transfer);
      },
      onMessage(handler) {
        worker.on("message", handler);
      },
      onError(handler) {
        worker.on("error", (err) => {
          handler(err instanceof Error ? err : new Error(String(err)));
        });
      },
      async terminate() {
        await worker.terminate();
      },
    };
  }

  const worker = new Worker(workerUrl, { type: "module" });
  return {
    postMessage(message, transfer) {
      worker.postMessage(message, transfer);
    },
    onMessage(handler) {
      worker.addEventListener("message", (event) => {
        handler(event.data as WorkerEncodeResponse);
      });
    },
    onError(handler) {
      worker.addEventListener("error", (event) => {
        handler(new Error(event.message || "Worker でエラーが発生しました"));
      });
    },
    async terminate() {
      worker.terminate();
    },
  };
}

function validateChannelOptions(options: FlameEncoderOptions): void {
  if (options.mode) {
    if (options.channels === 1 && options.mode !== "mono") {
      throw new RangeError(`channels=1 では mode="${options.mode}" を指定できません`);
    }
    if (options.channels === 2 && options.mode === "mono") {
      throw new RangeError('channels=2 では mode="mono" を指定できません');
    }
  }
}

function validatePoolEncodeInput(
  options: FlameEncoderOptions,
  leftLength: number,
  rightLength: number | undefined,
): void {
  validateChannelOptions(options);
  if (options.channels === 2) {
    if (rightLength === undefined) {
      throw new RangeError("ステレオエンコードでは right チャンネルが必要です");
    }
    if (leftLength !== rightLength) {
      throw new RangeError(
        `左右チャンネルのサンプル数が一致しません (left=${leftLength}, right=${rightLength})`,
      );
    }
  }
}

function toOwnedBuffer(view: Float32Array | Int16Array): ArrayBuffer {
  if (
    view.buffer instanceof ArrayBuffer &&
    view.byteOffset === 0 &&
    view.byteLength === view.buffer.byteLength
  ) {
    return view.buffer;
  }
  return view.slice().buffer as ArrayBuffer;
}

function stripPoolOptions(options: FlamePoolEncodeOptions): FlameEncoderOptions {
  const { maxSegmentFrames: _max, onProgress: _onProgress, ...encoderOptions } = options;
  return encoderOptions;
}

export class FlamePool {
  readonly concurrency: number;
  readonly #workerUrl: URL;
  readonly #wasmUrl: string | undefined;
  readonly #slots: WorkerSlot[] = [];
  readonly #queue: PendingTask[] = [];
  #nextRequestId = 1;
  #closed = false;
  #spawnChain: Promise<void> = Promise.resolve();
  #closePromise: Promise<void> | null = null;

  constructor(concurrency: number, workerUrl: URL, wasmUrl: string | undefined) {
    this.concurrency = concurrency;
    this.#workerUrl = workerUrl;
    this.#wasmUrl = wasmUrl;
  }

  get activeWorkerCount(): number {
    if (this.#closed) {
      return 0;
    }
    return this.#aliveWorkerCount();
  }

  async encodeFloat32(
    left: Float32Array,
    right: Float32Array | undefined,
    options: FlamePoolEncodeOptions,
  ): Promise<Uint8Array> {
    return this.#encodeArray("float32", left, right, options);
  }

  async encodeInt16(
    left: Int16Array,
    right: Int16Array | undefined,
    options: FlamePoolEncodeOptions,
  ): Promise<Uint8Array> {
    return this.#encodeArray("int16", left, right, options);
  }

  async encodeFloat32Source(
    totalSamples: number,
    readRange: PcmRangeReader<Float32Array>,
    options: FlamePoolEncodeOptions,
  ): Promise<Uint8Array> {
    return this.#encodeSource("float32", totalSamples, readRange, options);
  }

  async encodeInt16Source(
    totalSamples: number,
    readRange: PcmRangeReader<Int16Array>,
    options: FlamePoolEncodeOptions,
  ): Promise<Uint8Array> {
    return this.#encodeSource("int16", totalSamples, readRange, options);
  }

  async close(): Promise<void> {
    if (this.#closePromise) {
      return this.#closePromise;
    }
    this.#closed = true;

    const closedError = new Error("FlamePool が閉じられたためエンコードを中断しました");
    while (this.#queue.length > 0) {
      const task = this.#queue.shift();
      task?.reject(closedError);
    }
    for (const slot of this.#slots) {
      if (slot.current) {
        const task = slot.current;
        slot.current = null;
        task.reject(closedError);
      }
    }

    this.#closePromise = (async () => {
      await this.#spawnChain;
      const slots = this.#slots.splice(0, this.#slots.length);
      await Promise.all(slots.map((slot) => slot.handle.terminate()));
    })();
    return this.#closePromise;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }

  #aliveWorkerCount(): number {
    let count = 0;
    for (const slot of this.#slots) {
      if (!slot.failed) {
        count++;
      }
    }
    return count;
  }

  #ensureWorkers(targetCount: number): Promise<void> {
    const needed = Math.min(this.concurrency, targetCount);
    const run = async (): Promise<void> => {
      if (this.#closed) {
        throw new Error("FlamePool はすでに閉じられています");
      }
      while (this.#aliveWorkerCount() < needed) {
        const handle = await spawnWorker(this.#workerUrl);
        if (this.#closed) {
          await handle.terminate();
          throw new Error("FlamePool が閉じられたためエンコードを中断しました");
        }
        const slot: WorkerSlot = { handle, current: null, failed: false };
        handle.onMessage((response) => {
          this.#onWorkerResponse(slot, response);
        });
        handle.onError((error) => {
          this.#onWorkerError(slot, error);
        });
        this.#slots.push(slot);
      }
    };

    const next = this.#spawnChain.then(run, run);
    this.#spawnChain = next.catch(() => {});
    return next;
  }

  async #encodeArray<T extends Float32Array | Int16Array>(
    pcmType: "float32" | "int16",
    left: T,
    right: T | undefined,
    options: FlamePoolEncodeOptions,
  ): Promise<Uint8Array> {
    if (this.#closed) {
      throw new Error("FlamePool はすでに閉じられています");
    }
    validatePoolEncodeInput(options, left.length, right?.length);
    if (left.length === 0) {
      return new Uint8Array(0);
    }

    const encoderOptions = stripPoolOptions(options);
    const plans = planSegments(left.length, this.concurrency, {
      ...encoderOptions,
      ...(options.maxSegmentFrames !== undefined ? { maxSegmentFrames: options.maxSegmentFrames } : {}),
    });

    // 空き Worker へ渡す直前だけ slice() してピークメモリを抑えつつ、呼び出し元の TypedArray を detach しない
    return this.#runPlans(
      plans,
      pcmType,
      encoderOptions,
      (plan) => {
        const leftSlice = left.slice(plan.inputStartSample, plan.inputEndSample);
        const rightSlice =
          options.channels === 2 && right ? right.slice(plan.inputStartSample, plan.inputEndSample) : null;
        return {
          leftBuffer: leftSlice.buffer as ArrayBuffer,
          rightBuffer: rightSlice ? (rightSlice.buffer as ArrayBuffer) : null,
        };
      },
      options.onProgress,
    );
  }

  async #encodeSource<T extends Float32Array | Int16Array>(
    pcmType: "float32" | "int16",
    totalSamples: number,
    readRange: PcmRangeReader<T>,
    options: FlamePoolEncodeOptions,
  ): Promise<Uint8Array> {
    if (this.#closed) {
      throw new Error("FlamePool はすでに閉じられています");
    }
    validateChannelOptions(options);
    if (!Number.isInteger(totalSamples) || totalSamples < 0) {
      throw new RangeError(`totalSamples は 0 以上の整数である必要があります (totalSamples=${totalSamples})`);
    }
    if (totalSamples === 0) {
      return new Uint8Array(0);
    }

    const encoderOptions = stripPoolOptions(options);
    const maxSegmentFrames = options.maxSegmentFrames ?? DEFAULT_MAX_SEGMENT_FRAMES;
    const plans = planSegments(totalSamples, this.concurrency, {
      ...encoderOptions,
      maxSegmentFrames,
    });

    return this.#runPlans(
      plans,
      pcmType,
      encoderOptions,
      async (plan) => {
        const expectedSamples = plan.inputEndSample - plan.inputStartSample;
        const range = await readRange(plan.inputStartSample, plan.inputEndSample);
        validatePoolEncodeInput(encoderOptions, range.left.length, range.right?.length);
        if (range.left.length !== expectedSamples) {
          throw new RangeError(
            `readRange が返したサンプル数が要求と一致しません (expected=${expectedSamples}, actual=${range.left.length})`,
          );
        }
        return {
          leftBuffer: toOwnedBuffer(range.left),
          rightBuffer: encoderOptions.channels === 2 && range.right ? toOwnedBuffer(range.right) : null,
        };
      },
      options.onProgress,
    );
  }

  async #runPlans(
    plans: readonly SegmentPlan[],
    pcmType: "float32" | "int16",
    encoderOptions: FlameEncoderOptions,
    loadSegment: (
      plan: SegmentPlan,
    ) =>
      | { leftBuffer: ArrayBuffer; rightBuffer: ArrayBuffer | null }
      | Promise<{ leftBuffer: ArrayBuffer; rightBuffer: ArrayBuffer | null }>,
    onProgress: ((progress: ParallelEncodeProgress) => void) | undefined,
  ): Promise<Uint8Array> {
    await this.#ensureWorkers(plans.length);
    if (this.#closed) {
      throw new Error("FlamePool が閉じられたためエンコードを中断しました");
    }

    let completedSegments = 0;
    const totalSegments = plans.length;
    const segmentPromises = plans.map((plan) => {
      const id = this.#nextRequestId++;
      return this.#enqueue(id, async () => {
        const { leftBuffer, rightBuffer } = await loadSegment(plan);
        const transfer: ArrayBuffer[] = rightBuffer ? [leftBuffer, rightBuffer] : [leftBuffer];
        const request: WorkerEncodeRequest = {
          id,
          pcmType,
          leftBuffer,
          rightBuffer,
          options: encoderOptions,
          dropLeadingFrames: plan.dropLeadingFrames,
          keepFrameCount: plan.keepFrameCount,
          requireZeroMainDataBegin: plan.index > 0,
          ...(this.#wasmUrl !== undefined ? { wasmUrl: this.#wasmUrl } : {}),
        };
        return { request, transfer };
      }).then((bytes) => {
        completedSegments++;
        onProgress?.({
          completedSegments,
          totalSegments,
          ratio: completedSegments / totalSegments,
        });
        return bytes;
      });
    });

    const encodedSegments = await Promise.all(segmentPromises);
    return concatChunks(encodedSegments);
  }

  #enqueue(id: number, prepare: () => Promise<PreparedTaskPayload>): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
      this.#queue.push({ id, prepare, resolve, reject });
      this.#drainQueue();
    });
  }

  #drainQueue(): void {
    if (this.#closed) {
      return;
    }
    for (const slot of this.#slots) {
      if (slot.failed || slot.current !== null) {
        continue;
      }
      const next = this.#queue.shift();
      if (!next) {
        return;
      }
      slot.current = next;
      void next.prepare().then(
        ({ request, transfer }) => {
          if (this.#closed || slot.failed || slot.current !== next) {
            return;
          }
          slot.handle.postMessage(request, transfer);
        },
        (error) => {
          if (slot.current === next) {
            slot.current = null;
          }
          next.reject(error instanceof Error ? error : new Error(String(error)));
          this.#drainQueue();
        },
      );
    }
  }

  #onWorkerResponse(slot: WorkerSlot, response: WorkerEncodeResponse): void {
    const task = slot.current;
    if (!task || task.id !== response.id) {
      return;
    }
    slot.current = null;
    if (response.ok) {
      task.resolve(new Uint8Array(response.mp3Buffer));
    } else {
      task.reject(new Error(response.error));
    }
    this.#drainQueue();
  }

  #onWorkerError(slot: WorkerSlot, error: Error): void {
    slot.failed = true;
    const task = slot.current;
    slot.current = null;
    if (task) {
      task.reject(error);
    }
    const hasAliveWorker = this.#slots.some((s) => !s.failed);
    if (!hasAliveWorker) {
      while (this.#queue.length > 0) {
        this.#queue.shift()?.reject(error);
      }
      return;
    }
    this.#drainQueue();
  }
}

export async function createFlamePool(options: FlamePoolOptions = {}): Promise<FlamePool> {
  const concurrency = await resolveConcurrency(options.concurrency);
  const workerUrl =
    options.workerUrl instanceof URL
      ? options.workerUrl
      : options.workerUrl !== undefined
        ? new URL(options.workerUrl, import.meta.url)
        : new URL("./worker.js", import.meta.url);
  const wasmUrl = options.wasmUrl !== undefined ? String(options.wasmUrl) : undefined;

  return new FlamePool(concurrency, workerUrl, wasmUrl);
}

function splitParallelOptions(options: ParallelEncodeOptions): {
  poolOptions: FlamePoolOptions;
  encodeOptions: FlamePoolEncodeOptions;
} {
  const { concurrency, wasmUrl, workerUrl, ...encodeOptions } = options;
  const poolOptions: FlamePoolOptions = {
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(wasmUrl !== undefined ? { wasmUrl } : {}),
    ...(workerUrl !== undefined ? { workerUrl } : {}),
  };
  return { poolOptions, encodeOptions };
}

export async function encodeFloat32Parallel(
  left: Float32Array,
  right: Float32Array | undefined,
  options: ParallelEncodeOptions,
): Promise<Uint8Array> {
  const { poolOptions, encodeOptions } = splitParallelOptions(options);
  const pool = await createFlamePool(poolOptions);
  try {
    return await pool.encodeFloat32(left, right, encodeOptions);
  } finally {
    await pool.close();
  }
}

export async function encodeInt16Parallel(
  left: Int16Array,
  right: Int16Array | undefined,
  options: ParallelEncodeOptions,
): Promise<Uint8Array> {
  const { poolOptions, encodeOptions } = splitParallelOptions(options);
  const pool = await createFlamePool(poolOptions);
  try {
    return await pool.encodeInt16(left, right, encodeOptions);
  } finally {
    await pool.close();
  }
}

export async function encodeFloat32SourceParallel(
  totalSamples: number,
  readRange: PcmRangeReader<Float32Array>,
  options: ParallelEncodeOptions,
): Promise<Uint8Array> {
  const { poolOptions, encodeOptions } = splitParallelOptions(options);
  const pool = await createFlamePool(poolOptions);
  try {
    return await pool.encodeFloat32Source(totalSamples, readRange, encodeOptions);
  } finally {
    await pool.close();
  }
}

export async function encodeInt16SourceParallel(
  totalSamples: number,
  readRange: PcmRangeReader<Int16Array>,
  options: ParallelEncodeOptions,
): Promise<Uint8Array> {
  const { poolOptions, encodeOptions } = splitParallelOptions(options);
  const pool = await createFlamePool(poolOptions);
  try {
    return await pool.encodeInt16Source(totalSamples, readRange, encodeOptions);
  } finally {
    await pool.close();
  }
}
