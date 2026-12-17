import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evaluationHistory } from '../scripts/brain-kit-report.ts'

test('Evaluation keeps first verification, repairs and elapsed time separate from final success',()=>{
  const implementation={startedAtMs:250,updatedAtMs:600,attempts:2,revisionId:'design'}
  const event=(op:string,end:number)=>({op,timeUs:end*1000,durationMs:20,outcome:'ok',revisionId:'design'})
  const report=evaluationHistory([
    {...event('patch.verify',600),state:'verified'},
    event('implementation.repair',450),
    {...event('patch.verify',400),state:'failed'},
    event('implementation.request',250),
    {...event('review.record',200),complete:true,passed:true},
    {...event('review.record',130),complete:false,passed:false},
    event('task.bind',100),
  ],implementation)
  assert.equal(report.firstReviewMs,120)
  assert.equal(report.implementationMs,350)
  assert.equal(report.requestToVerifiedMs,370)
  assert.equal(report.costCents,null)
  assert.equal(report.repairs,1)
  assert.equal(report.firstVerification,'failed')
  assert.deepEqual(report.history.map(event=>event.outcome),['failed','ok','verified'])
  const unavailable=evaluationHistory([],{...implementation,spentCents:0})
  assert.equal(unavailable.costCents,0)
  assert.equal(unavailable.firstReviewMs,null)
  assert.equal(unavailable.firstVerification,null)
})
