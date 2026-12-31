import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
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
const SERVICE_PROTOCOL = 1
const sshSession = Boolean(process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY)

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

function recordCliCommand(operation: string, outcome: 'ok' | 'error', durationMs: number, request?: RequestLog) {
  if (!sshSession && outcome === 'ok' && ['service.status', 'host.next', 'host.status'].includes(operation)) return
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

const loopbackAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 16,
})

function isRetryableConnectError(err: unknown): boolean {
  const e = err as { code?: string, cause?: { code?: string } }
  const code = e?.cause?.code ?? e?.code
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET'
}

type LoopbackReply = {
  status: number
  headers: http.IncomingHttpHeaders
  text: string
}

function postLoopback(
  port: number,
  path: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<LoopbackReply> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }))
      return
    }
    const bodyBuf = Buffer.from(body)
    let settled = false
    const done = (err?: unknown, reply?: LoopbackReply) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve(reply!)
    }
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method: 'POST',
      agent: loopbackAgent,
      headers: {
        ...headers,
        'Content-Length': String(bodyBuf.length),
      },
    }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        done(undefined, {
          status: res.statusCode ?? 0,
          headers: res.headers,
          text: chunks.length === 1 ? chunks[0].toString('utf8') : Buffer.concat(chunks).toString('utf8'),
        })
      })
      res.on('error', err => done(err))
    })
    req.setNoDelay(true)
    const onAbort = () => {
      const reason = signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })
      req.destroy(reason instanceof Error ? reason : new Error(String(reason)))
      done(reason)
    }
    const timer = setTimeout(() => {
      const err = Object.assign(new Error('Request timed out'), { name: 'TimeoutError' })
      req.destroy(err)
      done(err)
    }, timeoutMs)
    signal.addEventListener('abort', onAbort, { once: true })
    req.on('error', err => {
      const tagged = err as Error & { reusedSocket?: boolean }
      if (req.reusedSocket) tagged.reusedSocket = true
      done(tagged)
    })
    req.end(bodyBuf)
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

  const payload: Record<string, unknown> = { ...values }
  scopeProject(operation, payload)
  const body = JSON.stringify(payload)
  const timeoutMs = limits.tool * 1000
  const compactCatalogs = (operation === 'task.get' && payload.detail !== 'full')
    || (operation === 'task.list' && payload.summary === true)

  const send = (target: ServiceEndpoint) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${target.token}`,
      'Content-Type': 'application/json',
      ...(request?.requestId ? { 'x-design-request-id': request.requestId } : {}),
      ...(compactCatalogs ? { 'x-design-catalogs': 'compact' } : {}),
    }
    return postLoopback(target.port, `/api/${operation}`, headers, body, timeoutMs, signal)
  }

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
            recordCliCommand(operation, 'error', performance.now() - started, request)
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
          recordCliCommand(operation, 'error', performance.now() - started, request)
          throw retryErr
        }
      }
    } else {
      recordCliCommand(operation, 'error', performance.now() - started, request)
      throw err
    }
  }

  const serverRelease = Array.isArray(res.headers['x-design-release'])
    ? res.headers['x-design-release'][0]
    : res.headers['x-design-release']
  const serverProtocol = Array.isArray(res.headers['x-design-protocol'])
    ? res.headers['x-design-protocol'][0]
    : res.headers['x-design-protocol']
  if ((serverRelease && serverRelease !== metadata.version)
      || (serverProtocol && serverProtocol !== String(SERVICE_PROTOCOL))) {
    cachedEndpoint = undefined
    return undefined
  }

  const text = res.text
  if (res.status < 200 || res.status >= 300) {
    recordCliCommand(operation, 'error', performance.now() - started, request)
    let message = 'Operation failed'
    try {
      const parsed = JSON.parse(text)
      if (typeof parsed?.error === 'string' && parsed.error) message = parsed.error
    } catch {}
    throw new Error(message)
  }
  recordCliCommand(operation, 'ok', performance.now() - started, request)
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
  const schema = op && operations.get(op)
  return schema ? {op, generic, args:Object.keys(schema.inputSchema.shape).filter(k => Object.hasOwn(input ?? {}, k))}
    : {op:'unknown', generic}
}

type RequestLog = {started:number, requestId:string, fields:Record<string,unknown>, executed?:boolean, done?:boolean}
const active = new AsyncLocalStorage<RequestLog>()
function finish(outcome:string, reason?:string, request = active.getStore()) {
  if (!request || request.done) return
  request.done = true
  record('mcp.request', {source:'mcp', remote:!!profile, ...request.fields, requestId:request.requestId,
    durationMs:performance.now() - request.started, outcome, reason})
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
      active.run({started:performance.now(), requestId:randomBytes(16).toString('hex'), fields:describe(message)},
        () => dispatch(message))
    }
    return super.start()
  }
  override async send(message:JSONRPCMessage) {
    await super.send(message)
    if ('error' in message) finish('error', 'protocol')
    if ('result' in message) {
      if (message.result.isError) finish('error', active.getStore()?.executed ? 'operation' : 'validation')
      else finish('ok')
    }
  }
}

// Only send the state needed for the next action. The service and full CLI
// responses retain the entire record, including superseded evidence.
function select(row:any, keys:string) {
  return Object.fromEntries(keys.split(' ').filter(k => row[k] != null).map(k => [k,row[k]]))
}
function summary(operation:string, result:any, input:Record<string,unknown>) {
  if (input.detail === 'full') return result
  if (operation === 'task.get') {
    const task = select(result, 'id name feature checkout worker host mode connected autoDelivery nextAction offerCount transferred policy delegation decision reserved permissions standalone story view viewSettings simulated explorer framework lockedId pendingLock partLocks gaps coverage refresh previewBuild previewBuildError implementationVersion preparedPatch')
    if (result.implementation) task.implementation = select(result.implementation,
      'requestId revisionId candidateId status scope scopeReason repairNote attempts maxAttempts deadlineMs pausedAtMs spentCents patchId planId runId checkIds checks review gaps')
    if (result.inputScope) task.inputScope = select(result.inputScope,'kind filters')
    const events = result.events
    const last = events.findLast((event:any) => event.status === 'acted')
    task.events = events.filter((event:any) => event.status !== 'acted' || event === last)
    task.revisions = result.revisions.filter((r:any) => !r.superseded || r.id === result.lockedId)
      .map((r:any) => {
        const revision = select(r,'id role label title intent status error superseded simulated refreshed buildComplete reviewInput nextAction screenVerdictRequired')
        // Keep the latest render IDs for evidence.read without the replay log.
        const renders = r.observations?.filter((o:any) => o.kind === 'render' && !o.caseId && (!r.attempt || r.attempt === o.attempt))
        if (renders?.length) revision.observations = renders.slice(-2).map((o:any) => select(o,'id view kind'))
        return revision
      })
    task.cases = result.cases?.map((row:any) => select(row,'id title status required revisionId observationId view width height theme error'))
    task.automation = result.automation && select(result.automation, 'active source check checkReason stopReason mandatory remaining limits spend')
    task.materials = result.materials?.map((row:any) => select(row,'id title source'))
    task.detail = 'summary'
    return task
  }
  if (['comparison.set','direction.lock','direction.unlock','state.inventory','state.review'].includes(operation)) {
    const receipt = select(result, 'id lockedId pendingLock partLocks')
    if (operation === 'comparison.set') return {...receipt,...select(result,'view viewSettings')}
    receipt.gaps = result.gaps
    if (operation === 'state.review') {
      const board = result.implementation?.candidateId === input.revisionId ? result.implementation : result
      receipt.gaps = board.gaps
      const row = board.cases.find((c:any) => c.id === input.caseId)
      return {...receipt,caseId:input.caseId,...select(row,'status revisionId observationId')}
    }
    receipt.cases = result.cases?.map((c:any)=>select(c,'id status required'))
    return receipt
  }
  return result
}

// Keep the MCP channel exclusively for JSON-RPC. In particular, large requests
// go on the CLI's stdin and never into shell commands or process arguments.
async function call(operation: string, input: object, signal: AbortSignal): Promise<CallToolResult> {
  const request = active.getStore()
  if (request) {
    request.executed = true
    for (const [key, id] of Object.entries(input)) {
      if (['taskId','eventId','revisionId'].includes(key) && typeof id === 'string' &&
          /^(?:w-[a-f0-9]{32}-)?[a-f0-9]{32}$/.test(id)) request.fields[key] = id
    }
  }
  const values:Record<string,unknown> = {...input}
  if (operation === 'task.list') values.summary ??= values.detail !== 'full'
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
await server.connect(new ObservedStdio())
