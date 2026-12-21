import type { FlameEncoderOptions } from "./index.js";
import { concatChunks, planSegments } from "./segments.js";
import type { WorkerEncodeRequest, WorkerEncodeResponse } from "./worker.js";

export type FlameConcurrency = number | "auto";

export interface FlamePoolOptions {
  /** 並列実行する Worker 数の上限 ("auto" で論理コア数を自動検出・最大 8、デフォルト: "auto") */
  concurrency?: FlameConcurrency;
  /** 独立配置した flame.wasm の URL */
  wasmUrl?: string | URL;
  /** 独立配置した worker.js の URL */
  workerUrl?: string | URL;
}

export interface ParallelEncodeOptions extends FlameEncoderOptions {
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

interface PendingTask {
  readonly request: WorkerEncodeRequest;
  readonly transfer: ArrayBuffer[];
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

function validatePoolEncodeInput(
  options: FlameEncoderOptions,
  leftLength: number,
  rightLength: number | undefined,
): void {
  if (options.mode) {
    if (options.channels === 1 && options.mode !== "mono") {
      throw new RangeError(`channels=1 では mode="${options.mode}" を指定できません`);
    }
    if (options.channels === 2 && options.mode === "mono") {
      throw new RangeError('channels=2 では mode="mono" を指定できません');
    }
  }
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
    options: FlameEncoderOptions,
  ): Promise<Uint8Array> {
    return this.#encode("float32", left, right, options);
  }

  async encodeInt16(
    left: Int16Array,
    right: Int16Array | undefined,
    options: FlameEncoderOptions,
  ): Promise<Uint8Array> {
    return this.#encode("int16", left, right, options);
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

  async #encode<T extends Float32Array | Int16Array>(
    pcmType: "float32" | "int16",
    left: T,
    right: T | undefined,
    options: FlameEncoderOptions,
  ): Promise<Uint8Array> {
    if (this.#closed) {
      throw new Error("FlamePool はすでに閉じられています");
    }
    validatePoolEncodeInput(options, left.length, right?.length);
    if (left.length === 0) {
      return new Uint8Array(0);
    }

    const plans = planSegments(left.length, this.concurrency, options);
    await this.#ensureWorkers(plans.length);
    if (this.#closed) {
      throw new Error("FlamePool が閉じられたためエンコードを中断しました");
    }

    const segmentPromises = plans.map((plan) => {
      // slice() で独立した ArrayBuffer を作成し、呼び出し元の TypedArray が detach されないようにする
      const leftSlice = left.slice(plan.inputStartSample, plan.inputEndSample);
      const rightSlice =
        options.channels === 2 && right ? right.slice(plan.inputStartSample, plan.inputEndSample) : null;

      const leftBuffer = leftSlice.buffer as ArrayBuffer;
      const rightBuffer = rightSlice ? (rightSlice.buffer as ArrayBuffer) : null;
      const transfer: ArrayBuffer[] = rightBuffer ? [leftBuffer, rightBuffer] : [leftBuffer];

      const request: WorkerEncodeRequest = {
        id: this.#nextRequestId++,
        pcmType,
        leftBuffer,
        rightBuffer,
        options,
        dropLeadingFrames: plan.dropLeadingFrames,
        keepFrameCount: plan.keepFrameCount,
        requireZeroMainDataBegin: plan.index > 0,
        ...(this.#wasmUrl !== undefined ? { wasmUrl: this.#wasmUrl } : {}),
      };

      return this.#enqueue(request, transfer);
    });

    const encodedSegments = await Promise.all(segmentPromises);
    return concatChunks(encodedSegments);
  }

  #enqueue(request: WorkerEncodeRequest, transfer: ArrayBuffer[]): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
      this.#queue.push({ request, transfer, resolve, reject });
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
      slot.handle.postMessage(next.request, next.transfer);
    }
  }

  #onWorkerResponse(slot: WorkerSlot, response: WorkerEncodeResponse): void {
    const task = slot.current;
    if (!task || task.request.id !== response.id) {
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
  encoderOptions: FlameEncoderOptions;
} {
  const { concurrency, wasmUrl, workerUrl, ...encoderOptions } = options;
  const poolOptions: FlamePoolOptions = {
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(wasmUrl !== undefined ? { wasmUrl } : {}),
    ...(workerUrl !== undefined ? { workerUrl } : {}),
  };
  return { poolOptions, encoderOptions };
}

export async function encodeFloat32Parallel(
  left: Float32Array,
  right: Float32Array | undefined,
  options: ParallelEncodeOptions,
): Promise<Uint8Array> {
  const { poolOptions, encoderOptions } = splitParallelOptions(options);
  const pool = await createFlamePool(poolOptions);
  try {
    return await pool.encodeFloat32(left, right, encoderOptions);
  } finally {
    await pool.close();
  }
}

export async function encodeInt16Parallel(
  left: Int16Array,
  right: Int16Array | undefined,
  options: ParallelEncodeOptions,
): Promise<Uint8Array> {
  const { poolOptions, encoderOptions } = splitParallelOptions(options);
  const pool = await createFlamePool(poolOptions);
  try {
    return await pool.encodeInt16(left, right, encoderOptions);
  } finally {
    await pool.close();
  }
}
