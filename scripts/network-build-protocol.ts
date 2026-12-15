import { createHash } from 'node:crypto'
import { z } from 'zod/v4'
import { maxBundle, maxSourceBundle } from './network-bundle.ts'

const hex = z.string().regex(/^[0-9a-f]{32}$/)
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const data = z.string().min(1).max(4 * Math.ceil(maxBundle/3))
const identity = z.strictObject({protocol:z.literal(1),taskId:hex,revisionId:hex,attempt:hex,
  sourceHash:digest,settingsHash:digest})
const settings = z.strictObject({story:z.string().min(1),options:z.record(z.string(),z.unknown())})
const upload = z.strictObject({job:identity,settings})
const maxHeader = 129 * 1024
export const maxUpload = 4 + maxHeader + maxSourceBundle
const download = z.strictObject({job:identity,output:z.record(z.string(),z.unknown()).refine(v=>typeof v.path==='string' && v.path.length>0),site:data,resultHash:digest})
type Job = z.infer<typeof identity>
type Settings = z.infer<typeof settings>
type Input = Pick<Job,'taskId'|'revisionId'|'attempt'>

function hash(value:Buffer|string) {
  return createHash('sha256').update(value).digest('hex')
}
function decode(value:string) {
  const bytes = Buffer.from(value,'base64')
  if (bytes.length > maxBundle || bytes.toString('base64') !== value) throw new Error('Invalid build bundle encoding')
  return bytes
}
// A transport or schema parser can reorder object keys without changing
// their meaning. Preserve array order and make the hash stable for both.
function canonical(value:unknown) {
  return JSON.stringify(value,(_,item)=>item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])) : item)
}
function optionsHash(config:Settings) {
  const text = canonical(config)
  if (Buffer.byteLength(text) > 128*1024) throw new Error('Preview build settings exceed 128 KiB')
  return hash(text)
}

export function request(ids:Input,options:Settings,source:Buffer) {
  const config = settings.parse(options)
  const job = identity.parse({...ids,protocol:1,sourceHash:hash(source),settingsHash:optionsHash(config)})
  return {job,settings:config,source}
}
// A length-prefixed metadata record keeps large Git snapshots out of JSON.
// The remaining bytes are the gzip member covered by sourceHash.
export function encodeRequest({job,settings,source}:ReturnType<typeof request>) {
  const header = Buffer.from(JSON.stringify({job,settings}))
  if (header.length > maxHeader || source.length > maxSourceBundle)
    throw new Error('Preview build request too large')
  const size = Buffer.alloc(4)
  size.writeUInt32BE(header.length)
  return Buffer.concat([size,header,source])
}
export function readRequest(payload:Buffer) {
  const length = payload.length < 4 ? 0 : payload.readUInt32BE()
  const bytes = payload.subarray(4+length)
  if (!length || length > maxHeader || !bytes.length || bytes.length > maxSourceBundle)
    throw new Error('Invalid preview build length')
  let header:unknown
  try { header = JSON.parse(payload.toString('utf8',4,4+length)) }
  catch { throw new Error('Invalid preview build header') }
  const parsed = upload.safeParse(header)
  if (!parsed.success) throw new Error('Invalid preview build request')
  const {job,settings} = parsed.data
  if (job.sourceHash !== hash(bytes) || job.settingsHash !== optionsHash(settings))
    throw new Error('Preview source or settings changed in transit')
  return {job,settings,bytes}
}

function resultHash(job:Job,output:unknown,site:Buffer) {
  return hash(canonical([job,output,hash(site)]))
}
export function response(job:Job,output:unknown,site:Buffer) {
  return {job,output,site:site.toString('base64'),resultHash:resultHash(job,output,site)}
}
export function readResponse(expected:Job,value:unknown) {
  const parsed = download.safeParse(value)
  if (!parsed.success) throw new Error('Invalid preview build response')
  const {job,output,site,resultHash:receipt} = parsed.data
  const bytes = decode(site)
  if (canonical(job) !== canonical(expected) || resultHash(job,output,bytes) !== receipt)
    throw new Error('Server build does not match the requested snapshot and attempt')
  return {bytes,output}
}
