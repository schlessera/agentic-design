import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import metadata from '../package.json' with {type:'json'}
import { Devices, type Device, type Profile } from './network-auth.ts'
import { latest, newer, stage } from './network-install.ts'
import { HttpError, rpc, run } from './network-transport.ts'

export const version = metadata.version
const interval = 5000
const states = ['current','available','downloading','waiting for idle','restarting','failed'] as const
type Phase = typeof states[number]
type Report = {version:string,phase:Phase,automatic:boolean,seen:number}

function read(path:string) {
  try { return readFileSync(path,'utf8').trim() }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}
function write(path:string, value:string) {
  const temp = path + '.' + randomUUID()
  writeFileSync(temp,value + '\n',{mode:0o600,flag:'wx'})
  renameSync(temp,path)
}

// The server chooses a single stable release. A worker can request a check or
// initiate a rollout, but cannot supply a package, URL, command or version.
export class Fleet {
  readonly home:string
  readonly dir:string
  readonly devices:Devices
  private checking?:Promise<string>
  constructor(home:string) {
    this.home = home
    this.devices = new Devices(home)
    this.dir = join(home,'network')
    mkdirSync(join(this.dir,'versions'),{recursive:true,mode:0o700})
  }
  target() {
    const target = read(join(this.dir,'target'))
    return target && newer(target,version) ? target : version
  }
  async upgrade(confirm:boolean) {
    this.checking ??= latest().finally(() => { this.checking = undefined })
    const available = await this.checking
    const before = this.target()
    const target = newer(available,before) ? available : before
    if (confirm && target !== before) write(join(this.dir,'target'),target)
    return {available,target:confirm ? target : before,requested:confirm}
  }
  report(id:string, {version,automatic,phase}:Report) {
    newer(version,version)
    if (!states.includes(phase) || typeof automatic !== 'boolean') throw new Error('Invalid update status')
    write(join(this.dir,'versions',id),JSON.stringify({version,automatic,phase,seen:Date.now()}))
  }
  versions() {
    const status = (id:string) => {
      const row = read(join(this.dir,'versions',id))
      const report:Report|undefined = row ? JSON.parse(row) : undefined
      const online = !!report && report.seen > Date.now() - 4 * interval
      const phase = report?.phase === 'current' && newer(this.target(),report.version) ? 'available' : report?.phase
      return {...report,phase,online}
    }
    const workers = this.devices.list().filter(d => d.role === 'worker' && d.expiresAt > Date.now())
      .map(d => ({name:d.name,id:d.id,...status(d.id)}))
    return {target:this.target(),server:status('server'),workers}
  }
  async remote(device:Device,path:string,body:any) {
    if (path === '/network/versions') return this.versions()
    if (device.role !== 'worker') throw new HttpError(403,'Requires a worker invitation')
    if (path === '/network/upgrade') return this.upgrade(body.confirm === true)
    this.report(device.id,body)
    return {target:this.target()}
  }
}

async function stopIdle(home:string) {
  if (!existsSync(join(home,'service.json'))) return true
  const binary = process.env.DESIGN_BIN!
  const {stdout} = await run(binary,['call','service.drain','{}'],{timeout:20_000})
  if (!JSON.parse(stdout).ready) return false
  await run(binary,['stop'],{timeout:15_000})
  return true
}

function activate(home:string, target:string) {
  const path = join(home,'network','active')
  const previous = read(path)
  if (previous && newer(previous,target)) throw new Error('A newer release is already active')
  write(path,target)
}

function restart(home:string, target:string) {
  const launcher = process.env.DESIGN_LAUNCHER || process.env.DESIGN_BIN!
  const root = process.env.DESIGN_LAUNCHER_ROOT || process.env.DESIGN_ROOT!
  const env = {...process.env, DESIGN_ROOT:root} as Record<string,string>
  delete env.DESIGN_SKIP_UPGRADE
  activate(home,target)
  process.execve!(launcher,[launcher,...process.argv.slice(2)],env)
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
    // Clients have no persistent process and apply the network target locally.
    await stage(home,target)
    if (!await stopIdle(home)) throw new Error('Finish active work before updating this client')
    activate(home,target)
    return {installed:target,restart:'Reopen any running Studio or MCP clients'}
  }
  // Request one local sync even when this node has not opted into future rollouts.
  write(join(home,'network','sync-' + (profile?.device.id ?? 'server')),target)
  return {...output,installed:version,queued:target}
}

// A slow download must not interrupt Studio or prevent the next heartbeat.
// The daemon restarts through the same launcher and CLI arguments on activation.
export async function follow(home:string,automatic:boolean,signal:AbortSignal,source:Fleet|Profile) {
  const fleet = source instanceof Fleet ? source : undefined
  const profile = source as Profile
  const id = fleet ? 'server' : profile.device.id
  let phase:Phase = 'current'
  let downloading = false, staged = '', retryAfter = 0, disconnected = false
  const report = ():Report => ({version,phase,automatic,seen:Date.now()})
  const heartbeat = async () => {
    if (fleet) { fleet.report(id,report()); return fleet.target() }
    return (await rpc(profile,'/network/heartbeat',report(),15_000)).target as string
  }
  while (!signal.aborted) {
    try {
      const target = await heartbeat()
      const requested = read(join(home,'network','sync-' + id)) === target
      if (disconnected) console.error('Reconnected to the design server.')
      disconnected = false
      if (!newer(target,version)) phase = 'current'
      else if (!automatic && !requested) phase = 'available'
      else if (staged === target) {
        phase = 'waiting for idle'
        if (!signal.aborted && await stopIdle(home)) {
          phase = 'restarting'
          restart(home,target)
        }
      } else if (!downloading && Date.now() >= retryAfter) {
        phase = 'downloading'
        downloading = true
        stage(home,target).then(() => { staged = target }).catch(error => {
          phase = 'failed'
          retryAfter = Date.now() + 60_000
          console.error('Update failed. Retrying in one minute.',error.message)
        }).finally(() => { downloading = false })
      }
    } catch (error) {
      if (error instanceof HttpError && [401,403].includes(error.status)) throw error
      if (!disconnected) console.error('Update check failed. Retrying.',(error as Error).message)
      disconnected = true
    }
    await sleep(interval,undefined,{signal}).catch(() => {})
  }
}
