import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import metadata from '../package.json' with { type: 'json' }
import { ReleaseFeed } from '../scripts/network-release.ts'

const current = metadata.version
const update = current.split('.').map((v, i) => i === 2 ? Number(v) + 1 : v).join('.')
const name = '@schlessera/agentic-design'
const registry = 'https://registry.npmjs.org/' + name
const latest = registry + '/latest'
const website = 'https://github.com/schlessera/agentic-design'
const api = 'https://api.github.com/repos/schlessera/agentic-design'
const range = 'v' + current + '...v' + update
const url = website + '/releases/tag/v' + update
const release = api + '/releases/tags/v' + update
const compare = api + '/compare/' + range + '?per_page=20&page=1'
const generated = '**Full Changelog**: ' + website + '/compare/' + range
const tag = { tag_name: 'v' + update, draft: false, prerelease: false, html_url: url, body: generated }
function record(version: string) {
  return { name, version, dist: {
    tarball: registry + '/-/agentic-design-' + version + '.tgz',
    integrity: 'sha512-' + 'A'.repeat(86) + '==',
  } }
}

function fixture(t: TestContext) {
  const responses = new Map<string, unknown>([[latest, record(update)], [release, tag]])
  const requests: string[] = []
  const options: RequestInit[] = []
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    requests.push(path)
    options.push(init)
    const data = responses.get(path)
    if (data instanceof Error) throw data
    return data ? Response.json(data) : new Response(null, { status: 404 })
  })
  return { feed: new ReleaseFeed(), responses, requests, options, advance(ms: number) { now += ms } }
}

test('one feed shares discovery and caches the current version without requesting GitHub', async t => {
  const { feed, requests, responses, advance } = fixture(t)
  responses.set(latest, record(current))
  const first = await Promise.all([feed.check(), feed.check(), feed.check(true)])
  for (const result of first) assert.deepEqual(result, { checkedAt: Date.now(), available: current })
  advance(30 * 60_000 - 1)
  assert.deepEqual(await feed.check(), first[0])
  assert.deepEqual(requests, [latest])
  advance(1)
  responses.set(latest, record('0.0.0'))
  assert.equal((await feed.check()).available, '0.0.0')
  assert.deepEqual(requests, [latest, latest])
  await feed.check(true)
  assert.deepEqual(requests, [latest, latest, latest])
})

test('GitHub generated changelogs use the exact comparison and show non-merge subjects only', async t => {
  const { feed, responses, requests, options } = fixture(t)
  const commit = (message: string, parents = [{}]) => ({ commit: { message }, parents })
  responses.set(compare, {
    commits: [commit('Retain feedback\n\nDetailed body.'), commit('Add recovery'), commit('Merge', [{}, {}])],
    files: [{ patch: '+ignore' }],
  })
  const result = await feed.check()
  assert.deepEqual(result, { checkedAt: Date.now(), available: update, url, notes: '• Retain feedback\n• Add recovery' })
  assert.deepEqual(requests, [latest, release, compare])
  assert.ok(options.every(option => option.redirect === 'error' && option.signal === options[0].signal))
  responses.set(compare, { commits: Array.from({ length: 60 }, () => commit('x'.repeat(500))) })
  const notes = (await feed.check(true)).notes!
  assert.equal(notes.split('\n').length, 20)
  assert.ok(notes.length <= 4000)
})

test('authored notes stay bounded, ignore supplied URLs, and take priority over commit summaries', async t => {
  const { feed, responses, requests } = fixture(t)
  responses.set(release, { ...tag, html_url: 'https://example.invalid/', body: 'Keep settings.\r\n\u202eReload.\n\n' + generated })
  const result = await feed.check()
  assert.equal(result.url, url)
  assert.equal(result.notes, 'Keep settings.\nReload.')
  responses.set(release, { ...tag, body: 'x'.repeat(9000) })
  assert.equal((await feed.check(true)).notes, 'x'.repeat(3999) + '…')
  responses.set(release, { ...tag, body: '**Full Changelog**: https://example.invalid/compare/' + range })
  await feed.check(true)
  assert.deepEqual(requests, [latest, release, latest, release, latest, release])
})

test('invalid, unpublished or missing notes leave a stable update and get rechecked sooner', async t => {
  const { feed, responses, advance, requests } = fixture(t)
  for (const data of [
    { ...tag, tag_name: 'v' + current }, { ...tag, draft: true }, { ...tag, prerelease: true },
    { ...tag, body: generated.replace(update, '1.0.0') }, { ...tag, body: null },
    { ...tag, body: 'x'.repeat(2 * 1024 * 1024) }, new Error('GitHub offline'), undefined,
  ]) {
    responses.set(release, data)
    const result = await feed.check(true)
    assert.equal(result.available, update)
    assert.equal(result.url, url)
    assert.equal(result.notes, undefined)
    assert.equal(result.error, undefined)
  }
  assert.ok(!requests.includes(compare))
  responses.set(release, { ...tag, body: 'Now published.' })
  advance(60_000)
  assert.equal((await feed.check()).notes, undefined)
  advance(4 * 60_000)
  assert.equal((await feed.check()).notes, 'Now published.')
})

test('bad registry data and offline checks retry without leaking transport errors', async t => {
  const { feed, requests, responses, advance } = fixture(t)
  for (const data of [record(update + '-beta'), { ...record(update), name: 'other' }, new Error('private data')]) {
    responses.set(latest, data)
    const failed = await feed.check(true)
    assert.equal(failed.available, undefined)
    assert.match(failed.error!, /npm/)
    assert.doesNotMatch(failed.error!, /private data/)
  }
  responses.set(latest, record(current))
  advance(59_999)
  assert.ok((await feed.check()).error)
  assert.deepEqual(requests, [latest, latest, latest])
  advance(1)
  assert.equal((await feed.check()).available, current)
})

test('a short abort deadline bounds the complete check', async t => {
  const timeout = new AbortController()
  const durations: number[] = []
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    durations.push(ms)
    return timeout.signal
  })
  t.mock.method(globalThis, 'fetch', (_url: string, opts: RequestInit) =>
    new Promise<Response>((_, reject) => opts.signal!.addEventListener('abort', () => reject(new Error('aborted')))))
  const checking = new ReleaseFeed().check()
  timeout.abort()
  assert.match((await checking).error!, /npm/)
  assert.deepEqual(durations, [5000])
})
