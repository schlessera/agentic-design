import { isUtf8 } from 'node:buffer'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, readlink, rename, rm, rmdir, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, posix, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { createGzip, gunzip } from 'node:zlib'

type Kind = 'source' | 'site'
const MiB = 1024 * 1024
export const maxBundle = 32 * MiB
export const maxSourceBundle = 160 * MiB
const maxDecoded = { source: 256 * MiB, site: 128 * MiB }
const maxFile = 64 * MiB
const maxEntries = 50_000
const decompress = promisify(gunzip)

// One gzip member containing a versioned kind, then parent-first records.
// Each record is type:u8, path bytes:u16, content bytes:u32 (big endian),
// UTF-8 path and raw content. A source link stores its relative target text.
const file = 0, executable = 1, directory = 2, link = 3, end = 255
function prefix(kind: Kind) {
  if (kind !== 'source' && kind !== 'site') throw new Error('Invalid build bundle kind')
  return Buffer.from('design-1-' + kind + '\0')
}

function checkSize(kind: Kind, size: number) {
  const max = kind === 'source' ? maxSourceBundle : maxBundle
  if (size > max) throw new Error('Compressed build bundle exceeds ' + max / MiB + ' MiB')
}

const privateFiles = new Set([
  '.npmrc', '.netrc', '_netrc', '.pypirc', '.git-credentials', '.ssh', '.aws', '.gnupg',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
])

function validate(bytes: Buffer, kind: Kind, seen: Set<string>) {
  if (!bytes.length || bytes.length > 4096 || !isUtf8(bytes)) throw new Error('Invalid build bundle path')
  const name = bytes.toString()
  const key = name.normalize('NFC').toLowerCase()
  const parts = key.split('/')
  if (parts.length > 64 || parts.some(p => !p || /[\\:<>?"|*\p{Cc}]/u.test(p) || /[. ]$/.test(p) ||
      p === '.git' || Buffer.byteLength(p) > 255)) throw new Error('Unsafe build bundle path')
  if (kind === 'source' && parts.some(p => p === 'node_modules' || privateFiles.has(p) ||
      /\.(?:pem|key|p12|pfx)$/.test(p) || p === '.env' ||
      (p.startsWith('.env.') && !/\.(?:example|sample)$/.test(p))))
    throw new Error('Remove private or generated files before a server build: ' + name)
  if (seen.has(key)) throw new Error('Duplicate build bundle path')
  if (seen.size >= maxEntries) throw new Error('Too many build bundle entries')
  seen.add(key)
  return name
}

// Check targets against exact entries in this bundle, never the filesystem.
// In particular, a path through a link followed by ".." is not equivalent to
// normalizing its text. Every intermediate component must be a real directory.
class Tree {
  private readonly dirs = new Map<string, { parents: number; children: string[] }>([['.', {parents:0, children:[]}]])
  private readonly files = new Set<string>()
  readonly links = new Map<string, string>()

  add(name: string, type: number, target?: Buffer) {
    const parent = this.dirs.get(posix.dirname(name))
    if (!parent) throw new Error('Missing build bundle directory')
    if (type === directory) {
      this.dirs.set(name, {parents:1, children:[]})
      parent.children.push(name)
    } else if (type === link) {
      if (!target?.length || target.length > 4096 || !isUtf8(target) || posix.isAbsolute(target.toString()))
        throw new Error('Expected a relative source link: ' + name)
      this.links.set(name, target.toString())
    } else this.files.add(name)
  }

  checkLinks() {
    if (!this.links.size) return
    for (const [name, text] of this.links) {
      const parent = posix.dirname(name)
      let target = parent
      for (const part of text.split('/')) {
        if (!this.dirs.has(target) || (part === '..' && target === '.'))
          throw new Error('Invalid source link path: ' + name)
        if (part === '..') target = posix.dirname(target)
        else if (part && part !== '.') target = target === '.' ? part : target + '/' + part
      }
      if (this.files.has(target)) continue
      const dir = this.dirs.get(target)
      if (!dir) throw new Error('Expected a source link to a regular file or directory: ' + name)
      dir.parents++
      this.dirs.get(parent)!.children.push(target)
    }

    // Two links to real directories can still form a loop. Remove incoming
    // edges starting at the root. Cyclic directories can never reach zero.
    const ready = this.dirs.get('.')!.parents ? [] : ['.']
    for (const name of ready) {
      for (const child of this.dirs.get(name)!.children) {
        if (--this.dirs.get(child)!.parents === 0) ready.push(child)
      }
    }
    if (ready.length !== this.dirs.size) throw new Error('Cyclic source directory links')
  }
}

// Call only for the sealed job input or the completed container output.
export async function pack(root: string, kind: Kind): Promise<Buffer> {
  // Strip trailing separators before lstat so a linked root stays visible.
  root = resolve(root)
  const magic = prefix(kind)
  const seen = new Set<string>()
  const tree = new Tree()
  let total = magic.length + 1
  async function* visit(parent: string): AsyncGenerator<Buffer> {
    const dir = join(root, parent)
    if (!(await lstat(dir)).isDirectory()) throw new Error('Expected a regular build directory')
    const names = await readdir(dir, { encoding: 'buffer' })
    if (names.length + seen.size > maxEntries) throw new Error('Too many build bundle entries')
    for (const leaf of names.sort(Buffer.compare)) {
      const bytes = parent ? Buffer.concat([Buffer.from(parent + '/'), leaf]) : leaf
      const name = validate(bytes, kind, seen)
      const path = join(root, name)
      const meta = await lstat(path)
      const target = kind === 'source' && meta.isSymbolicLink() ? await readlink(path, {encoding:'buffer'}) : undefined
      if (!target && !meta.isDirectory() && !meta.isFile()) throw new Error('Build bundles require regular files: ' + name)
      const size = target?.length ?? (meta.isFile() ? meta.size : 0)
      total += 7 + bytes.length + size
      if (size > maxFile || total > maxDecoded[kind]) throw new Error('Build bundle exceeds file or decoded size limit')
      const header = Buffer.alloc(7)
      header[0] = target ? link : meta.isDirectory() ? directory : meta.mode & 0o111 ? executable : file
      tree.add(name, header[0], target)
      header.writeUInt16BE(bytes.length, 1)
      header.writeUInt32BE(size, 3)
      yield Buffer.concat([header, bytes])
      if (target) {
        yield target
        continue
      }
      if (meta.isDirectory()) {
        yield* visit(name)
        continue
      }
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const current = await handle.stat()
        if (!current.isFile() || current.ino !== meta.ino || current.dev !== meta.dev || current.size !== size)
          throw new Error('Build file changed during transfer')
        let remaining = size
        for await (const chunk of handle.createReadStream({ autoClose: false })) {
          remaining -= chunk.length
          if (remaining < 0) throw new Error('Build file grew during transfer')
          yield chunk
        }
        const after = await handle.stat()
        if (remaining !== 0 || after.ctimeMs !== meta.ctimeMs) throw new Error('Build file changed during transfer')
      } finally { await handle.close() }
    }
  }
  async function* contents() {
    yield magic
    yield* visit('')
    tree.checkLinks()
    yield Buffer.from([end])
  }
  return pipeline(contents(), createGzip(), async chunks => {
    const result: Buffer[] = []
    let size = 0
    for await (const chunk of chunks) {
      size += chunk.length
      checkSize(kind, size)
      result.push(chunk)
    }
    return Buffer.concat(result, size)
  })
}

export async function unpack(bytes: Buffer, destination: string, kind: Kind): Promise<void> {
  const magic = prefix(kind)
  checkSize(kind, bytes.length)
  const data = await decompress(bytes, { maxOutputLength: maxDecoded[kind] })
  if (!data.subarray(0, magic.length).equals(magic)) throw new Error('Unexpected build bundle version or kind')
  const parent = dirname(destination)
  if (!(await lstat(parent)).isDirectory()) throw new Error('Expected a regular job directory')
  // Only rename a complete tree into place. Caller owns the private job directory.
  const temp = await mkdtemp(join(parent, '.unpack-'))
  try {
    const seen = new Set<string>()
    const tree = new Tree()
    let offset = magic.length
    while (offset < data.length && data[offset] !== end) {
      if (offset + 7 > data.length) throw new Error('Incomplete build bundle header')
      const type = data[offset]
      const length = data.readUInt16BE(offset + 1)
      const size = data.readUInt32BE(offset + 3)
      offset += 7
      if (type > (kind === 'source' ? link : directory) || (type === directory && size !== 0) ||
          size > maxFile || offset + length + size > data.length)
        throw new Error('Invalid build bundle entry')
      const name = validate(data.subarray(offset, offset + length), kind, seen)
      offset += length
      const target = join(temp, name)
      const payload = data.subarray(offset, offset + size)
      tree.add(name, type, type === link ? payload : undefined)
      if (type === directory) {
        await mkdir(target, { mode: 0o700 })
      } else if (type !== link) {
        await writeFile(target, payload, { flag: 'wx', mode: type === executable ? 0o700 : 0o600 })
      }
      offset += size
    }
    if (offset !== data.length - 1 || data[offset] !== end) throw new Error('Invalid build bundle terminator')
    tree.checkLinks()
    // All parent directories and targets are present before creating links.
    for (const [name, text] of tree.links) await symlink(text, join(temp, name))
    // POSIX rename can overwrite an empty directory. Reserve the destination
    // exclusively first, even if a concurrent transfer is publishing no files.
    await mkdir(destination, { mode: 0o700 })
    try { await rename(temp, destination) }
    catch (error) { await rmdir(destination); throw error }
  } finally { await rm(temp, { recursive: true, force: true }) }
}
