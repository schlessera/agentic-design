import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import type { Device, Devices } from './network-auth.ts'
import { maxUpload, readRequest, response } from './network-build-protocol.ts'
import { pack, unpack } from './network-bundle.ts'
import { failure, record } from './network-logs.ts'
import { commandTimer, HttpError, json, readBody, run } from './network-transport.ts'
import { pendingPreview } from './network-update.ts'

type Stage = 'uploadMs'|'unpackMs'|'buildMs'|'packMs'
type BuildTrace = {taskId?:string,revisionId?:string,requestId?:string} & Partial<Record<Stage,number>>

// Never keep the uploaded project just because Docker cannot confirm a
// stop. The server-generated attempt ID alone is enough for the next boot.
async function stop(root:string,attempt:string,folder?:string) {
  if (folder) {
    // Docker may still be starting when its runner or gateway dies.
    // Retire the bind path so no late launch can mount this job.
    try { await rename(join(folder,'src'),join(folder,'interrupted-src')) }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
  }
  const marker = join(root,'retry-'+attempt)
  try { await run(process.env.DESIGN_BIN!,['__preview_stop',attempt],{timeout:20_000}) }
  catch (error) {
    await writeFile(marker,'',{mode:0o600})
    record('build.cleanup',{source:'server',outcome:'error',reason:failure(error)})
    console.error('Unable to clean an interrupted build. Restore Docker and restart the gateway.')
    return
  }
  await rm(marker,{force:true})
}

// Whether the gateway that created this folder still runs. In a container each
// gateway gets the same process ID, and after a restart any program can have it.
async function running(pid:number,folder:string) {
  if (pid === process.pid) return false
  try { process.kill(pid,0) }
  catch (err) { if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false }
  try {
    const {stdout} = await run('ps',['-o','lstart=','-p',String(pid)],{timeout:5000,env:{...process.env,LC_ALL:'C'}})
    // ps reports whole seconds.
    return !(Date.parse(stdout.trim()) > (await stat(folder)).mtimeMs + 2000)
  } catch { return true }
}

// Only the fixed Rust Docker runner receives the unpacked source. It reads
// settings from the job directory, and treats EOF on stdin as cancellation.
async function execute(folder:string,attempt:string,signal:AbortSignal,requestId:string) {
  signal.throwIfAborted()
  const done = commandTimer('design','__preview_build',2,requestId)
  const child = spawn(process.env.DESIGN_BIN!,['__preview_build',attempt],{
    cwd:folder, stdio:['pipe','pipe','pipe'],env:{...process.env,DESIGN_REQUEST_ID:requestId},
  })
  const cancel = () => child.stdin.end()
  signal.addEventListener('abort',cancel,{once:true})
  const stdout:Buffer[] = []
  let size = 0, error = ''
  child.stdin.on('error',()=>{})
  child.stdout.on('data',chunk=>{
    size += chunk.length
    if (size <= 4 * 1024 * 1024) stdout.push(chunk)
    else cancel()
  })
  child.stderr.setEncoding('utf8').on('data',chunk=>{error=(error+chunk).slice(-4096)})
  try {
    const [code] = await once(child,'close').catch(error => { done(error); throw error })
    done(code === 0 ? undefined : {status:code})
    if (code === null || existsSync(join(folder,'stop-pending'))) await stop(dirname(folder),attempt,folder)
    signal.throwIfAborted()
    if (code !== 0) throw new Error(error.trim() || 'Server container build interrupted')
    if (size > 4 * 1024 * 1024) throw new Error('Preview catalog too large')
    return JSON.parse(Buffer.concat(stdout).toString())
  } finally { signal.removeEventListener('abort',cancel) }
}

export class BuildServer {
  private readonly root:string
  private readonly devices:Devices
  private readonly active = new Set<AbortController>()
  private closing = false

  constructor(home:string,devices:Devices) {
    this.root = join(home,'network','build-jobs')
    this.devices = devices
  }
  async recover() {
    await mkdir(this.root,{recursive:true,mode:0o700})
    for (const name of await readdir(this.root)) {
      const retry = /^retry-([a-f0-9]{32})$/.exec(name)
      if (retry) {
        await stop(this.root,retry[1])
        continue
      }
      const match = /^(\d+)-([a-f0-9]{32})$/.exec(name)
      if (!match) continue
      const folder = join(this.root,name)
      if (await running(Number(match[1]),folder)) continue
      try { await stop(this.root,match[2],folder) }
      finally { await rm(folder,{recursive:true,force:true,maxRetries:3}) }
    }
  }
  busy() { return this.active.size !== 0 }
  shutdown() {
    this.closing = true
    for (const job of this.active) job.abort(new Error('Preview server shutting down'))
  }

  async handle(device:Device,req:IncomingMessage,res:ServerResponse,trace:BuildTrace = {}) {
    const requestId = trace.requestId ?? randomBytes(16).toString('hex')
    if (device.role !== 'worker' || !device.builds) throw new HttpError(403,'Requires a worker invitation with --builds')
    if (this.closing) throw new HttpError(503,'Preview server shutting down')
    if (pendingPreview(dirname(dirname(this.root))))
      throw new HttpError(503,'Server Docker image is not ready. Check the update status and retry shortly.')
    res.setHeader('content-type','application/json')
    if (req.url === '/network/build/check') {
      await json(req,1024)
      res.end(JSON.stringify({protocol:1,deviceId:device.id}))
      return
    }
    if (this.active.size >= 2) throw new HttpError(429,'Both server build slots are busy. Retry shortly.')
    const controller = new AbortController()
    const {signal} = controller
    this.active.add(controller)
    const cancel = () => controller.abort(new Error('Preview client disconnected'))
    res.once('close',cancel)
    const check = () => {
      try { if (this.devices.active(device.id)) return } catch { /* Treat unreadable permissions as revoked. */ }
      controller.abort(new HttpError(401,'Build device revoked or expired'))
    }
    const timer = setInterval(check,500).unref()
    const attempt = randomBytes(16).toString('hex')
    const folder = join(this.root,process.pid + '-' + attempt)
    async function measure<T>(stage:Stage, run:()=>Promise<T>) {
      const start = performance.now()
      try { return await run() }
      finally { trace[stage] = performance.now()-start }
    }
    try {
      const {job,settings,bytes} = await measure('uploadMs',async () => readRequest(await readBody(req,maxUpload)))
      trace.taskId = job.taskId
      trace.revisionId = job.revisionId
      check()
      signal.throwIfAborted()
      await measure('unpackMs',async () => {
        await mkdir(folder,{mode:0o700})
        await unpack(bytes,join(folder,'src'),'source')
        await writeFile(join(folder,'request.json'),JSON.stringify(settings),{mode:0o600,flag:'wx'})
      })
      check()
      const output = await measure('buildMs',() => execute(folder,attempt,signal,requestId))
      const site = await measure('packMs',() => pack(join(folder,'site'),'site'))
      check()
      signal.throwIfAborted()
      res.end(JSON.stringify(response(job,output,site)))
    } finally {
      clearInterval(timer)
      res.off('close',cancel)
      try { await rm(folder,{recursive:true,force:true,maxRetries:3}) }
      finally { this.active.delete(controller) }
    }
  }
}
