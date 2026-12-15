import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  assertNewProfile, Devices, listProfiles, loadProfile, removeProfile, saveProfile, validateOrigin, type Role,
} from '../scripts/network-auth.ts'

function home(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'design network '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('one-use invitations preserve the owner-selected role and store only server hashes', t => {
  const root = home(t)
  const owner = new Devices(root)
  const server = new Devices(root)
  for (const role of ['worker', 'browser', 'client'] as const) {
    const code = owner.invite(role, 'Office laptop')
    const invites = join(root, 'network/invites')
    const [file] = readdirSync(invites)
    assert.ok(!file.includes(code))
    assert.ok(!readFileSync(join(invites, file), 'utf8').includes(code))
    assert.throws(() => server.pair(code, role === 'worker' ? 'client' : 'worker'), /pairing code/)
    const { token, device } = server.pair(code, role)
    assert.deepEqual(readdirSync(invites), [])
    assert.equal(device.role, role)
    assert.equal(device.name, 'Office laptop')
    assert.equal(server.active(device.id), true)
    assert.equal(server.active('../invites'), false)
    assert.deepEqual(owner.check(token), device)
    assert.deepEqual(owner.list(), [device])
    assert.equal(device.expiresAt - device.createdAt, 30 * 24 * 60 * 60_000)
    const stored = join(root, 'network/devices', device.id)
    assert.ok(!readFileSync(stored, 'utf8').includes(token.split('.')[1]))
    assert.equal(lstatSync(stored).mode & 0o777, 0o600)
    assert.throws(() => owner.pair(code, role), /pairing code/)
    const wrong = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0')
    for (const invalid of ['', device.id, wrong, 'x' + token, token + '/', '../../settings.json', undefined, [token]])
      assert.throws(() => server.check(invalid as string), /credential/)
    assert.throws(() => owner.revoke('../invites'), /device ID/)
    owner.revoke(device.id)
    assert.equal(server.active(device.id), false)
    assert.throws(() => server.check(token), /credential/)
    assert.deepEqual(server.list(), [])
  }
  assert.throws(() => owner.invite('admin' as Role, 'A'), /role/)
  for (const name of ['', '   ', 'x'.repeat(101), 'foo\nbar', '\u001b[0m']) {
    assert.throws(() => owner.invite('browser', name), /device name/)
  }
})

test('expiry applies to unused codes and every credential check, including after restart', t => {
  const root = home(t)
  const owner = new Devices(root)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const unused = owner.invite('client', 'Desktop')
  const code = owner.invite('worker', 'Studio')
  now += 5 * 60_000 - 1
  const { token, device } = owner.pair(code, 'worker')
  now++
  assert.throws(() => new Devices(root).pair(unused, 'client'), /expired/)
  now = device.expiresAt - 1
  assert.deepEqual(new Devices(root).check(token), device)
  now++
  assert.equal(owner.active(device.id), false)
  assert.throws(() => owner.check(token), /expired/)
  assert.throws(() => new Devices(root).check(token), /expired/)
})

test('competing server processes redeem an invitation exactly once', async t => {
  const root = home(t)
  const owner = new Devices(root)
  const code = owner.invite('client', 'Personal computer')
  const module = new URL('../scripts/network-auth.ts', import.meta.url)
  const script = `
    import { Devices } from ${JSON.stringify(module.href)}
    import { readFileSync } from 'node:fs'
    const server = new Devices(process.argv[1])
    try {
      console.log(server.pair(readFileSync(0, 'utf8'), 'client').device.id)
    } catch (error) {
      if (!error.message.includes('pairing code')) throw error
    }
  `
  const attempts = await Promise.all(Array.from({ length: 4 }, () => new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, ['--input-type=module', '--eval', script, root],
      (error, stdout) => error ? reject(error) : resolve(stdout.trim()))
    child.stdin!.end(code)
  })))
  assert.equal(owner.list().length, 1)
  assert.deepEqual(attempts.filter(Boolean), [owner.list()[0].id])
})

test('named profiles save credentials privately, redact listings and reject duplicate writes', t => {
  const root = home(t)
  const server = new Devices(home(t))
  const paired = server.pair(server.invite('worker', 'Office PC'), 'worker')
  const origin = 'https://studio.example.com'
  const profile = { origin: 'https://STUDIO.example.com:443/', ...paired }
  const name = 'office-1.worker'
  assertNewProfile(root, name)
  assert.deepEqual(listProfiles(root), [])
  saveProfile(root, name, profile)
  assert.throws(() => assertNewProfile(root, name), /already exists/)
  assert.deepEqual(loadProfile(root, name), { ...paired, origin })
  assert.deepEqual(listProfiles(root), [{ name, origin, device: paired.device }])
  assert.throws(() => saveProfile(root, name, { ...profile, origin: 'https://other.example.com' }), /already exists/)
  assert.equal(loadProfile(root, name).origin, origin)
  assert.throws(() => saveProfile(root, 'mismatch', { ...profile, token: 'bad' }), /credential/)
  const dir = join(root, 'network/profiles')
  assert.deepEqual(readdirSync(dir), [name])
  for (const path of [join(root, 'network'), dir]) assert.equal(lstatSync(path).mode & 0o777, 0o700)
  assert.equal(lstatSync(join(dir, name)).mode & 0o777, 0o600)
  for (const path of ['', '..', 'a/b', '.hidden', 'a\\b', 'a?b', 'A'.repeat(65), '/tmp/foo']) {
    assert.throws(() => assertNewProfile(root, path), /profile name/)
    assert.throws(() => saveProfile(root, path, profile), /profile name/)
    assert.throws(() => removeProfile(root, path), /profile name/)
    assert.throws(() => loadProfile(root, path), /profile name/)
  }
  removeProfile(root, name)
  assert.deepEqual(listProfiles(root), [])
  assert.throws(() => loadProfile(root, name), /Unknown profile/)
  assert.deepEqual(server.check(paired.token), paired.device)
})

test('profile access fails closed for exposed files, malformed records and links', t => {
  const root = home(t)
  const other = home(t)
  const server = new Devices(root)
  const profile = { origin: 'http://127.0.0.1:8080', ...server.pair(server.invite('client', 'Mac'), 'client') }
  saveProfile(root, 'local', profile)
  const saved = join(root, 'network/profiles/local')
  chmodSync(saved, 0o644)
  assert.throws(() => loadProfile(root, 'local'), /0600/)
  chmodSync(saved, 0o600)
  writeFileSync(saved, profile.token)
  assert.throws(() => listProfiles(root), { message: 'Expected a valid private network record (mode 0600)' })
  symlinkSync(saved, join(root, 'network/profiles/redirect'))
  assert.throws(() => assertNewProfile(root, 'redirect'), /already exists/)
  assert.throws(() => loadProfile(root, 'redirect'), /private network record/)
  symlinkSync(join(root, 'network'), join(other, 'network'))
  assert.throws(() => new Devices(other), /0700/)
  assert.throws(() => saveProfile(other, 'copy', profile), /0700/)
  chmodSync(root, 0o755)
  assert.throws(() => listProfiles(root), /0700/)
})

test('only canonical HTTPS or local HTTP origins are accepted', () => {
  for (const [input, expected] of [
    ['https://Studio.Example.ts.net:443/', 'https://studio.example.ts.net'],
    ['https://100.64.1.2:8443', 'https://100.64.1.2:8443'],
    ['https://[fd00::1]:443/', 'https://[fd00::1]'],
    ['http://127.0.0.1:8080', 'http://127.0.0.1:8080'],
    ['http://[::1]:80/', 'http://[::1]'],
    ['http://LOCALHOST/', 'http://localhost'],
  ]) assert.equal(validateOrigin(input), expected)
  for (const raw of [
    '', 'example.org', 'ftp://example.org', 'http://studio.example.ts.net', 'http://100.64.1.2',
    'http://localhost.example.com', 'http://127.1', 'http://2130706433', 'http://0177.0.0.1',
    'http://0.0.0.0', 'http://[::ffff:127.0.0.1]', 'http://localhost.', 'http://%6cocalhost',
    'https://user:pass@studio', 'https://@studio', 'https://studio/..',
    'https://studio/%2e', 'https://studio//', 'https://studio/path', 'https://studio?',
    'https://studio/?q=1', 'https://studio/#private', 'https://studio#', 'https://studio\\',
    'https://studio:0', 'https://studio:65536', 'https://studio:', ' https://studio',
    'https://.example', 'https://abc..def', 'https://studio\n', 'https://[:::1]',
  ]) assert.throws(() => validateOrigin(raw), /origin/)
})
