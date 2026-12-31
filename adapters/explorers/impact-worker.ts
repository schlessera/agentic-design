// Persistent NDJSON worker for local static impact analysis.
// Keeps V8, compiled modules, and the content-addressed edge cache warm across
// discover and validate calls, exiting cleanly on stdin EOF or idle timeout.
import { createInterface } from 'node:readline'
import { analyze } from './impact.ts'

type Request = {
  id: string
  op?: string
  base?: string
  result?: string | null
  input?: Parameters<typeof analyze>[2]
}

const IDLE_MS = 60_000
let inFlight = 0
let closing = false
let stdinClosed = false
let idleTimer: ReturnType<typeof setTimeout> | undefined

function reply(msg: object) {
  if (!process.stdout.writableEnded) process.stdout.write(JSON.stringify(msg) + '\n')
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

function shutdown(immediate = false) {
  if (closing) return
  closing = true
  if (idleTimer) clearTimeout(idleTimer)
  rl.close()
  process.stdin.destroy()
  if (immediate || process.stdout.writableEnded) {
    process.exit(0)
  } else {
    process.stdout.end()
  }
}

function armIdle() {
  if (idleTimer) clearTimeout(idleTimer)
  if (stdinClosed && inFlight === 0) {
    shutdown()
    return
  }
  if (inFlight === 0 && !closing) {
    idleTimer = setTimeout(() => shutdown(), IDLE_MS)
    idleTimer.unref?.()
  }
}

process.stdout.on('error', () => shutdown(true))
process.stdin.on('error', () => shutdown(true))
rl.on('close', () => {
  stdinClosed = true
  if (inFlight === 0) shutdown()
})
armIdle()

for await (const line of rl) {
  if (!line.trim()) continue
  let req: Request
  try {
    req = JSON.parse(line) as Request
  } catch {
    continue
  }
  if (req.op === 'ping') {
    reply({ id: req.id, ok: true, result: 'pong' })
    armIdle()
    continue
  }
  const id = req.id
  inFlight++
  if (idleTimer) clearTimeout(idleTimer)
  void (async () => {
    try {
      const result = await analyze(req.base!, req.result ?? undefined, req.input!)
      reply({ id, ok: true, result })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      reply({ id, ok: false, error: message })
    } finally {
      inFlight--
      armIdle()
    }
  })()
}
