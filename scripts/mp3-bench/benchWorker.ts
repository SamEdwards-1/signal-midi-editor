// worker_threads entry used by the MP3 benchmark: hosts the real
// attachMp3EncoderWorker handler, adapting Node's parentPort to the
// Web Worker scope interface.
import { parentPort } from "node:worker_threads"
import {
  attachMp3EncoderWorker,
  type Mp3EncodeRequest,
} from "../../app/src/helpers/mp3/mp3WorkerProtocol"

const port = parentPort
if (!port) {
  throw new Error("benchWorker must run in a worker thread")
}

attachMp3EncoderWorker({
  postMessage: (message, transfer) =>
    port.postMessage(message, (transfer ?? []) as ArrayBuffer[]),
  addEventListener: (_type, listener) =>
    port.on("message", (data: Mp3EncodeRequest) =>
      listener({ data } as MessageEvent<Mp3EncodeRequest>),
    ),
})
