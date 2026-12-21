import { type Flame, type FlameEncoderOptions, loadFlame } from "./index.js";
import { sliceMp3Frames } from "./segments.js";

export interface WorkerEncodeRequest {
  readonly id: number;
  readonly pcmType: "float32" | "int16";
  readonly leftBuffer: ArrayBuffer;
  readonly rightBuffer: ArrayBuffer | null;
  readonly options: FlameEncoderOptions;
  readonly dropLeadingFrames: number;
  readonly keepFrameCount: number | null;
  readonly requireZeroMainDataBegin: boolean;
  readonly wasmUrl?: string;
}

export type WorkerEncodeResponse =
  | { readonly id: number; readonly ok: true; readonly mp3Buffer: ArrayBuffer }
  | { readonly id: number; readonly ok: false; readonly error: string };

const flameCache = new Map<string, Promise<Flame>>();

function getFlame(wasmUrl?: string): Promise<Flame> {
  const key = wasmUrl ?? "";
  let cached = flameCache.get(key);
  if (!cached) {
    cached = loadFlame(wasmUrl !== undefined ? { wasmUrl } : {});
    flameCache.set(key, cached);
  }
  return cached;
}

function toTransferableBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  return new Uint8Array(bytes).buffer;
}

async function handleEncodeRequest(
  request: WorkerEncodeRequest,
  post: (response: WorkerEncodeResponse, transfer: ArrayBuffer[]) => void,
): Promise<void> {
  try {
    const flame = await getFlame(request.wasmUrl);
    const encodeOptions: FlameEncoderOptions = {
      ...request.options,
      resetFrame: request.dropLeadingFrames,
    };

    const rawMp3 =
      request.pcmType === "float32"
        ? flame.encodeFloat32(
            new Float32Array(request.leftBuffer),
            request.rightBuffer ? new Float32Array(request.rightBuffer) : undefined,
            encodeOptions,
          )
        : flame.encodeInt16(
            new Int16Array(request.leftBuffer),
            request.rightBuffer ? new Int16Array(request.rightBuffer) : undefined,
            encodeOptions,
          );

    const sliced = sliceMp3Frames(
      rawMp3,
      request.dropLeadingFrames,
      request.keepFrameCount,
      request.requireZeroMainDataBegin,
    );
    const mp3Buffer = toTransferableBuffer(sliced);
    post({ id: request.id, ok: true, mp3Buffer }, [mp3Buffer]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    post({ id: request.id, ok: false, error: message }, []);
  }
}

interface WebWorkerGlobalScopeLike {
  addEventListener(type: "message", listener: (event: MessageEvent<WorkerEncodeRequest>) => void): void;
  postMessage(message: WorkerEncodeResponse, transfer: Transferable[]): void;
}

function isNodeRuntime(): boolean {
  return typeof process !== "undefined" && Boolean(process.versions?.node);
}

async function bootstrapWorker(): Promise<void> {
  if (isNodeRuntime()) {
    const { parentPort } = await import("node:worker_threads");
    if (!parentPort) {
      return;
    }
    parentPort.on("message", (request: WorkerEncodeRequest) => {
      void handleEncodeRequest(request, (response, transfer) => {
        parentPort.postMessage(response, transfer);
      });
    });
    return;
  }

  const scope = globalThis as unknown as Partial<WebWorkerGlobalScopeLike>;
  if (typeof scope.addEventListener === "function" && typeof scope.postMessage === "function") {
    const postMessage = scope.postMessage.bind(scope);
    scope.addEventListener("message", (event) => {
      void handleEncodeRequest(event.data, (response, transfer) => {
        postMessage(response, transfer);
      });
    });
  }
}

void bootstrapWorker();
