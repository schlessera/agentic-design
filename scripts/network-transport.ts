import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { Agent, createServer, request, type IncomingMessage, type RequestListener } from 'node:http'
import { Agent as AgentTLS, request as requestTLS } from 'node:https'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import type { Profile } from './network-auth.ts'
import { failure, record } from './network-logs.ts'
import limits from './limits.json' with {type:'json'}

const execute = promisify(execFile)
// Only fixed command names and actions cross this boundary. In particular
// child-process errors contain the original arguments, stdout and stderr.
type Command = 'design'|'systemctl'|'git'|'npm'|'pnpm'|'yarn'|'bun'
export function commandTimer(command:Command,action:string,argCount:number,
  correlation = requestId(process.env.DESIGN_REQUEST_ID)) {
  const start = performance.now()
  return (error?:unknown) => {
    const source = ['server','worker','client'].includes(process.argv[2]) ? process.argv[2] : 'cli'
    const code = error as {status?:number,code?:unknown}
    const exitCode = error ? code.status ?? (typeof code.code === 'number' ? code.code : undefined) : 0
    record('shell.exit',{source,command,action,argCount,exitCode,requestId:correlation,durationMs:performance.now()-start,
      outcome:error ? 'error' : 'ok',reason:error ? failure(error) : undefined})
  }
}
export async function run(binary:string,args:string[],options:{timeout:number,env?:NodeJS.ProcessEnv}) {
  const action = args[0] === 'call' ? args[1] : args[0]
  if (binary !== process.env.DESIGN_BIN || !['service.status','service.drain','stop','__preview_stop'].includes(action))
    return execute(binary,args,options)
  const done = commandTimer('design',action,args.length)
  try {
    const result = await execute(binary,args,options)
    done()
    return result
  } catch (error) { done(error); throw error }
}
export function runSync<T>(command:Command,action:string,argCount:number,fn:()=>T) {
  const done = commandTimer(command,action,argCount)
  try {
    const result = fn()
    done()
    return result
  } catch (error) { done(error); throw error }
}
export const limit = 64 * 1024 * 1024
export function requestId(value:unknown) {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value) ? value : undefined
}
// A snapshot can take many minutes on a slow connection. Node would cut every
// upload after five. End one that stalls, or that takes longer than an hour.
export function uploadServer(handle:RequestListener, stall = 60_000, total = limits.upload * 1000) {
  return createServer({requestTimeout:total,headersTimeout:Math.min(60_000,total)},(req,res) => {
    if (req.method === 'POST') {
      req.socket.setTimeout(stall)
      req.once('end',() => req.socket.setTimeout(0))
    }
    handle(req,res)
  })
}
export class HttpError extends Error {
  status:number
  constructor(status:number, message:string) { super(message); this.status = status }
}

export async function readBody(stream:AsyncIterable<Uint8Array>, max:number) {
  const buffers:Uint8Array[] = []
  let length = 0
  for await (const chunk of stream) {
    length += chunk.byteLength
    if (length > max) throw new HttpError(413, 'Request or response too large')
    buffers.push(chunk)
  }
  return Buffer.concat(buffers,length)
}

export async function json(stream:AsyncIterable<Uint8Array>, max = limit) {
  const bytes = await readBody(stream,max)
  try { return JSON.parse(bytes.toString()) }
  catch { throw new HttpError(400, 'Expected JSON') }
}

type Server = Pick<Profile,'origin'> & Partial<Pick<Profile,'token'>> & {requestId?:string}

// Close idle connections before the five-second limit of a Node server, so that
// a request never starts on a connection the server is just closing.
const idle = {keepAlive:true,timeout:4000}
const agent = new Agent(idle), agentTLS = new AgentTLS(idle)

// fetch has a separate five-minute response-header deadline. A container
// build can take ten minutes before the first byte of its result is ready.
// The timeout restarts while data moves, so a slow connection can finish a
// large transfer. A stalled one, or a silent server, still ends.
async function send(url:URL,headers:Record<string,string>,body:Buffer,timeout:number,signal?:AbortSignal) {
  signal?.throwIfAborted()
  const deadline = new AbortController()
  const active = signal ? AbortSignal.any([signal,deadline.signal]) : deadline.signal
  const timer = setTimeout(() => deadline.abort(new DOMException('The server did not respond in time','TimeoutError')),timeout)
  function* upload() {
    for (let i=0;i<body.length;i+=65536) {
      timer.refresh()
      yield body.subarray(i,i+65536)
    }
  }
  async function* download(incoming:IncomingMessage) {
    try {
      for await (const chunk of incoming) {
        timer.refresh()
        yield chunk
      }
    } catch (error) { throw active.aborted ? active.reason : error }
  }
  const tls = url.protocol === 'https:'
  const incoming = await new Promise<IncomingMessage>((resolve,reject) => {
    const req = (tls ? requestTLS : request)(url,{method:'POST',agent:tls ? agentTLS : agent,signal:active,
      headers:{...headers,'content-length':body.length}},response => {
      // A refused upload has its answer. Do not send the rest of it.
      response.once('end',() => { if (!req.writableFinished) req.destroy() })
      resolve(response)
    })
    req.on('error',error => {
      clearTimeout(timer)
      const code = (error as NodeJS.ErrnoException).code
      reject(active.aborted ? active.reason : new Error('Cannot reach the server. Check its address and TLS connection.' +
        (code ? ' (' + code + ')' : ''),{cause:error}))
    })
    Readable.from(upload(),{objectMode:false}).pipe(req)
  })
  const content = Readable.from(download(incoming),{objectMode:false}).once('close',() => {
    clearTimeout(timer)
    incoming.destroy()
  })
  const status = incoming.statusCode ?? 502
  if (status >= 300 && status < 400) {
    content.destroy()
    throw new HttpError(status,'Server redirect refused')
  }
  const responseHeaders = new Headers()
  for (let i=0;i<incoming.rawHeaders.length;i+=2)
    responseHeaders.append(incoming.rawHeaders[i],incoming.rawHeaders[i+1])
  const empty = status === 204 || status === 205
  if (empty) content.resume()
  return new Response(empty ? null : Readable.toWeb(content) as ReadableStream<Uint8Array>,{status,headers:responseHeaders})
}

export async function post(server:Server, path:string, input:unknown, timeout = limits.remoteRequest * 1000, signal?:AbortSignal) {
  // A paired origin is exact. Never follow a redirect with credentials or a pairing code.
  const binary = path === '/network/build' && Buffer.isBuffer(input)
  const headers = {'content-type':binary ? 'application/octet-stream' : 'application/json',
    ...(server.requestId ? {'x-design-request-id':server.requestId} : {}),
    ...(server.token ? {authorization:'Bearer ' + server.token} : {})}
  const response = await send(new URL(server.origin + path),headers,
    binary ? input : Buffer.from(JSON.stringify(input)),timeout,signal)
  if (!response.ok) {
    const body = await json(response.body!).catch(() => ({}))
    throw new HttpError(response.status, typeof body.error === 'string' ? body.error : 'Server returned ' + response.status)
  }
  return response
}

export async function rpc(server:Server, path:string, input:unknown, timeout?:number) {
  return json((await post(server,path,input,timeout)).body!)
}

// Only the server process sees the private service capability. Studio uses
// the same reviewer session as a local browser, even for device-paired access.
export class Core {
  readonly home:string
  private endpoint?:{port:number,token:string}
  private manager?:Promise<string>
  private starting?:Promise<void>
  constructor(home:string) { this.home = home }

  async start() {
    this.starting ??= run(process.env.DESIGN_BIN!, ['call','service.status','{}'], {timeout:20_000})
      .then(() => { this.endpoint = this.read(); this.manager = undefined })
      .finally(() => { this.starting = undefined })
    return this.starting
  }

  private read() {
    const {port,token} = JSON.parse(readFileSync(join(this.home,'service.json'),'utf8'))
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof token !== 'string')
      throw new Error('Invalid service endpoint')
    return {port,token}
  }

  private async ensure() {
    try {
      const current = this.read()
      if (this.endpoint && current.port === this.endpoint.port && current.token === this.endpoint.token) return this.endpoint
    } catch { /* The core may be restarting. Recheck its release via the CLI. */ }
    await this.start()
    return this.endpoint!
  }

  async call(op:string, input:object, privateCall = false, requestId?:string):Promise<any> {
    const {port,token} = await this.ensure()
    const origin = 'http://127.0.0.1:' + port
    const reviewer = async () => {
      const {url} = await rpc({origin,token},'/api/studio.url',{network:true})
      const code = new URLSearchParams(new URL(url).hash.slice(1)).get('pair')
      return (await rpc({origin},'/api/workspace.pair',{code})).token
    }
    try {
      const capability = privateCall ? token : await (this.manager ??= reviewer().catch(error => {
        this.manager = undefined
        throw error
      }))
      return await rpc({origin,token:capability,requestId},'/api/' + op,input)
    } catch (error) {
      // Re-establish the endpoint on a later request. Never replay a mutation.
      if (!(error instanceof HttpError)) { this.endpoint = undefined; this.manager = undefined }
      throw error
    }
  }

  get port() { return this.endpoint!.port }

  async asset(attempt:string, path:string) {
    const {port} = await this.ensure()
    const host = (attempt ? attempt + '.localhost' : '127.0.0.1') + ':' + port
    return new Promise<import('node:http').IncomingMessage>((resolve,reject) => {
      request({host:'127.0.0.1',port,headers:{host},path,signal:AbortSignal.timeout(limits.asset * 1000)},resolve)
        .on('error',reject).end()
    })
  }
}
