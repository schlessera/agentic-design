import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod/v4'
import metadata from '../package.json' with {type:'json'}

const installed = fileURLToPath(new URL('../../design', import.meta.url))
const binary = process.env.DESIGN_BIN || ('platform' in metadata ? installed : 'design')
const server = new McpServer({name:'agentic-design', version:metadata.version})

// Keep the MCP channel exclusively for JSON-RPC. In particular, large requests
// go on the CLI's stdin and never into shell commands or process arguments.
async function call(operation: string, input: object, signal: AbortSignal): Promise<CallToolResult> {
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(binary, ['call', operation, '-'], {
      signal, timeout:720_000, maxBuffer:16 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message))
      else resolve(stdout)
    })
    child.stdin!.on('error', reject).end(JSON.stringify(input))
  })
  // Listener binding markers are private to the host bridge.
  const result = JSON.parse(output, (key, value) => key === 'marker' ? undefined : value)
  if (operation === 'reference.read') delete result.image
  const structuredContent = Array.isArray(result) ? {[operation === 'task.list' ? 'tasks':'items']:result} : result
  const content: CallToolResult['content'] = [{type:'text', text:JSON.stringify(result, null, 2)}]
  if (operation === 'comparison.read') {
    for (const tile of result.tiles) {
      content.push({type:'text', text:[tile.label, tile.title, tile.intent, tile.kind ?
        tile.kind === 'unavailable' ? 'Image unavailable' : tile.reviewed ? 'Reviewed capture' : 'Capture · awaiting review' :
        tile.status].filter(Boolean).join(' · ')})
      if (tile.imagePath) content.push({type:'image', mimeType:'image/png', data:await readFile(tile.imagePath,'base64')})
    }
  }
  if (['reference.read','evidence.read','preview.build','preview.capture','state.capture'].includes(operation)) {
    for (const key of ['imagePath','screenImagePath']) {
      if (!result[key]) continue
      const data = await readFile(result[key], 'base64')
      if (key === 'screenImagePath') content.push({type:'text', text:'Screen view'})
      content.push({type:'image', mimeType:'image/png', data})
    }
  }
  return {content, structuredContent}
}

const text = z.string().min(1)
const task = {taskId:text}
const count = z.int().min(1).max(26).optional()
const revision = {...task, revisionId:text}
const claim = {claimId:text.optional()}
const observation = {...revision, observationId:text}
const patch = {...revision, patchId:text}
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

// Both entry points share this list and strict schemas. Pairing, granting trust,
// binding or replacing hosts, and applying or undoing patches stay outside MCP.
const operations = new Map<string,z.ZodObject>()
function tool(operation: string, description: string, fields: z.ZodRawShape, readOnly = false) {
  const inputSchema = z.strictObject(fields)
  operations.set(operation, inputSchema)
  server.registerTool('design_' + operation.replaceAll('.', '_'), {
    description, inputSchema, annotations:{readOnlyHint:readOnly},
  }, (input, {signal}) => call(operation, input, signal))
}

tool('service.status', 'Check the local design service.', {}, true)
tool('task.list', 'List existing design tasks and their permissions.', {}, true)
tool('task.get', 'Read revisions, pending requests, decisions and review evidence.', task, true)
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
})
tool('feedback.reply', 'Answer a design question or recommend a direction without generating or locking a design.', {
  ...task, ...claim, eventId:text, text,
})
tool('round.reserve', 'Reserve one draft directory per slot for this event. Retry to recover the same slots.', {
  ...task, ...claim, eventId:text, count, baseId:text.optional(), requireScreen:z.boolean().optional(),
  directions:z.array(z.strictObject({title:text.optional(),intent:text.optional(),screen:z.boolean().optional()})).optional(),
})
tool('preview.build', 'Build one reserved slot. Inspect its returned images before recording review.', {
  ...revision, ...claim, requireScreen:z.boolean().optional(),
})
tool('preview.capture', 'Render a fresh observation of a revision for inspection.', {...revision,...display,view,step:text.optional(),steps})
tool('preview.foundations', 'Inspect the rendered typography, tokens, colors and native controls.', {...revision,...display,view,step:text.optional(),steps},true)
tool('job.cancel', 'Interrupt an active preview for this revision.', {...revision,...claim})
tool('evidence.read', 'Read a particular observation as a PNG for visual review.', observation, true)
tool('review.record', 'Record visual review. For a defect in a hidden alternative, send passed=false and a note, then repeat round.reserve to correct that slot.', {
  ...observation, ...claim, note:text, view, title:text.optional(), intent:text.optional(),
  screenObservationId:text.optional(), screenNote:text.optional(), passed:z.boolean().optional(),
})
tool('comparison.set', 'Set the shared viewport, view, theme or interaction synchronization.', {
  ...task, ...display, view, step:text.nullable().optional(), sync:z.boolean().optional(),
})
tool('direction.lock', 'Lock a reviewed direction or region when the decision is delegated.', {
  ...revision, ...claim, region:text.optional(), reason:text.optional(),
})
tool('direction.unlock', 'Unlock a direction or region when delegated.', {...task, ...claim, region:text.optional()})
tool('state.inventory', 'Set the cases to review for this design.', {
  ...task, ...claim, cases:z.array(z.strictObject({
    id:text, title:text, story:text.optional(), required:z.boolean().optional(), ...display, view, steps,
  })),
})
tool('state.capture', 'Render a specific case and return its observation and image.', {
  ...task, caseId:text, revisionId:text.optional(),
})
tool('state.review', 'Record visual review of one state and its exact observation.', {
  ...observation, ...claim, caseId:text, note:text, passed:z.boolean().optional(),
})
tool('patch.prepare', 'Prepare a scoped patch for review without writing the destination.', {
  ...revision, include:z.array(text).optional(), exclude:z.array(text).optional(),
  taskEdits:z.record(z.string(),z.array(z.strictObject({before:z.string(),after:z.string()}))).optional(),
})
tool('patch.inspect', 'Inspect a prepared patch and its verification state.', patch, true)
tool('patch.verify', 'Run the permitted checks for a prepared patch.', patch)
tool('artifact.export', 'Export selected previews as PNG, PDF or HTML, or the locked standalone project as source.', {
  ...task, ...display, format:z.enum(['png','pdf','html','source']), actionsById:z.record(text,steps).optional(),
  revisionIds:z.array(text).optional(), caseIds:z.array(text).optional(), step:text.nullable().optional(),
})

server.registerTool('design_call', {
  description:'Call a supported design operation with its CLI JSON input. Use existing authorized tasks only.',
  inputSchema:z.strictObject({
    operation:z.enum([...operations.keys()]), input:z.record(z.string(), z.unknown()).optional(),
  }),
}, ({operation,input}, {signal}) => call(operation, operations.get(operation)!.parse(input ?? {}), signal))

await server.connect(new StdioServerTransport())
