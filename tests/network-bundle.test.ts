import assert from 'node:assert/strict'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { gzipSync } from 'node:zlib'
import { maxBundle, maxSourceBundle, pack, unpack } from '../scripts/network-bundle.ts'

function fixture(t: TestContext) {
  const parent = mkdtempSync(join(tmpdir(), 'preview transfer '))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const root = join(parent, 'snapshot')
  const target = join(parent, 'received')
  mkdirSync(root)
  return { parent, root, target }
}

function entry(name: string | Buffer, contents = '', type = 0) {
  const header = Buffer.alloc(7)
  header[0] = type
  header.writeUInt16BE(Buffer.byteLength(name), 1)
  header.writeUInt32BE(Buffer.byteLength(contents), 3)
  return Buffer.concat([header, Buffer.from(name), Buffer.from(contents)])
}

const magic = Buffer.from('design-1-source\0')
const end = Buffer.from([255])
function encoded(...rows: Buffer[]) {
  return gzipSync(Buffer.concat([magic, ...rows, end]))
}

test('build bundles preserve executable files, binary assets and empty directories in deterministic order', async t => {
  const { root, target } = fixture(t)
  const tree = (folder: string, names: string[]) => {
    mkdirSync(join(folder, 'ui'))
    mkdirSync(join(folder, 'empty'))
    for (const name of names) writeFileSync(join(folder, name), name)
    const run = join(folder, 'ui/build')
    chmodSync(run, 0o755)
    writeFileSync(join(folder, 'ui/icon.png'), Buffer.from([0, 0xff, 0x80]))
    writeFileSync(join(folder, 'blank'), '')
  }
  const names = ['ui/Über uns.vue', 'ui/build', 'ui/[slug].tsx', '.env.example', 'package.json']
  tree(root, names)
  const bytes = await pack(root, 'source')
  await assert.rejects(unpack(bytes, target, 'site'), /version or kind/)
  await unpack(bytes, target, 'source')
  for (const name of names) assert.equal(readFileSync(join(target, name), 'utf8'), name)
  assert.deepEqual(readFileSync(join(target, 'ui/icon.png')), Buffer.from([0, 0xff, 0x80]))
  assert.equal(lstatSync(join(target, 'ui/build')).mode & 0o777, 0o700)
  assert.equal(lstatSync(join(target, 'package.json')).mode & 0o777, 0o600)
  assert.equal(lstatSync(join(target, 'blank')).size, 0)
  assert.deepEqual(readdirSync(join(target, 'empty')), [])
  assert.deepEqual(await pack(target, 'source'), bytes)
  rmSync(target, { recursive: true })
  mkdirSync(target)
  tree(target, names.reverse())
  assert.deepEqual(await pack(target, 'source'), bytes)
})

test('site bundles carry Storybook dependency assets while snapshots refuse generated inputs', async t => {
  const { root, target } = fixture(t)
  const asset = 'assets/node_modules/@storybook/preview.js'
  mkdirSync(join(root, 'assets/node_modules/@storybook'), { recursive: true })
  writeFileSync(join(root, asset), 'run()')
  writeFileSync(join(root, 'iframe.html'), '<script src="' + asset + '"></script>')
  await assert.rejects(pack(root, 'source'), /generated/)
  await unpack(await pack(root, 'site'), target, 'site')
  assert.equal(readFileSync(join(target, asset), 'utf8'), 'run()')
})

test('only source bundles preserve relative links to real entries, including forward references', async t => {
  const { root, target } = fixture(t)
  mkdirSync(join(root, '.agents/skills/tool'), { recursive: true })
  mkdirSync(join(root, '.claude/skills'), { recursive: true })
  writeFileSync(join(root, '.agents/skills/tool/SKILL.md'), 'instructions')
  writeFileSync(join(root, 'z'), 'content')
  const tool = '.claude/skills/tool'
  symlinkSync('../../.agents/skills/tool', join(root, tool))
  symlinkSync('./z', join(root, 'a'))
  const bytes = await pack(root, 'source')
  await assert.rejects(pack(root, 'site'), /regular files/)
  const site = gzipSync(Buffer.concat([Buffer.from('design-1-site\0'), entry('z'), entry('a', 'z', 3), end]))
  await assert.rejects(unpack(site, target, 'site'), /Invalid build bundle entry/)
  await unpack(bytes, target, 'source')
  assert.ok(lstatSync(join(target, tool)).isSymbolicLink())
  assert.equal(readlinkSync(join(target, tool)), '../../.agents/skills/tool')
  assert.equal(readFileSync(join(target, tool, 'SKILL.md'), 'utf8'), 'instructions')
  assert.equal(readlinkSync(join(target, 'a')), './z')
  assert.equal(readFileSync(join(target, 'a'), 'utf8'), 'content')
  assert.deepEqual(await pack(target, 'source'), bytes)
})

test('source links must resolve inside the snapshot without crossing links or forming cycles', async t => {
  const { parent, root, target } = fixture(t)
  const dir = (name: string) => entry(name, '', 2)
  const link = (name: string, text: string) => entry(name, text, 3)
  const invalid = [
    ...['', '.', '..', '/file', '../snapshot/file', 'absent', 'absent/../file', 'file/x', 'file/', 'self']
      .map(text => encoded(entry('file'), link('self', text))),
    encoded(dir('a'), link('a/up', '../../snapshot')),
    encoded(dir('a'), link('a/sub', '.')),
    encoded(dir('a'), dir('b'), link('a/sub', '../b'), link('b/sub', '../a')),
    encoded(dir('a'), link('b', 'a'), link('c', 'b')),
    encoded(dir('a'), entry('a/file'), link('b', 'a'), link('c', 'b/file')),
    encoded(dir('a'), link('b', 'a'), link('c', 'b/../a')),
    encoded(dir('a'), link('b', 'a'), entry('b/written')),
    encoded(dir('a'), link('b', 'a'), link('b', 'a')),
  ]
  for (const bytes of invalid) {
    await assert.rejects(unpack(bytes, target, 'source'), /link|directory|Duplicate/)
    assert.deepEqual(readdirSync(parent), ['snapshot'])
  }
  mkdirSync(join(root, 'a'))
  mkdirSync(join(root, 'b'))
  symlinkSync('../b', join(root, 'a/sub'))
  symlinkSync('../a', join(root, 'b/sub'))
  await assert.rejects(pack(root, 'source'), /Cyclic/)
})

test('source and site bundles have independent compressed limits', async t => {
  const { target } = fixture(t)
  assert.equal(maxBundle, 32 * 1024 * 1024)
  assert.equal(maxSourceBundle, 160 * 1024 * 1024)
  await assert.rejects(unpack(Buffer.alloc(maxBundle + 1), target, 'site'), /32 MiB/)
  await assert.rejects(unpack(Buffer.alloc(maxSourceBundle + 1), target, 'source'), /160 MiB/)
})

test('packing rejects absolute links, private source filenames and oversized files without dereferencing their contents', async t => {
  const { parent, root } = fixture(t)
  const link = join(parent, 'alias')
  symlinkSync(root, link)
  await assert.rejects(pack(link, 'source'), /directory/)
  await assert.rejects(pack(link + '/', 'source'), /directory/)
  const path = join(root, 'file')
  symlinkSync(parent, path)
  await assert.rejects(pack(root, 'source'), /relative source link/)
  await assert.rejects(pack(root, 'site'), /regular files/)
  rmSync(path)
  for (const name of ['.git', '.env', '.env.local', '.npmrc', '.netrc', '.git-credentials', 'id_ed25519', 'user.PEM', 'tls.key']) {
    writeFileSync(join(root, name), 'omitted')
    await assert.rejects(pack(root, 'source'), /Unsafe|private/)
    rmSync(join(root, name))
  }
  writeFileSync(path, '')
  truncateSync(path, 64 * 1024 * 1024 + 1)
  for (const kind of ['source', 'site'] as const) await assert.rejects(pack(root, kind), /size limit/)
})

test('decoding enforces paths, entry types, declared lengths and one complete archive before publication', async t => {
  const { parent, target } = fixture(t)
  const first = entry('ok', 'one')
  const invalid = [
    ...['', '.', '..', '../out', '/tmp/other', 'nested/../out', 'C:/other', 'one\\two', '.Git', '.ssh', '.npmrc',
      '.env.test', 'n\0ul', 'a//file', 'no-parent/x', 'other/'].map(name => encoded(first, entry(name))),
    encoded(first, entry(Buffer.from([0xff]))),
    encoded(first, entry('ok')),
    encoded(first, entry('OK')),
    encoded(first, entry('a\u0300'), entry('à')),
    encoded(first, entry('ok/child')),
    encoded(first, entry('dir', 'payload', 2)),
    encoded(first, entry('special', 'ok', 4)),
    encoded(first, entry('next', 'payload').subarray(0, -4)),
    encoded(first, Buffer.from([0])),
    gzipSync(Buffer.concat([magic, first])),
    gzipSync(Buffer.concat([magic, first, end, first, end])),
    encoded(first).subarray(0, -1),
  ]
  for (const bytes of invalid) {
    await assert.rejects(unpack(bytes, target, 'source'))
    assert.equal(existsSync(target), false)
    assert.deepEqual(readdirSync(parent), ['snapshot'])
  }
})

test('unpack refuses existing destinations, including empty directories and symbolic links', async t => {
  const { root, target } = fixture(t)
  const bytes = encoded(entry('ok', 'one'))
  await assert.rejects(unpack(bytes, root, 'source'), {code:'EEXIST'})
  symlinkSync(root, target)
  await assert.rejects(unpack(bytes, target, 'source'), {code:'EEXIST'})
  assert.deepEqual(readdirSync(root), [])
  assert.ok(lstatSync(target).isSymbolicLink())
})

test('only one concurrent transfer may publish an empty directory', async t => {
  const { parent, target } = fixture(t)
  const publish = () => unpack(encoded(), target, 'source')
  const result = await Promise.allSettled([publish(), publish()])
  assert.deepEqual(result.map(r => r.status).sort(), ['fulfilled', 'rejected'])
  assert.deepEqual(readdirSync(parent).sort(), ['received', 'snapshot'])
})
