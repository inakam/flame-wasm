import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFlamePool, type Flame, type FlameEncoderOptions, type FlamePool, loadFlame } from "./index.js";
import { MPEG1_SAMPLES_PER_FRAME, planSegments } from "./segments.js";

const WORKER_URL = new URL("../dist/worker.js", import.meta.url);
const MPEG1_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0] as const;
const MPEG1_SAMPLE_RATES = [44100, 48000, 32000, 0] as const;
const CHANNEL_MODES = ["stereo", "joint_stereo", "dual_channel", "mono"] as const;

interface ParsedMp3Summary {
  frameCount: number;
  sampleRate: number;
  bitrateKbps: number;
  channelMode: string;
}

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

function hasFfmpeg(): boolean {
  const result = spawnSync("ffmpeg", ["-version"], { encoding: "utf8" });
  return result.status === 0;
}

function decodeMp3WithFfmpeg(mp3Bytes: Uint8Array, channels: 1 | 2): Float32Array {
  const result = spawnSync(
    "ffmpeg",
    ["-v", "warning", "-f", "mp3", "-i", "pipe:0", "-f", "f32le", "-ac", String(channels), "pipe:1"],
    {
      input: mp3Bytes,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (result.error) {
    throw result.error;
  }
  expect(result.status).toBe(0);
  expect(result.stderr.toString("utf8")).toBe("");

  const buf = result.stdout;
  const copy = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Float32Array(copy);
}

function computeRmsDiff(a: Float32Array, b: Float32Array): number {
  expect(a.length).toBe(b.length);
  let sumSq = 0;
  for (let i = 0; i < a.length; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    sumSq += diff * diff;
  }
  return Math.sqrt(sumSq / a.length);
}

describe("FlamePool (並列 MP3 エンコード)", () => {
  let flame: Flame;
  let pool: FlamePool;
  const ffmpegAvailable = hasFfmpeg();

  beforeAll(async () => {
    flame = await loadFlame();
    pool = await createFlamePool({ concurrency: 4, workerUrl: WORKER_URL });
  });

  afterAll(async () => {
    await pool.close();
  });

  const parallelCases: Array<{
    name: string;
    seconds: number;
    options: FlameEncoderOptions;
    expectedSegments: number;
  }> = [
    {
      name: "44.1kHz ステレオ 64kbps (10秒 / 4セグメント並列)",
      seconds: 10,
      options: { sampleRate: 44100, channels: 2, bitrateKbps: 64 },
      expectedSegments: 4,
    },
    {
      name: "48kHz モノラル 64kbps (10秒 / 4セグメント並列)",
      seconds: 10,
      options: { sampleRate: 48000, channels: 1, bitrateKbps: 64 },
      expectedSegments: 4,
    },
    {
      name: "44.1kHz ステレオ 64kbps (1秒 / 単一セグメントフォールバック)",
      seconds: 1,
      options: { sampleRate: 44100, channels: 2, bitrateKbps: 64 },
      expectedSegments: 1,
    },
    {
      name: "32kHz ステレオ 64kbps (10秒 / 単一セグメントフォールバック)",
      seconds: 10,
      options: { sampleRate: 32000, channels: 2, bitrateKbps: 64 },
      expectedSegments: 1,
    },
  ];

  it.each(parallelCases)(
    "Float32 並列エンコードが単一スレッドと同等の MP3 を生成する: $name",
    async ({ seconds, options, expectedSegments }) => {
      const left = generateSineFloat32(options.sampleRate, seconds, 440);
      const right =
        options.channels === 2 ? generateSineFloat32(options.sampleRate, seconds, 660) : undefined;

      expect(planSegments(left.length, pool.concurrency, options).length).toBe(expectedSegments);

      const singleMp3 = flame.encodeFloat32(left, right, options);
      const parallelMp3 = await pool.encodeFloat32(left, right, options);

      const singleSummary = parseMp3Frames(singleMp3);
      const parallelSummary = parseMp3Frames(parallelMp3);
      expect(parallelSummary).toEqual(singleSummary);

      if (ffmpegAvailable) {
        const singlePcm = decodeMp3WithFfmpeg(singleMp3, options.channels);
        const parallelPcm = decodeMp3WithFfmpeg(parallelMp3, options.channels);
        expect(parallelPcm.length).toBe(singlePcm.length);
        // 境界でのクリックやドロップがないことを RMS 差分で検証する
        expect(computeRmsDiff(singlePcm, parallelPcm)).toBeLessThan(0.01);
      }
    },
  );

  it.each(parallelCases)(
    "Int16 並列エンコードが単一スレッドと同等の MP3 を生成する: $name",
    async ({ seconds, options, expectedSegments }) => {
      const left = generateSineInt16(options.sampleRate, seconds, 440);
      const right = options.channels === 2 ? generateSineInt16(options.sampleRate, seconds, 660) : undefined;

      expect(planSegments(left.length, pool.concurrency, options).length).toBe(expectedSegments);

      const singleMp3 = flame.encodeInt16(left, right, options);
      const parallelMp3 = await pool.encodeInt16(left, right, options);

      const singleSummary = parseMp3Frames(singleMp3);
      const parallelSummary = parseMp3Frames(parallelMp3);
      expect(parallelSummary).toEqual(singleSummary);

      if (ffmpegAvailable) {
        const singlePcm = decodeMp3WithFfmpeg(singleMp3, options.channels);
        const parallelPcm = decodeMp3WithFfmpeg(parallelMp3, options.channels);
        expect(parallelPcm.length).toBe(singlePcm.length);
        expect(computeRmsDiff(singlePcm, parallelPcm)).toBeLessThan(0.01);
      }
    },
  );

  it("呼び出し元の Float32Array / Int16Array がエンコード後も detach されない", async () => {
    const options: FlameEncoderOptions = { sampleRate: 44100, channels: 2, bitrateKbps: 64 };
    const leftF32 = generateSineFloat32(44100, 8, 440);
    const rightF32 = generateSineFloat32(44100, 8, 660);
    const leftF32First = leftF32[0];
    const rightF32Last = rightF32[rightF32.length - 1];

    await pool.encodeFloat32(leftF32, rightF32, options);
    expect(leftF32.byteLength).toBe(44100 * 8 * Float32Array.BYTES_PER_ELEMENT);
    expect(rightF32.byteLength).toBe(44100 * 8 * Float32Array.BYTES_PER_ELEMENT);
    expect(leftF32[0]).toBe(leftF32First);
    expect(rightF32[rightF32.length - 1]).toBe(rightF32Last);

    const leftI16 = generateSineInt16(44100, 8, 440);
    const rightI16 = generateSineInt16(44100, 8, 660);
    const leftI16First = leftI16[0];
    const rightI16Last = rightI16[rightI16.length - 1];

    await pool.encodeInt16(leftI16, rightI16, options);
    expect(leftI16.byteLength).toBe(44100 * 8 * Int16Array.BYTES_PER_ELEMENT);
    expect(rightI16.byteLength).toBe(44100 * 8 * Int16Array.BYTES_PER_ELEMENT);
    expect(leftI16[0]).toBe(leftI16First);
    expect(rightI16[rightI16.length - 1]).toBe(rightI16Last);
  });

  it("空入力では空の Uint8Array を返す", async () => {
    const options: FlameEncoderOptions = { sampleRate: 48000, channels: 1, bitrateKbps: 64 };
    expect(await pool.encodeFloat32(new Float32Array(0), undefined, options)).toEqual(new Uint8Array(0));
    expect(await pool.encodeInt16(new Int16Array(0), undefined, options)).toEqual(new Uint8Array(0));
  });

  it("close は冪等で、close 後のエンコード呼び出しは拒否される", async () => {
    const disposablePool = await createFlamePool({ concurrency: 2, workerUrl: WORKER_URL });
    await disposablePool.close();
    await disposablePool.close();

    const samples = new Float32Array(MPEG1_SAMPLES_PER_FRAME * 10);
    await expect(
      disposablePool.encodeFloat32(samples, undefined, { sampleRate: 48000, channels: 1, bitrateKbps: 64 }),
    ).rejects.toThrow(/閉じられています/);
  });

  it("端数サンプルの複合信号（アタック・ノイズ含む）でもフレーム数一致かつ境界クリックなしで結合できる", async () => {
    const sampleRate = 44100;
    const length = sampleRate * 10 + 123;
    const buildComplex = (seed: number): Float32Array => {
      const out = new Float32Array(length);
      let state = seed >>> 0;
      const twoPi = 2 * Math.PI;
      for (let i = 0; i < length; i++) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        const noise = ((state >>> 0) / 0xffffffff - 0.5) * 0.08;
        const t = i / sampleRate;
        const env = 0.25 + 0.75 * Math.abs(Math.sin(twoPi * 2.3 * t) * Math.cos(twoPi * 0.7 * t));
        const sig =
          0.35 * Math.sin(twoPi * 150 * t) +
          0.2 * Math.sin(twoPi * 440 * t) +
          0.1 * Math.sin(twoPi * 3200 * t) +
          noise;
        out[i] = Math.max(-0.98, Math.min(0.98, sig * env));
      }
      return out;
    };

    const left = buildComplex(0x12345678);
    const right = buildComplex(0x87654321);
    const options: FlameEncoderOptions = { sampleRate: 44100, channels: 2, bitrateKbps: 64 };

    const singleMp3 = flame.encodeFloat32(left, right, options);
    const parallelMp3 = await pool.encodeFloat32(left, right, options);

    expect(parseMp3Frames(parallelMp3)).toEqual(parseMp3Frames(singleMp3));
    if (ffmpegAvailable) {
      const singlePcm = decodeMp3WithFfmpeg(singleMp3, 2);
      const parallelPcm = decodeMp3WithFfmpeg(parallelMp3, 2);
      expect(parallelPcm.length).toBe(singlePcm.length);
      expect(computeRmsDiff(singlePcm, parallelPcm)).toBeLessThan(0.02);
    }
  });

  it("ビルド済み dist/index.js からは workerUrl 省略でデフォルト Worker を起動できる", async () => {
    const distModulePath = new URL("../dist/index.js", import.meta.url).href;
    const distModule = (await import(distModulePath)) as typeof import("./index.js");
    const distPool = await distModule.createFlamePool({ concurrency: 2 });
    try {
      const samples = generateSineFloat32(48000, 6, 440);
      const mp3 = await distPool.encodeFloat32(samples, undefined, {
        sampleRate: 48000,
        channels: 1,
        bitrateKbps: 64,
      });
      const summary = parseMp3Frames(mp3);
      expect(summary.sampleRate).toBe(48000);
      expect(summary.bitrateKbps).toBe(64);
      expect(summary.channelMode).toBe("mono");
    } finally {
      await distPool.close();
    }
  });
});
