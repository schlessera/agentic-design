import '../adapters/hosts/fixtures/home.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'

const binary = resolve('target/debug/design')

test('D95 · CI binds external and committed reviews to protected rules and the proposed merge', t => {
  const checkout = mkdtempSync(join(tmpdir(), 'design-ci-'))
  t.after(() => rmSync(checkout, { recursive: true, force: true }))
  const git = (...args:string[]) => execFileSync('git', ['--no-optional-locks', ...args], { cwd: checkout, encoding:'utf8' }).trim()
  const write = (name:string, contents:string) => {
    const path = join(checkout, name)
    mkdirSync(dirname(path), {recursive:true})
    writeFileSync(path, contents)
  }
  function commit(message: string) {
    git('add', '--all')
    git('-c', 'user.name=pilot', '-c', 'user.email=pilot@example.invalid', 'commit', '--no-gpg-sign', '-qm', message)
    return git('rev-parse', 'HEAD')
  }

  git('init', '-q', '--initial-branch=main')
  const policy = { version:1, cases:[{id:'picker',roots:['kit/Picker.tsx'], shared:['catalog.json'], packages:['kit'],realApp:true}] }
  write('.agentic-design/ci.json', JSON.stringify(policy))
  write('kit/Picker.tsx', "import { Button } from './Button'\nexport const Picker=Button")
  write('kit/Button.tsx', "import color from './tokens.json'\nexport const Button = color")
  write('kit/tokens.json', '{"color":"red"}')
  write('catalog.json', '["A"]')
  const base = commit('protected')
  git('switch','--quiet','-c','feature')
  write('catalog.json', '["B"]')
  const head = commit('only change the model list')
  const event = { checkout, base, head, repository:'example/picker' }
  const run = (input:object, passed:boolean) => {
    const index = readFileSync(join(checkout,'.git/index'))
    const status = git('status','--porcelain')
    const result = spawnSync(binary, ['ci','-'], { cwd:checkout, input:JSON.stringify({...event,...input}), encoding:'utf8' })
    assert.deepEqual(readFileSync(join(checkout,'.git/index')),index)
    assert.equal(git('status','--porcelain'),status)
    assert.equal(result.status, passed ? 0 : 1, result.stdout + result.stderr)
    const data = JSON.parse(result.stdout)
    assert.equal(data.passed,passed)
    assert.equal(data.reviewerSource,'self-reported')
    return data
  }
  const review = { mode:'record', reviewer:'Pilot', results:{picker:{status:'passed',context:'app'}} }
  assert.deepEqual(run({},false).cases[0].changed,['catalog.json'])
  const {record} = run(review,true)
  const {picker} = record.cases
  assert.equal(picker.scope,'precise')
  assert.deepEqual(Object.keys(picker.inputs),['catalog.json','kit/Button.tsx','kit/Picker.tsx','kit/tokens.json'])
  run({record},true)
  run({record:{...record,repository:'other'}},false)
  run({record:{...record,cases:{}}},false)
  for (const change of [{status:'failed'}, {context:'simulated',fixtureDigest:'a'.repeat(64)}]) {
    run({record:{...record,cases:{picker:{...picker,...change}}}},false)
  }
  const omitted = structuredClone(record)
  delete omitted.cases.picker.inputs['kit/tokens.json']
  assert.deepEqual(run({record:omitted},false).cases[0].stale,['kit/tokens.json'])

  write('.agentic-design/review.json',JSON.stringify(record))
  const attached = commit('include evidence in repository')
  run({head:attached},true)
  run({head:attached,record},false)
  write('kit/Other.tsx','export const Other = true')
  const other = commit('unrelated work')
  run({head:other},true)
  write('.agentic-design/ci.json',JSON.stringify({ version:1,cases:[] }))
  write('kit/Picker.tsx','export const Picker = import(dynamicName)')
  const dynamic = commit('runtime-loaded theme and remove mandate')
  const blocked = run({head:dynamic},false)
  assert.equal(blocked.cases[0].scope,'package')
  assert.match(blocked.cases[0].reason,/uncertain/)
  const replacement = run({...review,head:dynamic},true).record
  assert.ok(replacement.cases.picker.inputs['kit/Other.tsx'])
  run({head:dynamic,record:replacement},true)
  write('.agentic-design/review.json',JSON.stringify(replacement))
  write('other-package/new.ts','export const pkg = 1')
  run({head:commit('refresh evidence and add unrelated package')},true)
  write('kit/New.ts','export const pkg = 2')
  assert.deepEqual(run({head:commit('add a file in covered package')},false).cases[0].stale,['kit/New.ts'])

  git('switch','--quiet','main')
  write('kit/Button.tsx', "import color from './tokens.json'\nexport const Button = [color]")
  const moved = commit('target branch button changed')
  assert.deepEqual(run({base:moved,head,record},false).cases[0].stale,['kit/Button.tsx'])
  write('catalog.json','["Conflict"]')
  const conflict = commit('same catalog change')
  assert.match(run({base:conflict,head,record},false).errors.join(' '),/merge/)

  // A package can explicitly permit a private simulation. Its content never
  // travels to CI and its digest cannot satisfy a real app requirement.
  git('switch','--quiet','-c','simulation',base)
  policy.cases[0].realApp=false
  write('.agentic-design/ci.json',JSON.stringify(policy))
  const packageBase=commit('allow simulated consumers')
  write('kit/Picker.tsx',"export const Picker=import\n  (theme)")
  const simulation={base:packageBase,head:commit('runtime import across lines')}
  const simulated={status:'passed',context:'simulated',fixtureDigest:'f'.repeat(64)}
  const report=run({...review,...simulation,results:{picker:simulated}},true)
  assert.equal(report.cases[0].scope,'package')
  assert.match(report.cases[0].fixture,/self-reported/)
  run({...simulation,record:report.record},true)
  for (const bad of [{context:'unknown'}, {fixtureDigest:'short'}]) {
    run({...review,...simulation,results:{picker:{...simulated,...bad}}},false)
  }
  write('.agentic-design/review.json',JSON.stringify(report.record))
  const attachedSimulation=commit('add simulation evidence')
  run({...simulation,head:attachedSimulation},true)
  write('kit/Picker.tsx',"export const Picker=import\n  (otherTheme)")
  const stale=run({...simulation,head:commit('picker changed after review')},false)
  assert.deepEqual(stale.cases[0].stale,['kit/Picker.tsx'])
})
