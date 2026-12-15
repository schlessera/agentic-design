import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createServer as createTLS, type Server as TLSServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { json, post, readBody, run } from '../scripts/network-transport.ts'

const path = '/network/build'
const deadline = 660_000

async function listen(t:TestContext,server:Server | TLSServer,scheme = 'http') {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(() => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  }))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return {origin:scheme + '://127.0.0.1:' + address.port,token:'paired-worker'}
}

test('the build POST bypasses the fetch header deadline and retains the paired origin and bounded body', async t => {
  const calls = t.mock.method(globalThis,'fetch',async () => Response.json({probe:true}))
  const local = await listen(t,createServer(async (req,res) => {
    const body = [...await readBody(req,100)]
    res.setHeader('content-type','application/json')
    setTimeout(() => res.end(JSON.stringify({
      path:req.url, host:req.headers.host, type:req.headers['content-type'], auth:req.headers.authorization, body,
    })),20)
  }))
  const input = Buffer.from([0xff,0,1,2,3])
  const result = await post(local,path,input,deadline)
  assert.equal(result.headers.get('content-type'),'application/json')
  assert.deepEqual(await json(result.body!), {
    path, host:new URL(local.origin).host, type:'application/octet-stream', auth:'Bearer ' + local.token, body:[...input],
  })
  const limited = await post(local,path,input,deadline)
  await assert.rejects(json(limited.body!,8),{status:413})
  assert.equal(calls.mock.callCount(),0)
  assert.deepEqual(await (await post(local,path + '/check',{})).json(),{probe:true})
  assert.equal(calls.mock.callCount(),1)
})

test('the configured deadline and explicit cancellation each disconnect pending build requests', {timeout:5000}, async t => {
  for (const timeout of [false,true]) {
    const server = createServer(req => req.resume())
    const local = await listen(t,server)
    const started = once(server,'request')
    const controller = new AbortController()
    const pending = post(local,path,Buffer.of(1),timeout ? 250 : deadline,controller.signal)
    const rejected = assert.rejects(pending,timeout ? {name:'TimeoutError'} : /withdrawn/)
    const [,res] = await started
    const disconnected = once(res,'close')
    if (!timeout) controller.abort(new Error('Permission withdrawn'))
    await rejected
    await disconnected
  }
})

test('cancellation during the result stream stops the body reader and closes the socket', {timeout:5000}, async t => {
  const server = createServer((req,res) => {
    req.resume()
    res.write('{"site":"')
  })
  const local = await listen(t,server)
  const started = once(server,'request')
  const controller = new AbortController()
  const result = await post(local,path,Buffer.of(1),deadline,controller.signal)
  const [,res] = await started
  const disconnected = once(res,'close')
  const rejected = assert.rejects(json(result.body!))
  controller.abort()
  await rejected
  await disconnected
})

test('server build errors preserve HTTP status and message without following redirects', async t => {
  const paths:string[] = []
  const local = await listen(t,createServer((req,res) => {
    req.resume()
    paths.push(req.url!)
    if (paths.length === 1) res.writeHead(307,{location:'/other'}).end()
    else res.writeHead(429).end(JSON.stringify({error:'Build slots busy'}))
  }))
  await assert.rejects(post(local,path,Buffer.of(1),deadline),{status:307})
  await assert.rejects(post(local,path,Buffer.of(1),deadline),{status:429,message:'Build slots busy'})
  assert.deepEqual(paths,[path,path])
})

test('server builds verify the HTTPS certificate and accept a trusted private endpoint', async t => {
  const root = mkdtempSync(join(tmpdir(),'design-https-build-'))
  t.after(() => rmSync(root,{recursive:true,force:true}))
  const key = join(root,'key.pem'), cert = join(root,'cert.pem'), config = join(root,'openssl.cnf')
  writeFileSync(config,`[req]
prompt = no
distinguished_name = subject
x509_extensions = extensions
[subject]
CN = 127.0.0.1
[extensions]
subjectAltName = IP:127.0.0.1
`)
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',config,
    '-keyout',key,'-out',cert],{stdio:'pipe'})
  const local = await listen(t,createTLS({key:readFileSync(key),cert:readFileSync(cert)},(req,res) => {
    req.resume()
    res.end(JSON.stringify({host:req.headers.host,auth:req.headers.authorization}))
  }),'https')
  await assert.rejects(post(local,path,Buffer.of(1),deadline))
  // Only the disposable child process trusts this certificate.
  const cli = new URL('../scripts/network-transport.ts',import.meta.url)
  const {stdout} = await run(process.execPath,['--input-type=module','-e',`
    import {post,json} from ${JSON.stringify(cli.href)}
    const response = await post(${JSON.stringify(local)},'/network/build',Buffer.of(1),660000)
    console.log(JSON.stringify(await json(response.body)))
  `],{env:{...process.env,NODE_EXTRA_CA_CERTS:cert},timeout:10_000})
  assert.deepEqual(JSON.parse(stdout),{host:new URL(local.origin).host,auth:'Bearer ' + local.token})
})
