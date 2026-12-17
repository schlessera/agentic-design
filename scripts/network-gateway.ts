import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { announceGateway, Devices, type Device, type Profile } from './network-auth.ts'
import { agentCall, agentTools, localDeliveryFields } from './network-agent.ts'
import { BuildServer } from './network-build-server.ts'
import { failure, record } from './network-logs.ts'
import { Relay } from './network-relay.ts'
import { Core, HttpError, json, limit, post, requestId, rpc } from './network-transport.ts'
import { version, type Fleet } from './network-update.ts'
import type { serverOptions } from './network-options.ts'

type Settings = ReturnType<typeof serverOptions>
type Asset = {key:string, path:string}
type Grant = {device:string, attempt:string, download?:string, share?:string, seen:number}
const random = () => randomBytes(16).toString('hex')
const denied = () => new HttpError(403,'Access denied')
const unauthorized = () => new HttpError(401,'Pair again with a new code.')
const localPreview = /^http:\/\/([a-f0-9]{32})\.localhost:(\d+)(\/.*)$/
const workerPreview = /^https:\/\/([a-f0-9]{32})\.worker\.invalid()(\/.*)$/
const virtual = 'https://*.preview.invalid'
const downloadPath = /^\/downloads\/([a-f0-9]{32})\/([A-Za-z0-9_-]+\.[A-Za-z0-9]+)$/
const operations = new Set([
  'updates.status','updates.start','studio.activity',
  'workspace.info','task.list','task.get','task.bind','task.changes','task.refresh','task.candidates','task.resume',
  'project.defaults','project.discover','project.create','project.adapt','project.counterpart',
  'host.status','host.piModels','host.launchPi','host.stopPi','feedback.submit','comparison.set','direction.lock','direction.unlock',
  'decision.set','state.inventory','state.review','observation.record','evidence.read','policy.get',
  'reference.add','reference.list','reference.read','reference.use','reference.save','reference.library','reference.import',
  'patch.prepare','patch.inspect','patch.verify','patch.apply','patch.undo','artifact.export',
  'implementation.request','implementation.inspect','implementation.resume','implementation.cancel','implementation.review',
  'feature.inspect','feature.borrow','reconciliation.propose','reconciliation.inspect','reconciliation.accept',
])

// Neither the URL (which can carry preview grants) nor a caller-supplied
// operation name belongs in a log. Capture only known routes and opaque IDs.
const routes = new Set(['pair','call','studio','asset','heartbeat','upgrade','versions','build','build/check',
  'worker/poll','worker/result','worker/remove','worker/drain','worker/leave','worker/link'])
const quiet = new Set(['network.asset','network.heartbeat','network.worker.poll','network.worker.result',
  'network.worker.drain','network.worker.leave','network.worker.link','network.instance','network.build.check','workspace.info','task.get','task.list',
  'task.candidates','host.status','updates.status','studio.activity'])
type Trace = {
  op:string, requestId?:string, deviceId?:string, role?:string, taskId?:string, revisionId?:string,
  eventId?:string, reason?:string,
}
function operation(trace:Trace,op:string,input:Record<string,unknown>,correlation?:string) {
  if (!operations.has(op) && !agentTools.has(op)) return
  trace.op = op
  trace.requestId = correlation ?? random()
  if (typeof input.taskId === 'string' && /^(?:w-[a-f0-9]{32}-)?[a-f0-9]{32}$/.test(input.taskId))
    trace.taskId = input.taskId
  for (const key of ['revisionId','eventId'] as const) {
    const id = input[key]
    if (typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)) trace[key] = id
  }
}

// Browser and CLI device credentials never appear in a preview. Each revision
// gets an unguessable origin tied to one device, invalidated on revocation.
class Assets {
  routes = new Map<string, Grant>()
  private ids = new Map<string,string>()
  restore(entries:[string,Grant][]) {
    for (const [key,grant] of entries) {
      this.routes.set(key,grant)
      this.ids.set(this.id(grant),key)
    }
    this.expire()
  }
  private id(g:Grant) { return [g.device,g.share ?? '',g.download ?? g.attempt].join(':') }
  grant(device:string, attempt:string, download?:string,share?:string) {
    const grant = {device,attempt,download,share,seen:Date.now()}
    const id = this.id(grant)
    const key = this.ids.get(id) ?? random()
    this.ids.set(id,key)
    this.routes.set(key,grant)
    return key
  }
  expire() {
    for (const [key,g] of this.routes) if (g.seen < Date.now() - 3_600_000) {
      this.routes.delete(key)
      this.ids.delete(this.id(g))
    }
  }
  async serve(devices:Devices, core:Core, relay:Relay, asset:Asset, owner?:string) {
    const {key,path} = asset
    const grant = this.routes.get(key)
    if (!grant || (owner && grant.device !== owner) || !devices.active(grant.device)) throw denied()
    if (typeof path !== 'string' || path.length > 8192 || !/^\/(?!\/)[!-~]*$/.test(path) || /[\\#]/.test(path)) throw denied()
    if (grant.download) {
      if (path !== grant.download.replace(downloadPath, '/downloads/' + key + '/$2')) throw denied()
    } else if (downloadPath.test(path)) throw denied()
    grant.seen = Date.now()
    if (grant.share) {
      const {status,type,body} = await relay.call(grant.share,{
        kind:'asset',key:grant.attempt,path:grant.download ?? path,
      },grant.device)
      if (!Number.isInteger(status) || status < 200 || status > 599 || typeof type !== 'string'
          || typeof body !== 'string' || /[\r\n]/.test(type)) throw denied()
      return new Response(Buffer.from(body,'base64'),{status,headers:{'content-type':type}})
    }
    return core.asset(grant.attempt,grant.download ?? path)
  }
}

function adapt(result:any, op:string, preview:string|undefined, origin:string,
  source?:{assets:Assets,device:Device,port:number}, share?:string) {
  const clean = (key:string,value:any) => {
    if (localDeliveryFields.has(key) || ['marker','listenerKey','imagePath','screenImagePath'].includes(key)) return undefined
    if (typeof value !== 'string' || !['url','screenUrl','previewUrl'].includes(key)) return value
    const match = share ? workerPreview.exec(value) : source ? localPreview.exec(value) : /^https:\/\/([a-f0-9]{32})\.preview\.invalid()(\/.*)$/.exec(value)
    if (share && (!match || result.worker?.online === false)) return undefined
    if (match && (!source || share || Number(match[2]) === source.port)) {
      if (!preview) return undefined
      const route = source ? source.assets.grant(source.device.id, match[1],undefined,share) : match[1]
      return preview.replace('*',route) + match[3]
    }
    return value
  }
  if (source && result?.url && typeof result.url === 'string' && result.url.startsWith('http://127.0.0.1:' + source.port + '/?')) {
    result.url = '/?studio=1&task=' + encodeURIComponent(result.id)
  }
  if (source && op === 'artifact.export') {
    const match = downloadPath.exec(result.downloadUrl)
    if (!match) throw new Error('Invalid download URL')
    const key = source.assets.grant(source.device.id, share ? match[1] : '', result.downloadUrl,share)
    result.downloadUrl = '/downloads/' + key + '/' + match[2]
  }
  if (result?.url?.startsWith?.('/?studio=1')) result.url = origin + result.url
  return JSON.stringify(result,clean)
}

function identify(trace:Trace,device:Device) {
  trace.deviceId = device.id
  trace.role = device.role
}

function authorize(trace:Trace, devices:Devices, token:string, ...roles:string[]) {
  let device:Device
  try { device = devices.check(token) } catch { throw unauthorized() }
  identify(trace,device)
  if (!roles.includes(device.role)) throw denied()
  return device
}

async function stream(res:ServerResponse, file:IncomingMessage | Response, attachment:boolean) {
  const native = file instanceof Response
  const type = native ? file.headers.get('content-type') : file.headers['content-type']
  res.statusCode = native ? file.status : file.statusCode ?? 502
  res.setHeader('content-type',type || 'application/octet-stream')
  if (attachment) res.setHeader('content-disposition','attachment')
  await pipeline(native ? file.body! : file,res)
}

const extensions:Record<string,string> = {
  js:'text/javascript', css:'text/css', svg:'image/svg+xml', woff2:'font/woff2', png:'image/png', ico:'image/x-icon',
}

async function studio(path:string, previews:string|undefined, res:ServerResponse, local:boolean) {
  const root = join(process.env.DESIGN_ROOT!, 'web/dist')
  res.setHeader('content-security-policy', "default-src 'self'; frame-src " + (previews || "'none'") +
    "; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'")
  if (path === '/' || path === '/index.html') {
    res.setHeader('content-type','text/html; charset=utf-8')
    if (!previews) return res.end('<title>Agentic Design</title><h1>Agentic Design</h1><p>Use <code>design client NAME studio</code> for isolated previews on this single-host server. Direct browser access requires a separate private HTTPS wildcard for previews.</p>')
    const page = await readFile(join(root,'index.html'),'utf8')
    // A client relay serves its own installed Studio, even after the central server restarts.
    return res.end(page.replace('<head>', '<head><meta name="design-server" content="1">' +
      '<meta name="design-studio-version" content="' + encodeURIComponent(version) + '">' +
      (local ? '<meta name="design-client" content="1">' : '')))
  }
  const match = /^\/assets\/[a-zA-Z0-9._-]+\.(\w+)$/.exec(path)
  if (!match || !Object.hasOwn(extensions,match[1])) throw new HttpError(404,'File not found')
  res.setHeader('content-type',extensions[match[1]])
  res.end(await readFile(join(root,path)))
}

type Central = {core:Core, devices:Devices, fleet:Fleet}
export async function listen(settings:Settings, backend:Central|Profile, since = performance.now()) {
  const local = 'token' in backend
  const source = local ? 'client' : 'server'
  const lifecycle = {source,requestId:requestId(process.env.DESIGN_REQUEST_ID),outcome:'ok'}
  const assets = new Assets()
  const builds = local ? undefined : new BuildServer(backend.core.home,backend.devices)
  await builds?.recover()
  const relay = local ? undefined : new Relay(backend.core.home,backend.devices)
  if (!local) {
    backend.fleet.gateway.busy = () => relay!.busy() || builds!.busy()
    assets.restore(backend.fleet.resume() ?? [])
    backend.fleet.gateway.beforeRestart = () => backend.fleet.handoff([...assets.routes])
  }
  let origin = '', previews:string|undefined, authority:string, suffix:string|undefined
  let code = random()
  const expires = Date.now() + 300_000
  const bearer = random()
  const instance = random()
  const bridge = async (input:Asset) => post(backend as Profile,'/network/asset',input)

  async function handle(req:IncomingMessage,res:ServerResponse,trace:Trace) {
    // Idle outbound worker polls carry no writes. The waiting caller and
    // dispatched work hold the restart barrier instead of the poll itself.
    if (!local && req.url !== '/network/worker/poll') await backend.fleet.gateway.enter(res)
    if (res.destroyed) return
    const raw = req.url ?? ''
    const path = raw.split('?')[0]
    const host = req.headers.host
    const api = /^\/api\/([a-zA-Z.]+)$/.exec(path)?.[1]
    const route = path.startsWith('/network/') ? path.slice(9) : ''
    if (host !== authority || req.method === 'GET') {
      trace.op = host === authority && (path === '/' || path === '/index.html') ? 'network.studio' : 'network.asset'
    } else if (routes.has(route)) trace.op = 'network.' + route.replace('/','.')
    else if (api && (operations.has(api) || api === 'workspace.pair')) trace.op = api
    res.setHeader('cache-control','no-store')
    res.setHeader('referrer-policy','no-referrer')
    res.setHeader('x-content-type-options','nosniff')
    if (host !== authority) {
      const key = host?.slice(0,32)
      if (!key || !/^[a-f0-9]{32}$/.test(key) || !suffix || host !== key + suffix || req.method !== 'GET') throw denied()
      const asset = {key,path:raw}
      return stream(res,local ? await bridge(asset) : await assets.serve(backend.devices,backend.core,relay!,asset),false)
    }
    if (!local && req.method === 'HEAD' && raw === '/') {
      trace.op = 'network.instance'
      res.writeHead(204,{'x-design-instance':instance})
      return res.end()
    }
    if (req.method === 'GET') {
      const download = downloadPath.exec(raw)
      if (!download) return studio(path,previews,res,local)
      const asset = {key:download[1],path:raw}
      return stream(res,local ? await bridge(asset) : await assets.serve(backend.devices,backend.core,relay!,asset),true)
    }
    const contentType = !local && raw === '/network/build' ? 'application/octet-stream' : 'application/json'
    if (req.method !== 'POST' || (req.headers.origin !== undefined && req.headers.origin !== origin)
        || req.headers['content-type']?.split(';')[0] !== contentType) throw denied()
    const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1] ?? ''
    if (!local && (raw === '/network/build/check' || raw === '/network/build')) {
      trace.requestId = requestId(req.headers['x-design-request-id']) ?? random()
      return builds!.handle(authorize(trace,backend.devices,token,'worker'),req,res,trace)
    }
    const workerRoute = /^\/network\/worker\/(poll|result|remove|drain|leave|link)$/.exec(path)
    if (!local && workerRoute) {
      const device = authorize(trace,backend.devices,token,'worker')
      if (!device.share) throw denied()
      const abort = new AbortController()
      res.once('close',()=>abort.abort())
      const data = await json(req,workerRoute[1] === 'result' ? limit : 32 * 1024)
      const current = authorize(trace,backend.devices,token,'worker')
      const result = await relay!.worker(current,workerRoute[1],data,abort.signal)
      res.setHeader('content-type','application/json')
      return res.end(JSON.stringify(workerRoute[1] === 'link' && !previews ? {status:'client-only'} : result))
    }
    const body = await json(req,12 * 1024 * 1024)
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400,'Expected an object')
    res.setHeader('content-type','application/json')
    const send = (data:unknown) => res.end(JSON.stringify(data))
    if (api === 'workspace.pair') {
      if (!previews) throw denied()
      if (local) {
        if (!code || body.code !== code || Date.now() >= expires) throw unauthorized()
        code = ''
        return send({token:bearer,temporary:true})
      }
      const pair = backend.devices.pair(body.code,'browser')
      identify(trace,pair.device)
      return send(pair)
    }
    if (local) {
      if (token !== bearer) throw unauthorized()
      if (!api || !operations.has(api)) throw denied()
      identify(trace,backend.device)
      operation(trace,api,body)
      // Older servers forward input verbatim to workers that reject unknown
      // fields. Keep this optional read hint outside that strict input.
      const ifCursor = api === 'task.get' ? body.ifCursor : undefined
      if (ifCursor !== undefined) delete body.ifCursor
      const result = await rpc({...backend,requestId:trace.requestId},'/network/studio',{op:api,input:body,ifCursor})
      return res.end(adapt(result,api,previews,origin))
    }
    const {devices,core,fleet} = backend
    if (path === '/network/pair' && ['client','worker'].includes(body.role)) {
      const pair = devices.pair(body.code,body.role)
      identify(trace,pair.device)
      return send(pair)
    }
    if (path === '/network/versions' || path === '/network/upgrade' || path === '/network/heartbeat') {
      const device = authorize(trace,devices,token,...(path === '/network/versions' ? ['client','worker'] : ['worker']))
      return send(await fleet.remote(device,path,body))
    }
    const device = authorize(trace,devices,token,api ? 'browser' : 'client')
    if (path === '/network/asset') {
      // Only a paired local bridge may use this route. Keep preview content off the control origin.
      res.setHeader('content-security-policy',"sandbox; default-src 'none'")
      return stream(res,await assets.serve(devices,core,relay!,body,device.id),true)
    }
    const op = api ?? body.op
    const input = api ? body : body.input
    if (typeof op !== 'string' || !input || typeof input !== 'object' || Array.isArray(input)) throw denied()
    operation(trace,op,input,api ? undefined : requestId(req.headers['x-design-request-id']))
    const agent = path === '/network/call'
    if (agent) {
      if (!agentTools.has(op)) throw new Error('Operation unavailable to remote agents')
    } else {
      if ((!api && path !== '/network/studio') || !operations.has(op)) throw denied()
      if (op === 'updates.status' || op === 'updates.start') return send(await fleet.studio(device,op,input))
      if (op === 'reference.add' && input.path !== undefined) throw denied()
      if (op === 'artifact.export' && !['png','pdf','html'].includes(input.format)) throw denied()
    }
    // Activity describes the Studio session here, even while reviewing a worker task.
    const shared = op !== 'studio.activity' && typeof input.taskId === 'string' && input.taskId.startsWith('w-') ? input.taskId : undefined
    // A cached task.get can complete without reaching the worker's agentCall.
    if (shared && agent) agentTools.get(op)!.inputSchema.parse(input)
    // A restarted gateway may need to issue fresh per-device preview grants,
    // even if the worker has not changed. Never reuse a previous gateway cursor.
    let ifCursor:string|undefined
    if (path === '/network/studio' && op === 'task.get' && typeof body.ifCursor === 'string') input.ifCursor = body.ifCursor
    if (!agent && op === 'task.get' && typeof input.ifCursor === 'string') {
      ifCursor = input.ifCursor.startsWith(instance + '.') ? input.ifCursor.slice(instance.length + 1) : ''
      if (shared) delete input.ifCursor
      else input.ifCursor = ifCursor
    }
    const call = (op:string,input:object,privateCall?:boolean) => core.call(op,input,privateCall,trace.requestId)
    const result = shared ? await relay!.call(shared,{kind:agent?'agent':'studio',op,input,traceId:trace.requestId,ifCursor},device.id)
      : agent ? await agentCall(op,input,call) : await call(op,input)
    if (typeof result?.id === 'string' && /^[a-f0-9]{32}$/.test(result.id)) {
      if (['task.bind','project.create','project.adapt'].includes(op)) trace.taskId = result.id
      if (op === 'feedback.submit') trace.eventId = result.id
    }
    const bridgeCall = path === '/network/studio'
    const encode = (value:any,share?:string) =>
      adapt(value,op,bridgeCall ? virtual : previews,bridgeCall ? '' : origin,{assets,device,port:core.port},share)
    if (op === 'task.list' && !shared) {
      const remote = relay!.list(input.checkout).map(task => {
        const {id,name,story,checkout,worker,host,standalone,lockedId} = task
        const row = {id,name,story,checkout,worker,host,standalone,lockedId}
        if (!agent && input.projectIndex === true) return encode({...row,
          connected:task.connected,autoDelivery:task.autoDelivery,previewBuild:task.previewBuild,
          events:task.events.slice(0,1).map(({text})=>({text})),
        },id)
        if (agent && input.summary) return encode({...row,
          feature:task.feature,decision:task.decision,brief:task.events[0]?.text.slice(0,240),
          pending:task.events.filter(e=>e.status !== 'acted').length,
        },id)
        return encode(task,id)
      })
      if (remote.length) return res.end('[' + [...result.map((task:any)=>encode(task)),...remote].join(',') + ']')
    }
    if (ifCursor !== undefined && result.cursor && result.worker?.online !== false)
      return res.end(encode({...result,cursor:instance + '.' + result.cursor},shared))
    return res.end(encode(result,shared))
  }

  // Retain every latency without repeating the full request metadata on
  // high-frequency reads. Only members of the fixed quiet set enter this map.
  const timings = new Map<string,{samplesUs:number[],sampleTimesUs:number[]}>()
  function flushTimings() {
    for (const [op,batch] of timings) record('network.timings',{source,op,...batch})
    timings.clear()
  }
  const server = createServer((req,res) => {
    const started = performance.now()
    const trace:Trace = {op:'network.unknown'}
    res.once('close',() => {
      const finished = performance.now()
      const durationMs = finished-started
      const status = res.statusCode
      // Worker polls intentionally wait for work. Flag these only at the connector deadline.
      const slow = durationMs >= (trace.op === 'network.worker.poll' ? 6500 : 1000)
      const outcome = !res.writableFinished ? 'cancelled' : status === 401 || status === 403 ? 'denied'
        : status >= 400 || trace.reason ? 'error' : slow ? 'slow' : 'ok'
      if (outcome === 'ok' && quiet.has(trace.op)) {
        const batch = timings.get(trace.op) ?? {samplesUs:[],sampleTimesUs:[]}
        batch.samplesUs.push(Math.round(durationMs*1000))
        batch.sampleTimesUs.push(Math.round((performance.timeOrigin+finished)*1000))
        timings.set(trace.op,batch)
        if (batch.samplesUs.length === 64) flushTimings()
        return
      }
      record('network.request',{source,...trace,status,durationMs,outcome})
    })
    handle(req,res,trace).catch(error => {
      trace.reason = failure(error)
      if (res.headersSent) return res.destroy()
      res.writeHead(error instanceof HttpError ? error.status : 409,{'content-type':'application/json'})
      res.end(JSON.stringify({error:error.message}))
    })
  })
  await new Promise<void>((resolve,reject) => {
    server.once('error',reject)
    server.listen(settings.port,'127.0.0.1',() => {
      const address = server.address()
      if (!address || typeof address === 'string') return reject(new Error('Missing server address'))
      origin = settings.origin || 'http://127.0.0.1:' + address.port
      authority = new URL(origin).host
      previews = settings.origin ? settings.previews : 'http://*.localhost:' + address.port
      suffix = previews?.split('*')[1]
      resolve()
    })
  })
  const cleanup = setInterval(() => { assets.expire(); flushTimings() }, 60_000).unref()
  if (!local) {
    const address = server.address() as import('node:net').AddressInfo
    server.once('close',announceGateway(backend.core.home,{origin,port:address.port,instance,previews:!!previews}))
  }
  const ready = performance.now()
  let stopping:number|undefined
  record('network.started',{...lifecycle,durationMs:ready-since})
  server.once('close',() => {
    clearInterval(cleanup)
    flushTimings()
    relay?.close()
    const closed = performance.now()
    record('network.stopped',{...lifecycle,uptimeMs:closed-ready,durationMs:stopping && closed-stopping})
  })
  const close = () => {
    stopping ??= performance.now()
    builds?.shutdown()
    server.close()
  }
  return {server,origin,close,url:origin + '/?studio=1' + (local ? '#pair=' + code : '')}
}
