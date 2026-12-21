export interface EmscriptenFlameModule {
  _malloc(size: number): number;
  _free(ptr: number): void;
  _flame_version(): number;
  _flame_flush_buffer_size(): number;
  _flame_encoder_create(
    sampleRate: number,
    numChannels: number,
    bitrateKbps: number,
    mode: number,
    resetFrame: number,
  ): number;
  _flame_encoder_encode_int16(
    enc: number,
    leftPtr: number,
    rightPtr: number,
    numSamples: number,
    outPtr: number,
    outSize: number,
  ): number;
  _flame_encoder_encode_float(
    enc: number,
    leftPtr: number,
    rightPtr: number,
    numSamples: number,
    outPtr: number,
    outSize: number,
  ): number;
  _flame_encoder_flush(enc: number, outPtr: number, outSize: number): number;
  _flame_encoder_destroy(enc: number): void;
  UTF8ToString(ptr: number): string;
  readonly HEAP16: Int16Array;
  readonly HEAPF32: Float32Array;
  readonly HEAPU8: Uint8Array;
}

export type CreateEmscriptenFlameModule = (options?: {
  locateFile?: (path: string, scriptDirectory: string) => string;
}) => Promise<EmscriptenFlameModule>;
