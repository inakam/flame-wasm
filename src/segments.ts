import type { FlameEncoderOptions } from "./index.js";

export const MPEG1_SAMPLES_PER_FRAME = 1152;
export const PREROLL_FRAMES = 4;
export const POSTROLL_FRAMES = 4;
export const MIN_FRAMES_PER_SEGMENT = 64;
/** Pull 型並列エンコードの既定セグメント上限（48 kHz で約 60 秒 ≒ モノラル Int16 で約 5.76 MB） */
export const DEFAULT_MAX_SEGMENT_FRAMES = 2500;

const MPEG1_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0] as const;
const MPEG1_SAMPLE_RATES = [44100, 48000, 32000, 0] as const;

export interface SegmentPlan {
  readonly index: number;
  readonly inputStartSample: number;
  readonly inputEndSample: number;
  readonly resetFrame: number;
  readonly dropLeadingFrames: number;
  readonly keepFrameCount: number | null;
}

export type SegmentPlanOptions = Pick<FlameEncoderOptions, "sampleRate" | "channels" | "bitrateKbps"> & {
  /** 1 セグメントあたりの最大フレーム数。指定すると長尺音声をさらに細かく分割してピークメモリを抑える */
  maxSegmentFrames?: number;
};

/** FLAME 量子化器が有効になり reset_frame が反映される条件かどうかを判定する */
export function supportsParallelResetFrame(options: SegmentPlanOptions): boolean {
  return options.sampleRate >= 44100 && options.bitrateKbps <= 160 * options.channels;
}

export function planSegments(
  totalSamples: number,
  workerCount: number,
  options: SegmentPlanOptions,
): readonly SegmentPlan[] {
  if (!Number.isInteger(totalSamples) || totalSamples < 0) {
    throw new RangeError(`totalSamples は 0 以上の整数である必要があります (totalSamples=${totalSamples})`);
  }
  if (!Number.isInteger(workerCount) || workerCount < 1) {
    throw new RangeError(`workerCount は 1 以上の整数である必要があります (workerCount=${workerCount})`);
  }
  if (options.maxSegmentFrames !== undefined) {
    if (!Number.isInteger(options.maxSegmentFrames) || options.maxSegmentFrames < MIN_FRAMES_PER_SEGMENT) {
      throw new RangeError(
        `maxSegmentFrames は ${MIN_FRAMES_PER_SEGMENT} 以上の整数である必要があります (maxSegmentFrames=${options.maxSegmentFrames})`,
      );
    }
  }
  if (totalSamples === 0) {
    return [];
  }

  const totalFrames = Math.ceil(totalSamples / MPEG1_SAMPLES_PER_FRAME);
  const maxSegmentsByLength = Math.floor(totalFrames / MIN_FRAMES_PER_SEGMENT);
  const targetSegments =
    options.maxSegmentFrames !== undefined
      ? Math.max(workerCount, Math.ceil(totalFrames / options.maxSegmentFrames))
      : workerCount;
  const effectiveSegments =
    !supportsParallelResetFrame(options) || (workerCount === 1 && options.maxSegmentFrames === undefined)
      ? 1
      : Math.max(1, Math.min(targetSegments, maxSegmentsByLength));

  if (effectiveSegments === 1) {
    return [
      {
        index: 0,
        inputStartSample: 0,
        inputEndSample: totalSamples,
        resetFrame: 0,
        dropLeadingFrames: 0,
        keepFrameCount: null,
      },
    ];
  }

  const plans: SegmentPlan[] = [];
  for (let i = 0; i < effectiveSegments; i++) {
    const fStart = Math.floor((i * totalFrames) / effectiveSegments);
    const fEnd = Math.floor(((i + 1) * totalFrames) / effectiveSegments);
    const isFirst = i === 0;
    const isLast = i === effectiveSegments - 1;

    if (isFirst) {
      plans.push({
        index: 0,
        inputStartSample: 0,
        inputEndSample: Math.min(totalSamples, (fEnd + POSTROLL_FRAMES) * MPEG1_SAMPLES_PER_FRAME),
        resetFrame: 0,
        dropLeadingFrames: 0,
        keepFrameCount: fEnd,
      });
      continue;
    }

    const preroll = Math.min(PREROLL_FRAMES, fStart);
    plans.push({
      index: i,
      inputStartSample: (fStart - preroll) * MPEG1_SAMPLES_PER_FRAME,
      inputEndSample: isLast
        ? totalSamples
        : Math.min(totalSamples, (fEnd + POSTROLL_FRAMES) * MPEG1_SAMPLES_PER_FRAME),
      resetFrame: preroll,
      dropLeadingFrames: preroll,
      keepFrameCount: isLast ? null : fEnd - fStart,
    });
  }

  return plans;
}

/** MPEG-1 Layer III フレームの side information から 9-bit main_data_begin を読み取る */
export function readMainDataBegin(frameBytes: Uint8Array): number {
  if (frameBytes.byteLength < 6) {
    throw new RangeError(`MP3 フレームが短すぎます (length=${frameBytes.byteLength})`);
  }
  const hasCrc = ((frameBytes[1] ?? 0) & 0x01) === 0;
  const sideInfoOffset = hasCrc ? 6 : 4;
  if (frameBytes.byteLength < sideInfoOffset + 2) {
    throw new RangeError(
      `MP3 フレームの side information が不足しています (length=${frameBytes.byteLength})`,
    );
  }
  const high = frameBytes[sideInfoOffset] ?? 0;
  const low = frameBytes[sideInfoOffset + 1] ?? 0;
  return (high << 1) | (low >> 7);
}

interface FrameRange {
  readonly start: number;
  readonly end: number;
}

function scanMpeg1Layer3Frames(mp3Bytes: Uint8Array): FrameRange[] {
  const frames: FrameRange[] = [];
  let offset = 0;

  while (offset + 4 <= mp3Bytes.byteLength) {
    const b0 = mp3Bytes[offset] ?? 0;
    const b1 = mp3Bytes[offset + 1] ?? 0;
    const b2 = mp3Bytes[offset + 2] ?? 0;

    if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) {
      throw new Error(`MP3 フレーム同期ワードが見つかりません (offset=${offset})`);
    }
    const version = (b1 >> 3) & 0x03;
    const layer = (b1 >> 1) & 0x03;
    if (version !== 3 || layer !== 1) {
      throw new Error(`MPEG-1 Layer III ではありません (version=${version}, layer=${layer})`);
    }

    const bitrateIdx = (b2 >> 4) & 0x0f;
    const sampleRateIdx = (b2 >> 2) & 0x03;
    const padding = (b2 >> 1) & 0x01;
    const bitrateKbps = MPEG1_BITRATES[bitrateIdx] ?? 0;
    const sampleRate = MPEG1_SAMPLE_RATES[sampleRateIdx] ?? 0;
    if (bitrateKbps === 0 || sampleRate === 0) {
      throw new Error(`不正なフレームヘッダです (bitrateIdx=${bitrateIdx}, sampleRateIdx=${sampleRateIdx})`);
    }

    const frameLength = Math.floor((144 * bitrateKbps * 1000) / sampleRate) + padding;
    if (offset + frameLength > mp3Bytes.byteLength) {
      throw new Error(`フレームが途中で途切れています (offset=${offset}, frameLength=${frameLength})`);
    }

    frames.push({ start: offset, end: offset + frameLength });
    offset += frameLength;
  }

  if (offset !== mp3Bytes.byteLength) {
    throw new Error(
      `MP3 ストリーム末尾に余剰バイトがあります (offset=${offset}, length=${mp3Bytes.byteLength})`,
    );
  }

  return frames;
}

export function sliceMp3Frames(
  mp3Bytes: Uint8Array,
  dropLeadingFrames: number,
  keepFrameCount: number | null,
  requireZeroMainDataBegin: boolean,
): Uint8Array {
  if (!Number.isInteger(dropLeadingFrames) || dropLeadingFrames < 0) {
    throw new RangeError(
      `dropLeadingFrames は 0 以上の整数である必要があります (value=${dropLeadingFrames})`,
    );
  }
  if (keepFrameCount !== null && (!Number.isInteger(keepFrameCount) || keepFrameCount < 0)) {
    throw new RangeError(
      `keepFrameCount は 0 以上の整数または null である必要があります (value=${keepFrameCount})`,
    );
  }

  const frames = scanMpeg1Layer3Frames(mp3Bytes);
  const endIndex = keepFrameCount === null ? frames.length : dropLeadingFrames + keepFrameCount;

  if (dropLeadingFrames > frames.length || endIndex > frames.length) {
    throw new Error(
      `MP3 フレーム数が不足しています (actual=${frames.length}, drop=${dropLeadingFrames}, keep=${keepFrameCount})`,
    );
  }

  if (dropLeadingFrames === endIndex) {
    if (requireZeroMainDataBegin) {
      throw new Error("結合先頭フレームが存在しないため main_data_begin=0 を検証できません");
    }
    return new Uint8Array(0);
  }

  const firstKept = frames[dropLeadingFrames];
  const lastKept = frames[endIndex - 1];
  if (!firstKept || !lastKept) {
    throw new Error("MP3 フレーム範囲の特定に失敗しました");
  }

  if (requireZeroMainDataBegin) {
    const mainDataBegin = readMainDataBegin(mp3Bytes.subarray(firstKept.start, firstKept.end));
    if (mainDataBegin !== 0) {
      throw new Error(
        `セグメント結合先頭フレームの main_data_begin が 0 ではありません (main_data_begin=${mainDataBegin})`,
      );
    }
  }

  return mp3Bytes.slice(firstKept.start, lastKept.end);
}

export function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}
