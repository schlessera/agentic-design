import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { request } from 'node:http'
import { dirname, isAbsolute, join } from 'node:path'
import type { LocalShare } from './network-origin.ts'
import { runSync } from './network-transport.ts'

export type Role = 'browser' | 'client' | 'worker'
export type Device = { id: string; name: string; role: Role; admin?: true; share?: true; builds?: true; createdAt: number; expiresAt: number }
export type Profile = { origin: string; token: string; device: Device }

const inviteLifetime = 5 * 60_000
const deviceLifetime = 30 * 24 * 60 * 60_000
const inviteError = 'Invalid, expired or already used pairing code for this role'
const deviceError = 'Invalid, expired or revoked device credential'
const idPattern = /^[a-f0-9]{32}$/
const tokenPattern = /^([a-f0-9]{32})\.[a-f0-9]{64}$/
const profilePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const random = (bytes = 32) => randomBytes(bytes).toString('hex')
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

export function validateOrigin(raw: string): string {
  const error = 'Use an HTTPS server origin or HTTP on loopback without credentials, path, query or fragment'
  // Check the authority before URL normalizes dot segments, backslashes and numeric IPv4 aliases.
  const match = typeof raw === 'string' &&
    /^(https?):\/\/(\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?\/?$/i.exec(raw)
  if (!match || !URL.canParse(raw) || Number(match[3]) === 0) throw new Error(error)
  const url = new URL(raw)
  const host = match[2].toLowerCase()
  if (url.protocol === 'http:' && !['127.0.0.1', '[::1]', 'localhost'].includes(host)) throw new Error(error)
  if (!host.startsWith('[') && (url.hostname !== host || host.length > 253 ||
    host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))) throw new Error(error)
  return url.origin
}

function identity({ name, role, admin, share, builds }: Pick<Device, 'name' | 'role'> & { admin?: boolean; share?: boolean; builds?: boolean }) {
  if (role !== 'browser' && role !== 'client' && role !== 'worker') throw new Error('Invalid device role')
  if (typeof name !== 'string' || !name.trim() || name.length > 100 || /[\p{Cc}\p{Cf}]/u.test(name))
    throw new Error('Use a device name of 1–100 printable characters')
  if (admin !== undefined && typeof admin !== 'boolean') throw new Error('Invalid administrator permission')
  if (admin === true && role === 'worker') throw new Error('Only browsers and clients can be administrators')
  if (share !== undefined && typeof share !== 'boolean') throw new Error('Invalid sharing permission')
  if (share && role !== 'worker') throw new Error('Only workers can share tasks')
  if (builds !== undefined && typeof builds !== 'boolean') throw new Error('Invalid build permission')
  if (builds && role !== 'worker') throw new Error('Only workers can send preview builds')
  return { name: name.trim(), role, ...(builds === true ? { builds } : {}), ...(admin === true ? { admin } : {}), ...(share === true ? { share } : {}) }
}

function device(record: Device): Device {
  const { id, createdAt, expiresAt } = record
  if (typeof id !== 'string' || !idPattern.test(id) || !Number.isSafeInteger(createdAt) ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= createdAt) throw new Error('Invalid device record')
  // Only public device fields may be returned in responses and profile listings.
  return { id, ...identity(record), createdAt, expiresAt }
}

function directory(home: string, kind: 'invites' | 'devices' | 'profiles' | 'shares' | 'builds') {
  if (!isAbsolute(home)) throw new Error('Set DESIGN_HOME to an absolute directory')
  const root = join(home, 'network')
  const target = join(root, kind)
  for (const dir of [home, root, target]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || stat.uid !== process.geteuid?.() || stat.mode & 0o077)
      throw new Error('Use private directories owned by this user (mode 0700) in DESIGN_HOME')
  }
  return target
}

// Immutable records. A hard link only publishes a fully written file, and never
// replaces an existing record created concurrently by another CLI process.
function publish(path: string, record: object) {
  const tmp = join(dirname(path), '.' + random(16))
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    writeFileSync(fd, JSON.stringify(record) + '\n')
    fsyncSync(fd)
    linkSync(tmp, path)
  } finally {
    closeSync(fd)
    unlinkSync(tmp)
  }
}

function read<T>(path: string): T | undefined {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error('Cannot open private network record')
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.geteuid?.() || stat.mode & 0o077 || stat.size > 8192)
      throw new Error('Expected a private network record (mode 0600)')
    const data = JSON.parse(readFileSync(fd, 'utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid network record')
    return data
  } catch {
    // JSON parse errors can include the contents of a profile.
    throw new Error('Expected a valid private network record (mode 0600)')
  } finally {
    closeSync(fd)
  }
}

type Gateway = {origin:string, port:number, instance:string, previews:boolean}

// Keep the serving profile discoverable without storing another credential.
// The instance ID distinguishes stale files and a different process reusing a port.
export function announceGateway(home:string, gateway:Gateway) {
  const path = join(home,'network','gateway.json')
  const tmp = path + '.' + random(16)
  writeFileSync(tmp,JSON.stringify(gateway),{flag:'wx',mode:0o600})
  renameSync(tmp,path)
  return () => {
    if (read<Gateway>(path)?.instance === gateway.instance) unlinkSync(path)
  }
}

export async function activeGateway(home:string):Promise<Gateway|undefined> {
  const gateway = read<Gateway>(join(home,'network','gateway.json'))
  if (!gateway || !Number.isInteger(gateway.port) || gateway.port < 1 || gateway.port > 65535 ||
      !idPattern.test(gateway.instance) || validateOrigin(gateway.origin) !== gateway.origin) return
  const live = await new Promise<boolean>(resolve => {
    const req = request({hostname:'127.0.0.1',port:gateway.port,method:'HEAD',agent:false,
      signal:AbortSignal.timeout(1000),headers:{host:new URL(gateway.origin).host}},res=>{
      res.resume()
      resolve(res.statusCode === 204 && res.headers['x-design-instance'] === gateway.instance)
    })
    req.once('error',()=>resolve(false))
    req.end()
  })
  return live ? gateway : undefined
}

type Invite = Pick<Device, 'name' | 'role' | 'admin' | 'share' | 'builds' | 'expiresAt'>
type Credential = Device & { digest: string }

export class Devices {
  private readonly invites: string
  private readonly devices: string

  constructor(home: string) {
    this.invites = directory(home, 'invites')
    this.devices = directory(home, 'devices')
  }

  invite(role: Role, name: string, admin = false, share = false, builds = false): string {
    const code = random()
    publish(join(this.invites, digest(code)), { ...identity({ role, name, admin, share, builds }), expiresAt: Date.now() + inviteLifetime })
    return code
  }

  pair(code: string, role: Role): { token: string; device: Device } {
    if (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code)) throw new Error(inviteError)
    const path = join(this.invites, digest(code))
    const grant = read<Invite>(path)
    const createdAt = Date.now()
    if (!grant || grant.role !== role || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= createdAt)
      throw new Error(inviteError)
    // Only the stored invitation can grant update access. Older invitations omit admin.
    const paired = { id: random(16), ...identity(grant), createdAt, expiresAt: createdAt + deviceLifetime }
    // Two processes may have read the invitation. Only the unlink winner can issue a credential.
    try {
      unlinkSync(path)
    } catch {
      throw new Error(inviteError)
    }
    const token = paired.id + '.' + random()
    publish(join(this.devices, paired.id), { ...paired, digest: digest(token) })
    return { token, device: paired }
  }

  check(token: string): Device {
    const id = typeof token === 'string' && tokenPattern.exec(token)?.[1]
    if (!id) throw new Error(deviceError)
    const record = read<Credential>(join(this.devices, id))
    if (!record || record.id !== id || record.expiresAt <= Date.now() ||
        typeof record.digest !== 'string' || !/^[a-f0-9]{64}$/.test(record.digest) ||
        !timingSafeEqual(Buffer.from(record.digest), Buffer.from(digest(token)))) throw new Error(deviceError)
    return device(record)
  }

  active(id: string): boolean {
    if (typeof id !== 'string' || !idPattern.test(id)) return false
    const record = read<Credential>(join(this.devices, id))
    return !!record && record.id === id && device(record).expiresAt > Date.now()
  }

  list(): Device[] {
    const result: Device[] = []
    for (const id of readdirSync(this.devices).filter(id => idPattern.test(id))) {
      const record = read<Credential>(join(this.devices, id))
      if (record && record.id === id) result.push(device(record))
    }
    return result.sort((a, b) => a.createdAt - b.createdAt)
  }

  revoke(id: string): void {
    if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('Invalid device ID')
    try {
      unlinkSync(join(this.devices, id))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

function profilePath(home: string, name: string) {
  if (typeof name !== 'string' || !profilePattern.test(name))
    throw new Error('Use a profile name of 1–64 letters, numbers, dots, underscores or hyphens starting with a letter or number')
  return join(directory(home, 'profiles'), name)
}

// Check before spending a one-use code. The exclusive write below still
// protects a competing CLI that finishes pairing while this one connects.
export function assertNewProfile(home: string, name: string): void {
  if (lstatSync(profilePath(home, name), { throwIfNoEntry: false }))
    throw new Error('Profile already exists')
}

function profile(record: Profile): Profile {
  const { origin, token } = record
  const paired = device(record.device)
  if (typeof token !== 'string' || tokenPattern.exec(token)?.[1] !== paired.id)
    throw new Error('Invalid profile credential')
  return { origin: validateOrigin(origin), token, device: paired }
}

export function saveProfile(home: string, name: string, value: Profile): void {
  const path = profilePath(home, name)
  try {
    publish(path, profile(value))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Profile already exists')
    throw error
  }
}

export function loadProfile(home: string, name: string): Profile {
  const record = read<Profile>(profilePath(home, name))
  if (!record) throw new Error('Unknown profile')
  return profile(record)
}

export function removeProfile(home: string, name: string): void {
  unlinkSync(profilePath(home, name))
}

export function listProfiles(home: string): { name: string; origin: string; device: Device }[] {
  const dir = directory(home, 'profiles')
  const result = []
  for (const name of readdirSync(dir).filter(name => profilePattern.test(name)).sort()) {
    const record = read<Profile>(join(dir, name))
    if (!record) continue
    const { origin, device } = profile(record)
    result.push({ name, origin, device })
  }
  return result
}

// Each pairing and each new grant gets a distinct identity. Neither a copied
// task ID nor reuse of a profile name will silently restore an old grant.
export class Shares {
  private readonly dir:string
  private readonly prefix:string

  constructor(home:string, worker:Device) {
    if (device(worker).role !== 'worker' || !worker.share)
      throw new Error('Pair with a worker invitation created with --share to share tasks')
    this.dir = directory(home, 'shares')
    this.prefix = 'w-' + worker.id + '-'
  }
  private path(taskId:string) {
    if (!idPattern.test(taskId)) throw new Error('Expected a local task ID')
    return join(this.dir, this.prefix + taskId)
  }
  get(taskId:string) {
    const grant = read<LocalShare>(this.path(taskId))
    if (grant && (grant.taskId !== taskId || typeof grant.allowApply !== 'boolean'
        || !grant.id.startsWith(this.prefix) || !idPattern.test(grant.id.slice(this.prefix.length))))
      throw new Error('Invalid sharing record')
    return grant
  }
  list() {
    return readdirSync(this.dir).filter(file => file.startsWith(this.prefix)).sort()
      .flatMap(file => this.get(file.slice(this.prefix.length)) ?? [])
  }
  add(taskId:string, allowApply:boolean) {
    const existing = this.get(taskId)
    if (existing) {
      if (existing.allowApply !== allowApply) throw new Error('Unshare the task before changing its write permission')
      return existing
    }
    if (this.list().length >= 64) throw new Error('This worker can share up to 64 tasks')
    const grant = {id:this.prefix + random(16),taskId,allowApply}
    publish(this.path(taskId),grant)
    return grant
  }
  remove(taskId:string) {
    const existing = this.get(taskId)
    if (!existing) throw new Error('This task is not shared')
    unlinkSync(this.path(taskId))
    return existing
  }
}

// A checkout cannot grant itself access to a build server. Bind an explicit
// local grant to the checkout directory, Git metadata and pairing identities.
type BuildGrant = {
  id:string; checkout:string; repository:string; profile:string; deviceId:string; server:string
}

function repository(checkout:string) {
  return [checkout,join(checkout,'.git')].map(path=>{
    const stat = statSync(path,{bigint:true})
    return stat.dev + ':' + stat.ino
  }).join('/')
}

function buildFile(home:string,checkout:string) {
  return join(directory(home,'builds'),digest(checkout))
}

export function buildProfile(home:string,checkout:string,id:string) {
  const grant = read<BuildGrant>(buildFile(home,checkout))
  if (!grant || grant.id !== id || grant.checkout !== checkout ||
      grant.repository !== repository(checkout) || realpathSync(checkout) !== checkout)
    throw new Error('Project build permission changed. Inspect the checkout and authorize it again.')
  const server = loadProfile(home,grant.profile)
  if (server.device.role !== 'worker' || !server.device.builds || server.device.id !== grant.deviceId ||
      server.origin !== grant.server || server.device.expiresAt <= Date.now())
    throw new Error('The approved build server pairing changed or expired. Authorize the project again.')
  return server
}

export function configureBuilds(home:string,name:string,args:string[]) {
  const [path,mode,flag] = args
  if (!path || !(args.length === 1 || args.length === 2 && ['server','local'].includes(mode)
    || args.length === 3 && mode === 'server' && flag === '--yes'))
    throw new Error('Usage: design worker NAME builds CHECKOUT [server [--yes] | local]')
  const checkout = realpathSync(path)
  const file = buildFile(home,checkout)
  const existing = read<BuildGrant>(file)
  if (mode === 'local') {
    if (existing && existing.profile !== name) throw new Error('Disable builds using profile ' + existing.profile)
    if (existing) unlinkSync(file)
    return {checkout,location:'local'}
  }
  if (!mode) {
    if (!existing) return {checkout,location:'local'}
    const {profile,server} = existing
    return {checkout,location:'server',profile,server}
  }
  const profile = loadProfile(home,name)
  if (!profile.device.builds || profile.device.role !== 'worker' || profile.device.expiresAt <= Date.now())
    throw new Error('Pair with an active worker invitation created with --builds')
  const gitArgs = ['--no-optional-locks','-C',checkout,'rev-parse','--show-toplevel']
  const root = runSync('git','rev-parse',gitArgs.length,() => execFileSync('git',gitArgs,{encoding:'utf8'})).trimEnd()
  if (root !== checkout) throw new Error('Select the Git checkout root')
  const target = {checkout,location:'server',profile:name,server:profile.origin}
  if (existing) {
    if (existing.profile !== name || existing.deviceId !== profile.device.id ||
        existing.server !== profile.origin || existing.repository !== repository(checkout))
      throw new Error('Disable the previous build server with "design worker ' + existing.profile + ' builds CHECKOUT local" first')
    return {...target,enabled:true}
  }
  if (!flag) return {...target,enabled:false,notice:'Add --yes to allow all future preview builds for this checkout, including automatic refreshes. This sends project and draft source, including uncommitted and non-ignored untracked files and build options, to the server for execution in Docker.'}
  publish(file,{id:random(16),checkout,repository:repository(checkout),profile:name,deviceId:profile.device.id,server:profile.origin} satisfies BuildGrant)
  return {...target,enabled:true}
}
