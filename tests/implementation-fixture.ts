import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'

type Call = (op:string, input:any) => Promise<any>
type Design = {taskId:string; revisionId:string; claimId?:string}

export function assertion(purpose:string, code:string, id = 'behavior') {
  return {id,purpose,argv:['node','-e',code],evidence:'assertion',review:purpose}
}

export function labelCheck(path:string,text:string) {
  return assertion('Display the approved label in '+path,
    "require('node:assert/strict').ok(require('node:fs').readFileSync("+JSON.stringify(path)+",'utf8').includes("+JSON.stringify(text)+"))")
}

// Reuse a known good design delta for delivery fixtures. Separate workflow tests
// edit the fresh candidate independently and deliberately diverge from D.
export async function adopt(call:Call, design:Design, checks:object[]) {
  const draftDiff = await call('patch.prepare',design)
  const {taskId,claimId}=design
  const requestId=randomUUID()
  const scope={kind:'feature',paths:draftDiff.files.map((file:{path:string})=>file.path)}
  await call('implementation.request',{...design,requestId,scope})
  const slot = await call('implementation.reserve',{taskId,requestId,claimId})
  const candidate = {taskId,revisionId:slot.id,claimId}
  execFileSync('git',['apply','--no-index','--binary',draftDiff.patchPath],{
    cwd:slot.dir,env:{...process.env,GIT_CEILING_DIRECTORIES:dirname(slot.dir)},
  })
  const built = await call('preview.build',{...candidate,editorId:slot.editorId,
    rationale:'Retain the approved fixture behavior and check the affected caller.'})
  await call('review.record',{...candidate,...built.reviewInput,screenPassed:true,note:'Fixture implementation matches the approved design'})
  const result = await call('implementation.inspect',{taskId,requestId})
  const cases=result.cases.filter((c:{required:boolean})=>c.required)
  if(cases.length){
    const captures=await call('state.captureBatch',{...candidate,caseIds:cases.map((c:any)=>c.id)})
    await call('state.reviewBatch',{...candidate,reviews:captures.results.map(({caseId,observationId}:any)=>({
      caseId,observationId,note:'Checked on the implementation',passed:true,
    }))})
  }
  const ref = {...design,candidateId:slot.id}
  const {planId} = await call('verification.plan',{...ref,checks})
  const patch = await call('patch.prepare',{...ref,planId})
  assert.equal(patch.canApply,false)
  assert.equal(patch.designDiff,draftDiff.designDiff)
  return {...ref,patchId:patch.patchId,planId,checkIds:patch.checkIds,patchPath:patch.patchPath}
}
