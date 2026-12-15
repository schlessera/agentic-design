import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { CallToolResult, JSONRPCMessage, JSONRPCRequest } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod/v4'
import { agentTools, localTools } from './network-agent.ts'
import { failure, record } from './network-logs.ts'
import metadata from '../package.json' with {type:'json'}

const installed = fileURLToPath(new URL('../../design', import.meta.url))
const binary = process.env.DESIGN_BIN || ('platform' in metadata ? installed : 'design')
const profile = process.env.DESIGN_CLIENT_PROFILE
const operations = profile ? agentTools : localTools
const server = new McpServer({name:'agentic-design', version:metadata.version})
const toolNames = new Map([...operations.keys()].map(op => ['design_' + op.replaceAll('.', '_'), op]))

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
  const args = [...(profile ? ['client', profile] : []), 'call', operation, '-']
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(binary, args, {
      env:{...process.env, DESIGN_REQUEST_ID:request?.requestId},
      signal, timeout:720_000, maxBuffer:(profile ? 64 : 16) * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (signal.aborted) finish('cancelled', undefined, request)
      if (error) reject(new Error(stderr.trim() || error.message))
      else resolve(stdout)
    })
    child.stdin!.on('error', reject).end(JSON.stringify(input))
  })
  // A response from a remote server must never select a path on this device.
  const result = JSON.parse(output, (key, value) =>
    key === 'marker' || profile && ['imagePath','screenImagePath'].includes(key) ? undefined : value)
  const content: CallToolResult['content'] = []
  async function image(row:any, screen = false) {
    const field = operation === 'reference.read' ? 'image' : screen ? 'screenPng' : 'png'
    const path = screen ? row.screenImagePath : row.imagePath
    const data = !profile && path ? await readFile(path,'base64') : row[field]
    delete row[field]
    if (typeof data !== 'string' || !data) return
    if (screen) content.push({type:'text', text:'Screen view'})
    content.push({type:'image', mimeType:'image/png', data})
  }
  if (operation === 'comparison.read') {
    for (const tile of result.tiles) {
      content.push({type:'text', text:[tile.label, tile.title, tile.intent, tile.kind ?
        tile.kind === 'unavailable' ? 'Image unavailable' : tile.reviewed ? 'Reviewed capture' : 'Capture · awaiting review' :
        tile.status].filter(Boolean).join(' · ')})
      await image(tile)
    }
  }
  if (['reference.read','evidence.read','preview.build','preview.capture','state.capture'].includes(operation)) {
    await image(result)
    await image(result, true)
  }
  const structuredContent = Array.isArray(result) ? {[operation === 'task.list' ? 'tasks':'items']:result} : result
  content.unshift({type:'text', text:JSON.stringify(result, null, 2)})
  return {content, structuredContent}
}

for (const [operation, {description, inputSchema, readOnly}] of operations) {
  server.registerTool('design_' + operation.replaceAll('.', '_'), {
    description, inputSchema, annotations:{readOnlyHint:readOnly},
  }, (input, {signal}) => call(operation, input, signal))
}

server.registerTool('design_call', {
  description:'Call a supported design operation with its CLI JSON input. Use existing authorized tasks only.',
  inputSchema:z.strictObject({
    operation:z.enum([...operations.keys()]), input:z.record(z.string(), z.unknown()).optional(),
  }),
}, ({operation,input}, {signal}) => call(operation, operations.get(operation)!.inputSchema.parse(input ?? {}), signal))

server.server.onerror = error => record('mcp.transport', {source:'mcp', outcome:'error', reason:failure(error)})
await server.connect(new ObservedStdio())
