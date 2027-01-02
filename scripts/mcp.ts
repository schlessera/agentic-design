import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import net from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deserializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { CallToolResult, JSONRPCMessage, JSONRPCRequest } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod/v4'
import { registerLock } from '../adapters/hosts/lock.ts'
import { agentTools, localTools } from './network-agent.ts'
import { failure, record } from './network-logs.ts'
import metadata from '../package.json' with {type:'json'}
import limits from './limits.json' with {type:'json'}

const installed = fileURLToPath(new URL('../../design', import.meta.url))
const binary = process.env.DESIGN_BIN || ('platform' in metadata ? installed : 'design')
const profile = process.env.DESIGN_CLIENT_PROFILE
const operations = profile ? agentTools : localTools
const server = new McpServer({name:'agentic-design', version:metadata.version})
const toolNames = new Map([...operations.keys()].map(op => ['design_' + op.replaceAll('.', '_'), op]))
const shapeKeys = new Map([...operations.entries()].map(([op, schema]) => [op, Object.keys(schema.inputSchema.shape)]))

type FieldChecker = {
  optional: boolean
  nullable: boolean
  check?: (v: unknown) => boolean
}
type FastValidator = (input: unknown) => Record<string, unknown> | undefined

function compileFieldChecker(fieldSchema: unknown): FieldChecker | undefined {
  let optional = false
  let nullable = false
  let cur = fieldSchema as { _zod?: { def?: Record<string, unknown> } } | undefined
  while (cur?._zod?.def) {
    const t = cur._zod.def.type
    if (t === 'optional') {
      optional = true
      cur = cur._zod.def.innerType as typeof cur
    } else if (t === 'nullable') {
      nullable = true
      cur = cur._zod.def.innerType as typeof cur
    } else {
      break
    }
  }
  const def = cur?._zod?.def
  if (!def) return undefined
  const checks = Array.isArray(def.checks) ? def.checks as Array<{ _zod?: { def?: Record<string, unknown> } }> : []
  if (def.type === 'string') {
    let minLen = 0
    for (const c of checks) {
      const cd = c?._zod?.def
      if (cd?.check === 'min_length' && typeof cd.minimum === 'number') {
        minLen = Math.max(minLen, cd.minimum)
      } else {
        return { optional, nullable }
      }
    }
    return {
      optional,
      nullable,
      check: minLen > 0 ? (v => typeof v === 'string' && v.length >= minLen) : (v => typeof v === 'string'),
    }
  }
  if (def.type === 'boolean') {
    if (checks.length > 0) return { optional, nullable }
    return { optional, nullable, check: v => typeof v === 'boolean' }
  }
  if (def.type === 'enum') {
    if (checks.length > 0 || !def.entries || typeof def.entries !== 'object') return { optional, nullable }
    const allowed = new Set<unknown>(Object.values(def.entries as Record<string, unknown>))
    return { optional, nullable, check: v => allowed.has(v) }
  }
  if (def.type === 'number') {
    const safeInt = def.format === 'safeint'
    const bounds: Array<{ op: 'gt' | 'gte' | 'lt' | 'lte', value: number }> = []
    for (const c of checks) {
      const cd = c?._zod?.def
      if (cd?.check === 'greater_than' && typeof cd.value === 'number') {
        bounds.push({ op: cd.inclusive ? 'gte' : 'gt', value: cd.value })
      } else if (cd?.check === 'less_than' && typeof cd.value === 'number') {
        bounds.push({ op: cd.inclusive ? 'lte' : 'lt', value: cd.value })
      } else {
        return { optional, nullable }
      }
    }
    return {
      optional,
      nullable,
      check: v => {
        if (typeof v !== 'number' || !Number.isFinite(v)) return false
        if (safeInt && !Number.isSafeInteger(v)) return false
        for (let i = 0; i < bounds.length; i++) {
          const b = bounds[i]
          if (b.op === 'gt' ? !(v > b.value) : b.op === 'gte' ? !(v >= b.value) : b.op === 'lt' ? !(v < b.value) : !(v <= b.value)) {
            return false
          }
        }
        return true
      },
    }
  }
  // Complex field (array/object/record): fast-path succeeds when omitted, falls back to Zod when present.
  return { optional, nullable }
}

function compileFastValidator(schema: { _zod?: { def?: Record<string, unknown> }, shape: Record<string, unknown> }): FastValidator | undefined {
  const def = schema._zod?.def
  if (!def || def.type !== 'object') return undefined
  const catchall = def.catchall as { _zod?: { def?: { type?: string } } } | undefined
  if (catchall?._zod?.def?.type !== 'never') return undefined
  const fields = new Map<string, FieldChecker>()
  const required: string[] = []
  for (const [key, fieldSchema] of Object.entries(schema.shape)) {
    const checker = compileFieldChecker(fieldSchema)
    if (!checker) return undefined
    fields.set(key, checker)
    if (!checker.optional) required.push(key)
  }
  return (input: unknown): Record<string, unknown> | undefined => {
    const obj = input === undefined ? {} : input
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return undefined
    const rec = obj as Record<string, unknown>
    for (let i = 0; i < required.length; i++) {
      if (!Object.hasOwn(rec, required[i])) return undefined
    }
    for (const key in rec) {
      if (!Object.hasOwn(rec, key)) continue
      const checker = fields.get(key)
      if (!checker) return undefined
      const val = rec[key]
      if (val === undefined) return undefined
      if (val === null) {
        if (!checker.nullable) return undefined
        continue
      }
      if (!checker.check || !checker.check(val)) return undefined
    }
    return rec
  }
}

const fastValidators = new Map<string, FastValidator>()
for (const [op, { inputSchema }] of operations) {
  const validator = compileFastValidator(inputSchema as unknown as { _zod?: { def?: Record<string, unknown> }, shape: Record<string, unknown> })
  if (validator) fastValidators.set(op, validator)
}

const SERVICE_PROTOCOL = 1
const SERVICE_PROTOCOL_STR = String(SERVICE_PROTOCOL)
const sshSession = Boolean(process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY)
const ID_PATTERN = /^(?:w-[a-f0-9]{32}-)?[a-f0-9]{32}$/

const RAND_POOL_SIZE = 4096
let randPool = randomBytes(RAND_POOL_SIZE)
let randOffset = 0
function nextRequestId(): string {
  if (randOffset + 16 > randPool.length) {
    randPool = randomBytes(RAND_POOL_SIZE)
    randOffset = 0
  }
  const id = randPool.toString('hex', randOffset, randOffset + 16)
  randOffset += 16
  return id
}

type ServiceEndpoint = {
  port: number
  token: string
  releaseVersion?: string
  protocol?: number
  headerSuffix?: string
}
let cachedEndpoint: ServiceEndpoint | undefined
let startingService: Promise<void> | undefined
let recentInlineCliLog = false

function cacheEndpoint(ep: ServiceEndpoint): ServiceEndpoint {
  ep.headerSuffix = ` HTTP/1.1\r\nHost: 127.0.0.1:${ep.port}\r\nAuthorization: Bearer ${ep.token}\r\nContent-Type: application/json\r\n`
  cachedEndpoint = ep
  return ep
}

type CancelToken = {
  aborted: boolean
  reason?: unknown
  onAbort?: () => void
}

function toAbortSignal(cancel: CancelToken | AbortSignal): AbortSignal {
  if (cancel instanceof AbortSignal) return cancel
  const ac = new AbortController()
  if (cancel.aborted) {
    ac.abort(cancel.reason)
  } else {
    const prev = cancel.onAbort
    cancel.onAbort = () => {
      prev?.()
      ac.abort(cancel.reason)
    }
  }
  return ac.signal
}

function designHome(): string | undefined {
  return process.env.DESIGN_HOME || (process.env.HOME ? join(process.env.HOME, '.local/share/agentic-design') : undefined)
}

async function readEndpoint(): Promise<ServiceEndpoint | undefined> {
  const home = designHome()
  if (!home) return undefined
  try {
    const parsed = JSON.parse(await readFile(join(home, 'service.json'), 'utf8'))
    if (typeof parsed?.port === 'number' && typeof parsed?.token === 'string') return parsed
  } catch {}
  return undefined
}

function endpointCompatible(ep: ServiceEndpoint | undefined): ep is ServiceEndpoint {
  return !!ep && ep.releaseVersion === metadata.version && ep.protocol === SERVICE_PROTOCOL
}

function ensureService(signal?: AbortSignal): Promise<void> {
  startingService ??= new Promise<void>((resolve, reject) => {
    execFile(binary, ['call', 'service.status', '{}'], {
      env: process.env,
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    }, (error, _stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message))
      else resolve()
    })
  }).finally(() => { startingService = undefined })
  if (!signal) return startingService
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new Error('Aborted'))
    const onAbort = () => reject(signal.reason ?? new Error('Aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    startingService!.then(
      () => { signal.removeEventListener('abort', onAbort); resolve() },
      err => { signal.removeEventListener('abort', onAbort); reject(err) },
    )
  })
}

function findGitRoot(start: string): string | undefined {
  let dir = start
  while (true) {
    if (existsSync(join(dir, '.git'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

function scopeProject(operation: string, values: Record<string, unknown>) {
  if (operation !== 'task.list' || values.all === true) return
  if (typeof values.checkout === 'string') {
    values.checkout = realpathSync(values.checkout)
  } else {
    const root = findGitRoot(process.cwd())
    if (root) values.checkout = root
  }
}

type CliLog = { operation: string, outcome: 'ok' | 'error', durationMs: number }

function emitCliCommand(operation: string, outcome: 'ok' | 'error', durationMs: number, request?: RequestLog) {
  if (!sshSession && outcome === 'ok' && (operation === 'service.status' || operation === 'host.next' || operation === 'host.status')) return
  recentInlineCliLog = true
  record('cli.command', {
    source: 'cli',
    command: 'call',
    argCount: 2,
    ssh: sshSession,
    op: operation,
    stdin: true,
    outcome,
    durationMs,
    ...(request?.requestId ? { requestId: request.requestId } : {}),
  })
}

function deferCliCommand(operation: string, outcome: 'ok' | 'error', durationMs: number, request?: RequestLog) {
  if (!sshSession && outcome === 'ok' && (operation === 'service.status' || operation === 'host.next' || operation === 'host.status')) return
  recentInlineCliLog = true
  if (request && !request.done) {
    request.cliLog = { operation, outcome, durationMs }
    return
  }
  emitCliCommand(operation, outcome, durationMs, request)
}

const MAX_IDLE_SOCKETS = 16
const HEADER_END = Buffer.from('\r\n\r\n')
const CRLF = Buffer.from('\r\n')
const EMPTY_BUF = Buffer.alloc(0)

type LoopbackReply = {
  status: number
  release?: string
  protocol?: string
  bodyBuf: Buffer
}

type PendingHttp = {
  reused: boolean
  buf: Buffer | undefined
  headerEnd: number
  status: number
  release?: string
  protocol?: string
  contentLength: number
  chunked: boolean
  closeAfter: boolean
  settled: boolean
  timer: NodeJS.Timeout
  cleanupAbort?: () => void
  resolve: (reply: LoopbackReply) => void
  reject: (err: unknown) => void
}

type PoolSocket = {
  port: number
  sock: net.Socket
  active?: PendingHttp
}

const idleSockets: PoolSocket[] = []

function dropIdleSocket(ps: PoolSocket) {
  const idx = idleSockets.indexOf(ps)
  if (idx !== -1) idleSockets.splice(idx, 1)
}

function decodeChunkedBody(buf: Buffer, offset: number): { done: boolean, bodyBuf?: Buffer } {
  const parts: Buffer[] = []
  let pos = offset
  while (true) {
    const lineEnd = buf.indexOf(CRLF, pos)
    if (lineEnd === -1) return { done: false }
    const line = buf.toString('latin1', pos, lineEnd)
    const semi = line.indexOf(';')
    const size = parseInt((semi === -1 ? line : line.slice(0, semi)).trim(), 16)
    if (!Number.isFinite(size) || size < 0) throw new Error('Invalid chunk size in service response')
    pos = lineEnd + 2
    if (size === 0) {
      if (buf.length < pos + 2) return { done: false }
      return { done: true, bodyBuf: parts.length === 0 ? EMPTY_BUF : parts.length === 1 ? parts[0] : Buffer.concat(parts) }
    }
    if (buf.length < pos + size + 2) return { done: false }
    parts.push(buf.subarray(pos, pos + size))
    pos += size + 2
  }
}

function parseResponseHeaders(req: PendingHttp, raw: Buffer, end: number) {
  const head = raw.toString('latin1', 0, end)
  const firstEnd = head.indexOf('\r\n')
  const statusLine = firstEnd === -1 ? head : head.slice(0, firstEnd)
  const sp1 = statusLine.indexOf(' ')
  const sp2 = sp1 === -1 ? -1 : statusLine.indexOf(' ', sp1 + 1)
  const status = sp1 === -1 ? 0 : parseInt(statusLine.slice(sp1 + 1, sp2 === -1 ? undefined : sp2), 10)
  if (!Number.isInteger(status) || status <= 0) throw new Error('Invalid HTTP status line')
  req.status = status
  let pos = firstEnd === -1 ? head.length : firstEnd + 2
  while (pos < head.length) {
    let next = head.indexOf('\r\n', pos)
    if (next === -1) next = head.length
    const colon = head.indexOf(':', pos)
    if (colon !== -1 && colon < next) {
      const c0 = head.charCodeAt(pos) | 0x20
      const nameLen = colon - pos
      if (c0 === 99 && nameLen === 14 && head.slice(pos, colon).toLowerCase() === 'content-length') {
        req.contentLength = parseInt(head.slice(colon + 1, next).trim(), 10)
      } else if (c0 === 120 && nameLen === 16 && head.slice(pos, colon).toLowerCase() === 'x-design-release') {
        req.release = head.slice(colon + 1, next).trim()
      } else if (c0 === 120 && nameLen === 17 && head.slice(pos, colon).toLowerCase() === 'x-design-protocol') {
        req.protocol = head.slice(colon + 1, next).trim()
      } else if (c0 === 116 && nameLen === 17 && head.slice(pos, colon).toLowerCase() === 'transfer-encoding') {
        if (head.slice(colon + 1, next).toLowerCase().includes('chunked')) req.chunked = true
      } else if (c0 === 99 && nameLen === 10 && head.slice(pos, colon).toLowerCase() === 'connection') {
        if (head.slice(colon + 1, next).toLowerCase().includes('close')) req.closeAfter = true
      }
    }
    pos = next + 2
  }
}

function failPoolSocket(ps: PoolSocket, err: unknown, destroy = true) {
  const req = ps.active
  if (!req || req.settled) {
    dropIdleSocket(ps)
    if (destroy) ps.sock.destroy()
    return
  }
  req.settled = true
  ps.active = undefined
  clearTimeout(req.timer)
  req.cleanupAbort?.()
  if (destroy) ps.sock.destroy()
  if (req.reused && err instanceof Error) {
    (err as Error & { reusedSocket?: boolean }).reusedSocket = true
  }
  req.reject(err)
}

function succeedPoolSocket(ps: PoolSocket, bodyBuf: Buffer, reusable: boolean) {
  const req = ps.active
  if (!req || req.settled) return
  req.settled = true
  ps.active = undefined
  clearTimeout(req.timer)
  req.cleanupAbort?.()
  if (reusable && !req.closeAfter) releasePoolSocket(ps)
  else ps.sock.destroy()
  req.resolve({ status: req.status, release: req.release, protocol: req.protocol, bodyBuf })
}

function wrapPoolSocket(port: number, sock: net.Socket): PoolSocket {
  const ps: PoolSocket = { port, sock }
  sock.on('data', (chunk: Buffer) => {
    const req = ps.active
    if (!req || req.settled) {
      dropIdleSocket(ps)
      sock.destroy()
      return
    }
    try {
      const buf = req.buf === undefined ? chunk : Buffer.concat([req.buf, chunk])
      req.buf = buf
      if (req.headerEnd === -1) {
        req.headerEnd = buf.indexOf(HEADER_END)
        if (req.headerEnd === -1) return
        parseResponseHeaders(req, buf, req.headerEnd)
      }
      const bodyStart = req.headerEnd + 4
      if (req.contentLength >= 0) {
        const bodyEnd = bodyStart + req.contentLength
        if (buf.length >= bodyEnd) {
          succeedPoolSocket(ps, buf.subarray(bodyStart, bodyEnd), buf.length === bodyEnd)
        }
      } else if (req.chunked) {
        const decoded = decodeChunkedBody(buf, bodyStart)
        if (decoded.done) succeedPoolSocket(ps, decoded.bodyBuf!, true)
      }
    } catch (err) {
      failPoolSocket(ps, err)
    }
  })
  sock.on('end', () => {
    const req = ps.active
    if (!req || req.settled) {
      dropIdleSocket(ps)
      return
    }
    if (req.headerEnd !== -1 && req.contentLength === -1 && !req.chunked && req.buf !== undefined) {
      succeedPoolSocket(ps, req.buf.subarray(req.headerEnd + 4), false)
      return
    }
    failPoolSocket(ps, Object.assign(new Error('Service connection closed early'), { code: 'ECONNRESET' }))
  })
  sock.on('close', () => {
    dropIdleSocket(ps)
    if (ps.active && !ps.active.settled) {
      failPoolSocket(ps, Object.assign(new Error('Service connection closed'), { code: 'ECONNRESET' }), false)
    }
  })
  sock.on('error', (err: Error) => {
    failPoolSocket(ps, err)
  })
  return ps
}

function acquirePoolSocket(port: number): { ps: PoolSocket, reused: boolean } {
  while (idleSockets.length > 0) {
    const ps = idleSockets.pop()!
    if (ps.port === port && !ps.sock.destroyed && ps.sock.readable && ps.sock.writable) {
      ps.sock.ref()
      return { ps, reused: true }
    }
    ps.sock.destroy()
  }
  const sock = net.connect({ host: '127.0.0.1', port })
  sock.setNoDelay(true)
  return { ps: wrapPoolSocket(port, sock), reused: false }
}

function releasePoolSocket(ps: PoolSocket) {
  if (ps.sock.destroyed || !ps.sock.readable || !ps.sock.writable || idleSockets.length >= MAX_IDLE_SOCKETS) {
    ps.sock.destroy()
    return
  }
  ps.sock.unref()
  idleSockets.push(ps)
}

let warmupPromise: Promise<void> | undefined

async function warmupLoopback() {
  const ep = await readEndpoint()
  if (!endpointCompatible(ep)) return
  const cached = cacheEndpoint(ep)
  if (idleSockets.length > 0) return
  try {
    const cancel: CancelToken = { aborted: false }
    const reply = await postLoopback(cached, '/api/service.status', undefined, false, '{}', 200, cancel)
    if ((reply.release && reply.release !== metadata.version)
        || (reply.protocol && reply.protocol !== SERVICE_PROTOCOL_STR)) {
      cachedEndpoint = undefined
    }
  } catch {
    cachedEndpoint = undefined
  }
}

function isRetryableConnectError(err: unknown): boolean {
  const e = err as { code?: string, cause?: { code?: string } }
  const code = e?.cause?.code ?? e?.code
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET'
}

function postLoopback(
  ep: ServiceEndpoint,
  path: string,
  requestId: string | undefined,
  compactCatalogs: boolean,
  body: string,
  timeoutMs: number,
  cancel: CancelToken | AbortSignal,
): Promise<LoopbackReply> {
  return new Promise((resolve, reject) => {
    if (cancel.aborted) {
      reject(cancel.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      return
    }
    const { ps, reused } = acquirePoolSocket(ep.port)
    const onAbort = () => {
      const reason = cancel.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })
      failPoolSocket(ps, reason instanceof Error ? reason : new Error(String(reason)))
    }
    let cleanupAbort: (() => void) | undefined
    if (cancel instanceof AbortSignal) {
      cancel.addEventListener('abort', onAbort, { once: true })
      cleanupAbort = () => cancel.removeEventListener('abort', onAbort)
    } else {
      cancel.onAbort = onAbort
      cleanupAbort = () => { if (cancel.onAbort === onAbort) cancel.onAbort = undefined }
    }

    const timer = setTimeout(() => {
      failPoolSocket(ps, Object.assign(new Error('Request timed out'), { name: 'TimeoutError' }))
    }, timeoutMs)
    timer.unref()

    ps.active = {
      reused,
      buf: undefined,
      headerEnd: -1,
      status: 0,
      contentLength: -1,
      chunked: false,
      closeAfter: false,
      settled: false,
      timer,
      cleanupAbort,
      resolve,
      reject,
    }

    const bodyLen = Buffer.byteLength(body)
    const suffix = ep.headerSuffix ?? ` HTTP/1.1\r\nHost: 127.0.0.1:${ep.port}\r\nAuthorization: Bearer ${ep.token}\r\nContent-Type: application/json\r\n`
    let rawReq = `POST ${path}${suffix}`
    if (requestId) rawReq += `x-design-request-id: ${requestId}\r\n`
    if (compactCatalogs) rawReq += 'x-design-catalogs: compact\r\n'
    rawReq += `Content-Length: ${bodyLen}\r\nConnection: keep-alive\r\n\r\n${body}`
    ps.sock.write(rawReq)
  })
}

async function callDirectHttp(
  operation: string,
  values: Record<string, unknown>,
  cancel: CancelToken | AbortSignal,
  request?: RequestLog,
): Promise<Buffer | undefined> {
  const started = performance.now()
  let ep = cachedEndpoint
  if (!endpointCompatible(ep)) {
    ep = await readEndpoint()
    if (!ep) {
      await ensureService(toAbortSignal(cancel))
      ep = await readEndpoint()
    }
    if (!endpointCompatible(ep)) return undefined
    ep = cacheEndpoint(ep)
  }

  let payload = values
  if (operation === 'task.list' && values.all !== true) {
    payload = { ...values }
    scopeProject(operation, payload)
  }
  const body = JSON.stringify(payload)
  const timeoutMs = limits.tool * 1000
  const compactCatalogs = (operation === 'task.get' && payload.detail !== 'full')
    || (operation === 'task.list' && payload.summary === true)
  const path = '/api/' + operation

  const send = (target: ServiceEndpoint) =>
    postLoopback(target, path, request?.requestId, compactCatalogs, body, timeoutMs, cancel)

  let res: LoopbackReply
  try {
    res = await send(ep)
  } catch (err) {
    if (cancel.aborted) {
      finish('cancelled', undefined, request)
      throw err
    }
    if (isRetryableConnectError(err)) {
      const reused = Boolean((err as { reusedSocket?: boolean })?.reusedSocket)
      if (reused) {
        try {
          res = await send(ep)
        } catch (freshErr) {
          if (cancel.aborted) {
            finish('cancelled', undefined, request)
            throw freshErr
          }
          if (!isRetryableConnectError(freshErr)) {
            deferCliCommand(operation, 'error', performance.now() - started, request)
            throw freshErr
          }
          res = undefined as unknown as LoopbackReply
        }
      }
      if (!res!) {
        cachedEndpoint = undefined
        await ensureService(toAbortSignal(cancel))
        const next = await readEndpoint()
        if (!endpointCompatible(next)) return undefined
        const cached = cacheEndpoint(next)
        try {
          res = await send(cached)
        } catch (retryErr) {
          if (cancel.aborted) finish('cancelled', undefined, request)
          deferCliCommand(operation, 'error', performance.now() - started, request)
          throw retryErr
        }
      }
    } else {
      deferCliCommand(operation, 'error', performance.now() - started, request)
      throw err
    }
  }

  if ((res.release && res.release !== metadata.version)
      || (res.protocol && res.protocol !== SERVICE_PROTOCOL_STR)) {
    cachedEndpoint = undefined
    return undefined
  }

  if (res.status < 200 || res.status >= 300) {
    deferCliCommand(operation, 'error', performance.now() - started, request)
    let message = 'Operation failed'
    try {
      const parsed = JSON.parse(res.bodyBuf.toString('utf8'))
      if (typeof parsed?.error === 'string' && parsed.error) message = parsed.error
    } catch {}
    throw new Error(message)
  }
  deferCliCommand(operation, 'ok', performance.now() - started, request)
  return res.bodyBuf
}

// Observe the SDK boundary so that malformed tool arguments and unknown tools
// are visible too. Never retain client-supplied request ids, values or unknown keys.
function describe(request:JSONRPCRequest) {
  const {method, params} = request
  if (method !== 'tools/call') return {op:['initialize','ping','tools/list'].includes(method) ? method : 'unknown'}
  const generic = params?.name === 'design_call'
  const payload = params?.arguments as {operation?:string,input?:object}|undefined
  const op = generic ? payload?.operation : toolNames.get(params?.name as string)
  const input = generic ? payload?.input : payload
  const keys = op ? shapeKeys.get(op) : undefined
  if (!keys) return {op:'unknown', generic}
  const args: string[] = []
  if (input && typeof input === 'object') {
    for (let i = 0; i < keys.length; i++) {
      if (Object.hasOwn(input, keys[i])) args.push(keys[i])
    }
  }
  return {op, generic, args}
}

type RequestLog = {started:number, requestId:string, fields:Record<string,unknown>, executed?:boolean, done?:boolean, cliLog?:CliLog}
const active = new AsyncLocalStorage<RequestLog>()
function finish(outcome:string, reason?:string, request = active.getStore()) {
  if (!request || request.done) return
  request.done = true
  if (request.cliLog) {
    const cli = request.cliLog
    request.cliLog = undefined
    emitCliCommand(cli.operation, cli.outcome, cli.durationMs, request)
  }
  record('mcp.request', {source:'mcp', remote:!!profile, ...request.fields, requestId:request.requestId,
    durationMs:performance.now() - request.started, outcome, reason})
}

const preSerializedResults = new WeakMap<object, string>()
const MAX_STDIO_BUFFER_BYTES = 10 * 1024 * 1024
const KNOWN_NOTIFICATIONS = new Set(['notifications/initialized', 'notifications/cancelled', 'notifications/progress'])

function writeStdoutLine(line: string): Promise<void> | undefined {
  if (process.stdout.write(line)) return undefined
  return new Promise(resolve => { process.stdout.once('drain', resolve) })
}

function isFastJsonRpc(raw: unknown): raw is JSONRPCMessage {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const msg = raw as Record<string, unknown>
  if (msg.jsonrpc !== '2.0') return false
  if (typeof msg.method !== 'string') return false
  if ('id' in msg && typeof msg.id !== 'number' && typeof msg.id !== 'string') return false
  if ('params' in msg && msg.params !== undefined && (msg.params === null || typeof msg.params !== 'object' || Array.isArray(msg.params))) return false
  return true
}

function tryMatchFastToolCall(params: Record<string, unknown> | undefined): { op: string, generic: boolean, input: Record<string, unknown> } | undefined {
  if (!params || params.task !== undefined || params._meta !== undefined) return undefined
  const name = params.name
  if (typeof name !== 'string') return undefined
  if (name === 'design_call') {
    const rawArgs = params.arguments
    if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return undefined
    const argObj = rawArgs as Record<string, unknown>
    for (const k in argObj) {
      if (!Object.hasOwn(argObj, k)) continue
      if (k !== 'operation' && k !== 'input') return undefined
    }
    const op = argObj.operation
    if (typeof op !== 'string') return undefined
    const validator = fastValidators.get(op)
    if (!validator) return undefined
    const rawInput = argObj.input
    if (rawInput !== undefined && (rawInput === null || typeof rawInput !== 'object' || Array.isArray(rawInput))) return undefined
    const validated = validator(rawInput ?? {})
    if (!validated) return undefined
    return { op, generic: true, input: validated }
  }
  const op = toolNames.get(name)
  if (!op) return undefined
  const validator = fastValidators.get(op)
  if (!validator) return undefined
  const validated = validator(params.arguments)
  if (!validated) return undefined
  return { op, generic: false, input: validated }
}

class ObservedStdio extends StdioServerTransport {
  private fastStarted = false
  private readBuf: Buffer | undefined
  private inFlightFast = new Map<string | number, CancelToken>()
  private dispatchMessage?: (message: JSONRPCMessage) => void
  private onStdinData?: (chunk: Buffer) => void
  private onStdinError?: (error: Error) => void

  override async start() {
    if (this.fastStarted) throw new Error('StdioServerTransport already started!')
    this.fastStarted = true
    const dispatch = this.onmessage!
    this.dispatchMessage = dispatch

    const handleMessage = (message: JSONRPCMessage) => {
      if (!('method' in message)) return dispatch(message)
      if (!('id' in message)) {
        const method = message.method
        if (method === 'notifications/cancelled') {
          const reqId = (message.params as { requestId?: string | number, reason?: unknown } | undefined)?.requestId
          if (reqId !== undefined) {
            const token = this.inFlightFast.get(reqId)
            if (token && !token.aborted) {
              token.aborted = true
              token.reason = (message.params as { reason?: unknown } | undefined)?.reason
              this.inFlightFast.delete(reqId)
              token.onAbort?.()
            }
          }
        }
        record('mcp.notification', { source: 'mcp', remote: !!profile, op: KNOWN_NOTIFICATIONS.has(method) ? method : 'unknown' })
        return dispatch(message)
      }
      if (message.method === 'tools/call') {
        const matched = tryMatchFastToolCall(message.params as Record<string, unknown> | undefined)
        if (matched) {
          const keys = shapeKeys.get(matched.op)!
          const args: string[] = []
          for (let i = 0; i < keys.length; i++) {
            if (Object.hasOwn(matched.input, keys[i])) args.push(keys[i])
          }
          const req: RequestLog = {
            started: performance.now(),
            requestId: nextRequestId(),
            fields: { op: matched.op, generic: matched.generic, args },
          }
          const cancel: CancelToken = { aborted: false }
          this.inFlightFast.set(message.id, cancel)
          void this.runFastTool(message.id, matched.op, matched.input, cancel, req)
          return
        }
      }
      active.run({ started: performance.now(), requestId: nextRequestId(), fields: describe(message) },
        () => dispatch(message))
    }

    this.onStdinData = (chunk: Buffer) => {
      try {
        const nextLen = (this.readBuf?.length ?? 0) + chunk.length
        if (nextLen > MAX_STDIO_BUFFER_BYTES) {
          this.readBuf = undefined
          throw new Error(`ReadBuffer exceeded maximum size of ${MAX_STDIO_BUFFER_BYTES} bytes`)
        }
        this.readBuf = this.readBuf ? Buffer.concat([this.readBuf, chunk]) : chunk
        while (this.readBuf) {
          const cur: Buffer = this.readBuf
          const nl = cur.indexOf(10)
          if (nl === -1) break
          const end = nl > 0 && cur[nl - 1] === 13 ? nl - 1 : nl
          const line = cur.toString('utf8', 0, end)
          this.readBuf = nl + 1 < cur.length ? cur.subarray(nl + 1) : undefined
          try {
            const parsed = JSON.parse(line)
            const msg = isFastJsonRpc(parsed) ? parsed : deserializeMessage(line)
            handleMessage(msg)
          } catch (error) {
            this.onerror?.(error as Error)
          }
        }
      } catch (error) {
        this.onerror?.(error as Error)
        void this.close().catch(() => {})
      }
    }
    this.onStdinError = (error: Error) => { this.onerror?.(error) }
    process.stdin.on('data', this.onStdinData)
    process.stdin.on('error', this.onStdinError)
  }

  private async runFastTool(
    id: string | number,
    op: string,
    input: Record<string, unknown>,
    cancel: CancelToken,
    req: RequestLog,
  ) {
    try {
      const result = await call(op, input, cancel, req)
      if (cancel.aborted) return
      const pre = preSerializedResults.get(result)
      const line = pre !== undefined
        ? `{"result":${pre},"jsonrpc":"2.0","id":${JSON.stringify(id)}}\n`
        : JSON.stringify({ result, jsonrpc: '2.0', id }) + '\n'
      const p = writeStdoutLine(line)
      if (p) await p
      if (result.isError) finish('error', req.executed ? 'operation' : 'validation', req)
      else finish('ok', undefined, req)
    } catch (error) {
      if (cancel.aborted) return
      const msg = error instanceof Error ? error.message : String(error)
      const errResult: CallToolResult = { content: [{ type: 'text', text: msg }], isError: true }
      const p = writeStdoutLine(JSON.stringify({ result: errResult, jsonrpc: '2.0', id }) + '\n')
      if (p) await p
      finish('error', req.executed ? 'operation' : 'validation', req)
    } finally {
      if (this.inFlightFast.get(id) === cancel) this.inFlightFast.delete(id)
    }
  }

  override async close() {
    if (this.onStdinData) process.stdin.off('data', this.onStdinData)
    if (this.onStdinError) process.stdin.off('error', this.onStdinError)
    if (process.stdin.listenerCount('data') === 0) process.stdin.pause()
    this.readBuf = undefined
    for (const token of this.inFlightFast.values()) {
      if (!token.aborted) {
        token.aborted = true
        token.onAbort?.()
      }
    }
    this.inFlightFast.clear()
    this.onclose?.()
  }

  override async send(message:JSONRPCMessage) {
    const req = active.getStore()
    const isInit = req?.fields.op === 'initialize'
    if (isInit) {
      if (warmupPromise) await warmupPromise
      if ('error' in message) finish('error', 'protocol', req)
      else if ('result' in message) finish(message.result.isError ? 'error' : 'ok', message.result.isError ? 'validation' : undefined, req)
    }
    if ('result' in message && 'id' in message && typeof message.result === 'object' && message.result !== null) {
      const pre = preSerializedResults.get(message.result)
      if (pre !== undefined) {
        const p = writeStdoutLine(`{"result":${pre},"jsonrpc":"2.0","id":${JSON.stringify(message.id)}}\n`)
        if (p) await p
      } else {
        await super.send(message)
      }
    } else {
      await super.send(message)
    }
    if (!isInit) {
      if ('error' in message) finish('error', 'protocol', req)
      if ('result' in message) {
        if (message.result.isError) finish('error', req?.executed ? 'operation' : 'validation', req)
        else finish('ok', undefined, req)
      }
    }
  }
}

// Only send the state needed for the next action. The service and full CLI
// responses retain the entire record, including superseded evidence.
const TASK_KEYS = 'id name feature checkout worker host mode connected autoDelivery nextAction offerCount transferred policy delegation decision reserved permissions standalone story view viewSettings simulated explorer framework lockedId pendingLock partLocks gaps coverage refresh previewBuild previewBuildError implementationVersion preparedPatch'.split(' ')
const IMPL_KEYS = 'requestId revisionId candidateId status scope scopeReason repairNote attempts maxAttempts deadlineMs pausedAtMs spentCents patchId planId runId checkIds checks review gaps'.split(' ')
const SCOPE_KEYS = ['kind', 'filters']
const REV_KEYS = 'id role label title intent status error superseded simulated refreshed buildComplete reviewInput nextAction screenVerdictRequired'.split(' ')
const OBS_KEYS = ['id', 'view', 'kind']
const CASE_KEYS = 'id title status required revisionId observationId view width height theme error'.split(' ')
const AUTO_KEYS = 'active source check checkReason stopReason mandatory remaining limits spend'.split(' ')
const MAT_KEYS = ['id', 'title', 'source']
const RECEIPT_KEYS = ['id', 'lockedId', 'pendingLock', 'partLocks']
const COMPARISON_KEYS = ['view', 'viewSettings']
const STATE_REVIEW_KEYS = ['status', 'revisionId', 'observationId']
const RECEIPT_CASE_KEYS = ['id', 'status', 'required']

function selectKeys(row:any, keys:readonly string[]) {
  const out: Record<string, any> = {}
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]
    const v = row[k]
    if (v != null) out[k] = v
  }
  return out
}

function summary(operation:string, result:any, input:Record<string,unknown>) {
  if (input.detail === 'full') return result
  if (operation === 'task.get') {
    const task = selectKeys(result, TASK_KEYS)
    if (result.implementation) task.implementation = selectKeys(result.implementation, IMPL_KEYS)
    if (result.inputScope) task.inputScope = selectKeys(result.inputScope, SCOPE_KEYS)
    const events = result.events
    const last = events.findLast((event:any) => event.status === 'acted')
    task.events = events.filter((event:any) => event.status !== 'acted' || event === last)
    task.revisions = result.revisions.filter((r:any) => !r.superseded || r.id === result.lockedId)
      .map((r:any) => {
        const revision = selectKeys(r, REV_KEYS)
        // Keep the latest render IDs for evidence.read without the replay log.
        const renders = r.observations?.filter((o:any) => o.kind === 'render' && !o.caseId && (!r.attempt || r.attempt === o.attempt))
        if (renders?.length) revision.observations = renders.slice(-2).map((o:any) => selectKeys(o, OBS_KEYS))
        return revision
      })
    task.cases = result.cases?.map((row:any) => selectKeys(row, CASE_KEYS))
    task.automation = result.automation && selectKeys(result.automation, AUTO_KEYS)
    task.materials = result.materials?.map((row:any) => selectKeys(row, MAT_KEYS))
    task.detail = 'summary'
    return task
  }
  if (['comparison.set','direction.lock','direction.unlock','state.inventory','state.review'].includes(operation)) {
    const receipt = selectKeys(result, RECEIPT_KEYS)
    if (operation === 'comparison.set') return {...receipt,...selectKeys(result, COMPARISON_KEYS)}
    receipt.gaps = result.gaps
    if (operation === 'state.review') {
      const board = result.implementation?.candidateId === input.revisionId ? result.implementation : result
      receipt.gaps = board.gaps
      const row = board.cases.find((c:any) => c.id === input.caseId)
      return {...receipt,caseId:input.caseId,...selectKeys(row, STATE_REVIEW_KEYS)}
    }
    receipt.cases = result.cases?.map((c:any)=>selectKeys(c, RECEIPT_CASE_KEYS))
    return receipt
  }
  return result
}

type TaskGetMemo = { rawBuf?: Buffer, raw?: string, full: boolean, result: CallToolResult, serialized: string }
const taskGetMemo: TaskGetMemo[] = []
const TASK_GET_MEMO_MAX = 4
const TASK_GET_MEMO_MAX_BYTES = 512 * 1024

// Keep the MCP channel exclusively for JSON-RPC. In particular, large requests
// go on the CLI's stdin and never into shell commands or process arguments.
async function call(
  operation: string,
  input: Record<string, unknown>,
  cancel: CancelToken | AbortSignal,
  request = active.getStore(),
): Promise<CallToolResult> {
  if (request) {
    request.executed = true
    const taskId = input.taskId
    if (typeof taskId === 'string' && ID_PATTERN.test(taskId)) request.fields.taskId = taskId
    const eventId = input.eventId
    if (typeof eventId === 'string' && ID_PATTERN.test(eventId)) request.fields.eventId = eventId
    const revisionId = input.revisionId
    if (typeof revisionId === 'string' && ID_PATTERN.test(revisionId)) request.fields.revisionId = revisionId
  }
  const values: Record<string, unknown> = operation === 'task.list'
    ? { ...input, summary: input.summary ?? input.detail !== 'full' }
    : input
  let outputBuf: Buffer | undefined
  let output: string | undefined
  if (!profile && operation !== 'logs.query' && operation !== 'task.link') {
    outputBuf = await callDirectHttp(operation, values, cancel, request)
  }
  if (outputBuf === undefined) {
    if (operation === 'logs.query' && recentInlineCliLog) {
      recentInlineCliLog = false
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const signal = toAbortSignal(cancel)
    const args = [...(profile ? ['client', profile] : []), 'call', operation === 'task.link' ? 'workspace.url' : operation, '-']
    output = await new Promise<string>((resolve, reject) => {
      const child = execFile(binary, args, {
        env:{...process.env, DESIGN_REQUEST_ID:request?.requestId},
        signal, timeout:limits.tool * 1000, maxBuffer:(profile ? 64 : 16) * 1024 * 1024,
      }, (error, stdout, stderr) => {
        if (signal.aborted) finish('cancelled', undefined, request)
        if (error) reject(new Error(stderr.trim() || error.message))
        else resolve(stdout)
      })
      child.stdin!.on('error', reject).end(JSON.stringify(values))
    })
  }
  if (!profile && operation === 'task.get') {
    const full = values.detail === 'full'
    if (outputBuf !== undefined) {
      for (let i = 0; i < taskGetMemo.length; i++) {
        const entry = taskGetMemo[i]
        if (entry.full === full && entry.rawBuf !== undefined && entry.rawBuf.length === outputBuf.length && entry.rawBuf.equals(outputBuf)) {
          return entry.result
        }
      }
    } else if (output !== undefined) {
      for (let i = 0; i < taskGetMemo.length; i++) {
        const entry = taskGetMemo[i]
        if (entry.full === full && entry.raw === output) {
          return entry.result
        }
      }
    }
  }
  const textOutput = output ?? outputBuf!.toString('utf8')
  // A response from a remote server must never select a path on this device.
  const isSummaryTaskGet = !profile && operation === 'task.get' && values.detail !== 'full'
  const needsReviver = Boolean(profile) || (!isSummaryTaskGet && textOutput.includes('"marker"'))
  let result = needsReviver
    ? JSON.parse(textOutput, (key, value) =>
        key === 'marker' || profile && ['imagePath','screenImagePath'].includes(key) ? undefined : value)
    : JSON.parse(textOutput)
  if (operation === 'task.link') {
    const url = new URL(result.url)
    if (url.hash || result.link?.status === 'local') {
      result = {link:{status:'local',message:[result.link?.message, 'Open a private reviewer link on the host with design url ' + values.taskId + ' --local'].filter(Boolean).join(' ')}}
    }
  }
  result = summary(operation, result, values)
  if (!profile && operation === 'task.get') {
    const text = JSON.stringify(result)
    const callResult: CallToolResult = { content: [{ type: 'text', text }], structuredContent: result }
    const serialized = `{"content":[{"type":"text","text":${JSON.stringify(text)}}],"structuredContent":${text}}`
    preSerializedResults.set(callResult, serialized)
    const rawLen = outputBuf ? outputBuf.length : textOutput.length
    if (rawLen <= TASK_GET_MEMO_MAX_BYTES) {
      if (taskGetMemo.length >= TASK_GET_MEMO_MAX) taskGetMemo.shift()
      taskGetMemo.push({
        rawBuf: outputBuf ? Buffer.from(outputBuf) : undefined,
        raw: output,
        full: values.detail === 'full',
        result: callResult,
        serialized,
      })
    }
    return callResult
  }
  const content: CallToolResult['content'] = []
  async function readImageData(row:any, screen = false): Promise<string | undefined> {
    const field = operation === 'reference.read' ? 'image' : screen ? 'screenPng' : 'png'
    const path = screen ? row.screenImagePath : row.imagePath
    const data = !profile && path ? await readFile(path,'base64') : row[field]
    delete row[field]
    return typeof data === 'string' && data ? data : undefined
  }
  async function image(row:any, screen = false) {
    const data = await readImageData(row, screen)
    if (!data) return
    if (screen) content.push({type:'text', text:'Screen view'})
    content.push({type:'image', mimeType:'image/png', data})
  }
  if (operation === 'comparison.read') {
    const datas = await Promise.all(result.tiles.map((tile:any) => readImageData(tile)))
    for (let i = 0; i < result.tiles.length; i++) {
      const tile = result.tiles[i]
      content.push({type:'text', text:[tile.label, tile.title, tile.intent, tile.kind ?
        tile.kind === 'unavailable' ? 'Image unavailable' : tile.reviewed ? 'Reviewed capture' : 'Capture · awaiting review' :
        tile.status].filter(Boolean).join(' · ')})
      if (datas[i]) content.push({type:'image', mimeType:'image/png', data:datas[i]!})
    }
  }
  if (operation === 'state.captureBatch') {
    const rows = result.results.filter((row:any) => row.imagePath || row.png)
    const datas = await Promise.all(rows.map((row:any) => readImageData(row)))
    for (let i = 0; i < rows.length; i++) {
      content.push({type:'text', text:'Case ' + rows[i].caseId})
      if (datas[i]) content.push({type:'image', mimeType:'image/png', data:datas[i]!})
    }
  }
  if (operation === 'preview.build' && result.imagePath && result.imagePath === result.screenImagePath) {
    result.screenSameImageAs = result.observationId
    await image(result)
  } else if (['reference.read','evidence.read','preview.build','preview.capture','state.capture'].includes(operation)) {
    await image(result)
    await image(result, true)
  }
  const structuredContent = Array.isArray(result) ? {[operation === 'task.list' ? 'tasks':'items']:result} : result
  content.unshift({type:'text', text:JSON.stringify(result)})
  return {content, structuredContent}
}

for (const [operation, {description, inputSchema, readOnly}] of operations) {
  server.registerTool('design_' + operation.replaceAll('.', '_'), {
    description, inputSchema, annotations:{readOnlyHint:readOnly},
  }, (input, {signal}) => call(operation, input as Record<string, unknown>, signal))
}

if (!profile) registerLock(server, binary)

server.registerTool('design_call', {
  description:'Call a supported design operation with its CLI JSON input. Use existing authorized tasks only.',
  inputSchema:z.strictObject({
    operation:z.enum([...operations.keys()]), input:z.record(z.string(), z.unknown()).optional(),
  }),
}, ({operation,input}, {signal}) => call(operation, operations.get(operation)!.inputSchema.parse(input ?? {}) as Record<string, unknown>, signal))

server.server.onerror = error => record('mcp.transport', {source:'mcp', outcome:'error', reason:failure(error)})
if (!profile) warmupPromise = warmupLoopback().catch(() => {})
await server.connect(new ObservedStdio())
