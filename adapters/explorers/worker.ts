// Persistent native preview build worker managed by Rust's BuildPool.
// Keeps Vite, Storybook, and Histoire modules warm in V8 across revisions of
// the same workspace while writing each build into an isolated site directory.
import { createInterface } from 'node:readline'
import { drainTimings, startTimings } from './commands.ts'
import type { FileChanges, WarmState } from './vite-app-fast.ts'
import type { Options } from './catalog.ts'

let buildModPromise: Promise<typeof import('./build.ts')> | undefined
const loadBuild = () => (buildModPromise ??= import('./build.ts'))

// Reserve stdout exclusively for NDJSON responses; route everything else to stderr.
const origStdoutWrite = process.stdout.write.bind(process.stdout)
process.stdout.write = ((chunk: any, encoding?: any, cb?: any) =>
  process.stderr.write(chunk, encoding, cb)) as typeof process.stdout.write
const send = (msg: object) => { origStdoutWrite(JSON.stringify(msg) + '\n') }

process.stdout.on('error', () => void shutdown(0))

const state: WarmState = {}
const idleMs = 300_000
let idleTimer: ReturnType<typeof setTimeout> | undefined
let closing = false
let busy = false

async function shutdown(code = 0) {
  if (closing) return
  closing = true
  if (idleTimer) clearTimeout(idleTimer)
  if (state.appWorker || state.histoire || state.tempConfigDir) {
    const { cleanupWarmState } = await import('./vite-app-fast.ts')
    await cleanupWarmState(state).catch(() => {})
  }
  process.exit(code)
}

function armIdle() {
  if (idleTimer) clearTimeout(idleTimer)
  if (!busy && !closing) {
    idleTimer = setTimeout(() => void shutdown(0), idleMs)
    idleTimer.unref?.()
  }
}

armIdle()

type Request = {
  id: string
  op?: string
  source?: string
  destination?: string
  story?: string
  options?: Options
  cacheDir?: string
  skipInstall?: boolean
  timings?: boolean
  changes?: FileChanges
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('close', () => {
  if (!busy) void shutdown(0)
})

for await (const line of rl) {
  if (!line.trim()) continue
  let req: Request
  try {
    req = JSON.parse(line)
  } catch {
    continue
  }
  if (req.op === 'ping') {
    if (idleTimer) clearTimeout(idleTimer)
    send({ id: req.id, ok: true, result: { pong: true } })
    // Preload build.ts asynchronously after responding, and if still idle once
    // build.ts loads, also warm deferred bundler modules before the first build arrives.
    if (!buildModPromise) {
      setImmediate(() => {
        void loadBuild().then(mod => {
          if (!busy && !closing) mod.warmupBuildModules?.()
        }).catch(() => {})
      })
    }
    if (!closing && !process.stdin.readableEnded) armIdle()
    continue
  }
  if (req.op === 'preload') {
    busy = true
    if (idleTimer) clearTimeout(idleTimer)
    startTimings(false)
    let warm = false
    try {
      if (req.source) {
        const { preload } = await loadBuild()
        warm = await preload(req.source, req.options ?? {}, { state, cacheDir: req.cacheDir })
      }
    } catch (error) {
      const message = error instanceof Error ? error.stack ?? error.message : String(error)
      process.stderr.write(message + '\n')
    } finally {
      send({ id: req.id, ok: true, result: { warm } })
      busy = false
      if (closing || process.stdin.readableEnded) void shutdown(0)
      else armIdle()
    }
    continue
  }
  busy = true
  if (idleTimer) clearTimeout(idleTimer)
  startTimings(Boolean(req.timings))
  try {
    // Only wait for background vendor prebundling up front when install may mutate
    // node_modules; otherwise runViteAppEntry awaits it after discovery/dir setup.
    if (state.vendorPending && !req.skipInstall) await state.vendorPending
    const { build } = await loadBuild()
    const result = await build(req.source!, req.destination!, req.story!, req.options ?? {}, {
      skipInstall: req.skipInstall,
      cacheDir: req.cacheDir,
      state,
      changes: req.changes,
    })
    const commands = drainTimings()
    let payload: object = commands?.length ? { ...result, designCommands: commands } : result
    if (commands?.length && Buffer.byteLength(JSON.stringify(payload)) >= 4 * 1024 * 1024) {
      payload = result
    }
    send({ id: req.id, ok: true, result: payload })
  } catch (error) {
    const commands = drainTimings()
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof Error && error.stack) {
      process.stderr.write(error.stack + '\n')
    } else {
      process.stderr.write(String(error) + '\n')
    }
    send({
      id: req.id,
      ok: false,
      error: message,
      ...(commands?.length ? { designCommands: commands } : {}),
    })
  } finally {
    busy = false
    if (closing || process.stdin.readableEnded) void shutdown(0)
    else armIdle()
  }
}

await shutdown(0)
