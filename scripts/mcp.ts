import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import net from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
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
const SERVICE_PROTOCOL = 1
const SERVICE_PROTOCOL_STR = String(SERVICE_PROTOCOL)
const sshSession = Boolean(process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY)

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

type ServiceEndpoint = { port: number, token: string, releaseVersion?: string, protocol?: number }
let cachedEndpoint: ServiceEndpoint | undefined
let startingService: Promise<void> | undefined
let recentInlineCliLog = false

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

type IdleSocket = {
  port: number
  sock: net.Socket
  onIdleError: () => void
  onIdleClose: () => void
}
const idleSockets: IdleSocket[] = []

function dropIdleSocket(entry: IdleSocket) {
  const idx = idleSockets.indexOf(entry)
  if (idx !== -1) idleSockets.splice(idx, 1)
  entry.sock.off('error', entry.onIdleError)
  entry.sock.off('close', entry.onIdleClose)
}

function acquireSocket(port: number): { sock: net.Socket, reused: boolean } {
  while (idleSockets.length > 0) {
    const entry = idleSockets.pop()!
    entry.sock.off('error', entry.onIdleError)
    entry.sock.off('close', entry.onIdleClose)
    if (entry.port === port && !entry.sock.destroyed && entry.sock.readable && entry.sock.writable) {
      entry.sock.ref()
      return { sock: entry.sock, reused: true }
    }
    entry.sock.destroy()
  }
  const sock = net.connect({ host: '127.0.0.1', port })
  sock.setNoDelay(true)
  return { sock, reused: false }
}

function releaseSocket(port: number, sock: net.Socket) {
  if (sock.destroyed || !sock.readable || !sock.writable || idleSockets.length >= MAX_IDLE_SOCKETS) {
    sock.destroy()
    return
  }
  const entry: IdleSocket = {
    port,
    sock,
    onIdleError: () => { dropIdleSocket(entry); sock.destroy() },
    onIdleClose: () => { dropIdleSocket(entry) },
  }
  sock.on('error', entry.onIdleError)
  sock.on('close', entry.onIdleClose)
  sock.unref()
  idleSockets.push(entry)
}

let warmupPromise: Promise<void> | undefined

async function warmupLoopback() {
  const ep = await readEndpoint()
  if (!endpointCompatible(ep)) return
  cachedEndpoint = ep
  if (idleSockets.length > 0) return
  await new Promise<void>(resolve => {
    const sock = net.connect({ host: '127.0.0.1', port: ep.port })
    sock.setNoDelay(true)
    sock.unref()
    let done = false
    const finishWarm = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const onError = () => { sock.destroy(); finishWarm() }
    const timer = setTimeout(() => { sock.destroy(); finishWarm() }, 200)
    timer.unref()
    sock.once('error', onError)
    sock.once('connect', () => {
      sock.off('error', onError)
      if (cachedEndpoint?.port === ep.port) releaseSocket(ep.port, sock)
      else sock.destroy()
      finishWarm()
    })
  })
}

function isRetryableConnectError(err: unknown): boolean {
  const e = err as { code?: string, cause?: { code?: string } }
  const code = e?.cause?.code ?? e?.code
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET'
}

type LoopbackReply = {
  status: number
  release?: string
  protocol?: string
  text: string
}

function decodeChunkedBody(buf: Buffer, offset: number): { done: boolean, text?: string } {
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
      return { done: true, text: parts.length === 1 ? parts[0].toString('utf8') : Buffer.concat(parts).toString('utf8') }
    }
    if (buf.length < pos + size + 2) return { done: false }
    parts.push(buf.subarray(pos, pos + size))
    pos += size + 2
  }
}

function postLoopback(
  port: number,
  path: string,
  token: string,
  requestId: string | undefined,
  compactCatalogs: boolean,
  body: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<LoopbackReply> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      return
    }
    const { sock, reused } = acquireSocket(port)
    let settled = false
    let buf: Buffer | undefined
    let headerEnd = -1
    let status = 0
    let release: string | undefined
    let protocol: string | undefined
    let contentLength = -1
    let chunked = false
    let closeAfter = false

    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      sock.off('data', onData)
      sock.off('error', onError)
      sock.off('end', onEnd)
      sock.off('close', onClose)
    }

    const fail = (err: unknown, destroy = true) => {
      if (settled) return
      settled = true
      cleanup()
      if (destroy) sock.destroy()
      if (reused && err instanceof Error) {
        (err as Error & { reusedSocket?: boolean }).reusedSocket = true
      }
      reject(err)
    }

    const succeed = (text: string, reusable: boolean) => {
      if (settled) return
      settled = true
      cleanup()
      if (reusable && !closeAfter) releaseSocket(port, sock)
      else sock.destroy()
      resolve({ status, release, protocol, text })
    }

    const parseHeaders = (raw: Buffer, end: number) => {
      const head = raw.toString('latin1', 0, end)
      const firstEnd = head.indexOf('\r\n')
      const statusLine = firstEnd === -1 ? head : head.slice(0, firstEnd)
      const sp1 = statusLine.indexOf(' ')
      const sp2 = sp1 === -1 ? -1 : statusLine.indexOf(' ', sp1 + 1)
      status = sp1 === -1 ? 0 : parseInt(statusLine.slice(sp1 + 1, sp2 === -1 ? undefined : sp2), 10)
      if (!Number.isInteger(status) || status <= 0) throw new Error('Invalid HTTP status line')
      let pos = firstEnd === -1 ? head.length : firstEnd + 2
      while (pos < head.length) {
        let next = head.indexOf('\r\n', pos)
        if (next === -1) next = head.length
        const colon = head.indexOf(':', pos)
        if (colon !== -1 && colon < next) {
          const name = head.slice(pos, colon).toLowerCase()
          const val = head.slice(colon + 1, next).trim()
          if (name === 'content-length') contentLength = parseInt(val, 10)
          else if (name === 'x-design-release') release = val
          else if (name === 'x-design-protocol') protocol = val
          else if (name === 'transfer-encoding' && val.toLowerCase().includes('chunked')) chunked = true
          else if (name === 'connection' && val.toLowerCase().includes('close')) closeAfter = true
        }
        pos = next + 2
      }
    }

    const onData = (chunk: Buffer) => {
      try {
        buf = buf === undefined ? chunk : Buffer.concat([buf, chunk])
        if (headerEnd === -1) {
          headerEnd = buf.indexOf(HEADER_END)
          if (headerEnd === -1) return
          parseHeaders(buf, headerEnd)
        }
        const bodyStart = headerEnd + 4
        if (contentLength >= 0) {
          const bodyEnd = bodyStart + contentLength
          if (buf.length >= bodyEnd) {
            succeed(buf.toString('utf8', bodyStart, bodyEnd), buf.length === bodyEnd)
          }
        } else if (chunked) {
          const decoded = decodeChunkedBody(buf, bodyStart)
          if (decoded.done) succeed(decoded.text!, true)
        }
      } catch (err) {
        fail(err)
      }
    }

    const onEnd = () => {
      if (settled) return
      if (headerEnd !== -1 && contentLength === -1 && !chunked && buf !== undefined) {
        succeed(buf.toString('utf8', headerEnd + 4), false)
        return
      }
      const err = Object.assign(new Error('Service connection closed early'), { code: 'ECONNRESET' })
      fail(err)
    }

    const onClose = () => {
      if (settled) return
      const err = Object.assign(new Error('Service connection closed'), { code: 'ECONNRESET' })
      fail(err)
    }

    const onError = (err: Error) => fail(err)

    const onAbort = () => {
      const reason = signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })
      fail(reason instanceof Error ? reason : new Error(String(reason)))
    }

    const timer = setTimeout(() => {
      fail(Object.assign(new Error('Request timed out'), { name: 'TimeoutError' }))
    }, timeoutMs)

    signal.addEventListener('abort', onAbort, { once: true })
    sock.on('data', onData)
    sock.on('error', onError)
    sock.on('end', onEnd)
    sock.on('close', onClose)

    const bodyLen = Buffer.byteLength(body)
    let rawReq = `POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\n`
    if (requestId) rawReq += `x-design-request-id: ${requestId}\r\n`
    if (compactCatalogs) rawReq += 'x-design-catalogs: compact\r\n'
    rawReq += `Content-Length: ${bodyLen}\r\nConnection: keep-alive\r\n\r\n${body}`
    sock.write(rawReq)
  })
}

async function callDirectHttp(
  operation: string,
  values: Record<string, unknown>,
  signal: AbortSignal,
  request?: RequestLog,
): Promise<string | undefined> {
  const started = performance.now()
  let ep = cachedEndpoint
  if (!endpointCompatible(ep)) {
    ep = await readEndpoint()
    if (!ep) {
      await ensureService(signal)
      ep = await readEndpoint()
    }
    if (!endpointCompatible(ep)) return undefined
    cachedEndpoint = ep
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
    postLoopback(target.port, path, target.token, request?.requestId, compactCatalogs, body, timeoutMs, signal)

  let res: LoopbackReply
  try {
    res = await send(ep)
  } catch (err) {
    if (signal.aborted) {
      finish('cancelled', undefined, request)
      throw err
    }
    if (isRetryableConnectError(err)) {
      const reused = Boolean((err as { reusedSocket?: boolean })?.reusedSocket)
      if (reused) {
        try {
          res = await send(ep)
        } catch (freshErr) {
          if (signal.aborted) {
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
        await ensureService(signal)
        const next = await readEndpoint()
        if (!endpointCompatible(next)) return undefined
        cachedEndpoint = next
        try {
          res = await send(next)
        } catch (retryErr) {
          if (signal.aborted) finish('cancelled', undefined, request)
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

  const text = res.text
  if (res.status < 200 || res.status >= 300) {
    deferCliCommand(operation, 'error', performance.now() - started, request)
    let message = 'Operation failed'
    try {
      const parsed = JSON.parse(text)
      if (typeof parsed?.error === 'string' && parsed.error) message = parsed.error
    } catch {}
    throw new Error(message)
  }
  deferCliCommand(operation, 'ok', performance.now() - started, request)
  return text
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

function writeStdoutLine(line: string): Promise<void> {
  return new Promise(resolve => {
    if (process.stdout.write(line)) resolve()
    else process.stdout.once('drain', resolve)
  })
}

class ObservedStdio extends StdioServerTransport {
  override async start() {
    const dispatch = this.onmessage!
    this.onmessage = message => {
      if (!('method' in message)) return dispatch(message)
      if (!('id' in message)) {
        const known = ['notifications/initialized','notifications/cancelled','notifications/progress']
        record('mcp.notification', {source:'mcp', remote:!!profile, op:known.includes(message.method) ? message.method : 'unknown'})
        return dispatch(message)
      }
      active.run({started:performance.now(), requestId:nextRequestId(), fields:describe(message)},
        () => dispatch(message))
    }
    return super.start()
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
        await writeStdoutLine(`{"result":${pre},"jsonrpc":"2.0","id":${JSON.stringify(message.id)}}\n`)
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

type TaskGetMemo = { raw: string, full: boolean, result: CallToolResult, serialized: string }
const taskGetMemo: TaskGetMemo[] = []
const TASK_GET_MEMO_MAX = 4
const TASK_GET_MEMO_MAX_BYTES = 512 * 1024

// Keep the MCP channel exclusively for JSON-RPC. In particular, large requests
// go on the CLI's stdin and never into shell commands or process arguments.
async function call(operation: string, input: object, signal: AbortSignal): Promise<CallToolResult> {
  const request = active.getStore()
  if (request) {
    request.executed = true
    for (const [key, id] of Object.entries(input)) {
      if ((key === 'taskId' || key === 'eventId' || key === 'revisionId') && typeof id === 'string' &&
          /^(?:w-[a-f0-9]{32}-)?[a-f0-9]{32}$/.test(id)) request.fields[key] = id
    }
  }
  const values: Record<string, unknown> = operation === 'task.list'
    ? { ...input, summary: (input as Record<string, unknown>).summary ?? (input as Record<string, unknown>).detail !== 'full' }
    : (input as Record<string, unknown>)
  let output: string | undefined
  if (!profile && operation !== 'logs.query' && operation !== 'task.link') {
    output = await callDirectHttp(operation, values, signal, request)
  }
  if (output === undefined) {
    if (operation === 'logs.query' && recentInlineCliLog) {
      recentInlineCliLog = false
      await new Promise(resolve => setTimeout(resolve, 25))
    }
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
    for (let i = 0; i < taskGetMemo.length; i++) {
      const entry = taskGetMemo[i]
      if (entry.full === full && entry.raw === output) {
        return entry.result
      }
    }
  }
  // A response from a remote server must never select a path on this device.
  const needsReviver = Boolean(profile) || output.includes('"marker"')
  let result = needsReviver
    ? JSON.parse(output, (key, value) =>
        key === 'marker' || profile && ['imagePath','screenImagePath'].includes(key) ? undefined : value)
    : JSON.parse(output)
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
    if (output.length <= TASK_GET_MEMO_MAX_BYTES) {
      const serialized = JSON.stringify(callResult)
      preSerializedResults.set(callResult, serialized)
      if (taskGetMemo.length >= TASK_GET_MEMO_MAX) taskGetMemo.shift()
      taskGetMemo.push({ raw: output, full: values.detail === 'full', result: callResult, serialized })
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
  }, (input, {signal}) => call(operation, input, signal))
}

if (!profile) registerLock(server, binary)

server.registerTool('design_call', {
  description:'Call a supported design operation with its CLI JSON input. Use existing authorized tasks only.',
  inputSchema:z.strictObject({
    operation:z.enum([...operations.keys()]), input:z.record(z.string(), z.unknown()).optional(),
  }),
}, ({operation,input}, {signal}) => call(operation, operations.get(operation)!.inputSchema.parse(input ?? {}), signal))

server.server.onerror = error => record('mcp.transport', {source:'mcp', outcome:'error', reason:failure(error)})
if (!profile) warmupPromise = warmupLoopback().catch(() => {})
await server.connect(new ObservedStdio())
