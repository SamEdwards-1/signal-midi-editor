// MP3 export benchmark for #638 (Node, synthetic fixture).
//
//   node scripts/mp3-bench/run.mjs [--seconds 300] [--runs 3]
//
// Bundles benchMain.ts/benchWorker.ts with esbuild (already installed as a
// Vite dependency) into the OS temp dir, then runs every mode in a fresh
// `node --expose-gc` process per run so allocations don't leak between modes.
//
// Fixture: deterministic stereo 44.1 kHz tones+noise, peak ~0.8.
// Modes:
//   peak            legacy map(abs)+lodash.max vs scalar peak scan (time only)
//   convert-legacy  PCM conversion only, pre-#638 style (abs maps + Int16 arrays)
//   convert-blocks  PCM conversion only, scalar peak + reusable Int16 blocks
//   legacy          pre-#638 encodeMp3 (whole-channel Int16 + abs maps), sync
//   core            new block encoder, sync on the calling thread
//   worker          encodeMp3InWorker via worker_threads, PCM transferred
//   fallback        main-thread time-sliced fallback
// Reported per run: elapsed time, longest main-thread event-loop block
// (largest gap between 1 ms timer ticks), peak RSS delta sampled from another
// thread every 1 ms, and a hash of the MP3 bytes (must match across modes).
import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
const seconds = Number(arg("seconds", 300))
const runs = Number(arg("runs", 3))
const modes = (
  arg("modes", "peak,convert-legacy,convert-blocks,legacy,core,worker,fallback") ??
  ""
).split(",")

const outdir = join(tmpdir(), "signal-mp3-bench")
mkdirSync(outdir, { recursive: true })
await build({
  entryPoints: {
    benchMain: join(here, "benchMain.ts"),
    benchWorker: join(here, "benchWorker.ts"),
  },
  bundle: true,
  platform: "node",
  format: "esm",
  outExtension: { ".js": ".mjs" },
  target: "node20",
  outdir,
  logLevel: "warning",
})
const mainFile = join(outdir, "benchMain.mjs")
const workerFile = join(outdir, "benchWorker.mjs")

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

// Modes are interleaved per round so machine-load drift affects them equally.
const results = Object.fromEntries(modes.map((mode) => [mode, []]))
for (let run = 0; run < runs; run++) {
  for (const mode of modes) {
    const child = spawnSync(
      process.execPath,
      ["--expose-gc", mainFile, mode, workerFile, String(seconds)],
      { encoding: "utf8", maxBuffer: 1 << 24 },
    )
    if (child.status !== 0) {
      console.error(child.stdout, child.stderr)
      throw new Error(`${mode} run ${run} failed`)
    }
    const line = child.stdout.trim().split("\n").pop()
    const result = JSON.parse(line)
    results[mode].push(result)
    console.log(JSON.stringify(result))
  }
}

console.log(`\nSummary (median of ${runs} runs, ${seconds} s stereo 44.1 kHz)`)
for (const [mode, list] of Object.entries(results)) {
  const keys = Object.keys(list[0]).filter(
    (k) => typeof list[0][k] === "number" && !["seconds", "frames"].includes(k),
  )
  const summary = Object.fromEntries(
    keys.map((k) => [k, Math.round(median(list.map((r) => r[k])) * 10) / 10]),
  )
  const hashes = [...new Set(list.map((r) => r.sha256).filter(Boolean))]
  console.log(mode.padEnd(10), JSON.stringify({ ...summary, sha256: hashes }))
}
