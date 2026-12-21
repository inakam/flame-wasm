import { concatChunks } from "./segments.js";
import type { EmscriptenFlameModule } from "./wasm-types.js";

export type FlameSampleRate = 32000 | 44100 | 48000;

export type FlameBitrateKbps = 32 | 40 | 48 | 56 | 64 | 80 | 96 | 112 | 128 | 160 | 192 | 224 | 256 | 320;

export type FlameChannelMode = "mono" | "stereo" | "joint_stereo";

export interface FlameEncoderOptions {
  sampleRate: FlameSampleRate;
  channels: 1 | 2;
  bitrateKbps: FlameBitrateKbps;
  mode?: FlameChannelMode;
  resetFrame?: number;
}

export interface LoadFlameOptions {
  /** 独立配置した flame.wasm の URL を指定する場合に使う */
  wasmUrl?: string | URL;
}

const MPEG_MODE_CODE: Record<FlameChannelMode, number> = {
  stereo: 0,
  joint_stereo: 1,
  mono: 3,
};

function resolveMode(options: FlameEncoderOptions): FlameChannelMode {
  if (options.mode) {
    if (options.channels === 1 && options.mode !== "mono") {
      throw new RangeError(`channels=1 では mode="${options.mode}" を指定できません`);
    }
    if (options.channels === 2 && options.mode === "mono") {
      throw new RangeError('channels=2 では mode="mono" を指定できません');
    }
    return options.mode;
  }
  return options.channels === 1 ? "mono" : "joint_stereo";
}

function resolveResetFrame(resetFrame: number | undefined): number {
  if (resetFrame === undefined) {
    return 0;
  }
  if (!Number.isInteger(resetFrame) || resetFrame < 0) {
    throw new RangeError(`resetFrame は 0 以上の整数である必要があります (resetFrame=${resetFrame})`);
  }
  return resetFrame;
}

export class FlameEncoder {
  readonly #module: EmscriptenFlameModule;
  readonly #channels: 1 | 2;
  readonly #flushBufferSize: number;
  #handle: number;
  #flushed = false;
  #inLeftPtr = 0;
  #inRightPtr = 0;
  #inCapacityBytes = 0;
  #outPtr = 0;
  #outCapacityBytes = 0;

  constructor(module: EmscriptenFlameModule, options: FlameEncoderOptions) {
    const mode = resolveMode(options);
    const resetFrame = resolveResetFrame(options.resetFrame);
    const handle = module._flame_encoder_create(
      options.sampleRate,
      options.channels,
      options.bitrateKbps,
      MPEG_MODE_CODE[mode],
      resetFrame,
    );
    if (handle === 0) {
      throw new Error(
        `FLAME エンコーダの初期化に失敗しました (sampleRate=${options.sampleRate}, channels=${options.channels}, bitrateKbps=${options.bitrateKbps}, mode=${mode})`,
      );
    }
    this.#module = module;
    this.#channels = options.channels;
    this.#flushBufferSize = module._flame_flush_buffer_size();
    this.#handle = handle;
  }

  encodeInt16(left: Int16Array, right?: Int16Array): Uint8Array {
    this.#assertWritable();
    const numSamples = this.#validateInput(left.length, right?.length);
    if (numSamples === 0) {
      return new Uint8Array(0);
    }

    const bytesPerChannel = numSamples * Int16Array.BYTES_PER_ELEMENT;
    this.#ensureInputBuffers(bytesPerChannel);
    const outSize = this.#requiredOutputBytes(numSamples);
    this.#ensureOutputBuffer(outSize);

    this.#module.HEAP16.set(left, this.#inLeftPtr >> 1);
    if (this.#channels === 2 && right) {
      this.#module.HEAP16.set(right, this.#inRightPtr >> 1);
    }

    const written = this.#module._flame_encoder_encode_int16(
      this.#handle,
      this.#inLeftPtr,
      this.#channels === 2 ? this.#inRightPtr : 0,
      numSamples,
      this.#outPtr,
      outSize,
    );
    return this.#copyEncodedOutput(written);
  }

  encodeFloat32(left: Float32Array, right?: Float32Array): Uint8Array {
    this.#assertWritable();
    const numSamples = this.#validateInput(left.length, right?.length);
    if (numSamples === 0) {
      return new Uint8Array(0);
    }

    const bytesPerChannel = numSamples * Float32Array.BYTES_PER_ELEMENT;
    this.#ensureInputBuffers(bytesPerChannel);
    const outSize = this.#requiredOutputBytes(numSamples);
    this.#ensureOutputBuffer(outSize);

    this.#module.HEAPF32.set(left, this.#inLeftPtr >> 2);
    if (this.#channels === 2 && right) {
      this.#module.HEAPF32.set(right, this.#inRightPtr >> 2);
    }

    const written = this.#module._flame_encoder_encode_float(
      this.#handle,
      this.#inLeftPtr,
      this.#channels === 2 ? this.#inRightPtr : 0,
      numSamples,
      this.#outPtr,
      outSize,
    );
    return this.#copyEncodedOutput(written);
  }

  flush(): Uint8Array {
    this.#assertWritable();
    this.#flushed = true;
    const outSize = this.#flushBufferSize;
    this.#ensureOutputBuffer(outSize);
    const written = this.#module._flame_encoder_flush(this.#handle, this.#outPtr, outSize);
    return this.#copyEncodedOutput(written);
  }

  close(): void {
    if (this.#handle !== 0) {
      this.#module._flame_encoder_destroy(this.#handle);
      this.#handle = 0;
    }
    if (this.#inLeftPtr !== 0) {
      this.#module._free(this.#inLeftPtr);
      this.#inLeftPtr = 0;
    }
    if (this.#inRightPtr !== 0) {
      this.#module._free(this.#inRightPtr);
      this.#inRightPtr = 0;
    }
    this.#inCapacityBytes = 0;
    if (this.#outPtr !== 0) {
      this.#module._free(this.#outPtr);
      this.#outPtr = 0;
    }
    this.#outCapacityBytes = 0;
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #assertWritable(): void {
    if (this.#handle === 0) {
      throw new Error("エンコーダはすでに閉じられています");
    }
    if (this.#flushed) {
      throw new Error("エンコーダはすでに flush 済みです");
    }
  }

  #validateInput(leftLength: number, rightLength: number | undefined): number {
    if (this.#channels === 2) {
      if (rightLength === undefined) {
        throw new RangeError("ステレオエンコードでは right チャンネルが必要です");
      }
      if (leftLength !== rightLength) {
        throw new RangeError(
          `左右チャンネルのサンプル数が一致しません (left=${leftLength}, right=${rightLength})`,
        );
      }
    }
    return leftLength;
  }

  #requiredOutputBytes(numSamples: number): number {
    return Math.ceil(numSamples * 1.25) + 7200;
  }

  #ensureInputBuffers(bytesPerChannel: number): void {
    if (bytesPerChannel <= this.#inCapacityBytes) {
      return;
    }
    if (this.#inLeftPtr !== 0) {
      this.#module._free(this.#inLeftPtr);
      this.#inLeftPtr = 0;
    }
    if (this.#inRightPtr !== 0) {
      this.#module._free(this.#inRightPtr);
      this.#inRightPtr = 0;
    }
    const leftPtr = this.#module._malloc(bytesPerChannel);
    if (leftPtr === 0) {
      this.#inCapacityBytes = 0;
      throw new Error("WASM 入力バッファの確保に失敗しました");
    }
    let rightPtr = 0;
    if (this.#channels === 2) {
      rightPtr = this.#module._malloc(bytesPerChannel);
      if (rightPtr === 0) {
        this.#module._free(leftPtr);
        this.#inCapacityBytes = 0;
        throw new Error("WASM 入力バッファの確保に失敗しました");
      }
    }
    this.#inLeftPtr = leftPtr;
    this.#inRightPtr = rightPtr;
    this.#inCapacityBytes = bytesPerChannel;
  }

  #ensureOutputBuffer(bytes: number): void {
    if (bytes <= this.#outCapacityBytes) {
      return;
    }
    if (this.#outPtr !== 0) {
      this.#module._free(this.#outPtr);
      this.#outPtr = 0;
    }
    const ptr = this.#module._malloc(bytes);
    if (ptr === 0) {
      this.#outCapacityBytes = 0;
      throw new Error("WASM 出力バッファの確保に失敗しました");
    }
    this.#outPtr = ptr;
    this.#outCapacityBytes = bytes;
  }

  #copyEncodedOutput(written: number): Uint8Array {
    if (written < 0) {
      throw new Error(`FLAME エンコードエラー (code=${written})`);
    }
    if (written === 0) {
      return new Uint8Array(0);
    }
    return this.#module.HEAPU8.slice(this.#outPtr, this.#outPtr + written);
  }
}

export class Flame {
  readonly #module: EmscriptenFlameModule;
  readonly version: string;

  constructor(module: EmscriptenFlameModule) {
    this.#module = module;
    this.version = module.UTF8ToString(module._flame_version());
  }

  createEncoder(options: FlameEncoderOptions): FlameEncoder {
    return new FlameEncoder(this.#module, options);
  }

  encodeInt16(left: Int16Array, right: Int16Array | undefined, options: FlameEncoderOptions): Uint8Array {
    const encoder = this.createEncoder(options);
    try {
      const encoded = encoder.encodeInt16(left, right);
      const flushed = encoder.flush();
      return concatChunks([encoded, flushed]);
    } finally {
      encoder.close();
    }
  }

  encodeFloat32(
    left: Float32Array,
    right: Float32Array | undefined,
    options: FlameEncoderOptions,
  ): Uint8Array {
    const encoder = this.createEncoder(options);
    try {
      const encoded = encoder.encodeFloat32(left, right);
      const flushed = encoder.flush();
      return concatChunks([encoded, flushed]);
    } finally {
      encoder.close();
    }
  }
}

export async function loadFlame(options: LoadFlameOptions = {}): Promise<Flame> {
  const { default: createFlameModule } = await import("./wasm/flame.mjs");
  const wasmUrlStr = options.wasmUrl ? String(options.wasmUrl) : undefined;
  const module = await createFlameModule(
    wasmUrlStr
      ? {
          locateFile: (path) => (path.endsWith(".wasm") ? wasmUrlStr : path),
        }
      : undefined,
  );
  return new Flame(module);
}

export {
  createFlamePool,
  encodeFloat32Parallel,
  encodeFloat32SourceParallel,
  encodeInt16Parallel,
  encodeInt16SourceParallel,
  type FlameConcurrency,
  FlamePool,
  type FlamePoolEncodeOptions,
  type FlamePoolOptions,
  type ParallelEncodeOptions,
  type ParallelEncodeProgress,
  type PcmRangeReader,
  type PcmRangeResult,
} from "./parallel.js";
export { DEFAULT_MAX_SEGMENT_FRAMES, planSegments, type SegmentPlan } from "./segments.js";
