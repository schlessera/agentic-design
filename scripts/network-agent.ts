import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { z } from 'zod/v4'

const text = z.string().min(1)
const task = {taskId:text}
const detail = z.enum(['summary','full']).optional()
const count = z.int().min(1).max(26).optional()
const revision = {...task, revisionId:text}
const claim = {claimId:text.optional()}
const observation = {...revision, observationId:text}
const candidate = {...revision, candidateId:text.optional()}
const patch = {...candidate, patchId:text}
const implementation = {...task, requestId:text}
const writeScope = z.strictObject({
  kind:z.enum(['story','component','feature','shared']), paths:z.array(text).min(1),
  packages:z.array(text).optional(), roles:z.array(z.enum(['source','story','test','style','asset','config'])).optional(),
  allEdits:z.boolean().optional(),
  story:text.optional(), exclude:z.array(text).optional(),
})
const display = {
  width:z.int().positive().optional(), height:z.int().positive().optional(),
  theme:z.enum(['light','dark','system']).optional(),
}
const view = z.enum(['component','screen']).optional()
const steps=z.array(z.strictObject({kind:z.enum(['choose','toggle','step']),key:text,state:z.union([z.boolean(),text]).optional()})).max(30).optional()
const reference = z.strictObject({
  revisionId:text, observationId:text.optional(), region:text.optional(), view,
  role:z.enum(['preference','constraint']).optional(), step:text.optional(),
})

// Keep one set of strict input schemas for the individual MCP tools, the
// generic design_call tool and the server's agent endpoint.
type Tool = {description:string, inputSchema:z.ZodObject, readOnly:boolean}
export const localTools = new Map<string,Tool>()
function tool(operation:string, description:string, fields:z.ZodRawShape, readOnly = false) {
  localTools.set(operation, {description, inputSchema:z.strictObject(fields), readOnly})
}

tool('logs.query', 'Inspect private local Design logs, newest first. Use summary for errors and latency percentiles, then narrow by task, turn (eventId), requestId or operation. Unix timestamps are microseconds.', {
  taskId:text.optional(), requestId:text.optional(), eventId:text.optional(), revisionId:text.optional(),
  event:text.optional(), source:text.optional(), op:text.optional(), errors:z.boolean().optional(),
  minDurationMs:z.number().nonnegative().optional(), sinceUs:z.int().nonnegative().optional(),
  summary:z.boolean().optional(), limit:z.int().min(1).max(500).optional(),
}, true)
tool('service.status', 'Check the local design service.', {}, true)
tool('task.list', 'Find tasks for this checkout. Select a checkout explicitly or set all=true to include other projects. Default MCP results are summaries.', {
  checkout:text.optional(), all:z.boolean().optional(), summary:z.boolean().optional(), detail,
}, true)
tool('task.link', 'Get the paired Studio link and publication status. Use worker to select a sharing profile. Local reviewer links stay in the CLI.', {
  ...task, worker:text.optional(), local:z.boolean().optional(),
})
tool('task.get', 'Read active revisions, review inputs and pending work. Use detail=full for all history and evidence.', {...task,detail}, true)
tool('task.changes', 'Inspect source drift without refreshing previews.', task, true)
tool('task.refresh', 'Refresh affected previews from the current checkout without launching an agent.', {...task,...claim})
tool('comparison.read', 'Show labelled captures of Current and the active alternatives in a round. Unreviewed replacements are labelled.', {
  ...task, round:z.int().positive().optional(), view,
}, true)
tool('feature.inspect','List related design tasks and their separate locks.',task,true)
tool('feature.borrow','Reference an exact reviewed revision in another task on the same feature.',{
  ...revision,...claim,otherTaskId:text,text,requestId:text,region:text.optional(),observationId:text.optional(),view,step:text.optional(),role:reference.shape.role,
})
tool('reconciliation.propose','Propose a single owner and comparison of two locked directions.',{
  ...task,...claim,otherTaskId:text,requestId:text,ownerId:text.optional(),
})
tool('reconciliation.inspect','Read the proposed combination, its parents and missing checks.',task,true)
tool('reconciliation.review','Record review of a proposed combination case.',{...observation,...claim,caseId:text,note:text,passed:z.boolean()})
tool('reconciliation.accept','Resolve a combined design only within delegated decision authority.',{...revision,...claim,compatible:z.boolean(),reason:text})
tool('reference.list','List materials attached to this design task.',task,true)
tool('reference.read','Inspect an attached reference and its measured or inferred structure.',{...task,id:text},true)
tool('reference.use','Record how a material influenced a specific revision.',{...revision,id:text,note:text})
tool('reference.add','Attach an existing project-relative image or supplied base64 image.',{...task,path:text.optional(),data:text.optional(),title:text.optional()})
tool('reference.library','List explicitly saved references for reuse.',task,true)
tool('reference.import','Bring a saved reference into the current design.',{...task,id:text})
tool('policy.get', 'Check the task policy, limits and outstanding checks.', task, true)
tool('policy.inspect', 'Record an evidence-based design check, the choice and remaining uncertainty.', {
  ...observation, ...claim, choice:text, reason:text, uncertainty:text, passed:z.boolean(), eventId:text.optional(),
})
tool('integration.status', 'Read effective project settings and instruction status.', task, true)
tool('feedback.submit', 'Save a brief or feedback. Set ask=true for discussion without variations. Retry with the identical requestId and content.', {
  ...task, requestId:text, text, count, ask:z.boolean().optional(),
  references:z.array(reference).optional(), revisionId:text.optional(),
  observationId:text.optional(), region:text.optional(), caseId:text.optional(),
  redirect:z.boolean().optional(), reserveChoice:z.boolean().optional(),
  repeat:z.boolean().optional(), reusePending:z.boolean().optional(),
})
tool('feedback.reply', 'Answer a design question or recommend a direction without generating or locking a design. For an implementation or a state check, report a question or why you stopped. That request stays open and a later report replaces the last one.', {
  ...task, ...claim, eventId:text, text,
})
tool('round.reserve', 'Reserve one draft directory per slot for this event. Retry to recover the same slots.', {
  ...task, ...claim, eventId:text, count, baseId:text.optional(), requireScreen:z.boolean().optional(),
  directions:z.array(z.strictObject({title:text.optional(),intent:text.optional(),screen:z.boolean().optional()})).optional(),
})
tool('preview.build', 'Build one reserved slot. Inspect its returned images before recording review.', {
  ...revision, ...claim, editorId:text.optional(), requireScreen:z.boolean().optional(), rationale:text.optional(),
})
tool('preview.capture', 'Inspect a replay. Use reviewInput from preview.build for review.record.', {...revision,...claim,...display,view,step:text.optional(),steps})
tool('preview.foundations', 'Inspect the rendered typography, tokens, colors and native controls.', {...revision,...display,view,step:text.optional(),steps},true)
tool('job.cancel', 'Interrupt an active preview for this revision.', {...revision,...claim})
tool('evidence.read', 'Read a particular observation as a PNG for visual review.', observation, true)
tool('review.record', 'Record visual review. Set screenPassed for a distinct or simulated screen. On failure use the new correction.dir and editorId.', {
  ...observation, ...claim, note:text, view, title:text.optional(), intent:text.optional(),
  screenObservationId:text.optional(), screenPassed:z.boolean().optional(), screenNote:text.optional(), passed:z.boolean().optional(),
})
tool('comparison.set', 'Set the shared viewport, view, theme or interaction synchronization.', {
  ...task, ...display, view, step:text.nullable().optional(), sync:z.boolean().optional(),
})
tool('direction.lock', 'Lock a reviewed direction or region when the decision is delegated.', {
  ...revision, ...claim, region:text.optional(), reason:text.optional(),
})
tool('direction.unlock', 'Unlock a direction or region when delegated.', {...task, ...claim, region:text.optional()})
tool('state.inventory', 'Set the cases to review for this design.', {
  ...task, ...claim, expectedLockedId:text.optional(), cases:z.array(z.strictObject({
    id:text, title:text, story:text.optional(), required:z.boolean().optional(), ...display, view, steps,
  })),
})
tool('state.capture', 'Render a specific case and return its observation and image.', {
  ...task, ...claim, caseId:text, revisionId:text.optional(),
})
tool('state.review', 'Record visual review of one state and its exact observation.', {
  ...observation, ...claim, caseId:text, note:text, passed:z.boolean().optional(),
})
tool('state.captureBatch', 'Capture up to 32 cases together. Inspect unique images. Unchanged cases still require a decision. For fetchImage use evidence.read.', {
  ...revision, ...claim, caseIds:z.array(text).min(1).max(32), includeUnchanged:z.boolean().optional(),
})
tool('state.reviewBatch', 'Record an explicit decision for every inspected case and exact observation.', {
  ...revision, ...claim, reviews:z.array(z.strictObject({caseId:text, observationId:text, note:text, passed:z.boolean()})).min(1).max(32),
})
tool('implementation.request', 'Start a separate implementation only when explicitly requested. Reuse the same request ID on retry.', {
  ...implementation, ...claim, revisionId:text, scope:writeScope.optional(), scopeReason:text.optional(),
  maxAttempts:z.int().min(1).max(20).optional(), minutes:z.int().min(1).max(1440).optional(),
})
tool('implementation.inspect', 'Read the saved implementation assignment, candidate and remaining checks.', {
  ...task, requestId:text.optional(),
}, true)
tool('implementation.reserve', 'Recover one implementation editor for a saved request. Keep the approved design unchanged.', {
  ...implementation, ...claim,
})
tool('implementation.repair', 'Reserve a new candidate from the failed implementation. Keep the original write scope.', {
  ...implementation, ...claim, candidateId:text.optional(), retryId:text, note:text,
})
tool('implementation.cancel', 'Cancel the specified implementation when requested.', {...implementation, ...claim})
tool('implementation.resume', 'Resume a blocked implementation only when authorized.', {...implementation, ...claim, note:text.optional()})
tool('patch.prepare', 'Prepare a scoped patch for review without writing the destination. Use the locked design revision and its candidate.', {
  ...candidate, planId:text.optional(), include:z.array(text).optional(), exclude:z.array(text).optional(),
  taskEdits:z.record(z.string(),z.array(z.strictObject({before:z.string(),after:z.string()}))).optional(),
})
tool('patch.inspect', 'Inspect a prepared patch and its verification state.', patch, true)
tool('patch.verify', 'Run named checks from the locally registered plan. Omitting checkIds only replays the patch.', {
  ...patch, ...claim, checkIds:z.array(text).optional(), background:z.boolean().optional(), runId:text.optional(),
})
tool('patch.cancel','Stop a running check on this implementation when requested.', {
  ...patch, ...claim, runId:text,
})
tool('artifact.export', 'Export selected previews as PNG, PDF or HTML, or the locked standalone project as source.', {
  ...task, ...display, format:z.enum(['png','pdf','html','source']), actionsById:z.record(text,steps).optional(),
  revisionIds:z.array(text).optional(), caseIds:z.array(text).optional(), step:text.nullable().optional(),
})

// Device agents work on existing tasks. A new local tool stays local unless
// explicitly added here. This excludes checkouts, commands, write approvals,
// host controls, filesystem slots, private references and project setup.
const remote = new Set([
  'service.status', 'task.list', 'task.get', 'task.changes', 'feedback.submit', 'feedback.reply',
  'comparison.read', 'comparison.set', 'reference.list', 'reference.read', 'evidence.read',
  'policy.get', 'policy.inspect', 'preview.capture', 'preview.foundations', 'review.record',
  'direction.lock', 'direction.unlock', 'state.inventory', 'state.capture', 'state.review', 'state.captureBatch', 'state.reviewBatch',
])
export const agentTools = new Map([...localTools].filter(([op]) => remote.has(op)))

// Only the core's known evidence results can request a file. Never follow
// paths in user-authored fields such as feedback references or observations.
async function png(taskId:string, path:string) {
  const name = basename(path)
  if (!process.env.DESIGN_HOME || !/^[a-f0-9]{32}$/.test(taskId) || !/^[a-f0-9]{64}\.png$/.test(name)
      || path !== join(process.env.DESIGN_HOME,'tasks',taskId,name))
    throw new Error('Invalid task evidence path')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('Invalid task evidence size')
    const bytes = await file.readFile()
    if (createHash('sha256').update(bytes).digest('hex') + '.png' !== name)
      throw new Error('Evidence content changed')
    return bytes.toString('base64')
  } finally { await file.close() }
}

// Reviewer and remote-agent views carry named results. Editor identities,
// command arguments and private source snapshots stay on the checkout host.
export const localDeliveryFields = new Set([
  'sourceDir','designDir','baselineDir','designSource','baselineSource','privateFacts','patchPath','diffPath',
  'checkLogs','argv','command','commands','cwd','log','grant','claimId','editorId',
])

function redact(row:any) {
  if (!row || typeof row !== 'object') return
  for (const field of ['marker','imagePath','screenImagePath','workingCopy','dir','originCheckout','listenerKey','handoff','piActivity',
    ...localDeliveryFields]) delete row[field]
  for (const item of Object.values(row)) redact(item)
}

export async function agentCall(op:string, input:any,
  core:(op:string,input:object,privateCall?:boolean)=>Promise<any>):Promise<any> {
  const tool = agentTools.get(op)
  if (!tool) throw new Error('Operation unavailable to remote agents')
  const values = tool.inputSchema.parse(input)
  // The agent must not act through a reviewer session. Existing claims,
  // reviewer reservations and delegation are enforced by the core.
  const result = await core(op,values,true)
  const rows = op === 'comparison.read' ? result.tiles
    : op === 'state.captureBatch' ? result.results
    : ['evidence.read','preview.capture','state.capture'].includes(op) ? [result] : []
  let size = 0
  for (const row of rows) {
    if (!row.imagePath) continue
    row.png = await png(values.taskId as string, row.imagePath)
    size += row.png.length
    if (size > 64 * 1024 * 1024) throw new Error('Comparison too large. Inspect individual observations.')
  }
  redact(result)
  return result
}
