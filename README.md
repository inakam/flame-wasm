# flame-wasm

WebAssembly build of [FLAME](https://github.com/marcoarment/flame), Forecast's podcast-optimized modifications of the LAME MP3 encoder.

## Features

- Standard CBR MP3 output powered by FLAME's podcast-tuned quantizer and 48-frame lookahead
- Compiled with WebAssembly SIMD128 (`-msimd128`)
- Streaming (`FlameEncoder`), one-shot (`encodeFloat32` / `encodeInt16`), and parallel Worker pool (`createFlamePool`) TypeScript APIs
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

For long audio files, `createFlamePool` splits PCM into independent segments using FLAME's `reset_frame` bit-reservoir reset, encodes them across workers, and concatenates the MP3 frames seamlessly:

```ts
import { createFlamePool } from "flame-wasm";

const pool = await createFlamePool({ concurrency: 4 });
try {
  const mp3 = await pool.encodeFloat32(leftPcm, rightPcm, {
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
