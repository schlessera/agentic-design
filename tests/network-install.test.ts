import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'
import { latest, newer, retire, stage } from '../scripts/network-install.ts'

const registry = 'https://registry.npmjs.org/'
const cli = '@schlessera/agentic-design'
const native = cli + '-' + process.platform + '-' + process.arch
const version = '0.10.2'
const script = `#!/bin/sh
test "$1" = --version || exit 1
test "$DESIGN_SKIP_UPGRADE" = 1 || exit 1
test -z "$DESIGN_ROOT" || exit 1
echo 'design ${version}'
`

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'design release '))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const home = join(root, 'profile')
  const releases = join(home, 'network/releases')
  const target = join(releases, version)
  const effects = join(root, 'lifecycle-script')
  const responses = new Map<string, Buffer>()
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
    assert.equal(opts.redirect, 'error')
    assert.ok(url.startsWith(registry))
    requests.push(url)
    const bytes = responses.get(url)
    return bytes ? new Response(new Uint8Array(bytes)) : new Response(null, { status: 404 })
  })

  function pack(name: string, changes: { record?: object; binary?: string; link?: boolean } = {}) {
    const base = join(root, name)
    const source = join(base, 'package')
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(source, path)), { recursive: true })
      writeFileSync(join(source, path), text, { mode: path === 'design' ? 0o755 : 0o644 })
    }
    const pkg = {
      name, version,
      scripts: { postinstall: 'touch "' + effects + '"' },
      ...(name === cli ? { type: 'module', optionalDependencies: { [native]: version } } :
        { os: [process.platform], cpu: [process.arch], libc: ['glibc'] }),
      ...changes.record,
    }
    write('package.json', JSON.stringify(pkg))
    if (name === cli) {
      write('scripts/network.js', 'export {}')
      write('web/dist/index.html', '<p>Studio</p>')
      write('node_modules/playwright/cli.js', '//'.repeat(170_000))
      if (changes.link) symlinkSync(root, join(source, 'linked'))
    } else write('design', changes.binary ?? script)
    // Generate independent POSIX archives with the system tar, like npm's regular-file bundles.
    const bytes = execFileSync('tar', ['--format=ustar', '-czf', '-', '-C', base, 'package'],
      { env: { ...process.env, COPYFILE_DISABLE: '1' } })
    return publish(name, bytes)
  }

  function publish(name: string, bytes: Buffer) {
    const tarball = registry + name + '/-/' + name.split('/')[1] + '-' + version + '.tgz'
    const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
    const record = { name, version, dist: { tarball, integrity } }
    responses.set(tarball, bytes)
    responses.set(registry + name + '/' + version, Buffer.from(JSON.stringify(record)))
    if (name === cli) responses.set(registry + name + '/latest', Buffer.from(JSON.stringify(record)))
    return { bytes, record }
  }
  return { root, home, releases, target, effects, responses, requests, pack, publish }
}

test('update ordering uses the same canonical stable versions as the native launcher', () => {
  assert.equal(newer('0.10.0', '0.9.9'), true)
  assert.equal(newer('0.10.0', '0.10.0'), false)
  assert.equal(newer('1.0.0', '0.99.99'), true)
  assert.equal(newer('1.0.19', '1.0.20'), false)
  assert.equal(newer('1.0.19', '1.0.9'), true)
  for (const invalid of ['', '1.0', '1.2.3.4', '01.2.3', 'v1.2.3', '1.2.3-beta', '1.2.3+build',
    '4294967296.0.0', '1.2.3/..', '../0.3.1', 'latest', ' 0.3.0', '1.2.3\n']) {
    assert.throws(() => newer(invalid, version), /stable version/)
    assert.throws(() => newer(version, invalid), /stable version/)
  }
})

test('stages an official release once under concurrent updates without lifecycle scripts or activation', async t => {
  const { home, releases, target, effects, requests, pack } = fixture(t)
  pack(cli)
  pack(native)
  assert.equal(await latest(), version)
  await Promise.all([stage(home, version), stage(home, version)])
  assert.deepEqual(readdirSync(releases), [version])
  assert.deepEqual(readdirSync(target).sort(), ['design', 'runtime'])
  assert.equal(lstatSync(target).mode & 0o777, 0o700)
  assert.equal(lstatSync(join(target, 'design')).mode & 0o777, 0o700)
  assert.equal(readFileSync(join(target, 'design'), 'utf8'), script)
  assert.equal(readFileSync(join(target, 'runtime/node_modules/playwright/cli.js'), 'utf8'), '//'.repeat(170_000))
  assert.equal(readFileSync(join(target, 'runtime/scripts/network.js'), 'utf8'), 'export {}')
  assert.equal(existsSync(effects), false)
  assert.equal(existsSync(join(home, 'network/active')), false)
  requests.length = 0
  await stage(home, version)
  rmSync(join(target, 'runtime/scripts/network.js'))
  await assert.rejects(stage(home, version), /Missing Agentic Design runtime file/)
  assert.deepEqual(requests, [])
})

test('refuses registry mismatches, missing native packages and incorrect hashes before publishing', async t => {
  const { home, releases, responses, pack } = fixture(t)
  const { record } = pack(cli)
  const url = registry + cli + '/latest'
  for (const invalid of [
    { ...record, version: version + '-rc.1' },
    { ...record, name: native },
    { ...record, dist: { ...record.dist, tarball: 'https://example.com/cli.tgz' } },
    { ...record, dist: { ...record.dist, integrity: 'sha1-fake' } },
  ]) {
    responses.set(url, Buffer.from(JSON.stringify(invalid)))
    await assert.rejects(latest(), /stable version|Unexpected npm package|official npm tarball/)
  }
  await assert.rejects(stage(home, version), /404/)
  const platform = pack(native)
  for (const info of [record, platform.record]) {
    const tarball = info.dist.tarball
    const original = responses.get(tarball)!
    responses.set(tarball, Buffer.from('unexpected content'))
    await assert.rejects(stage(home, version), /Incorrect npm tarball integrity/)
    responses.set(tarball, original)
  }
  assert.deepEqual(readdirSync(releases), [])
})

test('rejects incorrect extracted manifests and native version reports', async t => {
  const { home, releases, pack } = fixture(t)
  pack(cli, { record: { optionalDependencies: { [native]: '1.0.0' } } })
  pack(native)
  await assert.rejects(stage(home, version), /Incorrect package metadata/)
  pack(cli)
  pack(native, { record: { cpu: ['other'] } })
  await assert.rejects(stage(home, version), /Incorrect package metadata/)
  pack(native, { binary: script.replace(version, '0.0.0') })
  await assert.rejects(stage(home, version), /Incorrect Agentic Design binary version/)
  assert.deepEqual(readdirSync(releases), [])
})

test('constrained extraction rejects links, escaping names, incomplete data and corrupt headers', async t => {
  const { home, releases, pack, publish } = fixture(t)
  const { bytes } = pack(cli)
  const tar = gunzipSync(bytes)
  publish(cli, gzipSync(tar.subarray(0, 512)))
  await assert.rejects(stage(home, version), /Incomplete npm tarball/)
  const block = tar.subarray(0, 512)
  block.fill(0, 0, 100)
  block.write('package/../outside')
  publish(cli, gzipSync(tar))
  await assert.rejects(stage(home, version), /Invalid npm tar header/)
  block.fill(32, 148, 156)
  block.write(block.reduce((a, b) => a + b).toString(8).padStart(6, '0') + '\0 ', 148)
  publish(cli, gzipSync(tar))
  await assert.rejects(stage(home, version), /Invalid npm tar path/)
  pack(cli, { link: true })
  await assert.rejects(stage(home, version), /Unsupported npm tar entry/)
  assert.deepEqual(readdirSync(releases), [])
})

test('rejects unsafe installation paths before downloading anything', async t => {
  const { root, home, releases, requests } = fixture(t)
  await assert.rejects(stage(home, '../0.3.0'), /stable version/)
  assert.ok(!existsSync(home))
  mkdirSync(home, { mode: 0o700 })
  chmodSync(home, 0o755)
  await assert.rejects(stage(home, version), /private release directory/)
  chmodSync(home, 0o700)
  mkdirSync(dirname(releases), { mode: 0o700 })
  symlinkSync(root, releases)
  await assert.rejects(stage(home, version), /private release directory/)
  assert.deepEqual(requests, [])
})

test('keeps the active release, the one it replaced and releases that a process still uses', async t => {
  const { home, releases } = fixture(t)
  assert.deepEqual(await retire(home), [])
  const network = join(home, 'network')
  const release = (...names: string[]) => {
    for (const name of names) {
      mkdirSync(join(releases, name, 'runtime'), { recursive: true, mode: 0o700 })
      writeFileSync(join(releases, name, 'runtime/run.js'), "console.log('ready'); setInterval(() => {}, 1000)")
    }
  }
  // The check covers every process on this machine, so use versions that were never released.
  release('0.0.2', '0.0.7', '0.0.8', '0.0.9', '0.0.10', '0.0.11', 'notes', '.staging-old', '.staging-new')
  const past = new Date(Date.now() - 48 * 60 * 60 * 1000)
  utimesSync(join(releases, '.staging-old'), past, past)

  // Without a valid active release nothing is known to be replaceable.
  for (const active of ['', 'latest', '../0.0.10']) {
    writeFileSync(join(network, 'active'), active)
    assert.deepEqual(await retire(home), [])
  }
  assert.equal(readdirSync(releases).length, 9)

  const host = spawn(process.execPath, [join(releases, '0.0.7/runtime/run.js')], { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => host.kill())
  await once(host.stdout, 'data')
  // 0.0.9 was downloaded but never ran, so 0.0.8 is the release to return to.
  writeFileSync(join(network, 'active'), '0.0.10\n')
  writeFileSync(join(network, 'previous'), '0.0.8\n')
  assert.deepEqual((await retire(home)).sort(), ['0.0.2', '0.0.9'])
  assert.deepEqual(readdirSync(releases).sort(), ['.staging-new', '0.0.10', '0.0.11', '0.0.7', '0.0.8', 'notes'])

  // Updaters before this one left no record of the release they replaced.
  host.kill()
  await once(host, 'close')
  rmSync(join(network, 'previous'))
  assert.deepEqual(await retire(home), ['0.0.7'])
  assert.deepEqual(readdirSync(releases).sort(), ['.staging-new', '0.0.10', '0.0.11', '0.0.8', 'notes'])
})

test('a linked data folder starts the managed release, but a linked release is refused', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'design-linked-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'data')
  const release = join(home, 'network/releases/99.0.0')
  mkdirSync(join(release, 'runtime/scripts'), { recursive: true, mode: 0o700 })
  writeFileSync(join(release, 'runtime/scripts/network.js'), '')
  writeFileSync(join(release, 'design'), '#!/bin/sh\necho "managed $DESIGN_ROOT $1"\n', { mode: 0o700 })
  writeFileSync(join(home, 'network/active'), '99.0.0\n', { mode: 0o600 })
  symlinkSync(home, join(root, 'link'))
  const run = (folder: string) => spawnSync(resolve('target/debug/design'), ['--version'],
    { env: { ...process.env, DESIGN_HOME: join(root, folder), DESIGN_SKIP_UPGRADE: undefined }, encoding: 'utf8' })
  for (const folder of ['data', 'link'])
    assert.equal(run(folder).stdout, `managed ${join(release, 'runtime')} --version\n`)
  renameSync(release, join(root, 'elsewhere'))
  symlinkSync(join(root, 'elsewhere'), release)
  for (const folder of ['data', 'link']) {
    const { status, stderr } = run(folder)
    assert.equal(status, 1)
    assert.match(stderr, /private managed release/)
  }
})
