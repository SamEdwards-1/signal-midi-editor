// Browser responsiveness harness for #638 (headless Chromium via CDP).
//
//   npx vite build --config scripts/mp3-bench/browser/vite.config.mjs
//   CHROME="/path/to/chrome-or-msedge" node scripts/mp3-bench/browser/drive.mjs [seconds=300] [runs=3] [modes=legacy,worker]
//
// Serves the harness build on 127.0.0.1:3638, launches a headless browser with
// a throwaway profile, and for each run reloads the page and calls
// runBench(mode) while dispatching a real pointer press every 100 ms through
// CDP. Reports long tasks (PerformanceObserver "longtask"), rAF frame gaps and
// pointerdown input delay (handler time - event.timeStamp) during the encode.
// Synthetic fixture only: it measures the MP3 phase, not a full app export.
import { spawn } from "node:child_process"
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const dist = path.join(here, "dist")
const seconds = Number(process.argv[2] ?? 300)
const runs = Number(process.argv[3] ?? 3)
const modes = (process.argv[4] ?? "legacy,worker").split(",")
const EDGE =
  process.env.CHROME ??
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
const PORT = 3638
const CDP_PORT = 9338

const types = { ".html": "text/html", ".js": "text/javascript", ".map": "application/json" }
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://x")
  let file = path.join(dist, decodeURIComponent(url.pathname))
  if (!file.startsWith(dist)) return res.writeHead(403).end()
  if (existsSync(file) && statSync(file).isDirectory()) file = path.join(file, "index.html")
  if (!existsSync(file)) return res.writeHead(404).end()
  res.writeHead(200, { "content-type": types[path.extname(file)] ?? "application/octet-stream" })
  createReadStream(file).pipe(res)
})
await new Promise((r) => server.listen(PORT, "127.0.0.1", r))

const profile = path.join(tmpdir(), "signal-mp3-bench-browser-profile")
mkdirSync(profile, { recursive: true })
const edge = spawn(EDGE, [
  "--headless=new",
  `--remote-debugging-port=${CDP_PORT}`,
  `--user-data-dir=${profile}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--window-size=1024,768",
  `http://127.0.0.1:${PORT}/`,
], { stdio: "ignore" })

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let target
for (let i = 0; i < 100 && !target; i++) {
  await sleep(200)
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()
    target = list.find((t) => t.type === "page" && t.url.includes(String(PORT)))
  } catch {}
}
if (!target) throw new Error("no CDP target")

const ws = new WebSocket(target.webSocketDebuggerUrl)
await new Promise((r) => ws.addEventListener("open", r, { once: true }))
let nextId = 1
const pending = new Map()
ws.addEventListener("message", (e) => {
  const msg = JSON.parse(e.data)
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
  }
})
const send = (method, params = {}) =>
  new Promise((resolve) => {
    const id = nextId++
    pending.set(id, resolve)
    ws.send(JSON.stringify({ id, method, params }))
  })
const evaluate = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails))
  return r.result?.result?.value
}
const waitReady = async () => {
  for (let i = 0; i < 100; i++) {
    if (await evaluate("window.harnessReady === true")) return
    await sleep(100)
  }
  throw new Error("harness not ready")
}

const results = []
try {
  for (const mode of modes) {
    for (let run = 0; run < runs; run++) {
      await send("Page.reload", { ignoreCache: true })
      await sleep(500)
      await waitReady()
      let probing = true
      const probe = (async () => {
        await sleep(600) // fixture generation + settle happen first
        while (probing) {
          send("Input.dispatchMouseEvent", { type: "mousePressed", x: 200, y: 150, button: "left", clickCount: 1 })
          send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 200, y: 150, button: "left", clickCount: 1 })
          await sleep(100)
        }
      })()
      const result = await evaluate(`runBench(${JSON.stringify(mode)}, ${seconds})`)
      probing = false
      await probe
      results.push(result)
      console.log(JSON.stringify(result))
    }
  }
} finally {
  ws.close()
  try {
    const version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json()
    const browserWs = new WebSocket(version.webSocketDebuggerUrl)
    await new Promise((r) => browserWs.addEventListener("open", r, { once: true }))
    browserWs.send(JSON.stringify({ id: 1, method: "Browser.close" }))
    await sleep(1000)
  } catch {}
  edge.kill()
  server.close()
}
