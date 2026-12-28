import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { createGunzip } from 'node:zlib'
import { runSync } from './network-transport.ts'

const registry = 'https://registry.npmjs.org/'
const cli = '@schlessera/agentic-design'
const native = cli + '-' + process.platform + '-' + process.arch
const MiB = 1024 * 1024

function stable(version: string) {
  // Match the native launcher's three canonical u32 components.
  if (typeof version !== 'string' || !/^(?:0|[1-9]\d{0,9})(?:\.(?:0|[1-9]\d{0,9})){2}$/.test(version) ||
      version.split('.').some(part => Number(part) > 0xffffffff))
    throw new Error('Expected a stable version such as 0.3.0')
  return version
}

export function newer(target: string, baseline: string): boolean {
  const next = stable(target).split('.').map(Number)
  const current = stable(baseline).split('.').map(Number)
  const index = next.findIndex((part, i) => part !== current[i])
  return index !== -1 && next[index] > current[index]
}

async function download(url: string, limit: number, signal = AbortSignal.timeout(120_000)) {
  const response = await fetch(url, { redirect: 'error', signal })
  if (response.status !== 200 || !response.body || (response.url && response.url !== url))
    throw new Error('npm registry request failed for ' + url + ' (' + response.status + ')')
  const reader = response.body.getReader()
  const chunks = []
  let length = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return Buffer.concat(chunks, length)
    length += value.length
    if (length > limit) {
      await reader.cancel()
      throw new Error('npm registry response exceeded the size limit')
    }
    chunks.push(value)
  }
}

async function metadata(name: string, requested: string, signal?: AbortSignal) {
  const bytes = await download(registry + name + '/' + requested, MiB, signal)
  const record = JSON.parse(bytes.toString())
  if (record.name !== name || record.private || (requested !== 'latest' && record.version !== requested))
    throw new Error('Unexpected npm package for ' + name)
  const version = stable(record.version)
  const tarball = registry + name + '/-/' + name.split('/')[1] + '-' + version + '.tgz'
  const integrity = record.dist?.integrity
  if (record.dist?.tarball !== tarball || typeof integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity))
    throw new Error('Expected the official npm tarball and SHA-512 integrity for ' + name)
  return { version, tarball, integrity }
}

export async function latest(signal?: AbortSignal): Promise<string> {
  return (await metadata(cli, 'latest', signal)).version
}

function header(block: Buffer) {
  const field = (start: number, size: number) => block.toString('utf8', start, start + size).split('\0')[0]
  function octal(start: number, size: number) {
    const value = field(start, size).trim()
    if (!/^[0-7]+$/.test(value)) throw new Error('Invalid npm tar header')
    return parseInt(value, 8)
  }
  const checksum = octal(148, 8)
  block.fill(32, 148, 156)
  if (field(257, 5) !== 'ustar' || block.reduce((a, b) => a + b) !== checksum)
    throw new Error('Invalid npm tar header')
  const type = field(156, 1)
  const size = octal(124, 12)
  if (!['0', '5'].includes(type) || (type === '5' && size) || size > 64 * MiB)
    throw new Error('Unsupported npm tar entry')
  const prefix = field(345, 155)
  const name = (prefix ? prefix + '/' : '') + field(0, 100)
  const parts = name.split('/')
  if (type === '5' && parts.at(-1) === '') parts.pop()
  if (parts.shift() !== 'package' || (!parts.length && type !== '5') ||
      parts.some(part => !part || part === '.' || part === '..' || /[\\\p{Cc}\uFFFD]/u.test(part)))
    throw new Error('Invalid npm tar path')
  return { parts, size, dir: type === '5', mode: octal(100, 8) & 0o111 ? 0o700 : 0o600 }
}

// Our npm bundles contain ordinary USTAR files. Decode only that subset so
// links, devices and extended path overrides cannot affect the installation.
async function unpack(name: string, version: string, destination: string) {
  const { tarball, integrity } = await metadata(name, version)
  const bytes = await download(tarball, 96 * MiB)
  if ('sha512-' + createHash('sha512').update(bytes).digest('base64') !== integrity)
    throw new Error('Incorrect npm tarball integrity for ' + name)
  const gzip = createGunzip({ chunkSize: 128 * 1024 })
  gzip.end(bytes)
  let block = Buffer.alloc(512)
  let used = 0, total = 0, entries = 0, end = 0
  let file: { path: string; size: number; mode: number } | undefined
  for await (const chunk of gzip) {
    total += chunk.length
    if (total > 384 * MiB) throw new Error('Unpacked npm tarball exceeded the size limit')
    let offset = 0
    while (offset < chunk.length) {
      const count = chunk.copy(block, used, offset)
      offset += count
      used += count
      if (used < block.length) continue
      used = 0
      if (file) {
        writeFileSync(file.path, block.subarray(0, file.size), { flag: 'wx', mode: file.mode })
        file = undefined
        block = Buffer.alloc(512)
        continue
      }
      if (block.every(byte => byte === 0)) {
        end++
        continue
      }
      if (end || ++entries > 50_000) throw new Error('Invalid npm tar entries')
      const { parts, size, dir, mode } = header(block)
      const path = join(destination, ...parts)
      mkdirSync(dir ? path : dirname(path), { recursive: true, mode: 0o700 })
      if (dir) continue
      if (size === 0) writeFileSync(path, '', { flag: 'wx', mode })
      else {
        file = { path, size, mode }
        block = Buffer.allocUnsafe(Math.ceil(size / 512) * 512)
      }
    }
  }
  if (used || file || end < 2) throw new Error('Incomplete npm tarball')
}

function privateDirectory(path: string) {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== process.geteuid?.() || stat.mode & 0o077)
    throw new Error('Expected a private release directory (mode 0700)')
}

function manifest(dir: string, name: string, version: string) {
  const record = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  if (record.name !== name || record.version !== version || record.private ||
      (name === cli && (record.type !== 'module' || record.optionalDependencies?.[native] !== version)) ||
      (name === native && (record.os?.[0] !== process.platform || record.cpu?.[0] !== process.arch ||
        (process.platform === 'linux' && record.libc?.[0] !== 'glibc'))))
    throw new Error('Incorrect package metadata for ' + name)
}

function validate(dir: string, version: string) {
  privateDirectory(dir)
  const runtime = join(dir, 'runtime')
  privateDirectory(runtime)
  manifest(runtime, cli, version)
  const binary = join(dir, 'design')
  if (!lstatSync(binary).isFile() ||
      runSync('design','--version',1,() => execFileSync(binary, ['--version'], {
        cwd: dir, env: { DESIGN_SKIP_UPGRADE: '1' }, encoding: 'utf8', timeout: 10_000, maxBuffer: 4096,
      })).trim() !== 'design ' + version) throw new Error('Incorrect Agentic Design binary version')
  for (const path of ['scripts/network.js', 'node_modules/playwright/cli.js', 'web/dist/index.html']) {
    const stat = lstatSync(join(runtime, path), { throwIfNoEntry: false })
    if (!stat?.isFile() || !stat.size) throw new Error('Missing Agentic Design runtime file ' + path)
  }
}

export async function stage(home: string, version: string): Promise<void> {
  stable(version)
  if (!isAbsolute(home)) throw new Error('Set DESIGN_HOME to an absolute directory')
  const network = join(home, 'network')
  const releases = join(network, 'releases')
  for (const dir of [home, network, releases]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    privateDirectory(dir)
  }
  const target = join(releases, version)
  if (lstatSync(target, { throwIfNoEntry: false })) return validate(target, version)
  const temp = mkdtempSync(join(releases, '.staging-'))
  try {
    const install = join(temp, 'install')
    const platform = join(temp, 'native')
    await unpack(cli, version, join(install, 'runtime'))
    await unpack(native, version, platform)
    manifest(platform, native, version)
    renameSync(join(platform, 'design'), join(install, 'design'))
    validate(install, version)
    try {
      renameSync(install, target)
    } catch (error) {
      // Another updater may have finished while these archives were downloading.
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      validate(target, version)
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function installed(path: string) {
  try {
    return stable(readFileSync(path, 'utf8').trim())
  } catch { /* A missing or invalid record names no release. */ }
}

// Keep the active release and the one it replaced for a rollback. MCP servers,
// host listeners and other nodes load files from the release they started with
// until they restart, so keep every release that a process still names.
export async function retire(home: string): Promise<string[]> {
  const network = join(home, 'network')
  const releases = join(network, 'releases')
  const active = installed(join(network, 'active'))
  if (!active || !lstatSync(releases, { throwIfNoEntry: false })) return []
  privateDirectory(releases)
  const names = readdirSync(releases)
  const older = names.filter(name => {
    try { return newer(active, name) } catch { return false }
  }).sort((a, b) => newer(a, b) ? -1 : 1)
  const replaced = installed(join(network, 'previous'))
  const previous = replaced && older.includes(replaced) ? replaced : older[0]
  const { stdout } = await promisify(execFile)('ps', ['-A', '-ww', '-o', 'args='],
    { timeout: 10_000, maxBuffer: 64 * MiB })
  const removed = older.filter(name => name !== previous && !stdout.includes('/network/releases/' + name + '/'))
  // An interrupted download or removal leaves its folder behind.
  const day = 24 * 60 * 60 * 1000
  const partial = names.filter(name => name.startsWith('.staging-') &&
    Date.now() - lstatSync(join(releases, name)).mtimeMs > day)
  for (const name of removed) {
    // Never leave part of a release under its version.
    const temp = '.staging-' + name + '-' + Date.now()
    renameSync(join(releases, name), join(releases, temp))
    partial.push(temp)
  }
  for (const name of partial) await rm(join(releases, name), { recursive: true, force: true })
  return removed
}
