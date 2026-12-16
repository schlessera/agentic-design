import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { saveProfile } from '../scripts/network-auth.ts'
import { pilot } from './fixture.ts'

test('A paired sharing worker publishes task links on its server unless a local link is requested', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const home = p.env.DESIGN_HOME
  const run = (args:string[], env:NodeJS.ProcessEnv = {}) => {
    const out = spawnSync(p.env.DESIGN_BIN, args, {env:{...p.env, ...env}, encoding:'utf8', timeout:15_000})
    assert.equal(out.status, 0, out.stderr)
    return {stdout:out.stdout.trim(), stderr:out.stderr.trim()}
  }
  const {id:taskId} = await p.call('task.bind', {checkout:p.checkout, trusted:true})
  const local = /^http:\/\/127\.0\.0\.1:\d+\/\?/
  assert.match(run(['url', taskId]).stdout, local)

  const pair = (name:string, share = true) => {
    const id = randomBytes(16).toString('hex')
    const now = Date.now()
    saveProfile(home, name, {origin:'https://design.example.test', token:id + '.' + randomBytes(32).toString('hex'),
      device:{id, name, role:'worker', ...(share ? {share:true as const} : {}), createdAt:now, expiresAt:now + 60_000}})
    return id
  }
  pair('updates', false)
  assert.match(run(['url', taskId]).stdout, local)
  const device = pair('box')
  const central = new RegExp('^https://design\\.example\\.test/\\?studio=1&task=w-' + device + '-[a-f0-9]{32}$')
  const link = run(['url', taskId]).stdout
  assert.match(link, central)
  assert.equal(run(['url', taskId]).stdout, link)
  const [grant] = JSON.parse(run(['worker', 'box', 'shares']).stdout)
  assert.deepEqual(grant, {id:new URL(link).searchParams.get('task'), taskId, allowApply:false})

  assert.equal(JSON.parse(run(['call', 'workspace.url', JSON.stringify({taskId})]).stdout).url, link)
  assert.match(run(['url', taskId, '--local']).stdout, local)
  assert.match(JSON.parse(run(['call', 'workspace.url', JSON.stringify({taskId})], {DESIGN_LOCAL_LINKS:'1'}).stdout).url, local)
  const [row] = JSON.parse(run(['call', 'task.list', '{}']).stdout)
  assert.ok(!row.url || local.test(row.url))

  pair('spare')
  const ambiguous = run(['url', taskId])
  assert.match(ambiguous.stdout, local)
  assert.match(ambiguous.stderr, /Kept the local link\. Several sharing workers.*DESIGN_WORKER=NAME/)
  assert.equal(run(['url', taskId], {DESIGN_WORKER:'box'}).stdout, link)
})
