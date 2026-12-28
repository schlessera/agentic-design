import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import metadata from '../package.json' with {type:'json'}
import { Devices, type Device, type Profile } from './network-auth.ts'
import { prepareImage, verifyImage } from './network-image.ts'
import { latest, newer, retire, stage } from './network-install.ts'
import { failure, record } from './network-logs.ts'
import { ReleaseFeed, type ReleaseInfo } from './network-release.ts'
import { HttpError, rpc, run } from './network-transport.ts'
import limits from './limits.json' with {type:'json'}

export const version = metadata.version
const interval = 5000
const states = ['current','available','downloading','waiting for idle','restarting','failed'] as const
type Phase = typeof states[number]
type Report = {version:string,phase:Phase,automatic:boolean,seen:number,reason?:string,image?:true}
type Image = Awaited<ReturnType<typeof prepareImage>>

function read(path:string) {
  try { return readFileSync(path,'utf8').trim() }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}
function write(path:string, value:string) {
  const temp = path + '.' + randomUUID()
  writeFileSync(temp,value + '\n',{mode:0o600,flag:'wx'})
  renameSync(temp,path)
}

// Local CLI and HTTP requests can run in different processes. Abandon a
// marker only after the longest activation window has elapsed.
function acquire(marker:string) {
  const existing = statSync(marker,{throwIfNoEntry:false})
  if (existing && Date.now() - existing.mtimeMs > limits.switching * 1000) rmSync(marker,{force:true})
  const owner = randomUUID()
  try { writeFileSync(marker,owner,{mode:0o600,flag:'wx'}) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return
    throw error
  }
  return {
    valid:() => read(marker) === owner && Date.now() - statSync(marker).mtimeMs < 30_000,
    release:() => { if (read(marker) === owner) rmSync(marker) },
  }
}

type Rollout = {target:string, started:number, workers:string[], release?:ReleaseInfo}

// A quiet open tab, an idle keep-alive or a worker heartbeat shouldn't prevent a
// restart. A request still sending its body or streaming a response should.
class GatewayActivity {
  beforeRestart?:()=>void
  busy?:()=>boolean
  private requests = 0
  private activeUntil = 0
  private draining?:Promise<void>
  private release?:()=>void

  async enter(response:ServerResponse) {
    // When the core is busy this check lasts only a few milliseconds. Hold
    // newly arriving requests until the result instead of rejecting writes.
    if (this.draining) await this.draining
    if (response.destroyed) return
    this.requests++
    response.once('close', () => this.requests--)
  }
  interaction() { this.activeUntil = Date.now() + 15_000 }
  begin() {
    if (this.requests || this.busy?.()) return 'Finishing active requests'
    if (Date.now() < this.activeUntil) return 'Studio is in use'
    this.draining = new Promise(resolve => { this.release = resolve })
  }
  resume() {
    this.release?.()
    this.release = undefined
    this.draining = undefined
  }
}

// The server pins one npm release and a snapshot of the participating workers.
// Only the next machine sees the new heartbeat target. This also coordinates
// older workers that understand only {target} and know nothing about a queue.
export class Fleet {
  readonly home:string
  readonly dir:string
  readonly devices:Devices
  readonly gateway = new GatewayActivity()
  port?:string
  private readonly feed = new ReleaseFeed()
  private readonly phases = new Map<string,Phase>()
  private checking?:Promise<string>

  constructor(home:string) {
    this.home = home
    this.devices = new Devices(home)
    this.dir = join(home,'network')
    mkdirSync(join(this.dir,'versions'),{recursive:true,mode:0o700})
  }
  private plan():Rollout {
    const saved = read(join(this.dir,'rollout.json'))
    if (saved) {
      const plan:Rollout = JSON.parse(saved)
      if (!newer(version,plan.target)) return plan
    }
    const previous = read(join(this.dir,'target')) // 0.3.0
    return {target:previous && newer(previous,version) ? previous : version,started:0,workers:[]}
  }
  target() { return this.plan().target }

  // Pass only the current preview grants through a controlled exec. The
  // replacement process keeps its PID. An unrelated launch gets fresh routes.
  handoff(routes:unknown) {
    write(join(this.dir,'resume.json'),JSON.stringify({pid:process.pid,expires:Date.now()+60_000,routes}))
  }
  resume() {
    const path = join(this.dir,'resume.json')
    const saved = read(path)
    if (!saved) return
    rmSync(path)
    const {pid,expires,routes} = JSON.parse(saved)
    if (pid === process.pid && Date.now() < expires && Array.isArray(routes)) return routes
  }

  private schedule(available:string, initiator?:string, release?:ReleaseInfo) {
    const lock = acquire(join(this.dir,'requesting'))
    if (!lock) throw new HttpError(409,'Another update request is in progress.')
    try {
      const state = this.versions()
      if (state.running || !newer(available,state.target)) return state.target
      const workers = state.workers.filter(w => w.online && (w.automatic || w.id === initiator)
        && w.version && newer(available,w.version)).map(w => w.id)
      const plan:Rollout = {target:available, started:Date.now(), workers, release}
      if (!lock.valid()) throw new HttpError(409,'The update request expired.')
      write(join(this.dir,'rollout.json'), JSON.stringify(plan))
      return plan.target
    } finally { lock.release() }
  }
  async upgrade(confirm:boolean, initiator?:string) {
    this.checking ??= latest().finally(() => { this.checking = undefined })
    const available = await this.checking
    const target = confirm ? this.schedule(available, initiator) : this.target()
    return {available,target,requested:confirm}
  }
  report(id:string, {version,automatic,phase,reason,image}:Report) {
    newer(version,version)
    if (!states.includes(phase) || typeof automatic !== 'boolean') throw new Error('Invalid update status')
    if (phase !== 'waiting for idle' || typeof reason !== 'string' || reason.length > 100) reason = undefined
    if (image !== true || (phase !== 'downloading' && phase !== 'failed')) image = undefined
    write(join(this.dir,'versions',id),JSON.stringify({version,automatic,phase,reason,image,seen:Date.now()}))
  }
  versions(plan = this.plan()) {
    const {target,started} = plan
    const status = (id:string,name:string) => {
      const row = read(join(this.dir,'versions',id))
      const report:Report|undefined = row ? JSON.parse(row) : undefined
      const online = !!report && report.seen > Date.now() - 4 * interval
      const behind = !!report && newer(target,report.version)
      const phase = report?.phase === 'current' && behind ? 'available' : report?.phase
      return {id,name,...report,phase,online,behind,queued:false}
    }
    const server = status('server',hostname())
    const workers = this.devices.list().filter(d => d.role === 'worker' && d.expiresAt > Date.now())
      .map(d => status(d.id,d.name))
    const running = newer(target,server.version ?? version)
    // Revocation removes a machine, losing contact does not. Reconstruct the
    // barrier from durable reports, never a successful download or elapsed time.
    const byId = new Map(workers.map(w => [w.id,w]))
    const pending = running ? plan.workers.filter(id => {
      const worker = byId.get(id)
      return worker && (!worker.online || worker.behind || worker.phase !== 'current' || worker.seen! < started)
    }) : []
    const next = running ? pending[0] ?? 'server' : undefined
    server.queued = running && next !== 'server'
    for (const id of pending.slice(1)) byId.get(id)!.queued = true
    const serverApproved = server.automatic || read(join(this.dir,'sync-server')) === target
    return {target,server,workers,running,next,serverApproved,started}
  }

  heartbeat(id:string, report:Report) {
    this.report(id,report)
    if (this.phases.get(id) !== report.phase) {
      record('update.phase',{source:'server',deviceId:id === 'server' ? undefined : id,
        phase:report.phase.replaceAll(' ','_'),version:report.version,outcome:report.phase === 'failed' ? 'error' : 'ok'})
      this.phases.set(id,report.phase)
    }
    const {running,next,target,workers} = this.versions()
    // Sample all workers from the server's own heartbeat, including those
    // without a sharing link. Drop departed devices from the in-memory set.
    if (id === 'server') {
      const online = new Map(workers.map(w => [w.id,w.online]))
      for (const key of this.phases.keys()) if (key !== 'server' && !online.get(key)) {
        this.phases.delete(key)
        if (online.has(key)) record('update.connection',{source:'server',deviceId:key,outcome:'error',reason:'offline'})
      }
    }
    return !running || next === id ? target : report.version
  }

  async studio(device:Device, op:string, input:Record<string,unknown>) {
    const admin = device.admin === true
    if (op === 'updates.start') {
      if (!admin) throw new HttpError(403,'An administrator invitation is required to start updates.')
      if (typeof input.version !== 'string' || Object.keys(input).length !== 1)
        throw new HttpError(400,'Expected the displayed release version.')
      const current = this.versions()
      if (!current.running) {
        const release = await this.feed.check(true)
        if (!release.available || release.available !== input.version || !newer(release.available,current.target))
          throw new HttpError(409,release.error ?? 'The release changed. Review the latest version before updating.')
        if (!this.devices.active(device.id)) throw new HttpError(401,'Pair again with a new code.')
        this.schedule(release.available,undefined,release)
      }
      if (this.target() !== input.version) throw new HttpError(409,'Another release is already in progress.')
      // A Studio administrator approves this server for this version only.
      write(join(this.dir,'sync-server'),input.version)
    } else if (input.active === true) this.gateway.interaction()
    let plan = this.plan()
    let state = this.versions(plan)
    let release = state.running ? plan.release : undefined
    if (!release) {
      release = await this.feed.check()
      plan = this.plan()
      state = this.versions(plan)
      if (state.running && release.available !== plan.target) release = plan.release ?? {
        available:plan.target,checkedAt:plan.started,url:'https://github.com/schlessera/agentic-design/releases/tag/v' + plan.target,
      }
    }
    const offer = state.running ? (!state.serverApproved ? state.target : undefined)
      : release.available && newer(release.available,state.target) ? release.available : undefined
    return {...state,admin,release,offer}
  }

  async remote(device:Device,path:string,body:any) {
    if (path === '/network/versions') return this.versions()
    if (device.role !== 'worker') throw new HttpError(403,'Requires a worker invitation')
    if (path === '/network/upgrade') return this.upgrade(body.confirm === true,device.id)
    return {target:this.heartbeat(device.id,body)}
  }
}

// Sending builds to another machine doesn't require a local engine. Look for
// actual local use, including builds completed before we recorded a marker.
function previewHost(home:string, fleet?:Fleet) {
  return existsSync(join(home,'network/preview-images/used')) ||
    !!fleet?.devices.list().some(d => d.role === 'worker' && d.builds && d.expiresAt > Date.now())
}
async function needsImage(home:string,fleet?:Fleet) {
  if (previewHost(home,fleet)) return true
  if (!existsSync(join(home,'design.sqlite'))) return false
  const {stdout} = await run(process.env.DESIGN_BIN!,['__preview_needed'],{
    timeout:8000,env:{...process.env,DESIGN_HOME:home,DESIGN_SKIP_UPGRADE:'1'},
  })
  if (!/^(true|false)$/.test(stdout.trim())) throw new Error('Cannot determine local preview usage')
  return stdout.trim() === 'true'
}

export function pendingPreview(home:string) {
  const dir = join(home,'network/preview-images')
  return !existsSync(join(dir,version+'.json')) &&
    (existsSync(join(dir,'required')) || read(join(home,'network/active')) === version)
}

function readImage(path:string):Image|undefined {
  const stat = lstatSync(path,{throwIfNoEntry:false})
  if (!stat?.isFile() || stat.size > 4096 || stat.uid !== process.geteuid?.() || stat.mode & 0o077 || stat.nlink !== 1)
    return
  const raw = read(path)
  if (raw) {
    try {
      const {id,digest} = JSON.parse(raw)
      // Rust rejects extra and duplicate fields, including in hand-edited pins.
      if (JSON.stringify({digest,id}) === raw) return {digest,id}
    } catch { /* Recreate an invalid pin. */ }
  }
}

async function verifyPreview(home:string,target:string,image:Image,signal?:AbortSignal) {
  const pin = readImage(join(home,'network/preview-images',target+'.json'))
  if (pin?.digest !== image.digest || pin.id !== image.id) throw new Error('Staged preview image record changed')
  await verifyImage(image,signal)
}

// Each binary reads only its own receipt. A failed stage must never change
// which image an existing service can use, even while it waits for idle.
export async function preparePreview(home:string,target:string,signal?:AbortSignal):Promise<Image> {
  const network = join(home,'network')
  const dir = join(network,'preview-images')
  for (const path of [network,dir]) {
    mkdirSync(path,{recursive:true,mode:0o700})
    const stat = lstatSync(path)
    if (!stat.isDirectory() || stat.uid !== process.geteuid?.() || stat.mode & 0o077)
      throw new Error('Expected private preview image directories')
  }
  const receipt = join(dir,target+'.json')
  const current = target === version
  if (current) {
    // Updaters before 0.7.1 could only install the npm pair. Guard this first
    // boot against a mismatched legacy tag until the image is ready.
    write(join(dir,'required'),'')
    const image = readImage(receipt)
    if (image) {
      try {
        await verifyImage(image,signal)
        return image
      } catch { signal?.throwIfAborted() } // Recreate a missing or invalid pin.
    }
  }
  const runtime = current ? process.env.DESIGN_ROOT! : join(network,'releases',target,'runtime')
  const image = await prepareImage(runtime,signal)
  signal?.throwIfAborted()
  write(receipt,JSON.stringify(image))
  return image
}

// Keep other CLI processes from starting an old service between the guarded
// drain and activation. Rust checks this marker under its startup lock.
async function switchIdle(home:string, target:string, permitted?:()=>Promise<boolean>) {
  const marker = join(home,'network','switching')
  const lock = acquire(marker)
  if (!lock) return 'Another update is in progress'
  try {
    const binary = process.env.DESIGN_BIN!
    const path = join(home,'network','active')
    const previous = read(path)
    if (previous && newer(previous,target)) throw new Error('A newer release is already active')
    const {stdout} = await run(binary,['call','service.drain','{}'],{timeout:8000})
    const status = JSON.parse(stdout)
    if (!status.ready) return String(status.reason || 'Service is busy')
    if (permitted && !await permitted()) return 'Waiting for the server'
    if (!lock.valid()) return 'The update window expired'
    await run(binary,['stop'],{timeout:15_000})
    if (!lock.valid()) throw new Error('The update window expired')
    if (previous && previous !== target) write(join(home,'network','previous'),previous)
    write(path,target)
  } finally {
    lock.release()
  }
}

// A release that cannot be removed must not fail the update that replaced it.
async function clean(home:string) {
  try { await retire(home) }
  catch (error) { console.error('Could not remove old releases.',(error as Error).message) }
}

function restart(port?:string,workerSession?:string) {
  const launcher = process.env.DESIGN_LAUNCHER || process.env.DESIGN_BIN!
  const root = process.env.DESIGN_LAUNCHER_ROOT || process.env.DESIGN_ROOT!
  const env = {...process.env, DESIGN_ROOT:root} as Record<string,string>
  delete env.DESIGN_SKIP_UPGRADE
  // Continue the drained worker connection across exec without waiting for
  // its old lease to expire. Starting a second worker gets a fresh session.
  if (workerSession) env.DESIGN_WORKER_SESSION = workerSession
  const args = process.argv.slice(2)
  if (port) args.push('--port',port)
  process.execve!(launcher,[launcher,...args],env)
}

export async function action(home:string, command:string, apply:boolean, profile?:Profile) {
  const local = !profile
  const fleet = local ? new Fleet(home) : undefined
  if (command === 'versions') return fleet ? fleet.versions() : rpc(profile!,'/network/versions',{})
  const output = command === 'upgrade'
    ? fleet ? await fleet.upgrade(apply) : await rpc(profile!,'/network/upgrade',{confirm:apply})
    : fleet ? fleet.versions() : await rpc(profile!,'/network/versions',{})
  const target = output.target
  if (!newer(target,version) || !apply) return {...output,installed:version}
  if (profile?.device.role === 'client') {
    // A client may share its home with a worker, so don't skip the queue.
    if (output.running) throw new Error('Wait for the server update to finish before syncing a client.')
    await stage(home,target)
    if (await needsImage(home)) await verifyPreview(home,target,await preparePreview(home,target))
    const busy = await switchIdle(home,target)
    if (busy) throw new Error(busy + '. Finish active work before updating this client.')
    await clean(home)
    return {installed:target,restart:'Reopen any running Studio or MCP clients'}
  }
  // Request one local sync even when this node has not opted into future rollouts.
  write(join(home,'network','sync-' + (profile?.device.id ?? 'server')),target)
  return {...output,installed:version,queued:target}
}

// A slow download must not interrupt Studio or prevent the next heartbeat.
// The daemon restarts through the same launcher and CLI arguments on activation.
export async function follow(home:string,automatic:boolean,signal:AbortSignal,source:Fleet|Profile,
  connector?:{session:string,begin():Promise<string|undefined>,resume():void}) {
  const fleet = source instanceof Fleet ? source : undefined
  const profile = source as Profile
  const id = fleet ? 'server' : profile.device.id
  const identity = fleet ? {source:'server'} : {source:'worker',deviceId:id}
  let phase:Phase = 'current'
  let preparing = false, initialized = false, cleaned = false, retryAfter = 0, disconnected = false
  let staged:{target:string,image?:Image}|undefined
  let image:true|undefined
  let reason:string|undefined
  const report = ():Report => ({version,phase,automatic,reason,image,seen:Date.now()})
  const heartbeat = async () => {
    if (fleet) return fleet.heartbeat(id,report())
    return (await rpc(profile,'/network/heartbeat',report(),15_000)).target as string
  }
  function failed(error:unknown,start:number) {
    if (signal.aborted) return
    phase = 'failed'
    staged = undefined
    record('update.stage',{...identity,outcome:'error',durationMs:performance.now()-start,reason:failure(error)})
    retryAfter = Date.now() + 60_000
    console.error(image ? 'Preview image update failed.' : 'Update failed.','Retrying in one minute.',(error as Error).message)
  }
  function prepare(target:string) {
    const start = performance.now()
    preparing = true
    phase = 'downloading'
    image = undefined
    reason = undefined
    const boot = target === version
    const work = async () => {
      if (!boot) await stage(home,target)
      signal.throwIfAborted()
      let pin:Image|undefined
      if (boot || await needsImage(home,fleet)) {
        image = true
        pin = await preparePreview(home,target,signal)
        image = undefined
      }
      if (boot) {
        initialized = true
        phase = 'current'
      } else staged = {target,image:pin}
      if (!boot || pin) record('update.stage',{...identity,outcome:'ok',durationMs:performance.now()-start})
    }
    void work().catch(error => failed(error,start)).finally(() => { preparing = false })
  }
  // A pre-0.7.1 launcher has already switched binaries. Report progress to
  // its coordinator using the original phases until this host is ready.
  async function bootstrap() {
    const start = performance.now()
    try {
      if (await needsImage(home,fleet)) prepare(version)
      else {
        initialized = true
        phase = 'current'
        image = undefined
      }
    } catch (error) { failed(error,start) }
  }
  await bootstrap()
  while (!signal.aborted) {
    try {
      const target = await heartbeat()
      const requested = read(join(home,'network','sync-' + id)) === target
      if (disconnected) {
        record('update.connection',{...identity,outcome:'ok'})
        console.error('Reconnected to the design server.')
      }
      disconnected = false
      const updating = newer(target,version) && (automatic || requested)
      if (preparing || Date.now() < retryAfter) {
        // Keep sending heartbeats throughout builds and backoff.
      } else if (!updating) {
        if (!initialized || fleet && pendingPreview(home) && previewHost(home,fleet)) await bootstrap()
        else {
          phase = newer(target,version) ? 'available' : 'current'
          // This release has started and reached its server, so the update succeeded.
          if (!cleaned && read(join(home,'network','active')) === version) {
            cleaned = true
            void clean(home)
          }
        }
      } else if (staged?.target === target && (staged.image || !previewHost(home,fleet))) {
        if (staged.image) {
          // A prune during the idle wait must not stop a working service.
          const start = performance.now()
          try { await verifyPreview(home,target,staged.image,signal) }
          catch (error) {
            image = true
            failed(error,start)
            await heartbeat()
            continue
          }
        }
        phase = 'waiting for idle'
        reason = fleet ? fleet.gateway.begin() : await connector?.begin()
        try {
          if (!reason && !signal.aborted) {
            reason = await switchIdle(home,target,async () => {
              phase = 'restarting'
              if (await heartbeat() !== target || signal.aborted) return false
              fleet?.gateway.beforeRestart?.()
              return true
            })
            if (!reason && !signal.aborted) restart(fleet?.port,connector?.session)
          }
          if (reason) {
            phase = 'waiting for idle'
            await heartbeat()
          }
        } finally {
          fleet?.gateway.resume()
          connector?.resume()
        }
      } else {
        prepare(target)
        await heartbeat()
      }
    } catch (error) {
      if (error instanceof HttpError && [401,403].includes(error.status)) throw error
      if (['restarting','waiting for idle'].includes(phase)) {
        phase = 'waiting for idle'
        reason = 'Update interrupted · retrying'
      }
      if (!disconnected) {
        record('update.connection',{...identity,outcome:'error',reason:failure(error)})
        console.error('Update check failed. Retrying.',(error as Error).message)
      }
      disconnected = true
    }
    await sleep(interval,undefined,{signal}).catch(() => {})
  }
}
