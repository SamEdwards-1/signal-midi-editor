// Web Worker entry for MP3 encoding. Loaded via
// `new Worker(new URL("./mp3Encoder.worker.ts", import.meta.url), { type: "module" })`
// from encodeMp3InWorker.ts; Vite bundles it (and lamejs) into its own chunk.
import {
  attachMp3EncoderWorker,
  type Mp3WorkerScope,
} from "./mp3WorkerProtocol"

attachMp3EncoderWorker(self as unknown as Mp3WorkerScope)
