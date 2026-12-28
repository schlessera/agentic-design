import { randomBytes } from 'node:crypto'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { loadProfile, Shares, type Profile } from './network-auth.ts'
import { failure, record } from './network-logs.ts'
import { Origin, workOperation, type Work } from './network-origin.ts'
import { Core, HttpError, limit, requestId as correlation, rpc } from './network-transport.ts'
import limits from './limits.json' with {type:'json'}

type Job = {requestId:string, id:string, work:Work}

export async function sharing(home:string,profile:Profile,args:string[]) {
  const shares = new Shares(home,profile.device)
  const [action,taskId,permission] = args
  if (action === 'shares' && args.length === 1) return shares.list()
  if (action === 'unshare' && args.length === 2) {
    // Withdraw local authority first even if the server is unreachable.
    const {id} = shares.remove(taskId)
    try { await rpc(profile,'/network/worker/remove',{id},5000) }
    catch {
      console.error('Local access removed. Reconnect the worker to remove the last saved view on the server.')
      return {id,removed:true,pending:true}
    }
    return {id,removed:true}
  }
  if (action !== 'share' || !(args.length === 2 || args.length === 3 && permission === '--allow-apply'))
    throw new Error('Usage: design worker NAME share TASK_ID [--allow-apply] | unshare TASK_ID | shares')
  shares.get(taskId)
  const task = await new Core(home).call('task.get',{taskId,watch:false})
  if (task.id !== taskId || task.options?.archive) throw new Error('Choose a local, editable design task')
  return shares.add(taskId,permission === '--allow-apply')
}

// An idle poll can wait during an upgrade. Work handed out by that poll must
// settle before re-exec, including delivery of the result to the server.
export class Connector {
  private readonly profile:Profile
  private readonly home:string
  private readonly shares:Shares
  private readonly origin:Origin
  readonly session = process.env.DESIGN_WORKER_SESSION ?? randomBytes(16).toString('hex')
  private readonly running = new Map<string,Promise<void>>()
  private paused = false
  private poll?:Promise<void>
  private known = new Set<string>()

  constructor(home:string,profile:Profile) {
    delete process.env.DESIGN_WORKER_SESSION
    this.home = home
    this.profile = profile
    this.shares = new Shares(home,profile.device)
    this.origin = new Origin(new Core(home))
  }
  async begin() {
    this.paused = true
    if (!this.running.size) await this.poll?.catch(()=>{})
    if (this.running.size) return 'Finishing shared task requests'
  }
  resume() { this.paused = false }

  private async respond({requestId,id,work}:Job) {
    const started = performance.now()
    const envelope = {session:this.session,requestId}
    let body
    try {
      // The server selects a grant, never a path or a local task. Re-read it
      // at dispatch to honor unshare even during an outstanding poll.
      const share = this.shares.list().find(s=>s.id === id)
      if (!share) throw new Error('This task is no longer shared')
      const result = await this.origin.execute(share,work)
      if (this.shares.get(share.taskId)?.id !== share.id) throw new Error('This task is no longer shared')
      body = {...envelope,result}
      if (Buffer.byteLength(JSON.stringify(body)) > limit) throw new Error('Shared response exceeds 64 MiB')
    } catch (error) {
      body = {...envelope,error:String((error as Error).message).slice(0,4096)}
    }
    const handled = performance.now()
    const trace = {source:'worker',deviceId:this.profile.device.id, taskId:id,op:workOperation(work),handlerMs:handled-started,
      requestId:work?.kind !== 'asset' ? correlation(work?.traceId) : undefined}
    try {
      await rpc(this.profile,'/network/worker/result',body,limits.asset * 1000)
      const durationMs = performance.now() - started
      if ('error' in body || durationMs >= 1000 || trace.requestId && work.kind !== 'asset' && work.op !== 'task.get')
        record('worker.response',{...trace,durationMs,outcome:'error' in body ? 'error' : 'ok'})
    }
    catch (error) {
      record('worker.response',{...trace,durationMs:performance.now()-started,outcome:'error',reason:failure(error)})
      console.error('Could not deliver a shared task response. Check task state before retrying.')
    }
  }

  private async receive(signal:AbortSignal) {
    const shares = this.shares.list()
    for (const id of this.known) if (!shares.some(s=>s.id === id)) this.origin.forget(id)
    this.known = new Set(shares.map(s=>s.id))
    const {jobs} = await rpc(this.profile,'/network/worker/poll',{
      session:this.session,shares,running:[...this.running.keys()],
    },6500)
    if (signal.aborted) return
    if (!Array.isArray(jobs) || jobs.length + this.running.size > 8) throw new Error('Invalid sharing response')
    for (const job of jobs as Job[]) {
      const key = job.requestId
      if (typeof key !== 'string' || !/^[a-f0-9]{32}$/.test(key) || this.running.has(key))
        throw new Error('Invalid shared task request')
      this.running.set(key,this.respond(job).finally(()=>{this.running.delete(key)}))
    }
  }

  async run(name:string,signal:AbortSignal) {
    let disconnected = false
    try {
      while (!signal.aborted) {
        const switching = statSync(join(this.home,'network/switching'),{throwIfNoEntry:false})
        if (this.paused || switching && Date.now() - switching.mtimeMs < limits.switching * 1000) {
          await sleep(100)
          continue
        }
        if (loadProfile(this.home,name).device.id !== this.profile.device.id) throw new Error('Worker profile changed')
        try {
          this.poll = this.receive(signal)
          await this.poll
          if (disconnected) {
            record('worker.connected',{source:'worker',deviceId:this.profile.device.id,outcome:'ok'})
            console.error('Reconnected shared tasks.')
          }
          disconnected = false
        } catch (error) {
          if (error instanceof HttpError && [401,403].includes(error.status)) throw error
          if (!disconnected) {
            record('worker.disconnected',{source:'worker',deviceId:this.profile.device.id,outcome:'error',reason:failure(error)})
            console.error('Sharing paused. Retrying.',(error as Error).message)
          }
          disconnected = true
          await sleep(1000)
        }
      }
    } finally {
      // Stop accepting new work but renew the existing lease until the last
      // verification or write has reported its result.
      while (this.running.size) {
        await rpc(this.profile,'/network/worker/drain',{session:this.session},3000).catch(()=>{})
        await Promise.race([Promise.all(this.running.values()),sleep(2000,undefined,{ref:false})])
      }
      await rpc(this.profile,'/network/worker/leave',{session:this.session},3000).catch(()=>{})
    }
  }
}
