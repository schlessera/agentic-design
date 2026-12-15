import assert from 'node:assert/strict'
import { test } from 'node:test'
import { encodeRequest, readRequest, readResponse, request, response } from '../scripts/network-build-protocol.ts'

const ids = {taskId:'a'.repeat(32), revisionId:'b'.repeat(32), attempt:'c'.repeat(32)}
const settings = {story:'picker--default', options:{explorer:'storybook', args:{label:'Choose', disabled:false}}}
const source = Buffer.from([0, 0x80, 0xff, 1])
const site = Buffer.from([0xff, 1, 0x80, 0])
const path = '/iframe.html?id=picker--default'
// The Rust container runner serializes its JSON keys alphabetically.
const output = {
  catalog:[{id:'picker--default', path, title:'Picker'}, {id:'picker--busy', path:'/iframe.html?id=picker--busy', title:'Busy'}],
  explorer:'storybook', framework:'react', path, screenPath:'/index.html', simulated:false,
}
const wire = <T>(value:T):T => JSON.parse(JSON.stringify(value))

test('server build round trip preserves binary payloads and the full catalog returned by the Rust runner', () => {
  const upload = request(ids, settings, source)
  const server = readRequest(encodeRequest(upload))
  assert.deepEqual(server, {job:upload.job, settings, bytes:source})
  const reply = response(server.job, output, site)
  assert.deepEqual(readResponse(upload.job, wire(reply)), {bytes:site, output})
})

test('reordering JSON object keys leaves the same build and evidence, but catalog order matters', () => {
  const upload = request(ids, settings, source)
  const options = {args:{disabled:false, label:'Choose'}, explorer:'storybook'}
  const server = readRequest(encodeRequest({...upload, settings:{options, story:settings.story}}))
  const reply = response(server.job, output, site)
  const reordered = {
    path, screenPath:output.screenPath, simulated:false, framework:'react', explorer:'storybook',
    catalog:output.catalog.map(({title,id,path}) => ({title,id,path})),
  }
  const {attempt,...rest} = upload.job
  const expected = {attempt,...rest}
  assert.deepEqual(readResponse(expected, wire({...reply,output:reordered})), {bytes:site, output})
  const reversed = {...output,catalog:[...output.catalog].reverse()}
  assert.throws(() => readResponse(upload.job, wire({...reply,output:reversed})), /does not match/)
})

test('a valid build for another task, revision, attempt, source or settings cannot replace the requested preview', () => {
  const expected = request(ids,settings,source).job
  const other = 'd'.repeat(32)
  for (const upload of [
    request({...ids,taskId:other},settings,source),
    request({...ids,revisionId:other},settings,source),
    request({...ids,attempt:other},settings,source),
    request(ids,settings,Buffer.from('new snapshot')),
    request(ids,{...settings,story:'picker--busy'},source),
    request(ids,{...settings,options:{...settings.options,args:{...settings.options.args,disabled:true}}},source),
  ]) {
    const reply = wire(response(upload.job,output,site))
    assert.deepEqual(readResponse(upload.job,reply), {bytes:site, output})
    assert.throws(() => readResponse(expected,reply), /does not match/)
    // Relabelling an old result with the current job must also fail.
    assert.throws(() => readResponse(expected,{...reply,job:expected}), /does not match/)
  }
})

test('server rejects changed source, story or adapter settings before starting a build', () => {
  const upload = request(ids,settings,source)
  for (const change of [
    {source:site},
    {settings:{...settings,story:'picker--busy'}},
    {settings:{...settings,options:{...settings.options,args:{...settings.options.args,label:'Changed'}}}},
  ]) assert.throws(() => readRequest(encodeRequest({...upload,...change})), /changed in transit/)
  const payload = encodeRequest(upload)
  for (const invalid of [Buffer.alloc(0),Buffer.from([255,255,255,255]),payload.subarray(0,-source.length)])
    assert.throws(() => readRequest(invalid),/length/)
  assert.throws(() => readRequest(payload.subarray(0,-1)),/changed in transit/)
  const malformed=Buffer.from(payload)
  malformed[4]=0
  assert.throws(() => readRequest(malformed),/header/)
  const wrongVersion=Buffer.from(payload)
  const key='"protocol":'
  wrongVersion[wrongVersion.indexOf(key)+key.length]='2'.charCodeAt(0)
  assert.throws(() => readRequest(wrongVersion), /Invalid preview build request/)
  assert.throws(() => request(ids,{story:'picker',options:{title:'é'.repeat(65536)}},source), /128 KiB/)
})

test('worker rejects a changed site, receipt, route or nested catalog entry', () => {
  const {job} = request(ids,settings,source)
  const reply = response(job,output,site)
  for (const change of [
    {site:source.toString('base64')},
    {resultHash:'0'.repeat(64)},
    {output:{...output,path:'/other'}},
    {output:{...output,screenPath:'/another-screen'}},
    {output:{...output,simulated:true}},
    {output:{...output,catalog:[output.catalog[0],{...output.catalog[1],title:'Different'}]}},
  ]) assert.throws(() => readResponse(job,wire({...reply,...change})), /does not match/)
  assert.throws(() => readResponse(job,{...reply,site:reply.site + ' '}), /encoding/)
  assert.throws(() => readResponse(job,{...reply,output:{catalog:[]}}), /Invalid preview build response/)
})
