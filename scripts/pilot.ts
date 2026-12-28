// An opt-in integration test of the real native renderer. The fixture takes
// the place of a coding agent, so this test cannot establish host/model parity.
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import type { Task, Revision, DesignEvent, Observation } from '../sdk/client.ts'

const [, , target, trust] = process.argv
if (!target || trust !== '--trust') throw new Error('npm run pilot -- CHECKOUT --trust')
const checkout = realpathSync(target)
const binary = resolve(process.env.DESIGN_BIN || 'target/debug/design')
const home = mkdtempSync(join(homedir(), 'design-pilot-'))
const env = { ...process.env, DESIGN_HOME: home, DESIGN_STORYBOOK_ADAPTER: 'scripts/brain-kit/build.ts' }
const git = (...args: string[]) => execFileSync('git',['--no-optional-locks','-C',checkout,...args])
const status = () => ['status --porcelain', 'diff --binary','diff --cached --binary'].map(cmd=>git(...cmd.split(' ')))
const before = status()
const index = readFileSync(git('rev-parse','--path-format=absolute','--git-path','index').toString().trim())
function call(op: string, input: object = {}) {
  return JSON.parse(execFileSync(binary, ['call',op,'-'], {env, input:JSON.stringify(input), encoding:'utf8'}))
}
function run(script: string, ...args: string[]) {
  return JSON.parse(execFileSync(process.execPath,[script,...args],{env, encoding:'utf8'}))
}

console.log('Retaining test results in', home)
try {
  const task:Task = call('task.bind',{checkout,trusted:true,brief:'Make the locked chat model explicit.'})
  const taskId=task.id
  const get=():Task=>call('task.get',{taskId})
  const ready=async()=>{
    for (let n=0;n<600;n++) {
      const current=get().revisions[0]
      if (current.status==='ready') return
      if (current.status==='failed') assert.fail(current.error)
      await delay(1000)
    }
    assert.fail('Timed out waiting for baseline')
  }
  console.log('Building current picker for',taskId)
  await ready()

  function fixtureResponse(event: DesignEvent, label: string, heading:string) {
    const input={taskId,eventId:event.id}
    const draft=call('round.reserve',input)
    assert.equal(draft.label,label)
    assert.equal(call('round.reserve',input).id,draft.id)
    execFileSync('git',['apply','--no-index',resolve('scripts/brain-kit/fixtures',label+'.patch')],
      {cwd:draft.dir, env:{...env,GIT_CEILING_DIRECTORIES:resolve(draft.dir,'..')}})
    console.log('Building',label)
    const result=call('preview.build',{taskId, revisionId:draft.id})
    const row=get().revisions.find((rev:Revision)=>rev.id===draft.id)!
    assert.equal(row.status,'pending')
    assert.ok(!row.url)
    const verified=run('scripts/brain-kit/verify.ts',result.url,heading,join(home,label))
    assert.equal(verified.cases.length,4)
    call('review.record',{taskId,revisionId:draft.id,observationId:result.observationId,
      note:'Scripted pilot fixture. Verified the heading and footer in four composer cases. No model review.'})
    return verified
  }

  const first=fixtureResponse(task.events[0],'1a','Model for this chat · locked')
  const url=call('workspace.url',{taskId}).url
  const {event,captures}:{event:DesignEvent,captures:Observation[]} =
    run('scripts/feedback.ts',url,join(home,'workspace.png'))
  const evidence=(o:Observation)=>call('evidence.read',{taskId,revisionId:o.revisionId,observationId:o.id}).imagePath
  assert.notDeepEqual(readFileSync(evidence(captures[0])),readFileSync(evidence(captures[1])))
  execFileSync(binary,['stop'],{env})
  // Retry the same feedback after losing its first acknowledgment.
  const receipt=call('feedback.submit',{...event,taskId})
  assert.equal(receipt.id,event.id)
  assert.equal(receipt.observationId,captures[0].id)
  const second=fixtureResponse(receipt,'2a','Chat model · locked')
  assert.equal(second.footer,first.footer)
  const final=get()
  assert.deepEqual(final.revisions.map(r=>r.label),['Current','1a','2a'])
  assert.deepEqual(final.events.map(e=>e.status),['acted','acted'])
  assert.equal(final.events[1].resultId,final.revisions[2].id)
  assert.deepEqual(status(),before)
  assert.deepEqual(readFileSync(git('rev-parse','--path-format=absolute','--git-path','index').toString().trim()),index)
  console.log('One correction after restart. The footer, checkout and index are unchanged.')
  console.log('Reopen with DESIGN_HOME=' + home + ' ' + binary + ' browser ' + taskId)
} finally {
  execFileSync(binary,['stop'],{env})
}
