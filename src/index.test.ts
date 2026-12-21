import { beforeAll, describe, expect, it } from "vitest";
import { type Flame, type FlameEncoderOptions, loadFlame } from "./index.js";

const MPEG1_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0] as const;
const MPEG1_SAMPLE_RATES = [44100, 48000, 32000, 0] as const;
const CHANNEL_MODES = ["stereo", "joint_stereo", "dual_channel", "mono"] as const;

interface ParsedMp3Summary {
  frameCount: number;
  sampleRate: number;
  bitrateKbps: number;
  channelMode: string;
}

/** 先頭から MPEG-1 Layer III フレームを走査してヘッダ情報を集計する */
function parseMp3Frames(bytes: Uint8Array): ParsedMp3Summary {
  let offset = 0;
  let frameCount = 0;
  let sampleRate = 0;
  let bitrateKbps = 0;
  let channelMode = "";

  while (offset + 4 <= bytes.length) {
    const b0 = bytes[offset] ?? 0;
    const b1 = bytes[offset + 1] ?? 0;
    const b2 = bytes[offset + 2] ?? 0;
    const b3 = bytes[offset + 3] ?? 0;

    // 11 bit sync word (0xFFE), MPEG-1 (version=3), Layer III (layer=1)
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
    const modeIdx = (b3 >> 6) & 0x03;

    const br = MPEG1_BITRATES[bitrateIdx] ?? 0;
    const sr = MPEG1_SAMPLE_RATES[sampleRateIdx] ?? 0;
    if (br === 0 || sr === 0) {
      throw new Error(`不正なフレームヘッダです (bitrateIdx=${bitrateIdx}, sampleRateIdx=${sampleRateIdx})`);
    }

    const frameLength = Math.floor((144 * br * 1000) / sr) + padding;
    if (offset + frameLength > bytes.length) {
      throw new Error(`フレームが途中で途切れています (offset=${offset}, frameLength=${frameLength})`);
    }

    if (frameCount === 0) {
      sampleRate = sr;
      bitrateKbps = br;
      channelMode = CHANNEL_MODES[modeIdx] ?? "";
    }
    frameCount++;
    offset += frameLength;
  }

  expect(offset).toBe(bytes.length);
  return { frameCount, sampleRate, bitrateKbps, channelMode };
}

function generateSineFloat32(sampleRate: number, seconds: number, freqHz: number): Float32Array {
  const length = Math.round(sampleRate * seconds);
  const out = new Float32Array(length);
  const step = (2 * Math.PI * freqHz) / sampleRate;
  for (let i = 0; i < length; i++) {
    out[i] = Math.sin(i * step) * 0.5;
  }
  return out;
}

function generateSineInt16(sampleRate: number, seconds: number, freqHz: number): Int16Array {
  const f32 = generateSineFloat32(sampleRate, seconds, freqHz);
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    out[i] = Math.round((f32[i] ?? 0) * 32767);
  }
  return out;
}

describe("flame-wasm", () => {
  let flame: Flame;

  beforeAll(async () => {
    flame = await loadFlame();
  });

  it("バージョン文字列を取得できる", () => {
    expect(flame.version.length).toBeGreaterThan(0);
  });

  const encodeCases: Array<{
    name: string;
    options: FlameEncoderOptions;
    expectedMode: string;
  }> = [
    {
      name: "48kHz モノラル 64kbps",
      options: { sampleRate: 48000, channels: 1, bitrateKbps: 64 },
      expectedMode: "mono",
    },
    {
      name: "48kHz ステレオ 80kbps (デフォルト joint_stereo)",
      options: { sampleRate: 48000, channels: 2, bitrateKbps: 80 },
      expectedMode: "joint_stereo",
    },
    {
      name: "44.1kHz ステレオ 96kbps (独立 stereo)",
      options: { sampleRate: 44100, channels: 2, bitrateKbps: 96, mode: "stereo" },
      expectedMode: "stereo",
    },
  ];

  it.each(encodeCases)(
    "Float32 と Int16 で有効な CBR MP3 を生成できる: $name",
    ({ options, expectedMode }) => {
      const seconds = 2;
      const leftF32 = generateSineFloat32(options.sampleRate, seconds, 440);
      const rightF32 =
        options.channels === 2 ? generateSineFloat32(options.sampleRate, seconds, 660) : undefined;
      const mp3FromF32 = flame.encodeFloat32(leftF32, rightF32, options);

      const leftI16 = generateSineInt16(options.sampleRate, seconds, 440);
      const rightI16 =
        options.channels === 2 ? generateSineInt16(options.sampleRate, seconds, 660) : undefined;
      const mp3FromI16 = flame.encodeInt16(leftI16, rightI16, options);

      const summaryF32 = parseMp3Frames(mp3FromF32);
      const summaryI16 = parseMp3Frames(mp3FromI16);

      // 2 秒分の音声 (48kHz なら 84 フレーム以上、44.1kHz なら 77 フレーム以上)
      const minFrames = Math.floor((options.sampleRate * seconds) / 1152);
      expect(summaryF32.frameCount).toBeGreaterThanOrEqual(minFrames);
      expect(summaryI16.frameCount).toBeGreaterThanOrEqual(minFrames);
      expect({
        sampleRate: summaryF32.sampleRate,
        bitrateKbps: summaryF32.bitrateKbps,
        channelMode: summaryF32.channelMode,
      }).toEqual({
        sampleRate: options.sampleRate,
        bitrateKbps: options.bitrateKbps,
        channelMode: expectedMode,
      });
      expect({
        sampleRate: summaryI16.sampleRate,
        bitrateKbps: summaryI16.bitrateKbps,
        channelMode: summaryI16.channelMode,
      }).toEqual({
        sampleRate: options.sampleRate,
        bitrateKbps: options.bitrateKbps,
        channelMode: expectedMode,
      });
    },
  );

  it("チャンク分割ストリーミングと一括エンコードで同じ MP3 バイト列を出力する", () => {
    const options: FlameEncoderOptions = { sampleRate: 48000, channels: 1, bitrateKbps: 64 };
    const samples = generateSineFloat32(48000, 3, 440);

    const oneShot = flame.encodeFloat32(samples, undefined, options);

    const encoder = flame.createEncoder(options);
    const chunks: Uint8Array[] = [];
    const step = 4800;
    try {
      for (let offset = 0; offset < samples.length; offset += step) {
        chunks.push(encoder.encodeFloat32(samples.subarray(offset, Math.min(samples.length, offset + step))));
      }
      chunks.push(encoder.flush());
    } finally {
      encoder.close();
    }

    const totalLen = chunks.reduce((acc, c) => acc + c.byteLength, 0);
    const streamed = new Uint8Array(totalLen);
    let pos = 0;
    for (const c of chunks) {
      streamed.set(c, pos);
      pos += c.byteLength;
    }

    expect(streamed).toEqual(oneShot);
  });

  it("不正なパラメータやライフサイクル違反でエラーを投げる", () => {
    expect(() =>
      flame.createEncoder({ sampleRate: 48000, channels: 1, bitrateKbps: 64, mode: "joint_stereo" }),
    ).toThrow(RangeError);

    expect(() =>
      flame.createEncoder({ sampleRate: 48000, channels: 2, bitrateKbps: 64, mode: "mono" }),
    ).toThrow(RangeError);

    const stereo = flame.createEncoder({ sampleRate: 48000, channels: 2, bitrateKbps: 64 });
    try {
      expect(() => stereo.encodeInt16(new Int16Array(100))).toThrow(RangeError);
      expect(() => stereo.encodeInt16(new Int16Array(100), new Int16Array(50))).toThrow(RangeError);
    } finally {
      stereo.close();
    }

    // 二重 close は冪等に成功し、close 後の操作はエラーになる
    stereo.close();
    expect(() => stereo.flush()).toThrow();
  });

  it("NaN を含む Float32 入力を拒否する", () => {
    const samples = new Float32Array(1152);
    samples[10] = Number.NaN;
    expect(() =>
      flame.encodeFloat32(samples, undefined, { sampleRate: 48000, channels: 1, bitrateKbps: 64 }),
    ).toThrow(/code=-14/);
  });
});
