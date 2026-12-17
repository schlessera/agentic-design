import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod/v4'
import { agentCall, agentTools, localDeliveryFields, localTools } from './network-agent.ts'
import { requestId, type Core } from './network-transport.ts'

export type LocalShare = {id:string, taskId:string, allowApply:boolean}
export type Work = {kind:'studio'|'agent', op:string, input:Record<string,unknown>, traceId?:string, ifCursor?:string}
  | {kind:'asset', key:string, path:string}

const id = z.string().min(1)
const task = {taskId:id}
const patch = {...task,revisionId:id,candidateId:id.optional(),patchId:id,confirm:z.literal(true)}
const writes = z.strictObject(patch)
const comparison = localTools.get('comparison.set')!.inputSchema
const views = new Set([
  'task.get','task.refresh','comparison.set','direction.lock','direction.unlock','decision.set',
  'state.inventory','state.review',
])

// A paired server selects a share, never a path or a private operation. Reuse
// strict tool inputs wherever the reviewer and agent have the same controls.
const studio = new Map<string,z.ZodObject>()
for (const op of ['task.changes','task.refresh','feedback.submit','direction.lock','direction.unlock',
  'state.inventory','state.review','evidence.read','policy.get','reference.read','reference.list','reference.use',
  'implementation.request','implementation.inspect','implementation.resume','implementation.cancel',
  'patch.prepare','patch.inspect','patch.verify','artifact.export'])
  studio.set(op,localTools.get(op)!.inputSchema)
studio.set('task.get',z.strictObject({...task,watch:z.literal(false).optional()}))
studio.set('implementation.review',z.strictObject({...task,requestId:id,candidateId:id,passed:z.boolean(),note:id}))
studio.set('decision.set',z.strictObject({...task,decision:z.enum(['agent','reviewer'])}))
studio.set('comparison.set',comparison.extend({
  step:z.string().nullish(), selection:z.record(z.string(),z.unknown()).nullish(),
}))
studio.set('observation.record',z.strictObject({
  ...task, revisionId:id, caseId:id.optional(), png:id.optional(), kind:z.enum(['replay','capture']).optional(),
  width:z.int().positive().optional(), height:z.int().positive().optional(), theme:z.enum(['light','dark','system']).optional(),
  view:z.enum(['component','screen']).optional(), story:z.string().optional(), region:z.string().optional(),
  step:z.string().optional(), steps:z.array(z.unknown()).optional(), state:z.record(z.string(),z.unknown()).optional(),
}))
studio.set('reference.add',z.strictObject({...task,data:id,title:id.optional()}))
studio.set('patch.apply',writes)
studio.set('patch.undo',writes)

export function workOperation(work:Work) {
  if (work?.kind === 'asset') return 'network.asset'
  if (work?.kind === 'agent' && agentTools.has(work.op) || work?.kind === 'studio' && studio.has(work.op)) return work.op
  return 'unknown'
}

const unavailable = () => new Error('Operation unavailable for this shared task')
const forbidden = () => new Error('Unknown or invalid shared asset')
const hex = /^[a-f0-9]{32}$/
const preview = /^http:\/\/([a-f0-9]{32})\.localhost:(\d+)(\/(?!\/)[^\\\r\n]*)$/
const maxAsset = 32 * 1024 * 1024
const localFields = new Set([
  'marker','listenerKey','handoff','claimId','token','imagePath','screenImagePath','workingCopy',
  'originCheckout','dir','piActivity','attempt','preview','screenPreview','integration','reconciliation',
  ...localDeliveryFields,
  'url','screenUrl','previewUrl','downloadUrl',
])

// Only the explicitly handled fields below can supply asset links. Nested
// feedback, saved selections and material metadata are untrusted data.
function clean(value:any, taskId:string):any {
  if (Array.isArray(value)) return value.map(item => clean(item,taskId))
  if (!value || typeof value !== 'object') return value
  const result = Object.fromEntries(Object.entries(value).filter(([key]) => !localFields.has(key))
    .map(([key,item]) => [key,clean(item,taskId)]))
  if (Array.isArray(result.references))
    result.references = result.references.filter((ref:any) => !ref?.taskId || ref.taskId === taskId)
  return result
}

type Routes = {taskId:string, attempts:Map<string,string>, downloads:Map<string,string>}

function previewKey(share:LocalShare, attempt:string) {
  return createHash('sha256').update([share.id,share.taskId,attempt].join(':')).digest('hex').slice(0,32)
}

function validatePath(path:string) {
  if (typeof path !== 'string' || path.length > 8192 || !/^\/(?!\/)[!-~]*$/.test(path) || /[\\#]/.test(path))
    throw forbidden()
  let decoded:string
  try { decoded = decodeURIComponent(path.split('?')[0]) } catch { throw forbidden() }
  if (decoded.startsWith('//') || /[\\\p{Cc}]/u.test(decoded) || decoded.split('/').includes('..')) throw forbidden()
}

export class Origin {
  private core:Core
  private routes = new Map<string,Routes>()
  constructor(core:Core) { this.core = core }

  forget(id:string) { this.routes.delete(id) }

  async execute(share:LocalShare, work:Work):Promise<any> {
    if (!work || !hex.test(share.taskId)) throw unavailable()
    const routes:Routes = this.routes.get(share.id) ?? {taskId:share.taskId,attempts:new Map(),downloads:new Map()}
    if (routes.taskId !== share.taskId) throw unavailable()
    this.routes.set(share.id,routes)
    if (work.kind === 'asset') return this.asset(share,routes,work.key,work.path)
    const {op,input} = work
    if (typeof op !== 'string' || !input || Array.isArray(input) || input.taskId !== share.id) throw unavailable()
    // Correlation is separate from the server-generated relay ticket used for delivery.
    const call = (op:string,input:object,privateCall?:boolean) => this.core.call(op,input,privateCall,requestId(work.traceId))
    const values = {...input,taskId:share.taskId}
    let raw:any
    if (work.kind === 'agent') {
      if (op === 'task.list' || op === 'service.status') throw unavailable()
      raw = await agentCall(op,values,call)
    } else {
      const schema = studio.get(op)
      if (work.kind !== 'studio' || !schema || input.claimId !== undefined ||
          schema === writes && share.allowApply !== true ||
          op === 'artifact.export' && !['png','pdf','html'].some(format => format === input.format))
        throw unavailable()
      const payload = schema.parse(values)
      // Outside the strict operation input so older workers simply return a
      // complete snapshot while a rolling upgrade is in progress.
      if (op === 'task.get' && work.ifCursor !== undefined) {
        const ifCursor = z.string().regex(/^(?:[a-f0-9]{64})?$/).parse(work.ifCursor)
        raw = await call(op,{...payload,ifCursor})
        if (ifCursor && raw.unchanged && raw.cursor === ifCursor) return {unchanged:true,cursor:ifCursor}
      } else raw = await call(op,payload)
    }
    const result = clean(raw,share.taskId)
    if (views.has(op)) {
      this.view(share,routes,raw,result)
    } else if (op === 'artifact.export') {
      const path = raw.downloadUrl
      if (typeof path !== 'string' || !/^\/downloads\/[0-9a-f]{32}\/(design\.png|design\.pdf|prototype\.zip)$/.test(path)
          || path.split('/')[3] !== raw.filename) throw forbidden()
      const key = randomBytes(16).toString('hex')
      routes.downloads.set(key,path)
      return {downloadUrl:'/downloads/' + key + '/' + raw.filename,filename:raw.filename,warnings:result.warnings}
    } else if (['comparison.read','state.capture','preview.capture','preview.foundations'].includes(op)) {
      // Capture results can contain a browser's final location. Never turn
      // a redirect or an unrevealed agent draft into a new preview grant.
      await this.refreshRoutes(share,routes)
      if (op === 'comparison.read') {
        raw.tiles.forEach((tile:any,i:number) => {
          result.tiles[i].previewUrl = this.url(share,routes,tile.previewUrl)
        })
      } else result.url = this.url(share,routes,raw.url)
    }
    return result
  }

  private url(share:LocalShare,routes:Routes,value:unknown,grant = false) {
    const match = typeof value === 'string' && preview.exec(value)
    if (!match || match[2] !== String(this.core.port)) return
    const key = previewKey(share,match[1])
    if (grant) routes.attempts.set(key,match[1])
    if (routes.attempts.has(key)) return 'https://' + key + '.worker.invalid' + match[3]
  }

  private view(share:LocalShare,routes:Routes,raw:any,result?:any) {
    if (raw.id !== share.taskId || !Array.isArray(raw.revisions)) throw unavailable()
    for (const [index,row] of raw.revisions.entries()) {
      if (row.status !== 'ready' && !(row.status === 'pending' && row.refreshed)) continue
      for (const field of ['url','screenUrl']) {
        const url = this.url(share,routes,row[field],true)
        if (result && url) result.revisions[index][field] = url
      }
    }
    if (!result) return
    for (const [index,row] of (raw.cases ?? []).entries())
      result.cases[index].url = this.url(share,routes,row.url)
  }

  private async refreshRoutes(share:LocalShare,routes:Routes) {
    this.view(share,routes,await this.core.call('task.get',{taskId:share.taskId,watch:false}))
  }

  private async asset(share:LocalShare,routes:Routes,key:string,path:string) {
    if (typeof key !== 'string' || !hex.test(key)) throw forbidden()
    validatePath(path)
    const download = routes.downloads.get(key)
    let attempt = ''
    if (download) {
      if (path !== '/downloads/' + key + '/' + download.split('/')[3]) throw forbidden()
    } else {
      // Reconstruct stable preview keys after a worker update from this one
      // task's visible revisions. Downloads only live for this process.
      if (!routes.attempts.has(key)) await this.refreshRoutes(share,routes)
      const allowed = routes.attempts.get(key)
      if (!allowed) throw forbidden()
      attempt = allowed
    }
    const file = await this.core.asset(attempt,download ?? path)
    const chunks:Buffer[] = []
    let size = 0
    for await (const chunk of file) {
      size += chunk.length
      if (size > maxAsset) throw new Error('Shared asset exceeds 32 MiB')
      chunks.push(chunk)
    }
    return {status:file.statusCode ?? 502, type:file.headers['content-type'] ?? 'application/octet-stream',
      body:Buffer.concat(chunks).toString('base64')}
  }
}
