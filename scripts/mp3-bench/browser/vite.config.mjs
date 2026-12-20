// Builds the browser MP3 harness against the app's real modules (including
// the Vite-bundled MP3 worker). See drive.mjs for usage.
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))

export default {
  root: here,
  logLevel: "warn",
  resolve: { alias: { "@app": path.resolve(here, "../../../app/src") } },
  build: {
    outDir: path.join(here, "dist"),
    emptyOutDir: true,
    // Mirror app/vite.config.mts at the time of writing.
    minify: false,
  },
}
