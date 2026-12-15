import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Profile } from './network-auth.ts'

export const run = promisify(execFile)
export const limit = 64 * 1024 * 1024
export class HttpError extends Error {
  status:number
  constructor(status:number, message:string) { super(message); this.status = status }
}

export async function json(stream:AsyncIterable<Uint8Array>, max = limit) {
  const buffers:Uint8Array[] = []
  let length = 0
  for await (const chunk of stream) {
    length += chunk.byteLength
    if (length > max) throw new HttpError(413, 'Request or response too large')
    buffers.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(buffers).toString()) }
  catch { throw new HttpError(400, 'Expected JSON') }
}

type Server = Pick<Profile,'origin'> & Partial<Pick<Profile,'token'>>
export async function post(server:Server, path:string, input:unknown, timeout = 720_000) {
  // A paired origin is exact. Never follow a redirect with credentials or a pairing code.
  const response = await fetch(server.origin + path, {method:'POST', redirect:'error',
    headers:{'content-type':'application/json', ...(server.token ? {authorization:'Bearer ' + server.token} : {})},
    body:JSON.stringify(input), signal:AbortSignal.timeout(timeout)})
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

  async call(op:string, input:object, privateCall = false):Promise<any> {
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
      return await rpc({origin,token:capability},'/api/' + op,input)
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
      request({host:'127.0.0.1',port,headers:{host},path,signal:AbortSignal.timeout(90_000)},resolve)
        .on('error',reject).end()
    })
  }
}
