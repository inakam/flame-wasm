import { describe, expect, it } from "vitest";
import {
  concatChunks,
  MIN_FRAMES_PER_SEGMENT,
  MPEG1_SAMPLES_PER_FRAME,
  POSTROLL_FRAMES,
  PREROLL_FRAMES,
  planSegments,
  readMainDataBegin,
  type SegmentPlan,
  sliceMp3Frames,
  supportsParallelResetFrame,
} from "./segments.js";

/** MPEG-1 Layer III のダミーフレームを生成する (44.1kHz, 64kbps, padding=0 -> 208 バイト) */
function createDummyMp3Frame(mainDataBegin: number, withCrc = false): Uint8Array {
  // 44.1kHz, 64kbps, padding=0 のフレーム長 = floor(144 * 64000 / 44100) = 208 バイト
  const frameLength = 208;
  const frame = new Uint8Array(frameLength);
  // 同期ワード 0xFFE + MPEG-1 (version=3) + Layer III (layer=1) + protection_bit (1=CRCなし, 0=CRCあり)
  frame[0] = 0xff;
  frame[1] = withCrc ? 0xfa : 0xfb;
  // bitrateIdx=5 (64kbps), sampleRateIdx=0 (44.1kHz), padding=0, private=0
  frame[2] = 0x50;
  // channel mode = joint_stereo (1)
  frame[3] = 0x40;

  const sideInfoOffset = withCrc ? 6 : 4;
  frame[sideInfoOffset] = (mainDataBegin >> 1) & 0xff;
  frame[sideInfoOffset + 1] = (mainDataBegin & 0x01) << 7;
  return frame;
}

describe("segments", () => {
  describe("supportsParallelResetFrame", () => {
    const cases: Array<{
      name: string;
      options: { sampleRate: 32000 | 44100 | 48000; channels: 1 | 2; bitrateKbps: 32 | 64 | 160 | 192 | 320 };
      expected: boolean;
    }> = [
      {
        name: "44.1kHz ステレオ 64kbps は対応",
        options: { sampleRate: 44100, channels: 2, bitrateKbps: 64 },
        expected: true,
      },
      {
        name: "48kHz モノラル 160kbps (上限ちょうど) は対応",
        options: { sampleRate: 48000, channels: 1, bitrateKbps: 160 },
        expected: true,
      },
      {
        name: "48kHz ステレオ 320kbps (上限ちょうど) は対応",
        options: { sampleRate: 48000, channels: 2, bitrateKbps: 320 },
        expected: true,
      },
      {
        name: "48kHz モノラル 192kbps は上限超過のため非対応",
        options: { sampleRate: 48000, channels: 1, bitrateKbps: 192 },
        expected: false,
      },
      {
        name: "32kHz ステレオ 64kbps はサンプルレート下限未満のため非対応",
        options: { sampleRate: 32000, channels: 2, bitrateKbps: 64 },
        expected: false,
      },
    ];

    it.each(cases)("$name", ({ options, expected }) => {
      expect(supportsParallelResetFrame(options)).toBe(expected);
    });
  });

  describe("planSegments", () => {
    const cases: Array<{
      name: string;
      totalSamples: number;
      workerCount: number;
      options: { sampleRate: 32000 | 44100 | 48000; channels: 1 | 2; bitrateKbps: 64 | 192 };
      expected: readonly SegmentPlan[];
    }> = [
      {
        name: "空入力は空配列を返す",
        totalSamples: 0,
        workerCount: 4,
        options: { sampleRate: 48000, channels: 2, bitrateKbps: 64 },
        expected: [],
      },
      {
        name: "workerCount=1 は単一セグメントになる",
        totalSamples: 300 * MPEG1_SAMPLES_PER_FRAME,
        workerCount: 1,
        options: { sampleRate: 48000, channels: 2, bitrateKbps: 64 },
        expected: [
          {
            index: 0,
            inputStartSample: 0,
            inputEndSample: 300 * MPEG1_SAMPLES_PER_FRAME,
            resetFrame: 0,
            dropLeadingFrames: 0,
            keepFrameCount: null,
          },
        ],
      },
      {
        name: "最小セグメント長未満の短い音声は単一セグメントにフォールバックする",
        totalSamples: (MIN_FRAMES_PER_SEGMENT * 2 - 1) * MPEG1_SAMPLES_PER_FRAME,
        workerCount: 4,
        options: { sampleRate: 44100, channels: 2, bitrateKbps: 64 },
        expected: [
          {
            index: 0,
            inputStartSample: 0,
            inputEndSample: (MIN_FRAMES_PER_SEGMENT * 2 - 1) * MPEG1_SAMPLES_PER_FRAME,
            resetFrame: 0,
            dropLeadingFrames: 0,
            keepFrameCount: null,
          },
        ],
      },
      {
        name: "32kHz は単一セグメントにフォールバックする",
        totalSamples: 400 * MPEG1_SAMPLES_PER_FRAME,
        workerCount: 4,
        options: { sampleRate: 32000, channels: 2, bitrateKbps: 64 },
        expected: [
          {
            index: 0,
            inputStartSample: 0,
            inputEndSample: 400 * MPEG1_SAMPLES_PER_FRAME,
            resetFrame: 0,
            dropLeadingFrames: 0,
            keepFrameCount: null,
          },
        ],
      },
      {
        name: "モノラル 192kbps は単一セグメントにフォールバックする",
        totalSamples: 400 * MPEG1_SAMPLES_PER_FRAME,
        workerCount: 4,
        options: { sampleRate: 48000, channels: 1, bitrateKbps: 192 },
        expected: [
          {
            index: 0,
            inputStartSample: 0,
            inputEndSample: 400 * MPEG1_SAMPLES_PER_FRAME,
            resetFrame: 0,
            dropLeadingFrames: 0,
            keepFrameCount: null,
          },
        ],
      },
      {
        name: "44.1kHz ステレオ 256 フレームを 4 分割すると正確な preroll/postroll で分割される",
        totalSamples: 256 * MPEG1_SAMPLES_PER_FRAME,
        workerCount: 4,
        options: { sampleRate: 44100, channels: 2, bitrateKbps: 64 },
        expected: [
          {
            index: 0,
            inputStartSample: 0,
            inputEndSample: (64 + POSTROLL_FRAMES) * MPEG1_SAMPLES_PER_FRAME,
            resetFrame: 0,
            dropLeadingFrames: 0,
            keepFrameCount: 64,
          },
          {
            index: 1,
            inputStartSample: (64 - PREROLL_FRAMES) * MPEG1_SAMPLES_PER_FRAME,
            inputEndSample: (128 + POSTROLL_FRAMES) * MPEG1_SAMPLES_PER_FRAME,
            resetFrame: PREROLL_FRAMES,
            dropLeadingFrames: PREROLL_FRAMES,
            keepFrameCount: 64,
          },
          {
            index: 2,
            inputStartSample: (128 - PREROLL_FRAMES) * MPEG1_SAMPLES_PER_FRAME,
            inputEndSample: (192 + POSTROLL_FRAMES) * MPEG1_SAMPLES_PER_FRAME,
            resetFrame: PREROLL_FRAMES,
            dropLeadingFrames: PREROLL_FRAMES,
            keepFrameCount: 64,
          },
          {
            index: 3,
            inputStartSample: (192 - PREROLL_FRAMES) * MPEG1_SAMPLES_PER_FRAME,
            inputEndSample: 256 * MPEG1_SAMPLES_PER_FRAME,
            resetFrame: PREROLL_FRAMES,
            dropLeadingFrames: PREROLL_FRAMES,
            keepFrameCount: null,
          },
        ],
      },
      {
        name: "端数サンプルを含み workerCount より少ないセグメント数にクランプされるケース",
        totalSamples: 130 * MPEG1_SAMPLES_PER_FRAME + 500,
        workerCount: 4,
        options: { sampleRate: 48000, channels: 1, bitrateKbps: 64 },
        // totalFrames = 131, floor(131 / 64) = 2 -> [0, 65), [65, 131)
        expected: [
          {
            index: 0,
            inputStartSample: 0,
            inputEndSample: (65 + POSTROLL_FRAMES) * MPEG1_SAMPLES_PER_FRAME,
            resetFrame: 0,
            dropLeadingFrames: 0,
            keepFrameCount: 65,
          },
          {
            index: 1,
            inputStartSample: (65 - PREROLL_FRAMES) * MPEG1_SAMPLES_PER_FRAME,
            inputEndSample: 130 * MPEG1_SAMPLES_PER_FRAME + 500,
            resetFrame: PREROLL_FRAMES,
            dropLeadingFrames: PREROLL_FRAMES,
            keepFrameCount: null,
          },
        ],
      },
    ];

    it.each(cases)("$name", ({ totalSamples, workerCount, options, expected }) => {
      expect(planSegments(totalSamples, workerCount, options)).toEqual(expected);
    });

    it("不正な totalSamples または workerCount で RangeError を投げる", () => {
      const options = { sampleRate: 48000 as const, channels: 2 as const, bitrateKbps: 64 as const };
      expect(() => planSegments(-1, 2, options)).toThrow(RangeError);
      expect(() => planSegments(1.5, 2, options)).toThrow(RangeError);
      expect(() => planSegments(1000, 0, options)).toThrow(RangeError);
      expect(() => planSegments(1000, 2.5, options)).toThrow(RangeError);
    });
  });

  describe("readMainDataBegin", () => {
    const cases = [
      { name: "CRCなし main_data_begin=0", mainDataBegin: 0, withCrc: false },
      { name: "CRCなし main_data_begin=511 (9bit最大)", mainDataBegin: 511, withCrc: false },
      { name: "CRCなし main_data_begin=257", mainDataBegin: 257, withCrc: false },
      { name: "CRCあり main_data_begin=123", mainDataBegin: 123, withCrc: true },
    ];

    it.each(cases)("$name を正しく読み取れる", ({ mainDataBegin, withCrc }) => {
      const frame = createDummyMp3Frame(mainDataBegin, withCrc);
      expect(readMainDataBegin(frame)).toBe(mainDataBegin);
    });
  });

  describe("sliceMp3Frames", () => {
    it("指定した先頭フレームを捨てて指定フレーム数だけ切り出せる", () => {
      const frames = [
        createDummyMp3Frame(10),
        createDummyMp3Frame(20),
        createDummyMp3Frame(0),
        createDummyMp3Frame(30),
        createDummyMp3Frame(40),
      ];
      const stream = concatChunks(frames);

      const slicedMiddle = sliceMp3Frames(stream, 2, 2, true);
      expect(slicedMiddle).toEqual(concatChunks(frames.slice(2, 4)));

      const slicedToEnd = sliceMp3Frames(stream, 2, null, true);
      expect(slicedToEnd).toEqual(concatChunks(frames.slice(2)));
    });

    it("requireZeroMainDataBegin=true で先頭保持フレームの main_data_begin が 0 以外ならエラーを投げる", () => {
      const stream = concatChunks([createDummyMp3Frame(0), createDummyMp3Frame(42), createDummyMp3Frame(0)]);
      expect(() => sliceMp3Frames(stream, 1, 2, true)).toThrow(/main_data_begin/);
    });

    it("要求フレーム数に対してストリームが短すぎる場合はエラーを投げる", () => {
      const stream = concatChunks([createDummyMp3Frame(0), createDummyMp3Frame(0)]);
      expect(() => sliceMp3Frames(stream, 1, 2, true)).toThrow();
      expect(() => sliceMp3Frames(stream, 3, null, false)).toThrow();
    });
  });

  describe("planSegments with maxSegmentFrames", () => {
    it("maxSegmentFrames により workerCount を超えて長尺を細分割できる", () => {
      const plans = planSegments(400 * MPEG1_SAMPLES_PER_FRAME, 2, {
        sampleRate: 48000,
        channels: 1,
        bitrateKbps: 64,
        maxSegmentFrames: 100,
      });
      expect(plans).toEqual([
        {
          index: 0,
          inputStartSample: 0,
          inputEndSample: (100 + POSTROLL_FRAMES) * MPEG1_SAMPLES_PER_FRAME,
          resetFrame: 0,
          dropLeadingFrames: 0,
          keepFrameCount: 100,
        },
        {
          index: 1,
          inputStartSample: (100 - PREROLL_FRAMES) * MPEG1_SAMPLES_PER_FRAME,
          inputEndSample: (200 + POSTROLL_FRAMES) * MPEG1_SAMPLES_PER_FRAME,
          resetFrame: PREROLL_FRAMES,
          dropLeadingFrames: PREROLL_FRAMES,
          keepFrameCount: 100,
        },
        {
          index: 2,
          inputStartSample: (200 - PREROLL_FRAMES) * MPEG1_SAMPLES_PER_FRAME,
          inputEndSample: (300 + POSTROLL_FRAMES) * MPEG1_SAMPLES_PER_FRAME,
          resetFrame: PREROLL_FRAMES,
          dropLeadingFrames: PREROLL_FRAMES,
          keepFrameCount: 100,
        },
        {
          index: 3,
          inputStartSample: (300 - PREROLL_FRAMES) * MPEG1_SAMPLES_PER_FRAME,
          inputEndSample: 400 * MPEG1_SAMPLES_PER_FRAME,
          resetFrame: PREROLL_FRAMES,
          dropLeadingFrames: PREROLL_FRAMES,
          keepFrameCount: null,
        },
      ]);
    });

    it("maxSegmentFrames が MIN_FRAMES_PER_SEGMENT 未満なら RangeError を投げる", () => {
      expect(() =>
        planSegments(200 * MPEG1_SAMPLES_PER_FRAME, 2, {
          sampleRate: 48000,
          channels: 1,
          bitrateKbps: 64,
          maxSegmentFrames: MIN_FRAMES_PER_SEGMENT - 1,
        }),
      ).toThrow(RangeError);
    });
  });
});
