import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { DesignClient, type Patch } from '../sdk/client.ts'
import { pilot } from './fixture.ts'

test('AC14–17 · one reviewed patch, two scopes, guards on source, approval and checks', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const { call, checkout } = p
  const picker = join(checkout, 'picker.txt')
  const git = (...args:string[]) => execFileSync('git',['--no-optional-locks',...args],{cwd:checkout})
  const index = () => readFileSync(join(checkout,'.git/index'))
  const staged = 'Debug flag on. Current model.'
  const before = 'Debug flag on. Next message.'
  const after = 'Debug flag on. Next message • effort.'
  writeFileSync(picker,staged)
  git('add','picker.txt')
  const startingIndex = index()
  writeFileSync(picker,before)
  const extra = join(checkout, 'other.md')
  writeFileSync(extra, 'unrelated work')

  // A separate screen observation is required, even for this simulated screen.
  writeFileSync(p.env.DESIGN_STORYBOOK_ADAPTER,`
    import {mkdirSync,writeFileSync,readFileSync} from "node:fs"
    const [source,site] = process.argv.slice(2)
    mkdirSync(site)
    writeFileSync(site+'/iframe.html','<div id="storybook-root"><button>'+readFileSync(source + '/picker.txt','utf8')+'</button></div>')
    console.log(JSON.stringify({path:'/iframe.html?id=pilot',screenPath:'/iframe.html?id=pilot&screen=1',simulated:true}))
  `)
  const task = await call('task.bind',{ checkout,trusted:true,delegate:true,brief:'Show effort' })
  const taskId = task.id
  await p.ready(taskId)
  const draft = await call('round.reserve',{taskId,eventId:task.events[0].id})
  const ref = {taskId,revisionId:draft.id}
  writeFileSync(join(draft.dir,'picker.txt'),after)
  writeFileSync(join(draft.dir,'picker.stories.ts'),'export const Pinned = {}')
  writeFileSync(join(draft.dir,'picker.test.ts'),'export const test = true')
  const preview = await call('preview.build',ref)
  assert.ok(preview.screenObservationId)
  await call('review.record',{...ref,observationId:preview.observationId,note:'Fixture component review'})
  await assert.rejects(call('patch.prepare',ref),/lock/i)
  await call('direction.lock',ref)
  const plan = await call('patch.prepare',ref)
  assert.deepEqual(plan.disputed,['other.md','picker.txt'])
  assert.match(plan.designDiff,/\+Debug flag on\. Next message • effort\./)
  assert.match(plan.designDiff,/picker\.stories\.ts/)
  assert.match(plan.designDiff,/picker\.test\.ts/)
  assert.doesNotMatch(plan.designDiff,/unrelated work/)
  assert.equal(plan.canApply,false)
  assert.ok(plan.gaps.some((s:string) => /screen/i.test(s)))
  const selection = {...ref,patchId:plan.patchId}
  const scoped = await call('patch.prepare',{...ref,include:['picker.txt'],exclude:['other.md']})
  assert.deepEqual(scoped.disputed,[])
  assert.match(scoped.featureDiff,/-current/)
  assert.doesNotMatch(scoped.featureDiff,/unrelated work/)
  assert.equal(scoped.designDiff,plan.designDiff)
  await call('review.record',{...ref,observationId:preview.screenObservationId,view:'screen',note:'Simulated screen review'})

  const pair = async (link:string) => {
    const url = new URL(link)
    const result = await fetch(url.origin + '/api/workspace.pair',{method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify({code:url.hash.split('=')[1]})})
    assert.ok(result.ok)
    return new DesignClient(url.origin,(await result.json()).token)
  }
  const sdk = await pair(task.url)
  const commands = [['node','-e',"if (!require('node:fs').readFileSync('picker.txt','utf8').includes('effort')) process.exit(1)"]]
  await assert.rejects(sdk.call('patch.verify',{...selection,commands}),/trusted CLI/)
  const failed = await call('patch.verify',{...selection,commands:[['node','-e','process.exit(3)']]})
  assert.equal(failed.status,'failed')
  assert.equal((await sdk.call<Patch>('patch.verify',selection)).canApply,false)
  const success = await call('patch.verify',{...selection,commands})
  assert.equal(success.status,'verified')
  assert.equal(success.canApply,true)
  assert.equal(success.verificationScope,'replay')
  assert.equal(success.destinationVerified,false)
  const choice = {...selection,confirm:true}
  await assert.rejects(call('patch.apply',choice),/confirm|authority|reviewer/i)
  await assert.rejects(sdk.call('patch.apply',selection),/confirm/i)
  await assert.rejects(sdk.call('patch.authorizeApply',choice))
  writeFileSync(picker,'late edit')
  await assert.rejects(sdk.call('patch.apply',choice))
  assert.equal((await call('patch.inspect',selection)).status,'drifted')
  assert.equal(readFileSync(picker,'utf8'),'late edit')
  writeFileSync(picker,before)
  git('apply','--binary',success.patchPath)
  const external=await call('patch.verify',{...selection,commands})
  assert.equal(external.status,'present')
  assert.equal(external.canUndo,false)
  assert.equal(external.destinationVerified,true)
  git('apply','--reverse','--binary',success.patchPath)
  assert.equal((await call('patch.verify',{...selection,commands})).canApply,true)
  const applied = await sdk.call<Patch>('patch.apply',choice)
  assert.equal(applied.status,'applied')
  assert.equal(applied.canUndo,true)
  assert.equal(readFileSync(picker,'utf8'),after)
  assert.ok(existsSync(join(checkout,'picker.test.ts')))
  assert.deepEqual(index(),startingIndex)
  const destination=await call('patch.verify',selection)
  assert.equal(destination.verificationScope,'destination')
  assert.equal(destination.destinationVerified,false)
  assert.equal(destination.checks[1].status,'missing')
  const failure=await call('patch.verify',{...selection,commands:[['node','-e',"require('node:fs').writeFileSync('picker.txt','wrong')"]]})
  assert.equal(failure.status,'applied')
  assert.equal(failure.canUndo,true)
  assert.equal(failure.destinationVerified,false)
  assert.equal(failure.checks.at(-1).name,'Source integrity')
  assert.equal(failure.checks.at(-1).status,'failed')
  assert.equal(readFileSync(picker,'utf8'),after)
  const inspected=await call('patch.verify',{...selection,commands})
  assert.equal(inspected.status,'applied')
  assert.equal(inspected.destinationVerified,true)
  assert.equal(inspected.checks[0].name,'Destination capture')
  assert.equal(inspected.checks[1].execution,'native')
  assert.equal(inspected.operationId,applied.operationId)
  p.stop()
  const restored = await pair((await call('workspace.url',{taskId})).url)
  assert.equal((await restored.call<Patch>('patch.apply',choice)).status,'applied')
  assert.equal((await call('patch.inspect',selection)).destinationVerified,true)
  writeFileSync(picker,'external write')
  await assert.rejects(restored.call('patch.undo',choice))
  assert.equal(readFileSync(picker,'utf8'),'external write')
  writeFileSync(picker,after)
  assert.equal((await restored.call<Patch>('patch.undo',choice)).status,'undone')
  assert.equal(readFileSync(picker,'utf8'),before)
  assert.equal(readFileSync(extra,'utf8'),'unrelated work')
  assert.ok(!existsSync(join(checkout,'picker.test.ts')))
  assert.deepEqual(index(),startingIndex)
})
