import assert from 'node:assert/strict'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { chromium } from 'playwright'
import type { CaseInput, StateCase } from '../sdk/client.ts'
import { agentCall } from '../scripts/network-agent.ts'
import { pilot, useTestEnvironment } from './fixture.ts'

const html = (wide: string) => `<!doctype html>
  <script>
    if (localStorage.visited) throw new Error('Captured in a reused context')
    localStorage.visited = 'yes'
  </script>
  <style> @media(min-width:800px) { body { background:${wide} } } </style>
  <nav>Test</nav>
  <select><option>Normal</option><option>High</option></select>
  <label><input type="checkbox" data-design-sync="extra">More</label>`

async function fixture(t: TestContext) {
  const p = pilot()
  t.after(() => p.cleanup())
  const { call, checkout } = p
  p.env.DESIGN_STORYBOOK_ADAPTER = 'adapters/explorers/build.ts'
  writeFileSync(join(checkout, 'index.html'), html('white'))
  const task = await call('task.bind', {
    checkout, trusted:true, story:'auto', delegate:true, baseline:false, brief:'Check the layout',
  })
  const taskId = task.id
  async function build(eventId: string, color: string) {
    const draft = await call('round.reserve', {taskId, eventId, requireScreen:true})
    writeFileSync(join(draft.dir,'index.html'), html(color))
    const ref = {taskId, revisionId:draft.id}
    const built = await call('preview.build', ref)
    const {observationId, screenObservationId} = built
    await call('review.record', {...ref, observationId, screenObservationId, screenPassed:true, note:'Choice and toggle visible'})
    return {...ref, coverage:built.coverage}
  }
  const first = await build(task.events[0].id, 'teal')
  const ref = {taskId, revisionId:first.revisionId}
  const locked = await call('direction.lock', ref)
  assert.deepEqual(locked.coverage, first.coverage)
  return {call, taskId, build, ref, locked, home:p.env.DESIGN_HOME, url:task.url, get:() => call('task.get',{taskId})}
}

type Result = {caseId:string, observationId:string, imagePath?:string, change:string, sameImageAs?:string, previousObservationId?:string}

test('Batch captures isolate cases, deduplicate images and still require explicit review after a change', async t => {
  const {call, taskId, build, ref, get, home} = await fixture(t)
  const more = {id:'more',title:'More',steps:[{kind:'toggle',key:'extra',state:true}]}
  const cases = [
    {id:'same',title:'Same'},
    {id:'wide',title:'Wide',width:960},
    more,
    ...Array.from({length:20},(_,i) => ({id:'copy-'+i,title:'Copy '+i})),
  ]
  await call('state.inventory',{taskId,cases})
  const caseIds = ['app', ...cases.map(c => c.id)]
  const capture = async (revisionId:string, includeUnchanged = false):Promise<Result[]> =>
    (await call('state.captureBatch',{taskId,revisionId,caseIds,includeUnchanged})).results
  const started = performance.now()
  const first = await capture(ref.revisionId)
  t.diagnostic('24 fresh captures, one batch, ' + Math.round(performance.now()-started) + ' ms')
  assert.deepEqual(first.map(o => o.caseId),caseIds)
  assert.equal(new Set(first.map(o => o.observationId)).size,24)
  assert.equal(first.filter(o => o.imagePath).length,3)
  assert.ok(first.every(o => o.change === 'new'))
  assert.equal(first[1].sameImageAs,'app')
  const read = async (revisionId:string, row:Result) =>
    (await call('evidence.read',{taskId,revisionId,observationId:row.observationId})).imagePath
  assert.equal(await read(ref.revisionId,first[1]),first[0].imagePath)
  assert.equal(readFileSync(first[2].imagePath!).readUInt32BE(16),960)
  const reviews = first.map(({caseId,observationId}) => ({caseId,observationId,passed:true,note:'Verified ' + caseId}))
  const review = (items:object[]) => call('state.reviewBatch',{...ref,reviews:items})
  await assert.rejects(review([{...reviews[0],passed:undefined}]),/verdict/)
  await assert.rejects(review([reviews[0], reviews[0]]),/Duplicate/)
  await assert.rejects(review([reviews[0],{...reviews[1],observationId:first[0].observationId}]),/current image/)
  assert.ok((await get()).cases.every((c:StateCase) => c.status === 'pending'))
  const approved = await review(reviews)
  assert.deepEqual(approved.gaps,[])
  assert.deepEqual(await review(reviews),approved)
  await assert.rejects(review([{...reviews[0],passed:false}]),/already been reviewed/)

  const event = await call('feedback.submit',{taskId,caseId:'app',text:'Change only the wide layout',requestId:'wide'})
  const next = await build(event.id,'pink')
  await assert.rejects(capture(ref.revisionId),/locked revision/)
  const fresh = await capture(next.revisionId)
  assert.deepEqual(fresh.filter(o => o.imagePath).map(o => o.caseId),['wide'])
  for (const [i,row] of fresh.entries()) {
    assert.equal(row.change, row.caseId === 'wide' ? 'changed' : 'unchanged')
    assert.notEqual(row.observationId,first[i].observationId)
    assert.equal(row.previousObservationId,first[i].observationId)
  }
  assert.equal(await read(next.revisionId, fresh[1]),first[0].imagePath)
  const refreshed = await get()
  assert.equal(refreshed.gaps.length,24)
  assert.ok(refreshed.cases.every((c:StateCase) => c.status === 'pending' && !c.observationId))
  useTestEnvironment(t,{DESIGN_HOME:realpathSync(home)})
  const remote = await agentCall('state.captureBatch',{taskId,revisionId:next.revisionId,caseIds,includeUnchanged:true},call)
  const all: (Result & {png?:string})[] = remote.results
  assert.equal(all.filter(o => o.png).length,3)
  assert.equal(all[0].png,readFileSync(first[0].imagePath!,'base64'))
  assert.ok(all.every(o => !o.imagePath))
  assert.equal(all[1].sameImageAs,'app')
  const results = await agentCall('state.reviewBatch',{taskId,revisionId:next.revisionId,
    reviews:all.map(({caseId,observationId}) => ({caseId,observationId,passed:caseId !== 'wide',note:'Checked '+caseId}))},call)
  assert.deepEqual(results.gaps,['Check Wide'])
})

test('Invalid batches and changed case definitions never commit a partial board or partial review',async t => {
  const {call,ref,get,taskId} = await fixture(t)
  const invalid = {id:'invalid',title:'Invalid',steps:[{kind:'navigate',key:'unavailable'}]}
  const capture = (caseIds:string[]) => call('state.captureBatch',{...ref,caseIds})
  const observations = async () => (await get()).revisions.find((r:{id:string}) => r.id === ref.revisionId).observations.length
  await call('state.inventory',{taskId,cases:[invalid]})
  const before = await observations()
  await assert.rejects(capture([]),/1 to 32/)
  await assert.rejects(capture(Array(33).fill('app')), /1 to 32/)
  await assert.rejects(capture(['app','app']),/Duplicate/)
  await assert.rejects(capture(['app','missing']),/current case/)
  await assert.rejects(capture(['app','invalid']), /Capture 2 failed.*Invalid action/)
  assert.equal(await observations(),before)
  await call('state.inventory',{taskId,cases:[{id:'invalid',title:'Revised',width:500}]})
  const {results} = await capture(['app','invalid'])
  const reviews = results.map(({caseId,observationId}:Result) => ({caseId,observationId,passed:true,note:'Checked'}))
  await call('state.inventory',{taskId,cases:[{id:'invalid',title:'Revised',width:501}]})
  await assert.rejects(call('state.reviewBatch',{...ref,reviews}),/width changed/)
  await call('state.inventory',{taskId,cases:[{id:'invalid',title:'Revised'}]})
  await assert.rejects(call('state.reviewBatch',{...ref,reviews}),/width changed/)
  assert.ok((await get()).cases.every((c:StateCase) => c.status === 'pending'))
  assert.equal((await call('preview.capture',ref)).eligibleForReview,false)
})

test('Suggested checks reflect the controls and become required only after selection in the workspace', async t => {
  const {call, taskId, locked, url, get} = await fixture(t)
  const {suggestions, interactions} = locked.coverage
  assert.deepEqual(suggestions.map((c:CaseInput) => [c.width,c.theme]),[
    [390,'light'],[390,'dark'],[320,'light'],[480,'light'],[640,'dark'],[960,'light'],[1280,'dark'],
  ])
  assert.match(interactions.join(' '),/choose an option/)
  assert.match(interactions.join(' '),/both states/)
  assert.doesNotMatch(interactions.join(' '),/submission/)
  assert.equal(locked.cases.length,1)
  await assert.rejects(call('state.inventory',{taskId,cases:suggestions,expectedLockedId:'obsolete'}),/direction changed/)
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(10_000)
  await page.goto(url)
  const button = (name:string) => page.getByRole('button',{name,exact:true})
  await page.locator('[title="State canvas for the locked direction"]').click()
  await button('Suggested checks').click()
  const dialog = page.getByRole('dialog',{name:'Suggested checks'})
  await dialog.getByText(/choose an option/).waitFor()
  await button('Close').click()
  assert.equal((await get()).cases.length,1)
  await button('Suggested checks').click()
  for (const item of suggestions.slice(0,-1)) await dialog.getByLabel(item.title).uncheck()
  const saved = page.waitForResponse(r => r.url().endsWith('/api/state.inventory'))
  await button('Add selected cases').click()
  assert.ok((await saved).ok())
  const after = await get()
  const selected = suggestions.at(-1)
  assert.deepEqual(after.cases.map((c:StateCase) => c.id),['app', selected.id])
  assert.equal(after.cases[1].required,true)
  assert.deepEqual(after.coverage.suggestions,suggestions.slice(0,-1))
})
