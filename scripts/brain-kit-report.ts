type Event = {
  op:string; timeUs:number; durationMs:number; outcome:string
  state?:string; revisionId?:string; patchId?:string; complete?:boolean; passed?:boolean
}

// Activity is retained for a limited time. Unknown timings and outcomes are
// distinct from zero-cost work or an implementation that passed immediately.
export function evaluationHistory(events:Event[], implementation:{
  startedAtMs:number; updatedAtMs?:number; attempts:number; revisionId:string; spentCents?:number
}) {
  const rows = [...events].sort((a,b)=>a.timeUs-b.timeUs)
  const start = rows.find(e=>e.op==='task.bind' && e.outcome==='ok')
  const review = rows.find(e=>e.op==='review.record' && e.complete && e.passed && e.outcome==='ok')
  const request = rows.findLast(e=>e.op==='implementation.request' && e.revisionId===implementation.revisionId &&
    e.outcome==='ok' && e.timeUs/1000-e.durationMs<=implementation.startedAtMs)
  const attempts = rows.filter(e=>e.timeUs/1000>=implementation.startedAtMs &&
    ['implementation.reserve','implementation.repair','preview.build','review.record','implementation.review','patch.verify'].includes(e.op))
    .map(e=>({op:e.op,timeMs:Math.round(e.timeUs/1000),revisionId:e.revisionId,patchId:e.patchId,
      outcome:e.state ?? e.outcome,passed:e.passed}))
  const first = attempts.find(e=>e.op==='patch.verify')
  const verified = attempts.find(e=>e.op==='patch.verify' && e.outcome==='verified')
  return {
    firstReviewMs:start && review ? Math.round((review.timeUs-start.timeUs)/1000+start.durationMs) : null,
    implementationMs:implementation.updatedAtMs ? implementation.updatedAtMs-implementation.startedAtMs : null,
    requestToVerifiedMs:request && verified ? Math.round(verified.timeMs-request.timeUs/1000+request.durationMs) : null,
    costCents:implementation.spentCents ?? null,
    attempts:implementation.attempts, repairs:Math.max(0,implementation.attempts-1),
    firstVerification:first?.outcome ?? null, history:attempts,
  }
}
