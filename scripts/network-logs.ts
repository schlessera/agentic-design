import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Writable } from 'node:stream'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

// Never copy a diagnostic string from a peer, subprocess or provider. Most
// such messages can contain full URLs, user input or the command line.
const errors = new Set([
  'ECONNREFUSED','ECONNRESET','EHOSTUNREACH','EPIPE','ETIMEDOUT','ENOTFOUND','EAI_AGAIN','ENETUNREACH',
  'ENOENT','EACCES','ENOSPC','ERR_TLS_CERT_ALTNAME_INVALID','CERT_HAS_EXPIRED','UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET','AbortError','TimeoutError','SyntaxError','TypeError','ZodError','BindingError',
])
export function failure(error:unknown):string {
  const err = error as {status?:number, code?:string, name?:string, cause?:{code?:string}}
  if (Number.isInteger(err?.status) && err.status! >= 400 && err.status! <= 599) return 'http_' + err.status
  for (const value of [err?.cause?.code, err?.code, err?.name])
    if (typeof value === 'string' && errors.has(value)) return value
  return 'failed'
}

// One pipe per Node runtime. The native writer owns rotation with the same
// lock and budget as the service. Logging never starts a workspace, competes
// for the MCP stdout stream or waits for disk on the gateway event loop.
type Writer = ChildProcessByStdio<Writable,null,null>
let writer:Writer | undefined
let retryAt = 0
let dropped = 0
function open(binary:string) {
  // Host shutdown signals the whole process group. Let the writer consume
  // the supervisor's last events and exit on pipe EOF, even after Ctrl+C.
  const child = spawn(binary,['__logs'],{detached:true,stdio:['pipe','ignore','ignore']})
  const close = () => {
    process.off('beforeExit',finish)
    if (writer === child) {
      writer = undefined
      retryAt = performance.now() + 10_000
    }
  }
  function finish() {
    child.ref()
    child.stdin.end()
  }
  child.once('error',close)
  child.once('exit',close)
  child.stdin.on('error',close)
  child.unref()
  process.once('beforeExit',finish)
  return child
}

export function record(event:string, fields:Record<string,unknown> = {}):void {
  if (process.env.DESIGN_LOG_BYTES === '0') return
  const binary = process.env.DESIGN_BIN || 'design'
  if (!writer && (!process.env.DESIGN_HOME || !process.env.DESIGN_BIN)) {
    if (fields.source !== 'host' && fields.source !== 'mcp') return
    const home = process.env.DESIGN_HOME || (process.env.HOME && join(process.env.HOME,'.local/share/agentic-design'))
    if (!home || !existsSync(home)) return
  }
  try {
    if (performance.now() < retryAt || writer?.stdin.writableNeedDrain) { dropped++; return }
    const row = JSON.stringify({...fields,event,pid:process.pid,
      ...(typeof fields.durationMs === 'number' ? {durationMs:Math.round(fields.durationMs*1000)/1000} : {}),
      timeUs:Math.round((performance.timeOrigin + performance.now()) * 1000),
      ...(dropped ? {dropped} : {})})
    if (Buffer.byteLength(row) >= 4096) { dropped++; return }
    writer ??= open(binary)
    writer.stdin.write(row + '\n')
    dropped = 0
  } catch { dropped++ }
}
