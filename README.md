# flame-wasm

WebAssembly build of [FLAME](https://github.com/marcoarment/flame), Forecast's podcast-optimized modifications of the LAME MP3 encoder.

## Features

- Standard CBR MP3 output powered by FLAME's podcast-tuned quantizer and 48-frame lookahead
- Compiled with WebAssembly SIMD128 (`-msimd128`)
- Streaming (`FlameEncoder`), one-shot (`encodeFloat32` / `encodeInt16`), and parallel Worker (`encodeFloat32Parallel` / `encodeInt16Parallel` / `createFlamePool`) TypeScript APIs
- Works in browsers, Web Workers, and Node.js
- Ships `flame.wasm` as a standalone binary (not inlined into the JS bundle)

## Usage

```ts
import { loadFlame } from "flame-wasm";

const flame = await loadFlame();

// Streaming encoding (recommended for long audio)
const encoder = flame.createEncoder({
  sampleRate: 48000,
  channels: 1,
  bitrateKbps: 64,
});

const chunks: Uint8Array[] = [];
try {
  chunks.push(encoder.encodeFloat32(pcmChunk1));
  chunks.push(encoder.encodeFloat32(pcmChunk2));
  chunks.push(encoder.flush());
} finally {
  encoder.close();
}
```

If you host `flame.wasm` at a custom path (for example in a bundler or CDN):

```ts
import flameWasmUrl from "flame-wasm/flame.wasm?url";
import { loadFlame } from "flame-wasm";

const flame = await loadFlame({ wasmUrl: flameWasmUrl });
```

### Parallel encoding (Web Workers / Node.js Worker Threads)

For long audio files, `encodeFloat32Parallel` / `encodeInt16Parallel` splits PCM into independent segments using FLAME's `reset_frame` bit-reservoir reset, encodes them across workers, and concatenates the MP3 frames seamlessly. By default `concurrency` is `"auto"` (auto-detects logical CPU cores, capped at 8), and workers are spawned lazily and cleaned up automatically:

```ts
import { encodeFloat32Parallel } from "flame-wasm";

const mp3 = await encodeFloat32Parallel(leftPcm, rightPcm, {
  sampleRate: 44100,
  channels: 2,
  bitrateKbps: 64,
  concurrency: "auto", // default (or pass a positive integer)
});
```

For long audio files stored on disk or in OPFS, `encodeInt16SourceParallel` / `encodeFloat32SourceParallel` pulls one segment at a time (default 2,500 frames ≈ 60 seconds per segment) as workers become free, keeping peak memory bounded while reporting progress:

```ts
import { encodeInt16SourceParallel } from "flame-wasm";

// 48 kHz, mono, 60 s raw 16-bit little-endian PCM (e.g. a File or Blob).
// totalSamples is per channel (same as left.length, even for stereo).
const sampleRate = 48_000;
const totalSamples = sampleRate * 60;

// Return sample range [start, end) with exact length `end - start`.
// For stereo (channels: 2), return `{ left, right }`.
const mp3 = await encodeInt16SourceParallel(
  totalSamples,
  async (start, end) => {
    const byteStart = start * Int16Array.BYTES_PER_ELEMENT;
    const byteEnd = end * Int16Array.BYTES_PER_ELEMENT;
    const buffer = await pcmFile.slice(byteStart, byteEnd).arrayBuffer();
    return { left: new Int16Array(buffer) };
  },
  {
    sampleRate,
    channels: 1,
    bitrateKbps: 64,
    onProgress: ({ ratio }) => console.log(`${Math.round(ratio * 100)}%`),
  },
);
```

Up to `concurrency` reads may run in parallel, and requested ranges include preroll/postroll overlap around segment boundaries. If the returned array length does not match `end - start`, a `RangeError` is thrown.

When encoding multiple files, use `createFlamePool` to reuse workers across encodes:

```ts
import { createFlamePool } from "flame-wasm";

const pool = await createFlamePool({ concurrency: "auto" });
try {
  const mp3A = await pool.encodeFloat32(leftA, rightA, {
    sampleRate: 44100,
    channels: 2,
    bitrateKbps: 64,
  });
  const mp3B = await pool.encodeFloat32(leftB, rightB, {
    sampleRate: 44100,
    channels: 2,
    bitrateKbps: 64,
  });
} finally {
  await pool.close();
}
```

## Building from source

Requires [Emscripten](https://emscripten.org/) (`emcc`), Node.js, and pnpm.

```sh
git submodule update --init --recursive
pnpm install
pnpm build
pnpm test
```

## License

Licensed under the GNU Library General Public License, version 2 or later (`LGPL-2.0-or-later`), matching [FLAME](https://github.com/marcoarment/flame) and LAME. See [COPYING](COPYING).
