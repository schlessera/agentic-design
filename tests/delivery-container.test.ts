import { adopt } from './implementation-fixture.ts'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { DesignClient, type Patch } from '../sdk/client.ts'
import { pilot } from './fixture.ts'

const skip = process.env.DESIGN_CONTAINER_TESTS !== '1'

test('AC56 · container replay and destination tests share only the verification copy', {skip,timeout:60_000}, async t=>{
  const p=pilot()
  t.after(()=>p.cleanup())
  const {checkout,call}=p
  p.env.DESIGN_STORYBOOK_ADAPTER='adapters/explorers/build.ts'
  writeFileSync(join(checkout,'index.html'),'<button>Choose</button>')
  const task=await call('task.bind',{checkout,trusted:true,delegate:true,
    brief:'Clarify picker',story:'auto',execution:'container',options:{explorer:'app'}})
  const taskId=task.id
  await p.ready(taskId)
  const draft=await call('round.reserve',{taskId,eventId:task.events[0].id,requireScreen:true})
  const ref={taskId,revisionId:draft.id}
  writeFileSync(join(draft.dir,'index.html'),'<button>Choose a model</button>')
  const preview=await call('preview.build',ref)
  assert.equal(preview.execution,'container')
  await call('review.record',{...ref,observationId:preview.observationId,
    screenObservationId:preview.screenObservationId,note:'Synthetic static app, matched views'})
  const locked=await call('direction.lock',ref)
  for (const {id:caseId} of locked.cases) {
    const shot=await call('state.capture',{...ref,caseId})
    await call('state.review',{...ref,caseId,observationId:shot.observationId,note:'Static app fixture'})
  }
  const commands=[
    ['node','-e',`
      const fs=require('node:fs'),assert=require('node:assert/strict')
      assert.equal(process.cwd(),'/tmp/src')
      assert.deepEqual(JSON.parse(process.env.DESIGN_CHANGED_FILES),['index.html'])
      assert.equal(fs.existsSync('.git'),false)
      assert.equal(fs.existsSync('/tmp/site'),false)
      assert.equal(fs.readFileSync('index.html','utf8'),'<button>Choose a model</button>')
      assert.equal(fs.existsSync(${JSON.stringify(checkout)}),false)
      fs.writeFileSync('generated-check','isolated')
    `],
    ['node','-e',`require('node:assert/strict').equal(require('node:fs').readFileSync('generated-check','utf8'),'isolated')`]
  ]
  const {patchId,candidateId,checkIds}=await adopt(call,ref,commands.map((argv,i)=>({
    id:'container-'+i,purpose:'Test isolated container '+i,argv,evidence:'assertion',review:'Inspect source and isolation'
  })))
  const verified=await call('patch.verify',{...ref,patchId,candidateId,checkIds})
  assert.equal(verified.canApply,true,JSON.stringify(verified.checks))
  assert.deepEqual(verified.checks.slice(1).map((c:{execution:string})=>c.execution),['container','container'])
  const url = new URL(task.url)
  const response = await fetch(url.origin + '/api/workspace.pair',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({code:url.hash.split('=')[1]})})
  const sdk=new DesignClient(url.origin,(await response.json()).token)
  assert.equal((await sdk.call<Patch>('patch.apply',{...ref,patchId,confirm:true})).status,'applied')
  const checked=await call('patch.verify',{...ref,patchId,candidateId,checkIds})
  assert.equal(checked.destinationVerified,true,JSON.stringify(checked.checks))
  assert.equal(checked.status,'applied')
  assert.equal(existsSync(join(checkout,'generated-check')),false)
  assert.equal(readFileSync(join(checkout,'index.html'),'utf8'),'<button>Choose a model</button>')

  // Restart against an absent runtime. A native fallback would write the
  // sentinel on the host. A failed check must leave undo available.
  p.stop()
  Object.assign(p.env,{DOCKER_HOST:'unix://'+join(p.state,'absent.sock')})
  const sentinel=join(p.state,'unexpected-native-check')
  const blocked=await call('patch.verify',{...ref,patchId,commands:[
    ['node','-e',`require('node:fs').writeFileSync(${JSON.stringify(sentinel)},'native')`]
  ]})
  assert.equal(blocked.status,'applied')
  assert.equal(blocked.canUndo,true)
  assert.equal(blocked.destinationVerified,false)
  assert.match(blocked.checks.at(-1).detail,/Docker/)
  assert.equal(existsSync(sentinel),false)
})
