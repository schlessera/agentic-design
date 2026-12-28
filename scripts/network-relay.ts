import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod/v4'
import type { Device, Devices } from './network-auth.ts'
import type { LocalShare, Work } from './network-origin.ts'
import { failure, record } from './network-logs.ts'
import { HttpError } from './network-transport.ts'
import limits from './limits.json' with {type:'json'}

// A worker initiates every connection. Requests belong to one device, one
// process and one grant. Never put a dispatched write back in the queue.
const ticket = () => randomBytes(16).toString('hex')
const hex = z.string().regex(/^[0-9a-f]{32}$/)
const grant = z.strictObject({
  id:z.string().regex(/^w-[0-9a-f]{32}-[0-9a-f]{32}$/), taskId:hex, allowApply:z.boolean(),
})
const poll = z.strictObject({
  session:hex, shares:z.array(grant).max(64), running:z.array(hex).max(8),
})
const reply = z.strictObject({session:hex, requestId:hex, result:z.unknown().optional(), error:z.string().max(4096).optional()})
const view = z.looseObject({
  feature:z.string().optional(), standalone:z.boolean().optional(), decision:z.string().optional(), lockedId:hex.nullish(),
  autoDelivery:z.boolean().optional(),previewBuild:z.object({server:z.string(),profile:z.string()}).optional(),
  id:hex, name:z.string(), checkout:z.string(), story:z.string(), host:z.enum(['cli','t3','pi']),
  events:z.array(z.looseObject({id:hex,text:z.string()})), revisions:z.array(z.looseObject({id:hex,label:z.string()})),
})
const snapshot = z.strictObject({share:grant,task:view})
function parse(saved:string) {
  try { return snapshot.parse(JSON.parse(saved)) } catch { return }
}
const absent = () => new HttpError(404,'This worker task is no longer shared.')
const offline = () => new HttpError(503,'Worker disconnected. Check the task on reconnect before retrying.')
const lease = 8_000
type Entry = {
  share:LocalShare, task?:z.infer<typeof view>, saved?:string, refreshed?:number, fetching?:boolean,
  sequence?:number, failed?:boolean, published?:boolean, lastFull?:number, reads?:Map<string,Promise<any>>,
}
type Pending = {
  entry:Entry, owner?:string, work:Work, sent?:number, finish:(err?:Error,result?:any)=>void,
}
type Link = {
  device:Device, session?:string, seen:number, wake?:()=>void, draining?:boolean,
  entries:Map<string,Entry>, requests:Map<string,Pending>,
}

export class Relay {
  private readonly dir:string
  private readonly devices:Devices
  private readonly links = new Map<string,Link>()
  private readonly timer:NodeJS.Timeout
  private sequence = 0

  constructor(home:string,devices:Devices) {
    this.devices = devices
    this.dir = join(home,'network','shared')
    mkdirSync(this.dir,{mode:0o700,recursive:true})
    // Persist only reviewer snapshots, never in-flight commands or private
    // service capabilities. An independent restart begins with everyone offline.
    const devicesById = new Map(devices.list().filter(d=>d.share).map(d=>[d.id,d]))
    for (const id of readdirSync(this.dir)) {
      if (/^\.[0-9a-f]{32}$/.test(id)) {
        // An interrupted write leaves its private copy behind.
        const path = join(this.dir,id)
        if (Date.now() - (statSync(path,{throwIfNoEntry:false})?.mtimeMs ?? Infinity) > 60_000) rmSync(path,{force:true})
        continue
      }
      if (!grant.shape.id.safeParse(id).success) continue
      const device = devicesById.get(id.split('-')[1])
      if (!device || !devices.active(device.id)) { rmSync(join(this.dir,id),{force:true}); continue }
      const saved = readFileSync(join(this.dir,id),'utf8')
      const parsed = parse(saved)
      if (parsed?.share.id !== id || parsed.task.id !== parsed.share.taskId) {
        // This is only a copy for an offline worker, which sends it again when
        // it connects. One damaged copy must not keep every project offline.
        record('worker.snapshot',{source:'server',taskId:id,deviceId:device.id,outcome:'error',reason:'invalid'})
        console.error('Removed the damaged copy of shared task ' + id + '. It returns when its worker connects.')
        rmSync(join(this.dir,id),{force:true})
        continue
      }
      const {share,task} = parsed
      this.link(device).entries.set(id,{share,task,saved})
    }
    this.timer = setInterval(()=>this.expire(),1000).unref()
  }

  private link(device:Device) {
    let link = this.links.get(device.id)
    if (!link) {
      link = {device,seen:0,entries:new Map(),requests:new Map()}
      this.links.set(device.id,link)
    }
    return link
  }
  private disconnect(link:Link,reason:'revoked'|'timeout'|'shutdown'|'leave') {
    if (link.session) record('worker.disconnected',{source:'server',deviceId:link.device.id,reason,
      count:link.requests.size,outcome:reason === 'timeout' ? 'error' : 'ok'})
    link.session = undefined
    link.wake?.()
    for (const job of link.requests.values()) job.finish(offline())
  }
  private remove(link:Link,id:string) {
    if (!link.entries.delete(id)) return
    for (const job of link.requests.values()) if (job.entry.share.id === id) job.finish(absent())
    rmSync(join(this.dir,id),{force:true})
  }
  private expire() {
    for (const [id,link] of this.links) {
      if (!this.devices.active(id)) {
        this.disconnect(link,'revoked')
        for (const key of link.entries.keys()) this.remove(link,key)
        this.links.delete(id)
      } else if (link.session && Date.now() - link.seen > lease) this.disconnect(link,'timeout')
    }
  }
  close() {
    clearInterval(this.timer)
    for (const link of this.links.values()) this.disconnect(link,'shutdown')
  }
  busy() {
    for (const link of this.links.values()) {
      for (const job of link.requests.values()) if (job.owner) return true
    }
    return false
  }

  private request(link:Link,entry:Entry,work:Work,owner?:string) {
    if (!link.session || link.draining) throw offline()
    if (link.requests.size >= 128) throw new HttpError(429,'Worker queue full. Retry shortly.')
    const requestId = ticket()
    const started = performance.now()
    return new Promise<any>((resolve,reject) => {
      const finish = (error?:Error,result?:any) => {
        clearTimeout(timeout)
        const sent = link.requests.get(requestId)?.sent
        link.requests.delete(requestId)
        const durationMs = performance.now() - started
        if (owner && (error || durationMs >= 1000 || work.kind !== 'asset' && work.op !== 'task.get')) {
          record('worker.relay',{source:'server',taskId:entry.share.id,deviceId:link.device.id,
            requestId:work.kind === 'asset' ? undefined : work.traceId,
            op:work.kind === 'asset' ? 'network.asset' : work.op,
            durationMs,queueMs:sent === undefined ? durationMs : sent-started,
            outcome:error ? 'error' : 'ok',reason:error && failure(error)})
        }
        if (error) reject(error)
        else resolve(result)
      }
      const timeout = setTimeout(()=>finish(new HttpError(504,'Worker response timed out. Inspect the task before retrying.')),
        (work.kind === 'asset' ? limits.asset : limits.relay) * 1000)
      link.requests.set(requestId,{entry,owner,work,finish})
      link.wake?.()
    })
  }
  private remember(entry:Entry,result:unknown,sequence:number) {
    // A slower, earlier poll must not replace a more recent view or receipt.
    if (sequence < (entry.sequence ?? 0)) return
    const task = view.parse(result)
    if (task.id !== entry.share.taskId) throw absent()
    const saved = JSON.stringify({share:entry.share,task})
    if (entry.saved !== saved) {
      const tmp = join(this.dir,'.' + ticket())
      writeFileSync(tmp,saved,{mode:0o600,flag:'wx'})
      renameSync(tmp,join(this.dir,entry.share.id))
      entry.saved = saved
      entry.task = task
    }
    entry.refreshed = Date.now()
    entry.lastFull = entry.refreshed
    entry.published = true
    entry.sequence = sequence
  }
  private refresh(link:Link,entry:Entry) {
    if (!link.session || link.draining || entry.fetching || link.requests.size >= 64) return
    entry.fetching = true
    entry.refreshed = Date.now()
    const sequence = ++this.sequence
    const cursor = entry.task?.cursor
    const ifCursor = entry.published && Date.now() - (entry.lastFull ?? 0) < 60_000 &&
      typeof cursor === 'string' && /^[a-f0-9]{64}$/.test(cursor) ? cursor : ''
    this.request(link,entry,{kind:'studio',op:'task.get',input:{taskId:entry.share.id,watch:false},ifCursor})
      .then(result=>{
        if (!ifCursor || result?.unchanged !== true || result.cursor !== ifCursor)
          this.remember(entry,result,sequence)
        entry.failed = false
      })
      .catch(error=>{
        // Keep the last complete view. The next listing retries, log once per outage.
        if (link.session && !entry.failed) record('worker.refresh',{source:'server',deviceId:link.device.id,
          taskId:entry.share.id,outcome:'error',reason:failure(error)})
        entry.failed = true
      })
      .finally(()=>{entry.fetching = false})
  }
  private project(link:Link,entry:Entry,task:z.infer<typeof view>) {
    const {share} = entry
    if (task.id !== share.taskId) throw absent()
    const online = !!link.session && !link.draining
    return {...task,id:share.id,connected:online && task.connected,
      worker:{id:link.device.id,name:link.device.name,taskId:share.taskId,online,allowApply:share.allowApply}}
  }
  list(checkout?:string) {
    this.expire()
    const tasks = []
    for (const link of this.links.values()) for (const entry of link.entries.values()) {
      if (checkout !== undefined && entry.task && entry.task.checkout !== (checkout.replace(/\/+$/,'') || '/')) continue
      if (Date.now() - (entry.refreshed ?? 0) > 5000) this.refresh(link,entry)
      if (entry.task) tasks.push(this.project(link,entry,entry.task))
    }
    return tasks
  }
  async call(id:string,work:Work,owner:string) {
    this.expire()
    const link = this.links.get(id.split('-')[1])
    const entry = link?.entries.get(id)
    if (!link || !entry) throw absent()
    const get = work.kind !== 'asset' && work.op === 'task.get'
    if (get && (!link.session || link.draining) && entry.task) return this.project(link,entry,entry.task)
    // Reuse only equivalent concurrent browser polls from the same authorized
    // reviewer. Explicit refreshes and reads following writes always go through.
    if (get && work.kind === 'studio' && work.ifCursor && Object.keys(work.input).length === 1 &&
        work.input.taskId === id && /^[a-f0-9]{64}$/.test(work.ifCursor)) {
      const key = owner + ':' + work.ifCursor
      const reads = entry.reads ??= new Map()
      const active = reads.get(key)
      if (active) return active
      const pending = this.dispatch(link,entry,work,owner,get)
      reads.set(key,pending)
      try { return await pending } finally { reads.delete(key) }
    }
    if (work.kind !== 'asset') entry.reads = undefined
    try { return await this.dispatch(link,entry,work,owner,get) }
    finally { if (!get && work.kind !== 'asset') entry.reads = undefined }
  }

  private async dispatch(link:Link,entry:Entry,work:Work,owner:string,get:boolean) {
    const sequence = ++this.sequence
    const result = await this.request(link,entry,work,owner)
    if (work.kind === 'asset') return result
    if (get && work.kind === 'studio' && work.ifCursor && result?.unchanged === true && result.cursor === work.ifCursor) {
      if (entry.task && (!link.session || link.draining)) return this.project(link,entry,entry.task)
      entry.refreshed = Date.now()
      return {unchanged:true,cursor:work.ifCursor,worker:{online:true}}
    }
    if (get || result?.id === entry.share.taskId && Array.isArray(result.revisions)) {
      if (work.kind === 'studio') this.remember(entry,result,sequence)
      return this.project(link,entry,view.parse(result))
    }
    if (entry.task && (work.op === 'feedback.submit' || work.op === 'feedback.reply')) {
      // Include acknowledged messages even if the worker shuts down before
      // Studio's next poll. The worker's durable event ID deduplicates retries.
      const {events} = entry.task
      const index = events.findIndex(e=>e.id === result.id)
      const next = index < 0 ? [...events,result] : events.map((e,i)=>i === index ? result : e)
      this.remember(entry,{...entry.task,events:next},++this.sequence)
    }
    if (result?.taskId === entry.share.taskId) result.taskId = entry.share.id
    return result
  }

  async worker(device:Device,action:string,body:unknown,signal:AbortSignal) {
    if (device.role !== 'worker' || !device.share) throw new HttpError(403,'Requires a worker invitation with --share')
    this.expire()
    const link = this.link(device)
    if (action === 'link') {
      const {id} = grant.pick({id:true}).parse(body)
      if (!id.startsWith('w-' + device.id + '-')) throw absent()
      if (!link.session || link.draining) return {status:'offline'}
      const entry = link.entries.get(id)
      if (!entry) link.wake?.() // Pick up a newly issued grant immediately.
      else if (!entry.published) this.refresh(link,entry)
      return {status:entry?.published ? 'ready' : 'pending'}
    }
    if (action === 'remove') {
      const {id} = grant.pick({id:true}).parse(body)
      this.remove(link,id)
      return {}
    }
    if (action === 'drain' || action === 'leave') {
      const {session} = poll.pick({session:true}).parse(body)
      if (session !== link.session) return {}
      if (action === 'leave') this.disconnect(link,'leave')
      else {
        link.draining = true
        link.seen = Date.now()
        for (const job of link.requests.values()) if (!job.sent) job.finish(offline())
      }
      return {}
    }
    if (action === 'result') {
      const {session,requestId,result,error} = reply.parse(body)
      const pending = link.requests.get(requestId)
      if (link.session !== session || !pending?.sent) throw absent()
      if (pending.owner && !this.devices.active(pending.owner)) pending.finish(new HttpError(401,'Device revoked'))
      else if (error !== undefined) pending.finish(new HttpError(409,error))
      else pending.finish(undefined,result)
      return {}
    }
    if (action !== 'poll') throw absent()
    const {session,shares,running} = poll.parse(body)
    if (link.session && link.session !== session || link.wake)
      throw new HttpError(409,'This sharing worker is already running.')
    if (shares.some(s=>!s.id.startsWith('w-' + device.id + '-')) || new Set(shares.map(s=>s.id)).size !== shares.length)
      throw absent()
    for (const share of shares) {
      const existing = link.entries.get(share.id)?.share
      if (existing && (existing.taskId !== share.taskId || existing.allowApply !== share.allowApply)) throw absent()
    }
    const joined = link.session !== session
    if (joined) record('worker.connected',{source:'server',deviceId:device.id,count:shares.length,outcome:'ok'})
    link.draining = false
    link.session = session
    link.seen = Date.now()
    for (const id of link.entries.keys()) if (!shares.some(s=>s.id === id)) this.remove(link,id)
    for (const share of shares) {
      const entry = link.entries.get(share.id) ?? {share}
      link.entries.set(share.id,entry)
      if (joined) entry.published = false
      if (joined || !entry.task && Date.now() - (entry.refreshed ?? 0) > 5000) this.refresh(link,entry)
    }
    // A lost response is ambiguous. Fail the caller and let it inspect
    // durable task state instead of resending a potentially completed action.
    for (const [id,job] of link.requests) if (job.sent && !running.includes(id)) job.finish(offline())
    const waiting = () => [...link.requests].filter(([,job])=>!job.sent)
    if (running.length >= 8 || !waiting().length) {
      await new Promise<void>(resolve=>{
        const wake = () => {
          clearTimeout(timer)
          signal.removeEventListener('abort',wake)
          link.wake = undefined
          resolve()
        }
        const timer = setTimeout(wake,running.length ? 300 : 1800)
        link.wake = wake
        signal.addEventListener('abort',wake,{once:true})
        if (signal.aborted) wake()
      })
    }
    if (signal.aborted || link.session !== session || !this.devices.active(device.id)) return {jobs:[]}
    const jobs = []
    let remaining = 12 * 1024 * 1024
    for (const [requestId,job] of waiting().slice(0,8-running.length)) {
      if (job.owner && !this.devices.active(job.owner)) { job.finish(new HttpError(401,'Device revoked')); continue }
      // A single upload can already fill a request. Leave the overflow
      // queued rather than handing out a batch the connector cannot read.
      remaining -= Buffer.byteLength(JSON.stringify(job.work)) + 256
      if (jobs.length && remaining < 0) break
      job.sent = performance.now()
      jobs.push({requestId,id:job.entry.share.id,work:job.work})
    }
    return {jobs}
  }
}
