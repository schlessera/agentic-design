import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { createServer } from 'node:https'
import { createServer as reserve } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { pilot } from './fixture.ts'
import { offlineRegistry } from './network-update-fixture.ts'

// One temporary certificate covers both test zones. Trust its key only inside
// this Chromium process. Neither the system trust store nor DNS needs changes.
function certificate(dir:string) {
  const config = join(dir,'https.conf')
  const key = join(dir,'https.key')
  const cert = join(dir,'https.crt')
  writeFileSync(config,`[req]
prompt = no
distinguished_name = subject
x509_extensions = extensions
[subject]
CN = studio.control.test
[extensions]
subjectAltName = DNS:studio.control.test,DNS:*.previews.test
`)
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',config,
    '-keyout',key,'-out',cert],{stdio:'pipe'})
  const identity = {key:readFileSync(key),cert:readFileSync(cert)}
  const publicKey = new X509Certificate(identity.cert).publicKey.export({format:'der',type:'spki'})
  return {identity, pin:createHash('sha256').update(publicKey).digest('base64')}
}

test('Direct HTTPS Studio renders a separate wildcard preview through a private proxy and revokes both origins',
  {timeout:60_000}, async t => {
  const p = pilot()
  const registry = offlineRegistry(p.state)
  const cli = (...args:string[]) => execFileSync(p.env.DESIGN_BIN,['server',...args],{env:p.env,encoding:'utf8',timeout:15_000,stdio:'pipe'}).trim()
  const cleanup: (() => Promise<void>)[] = []
  t.after(async () => {
    try { for (const stop of cleanup.reverse()) await stop() }
    finally { p.cleanup() }
  })
  const {identity,pin} = certificate(p.state)
  const requests:{host?:string; origin?:string; path?:string; authorized:boolean}[] = []
  // --origin requires a fixed loopback port. Reserve one while starting the TLS proxy.
  const port = reserve().listen(0,'127.0.0.1')
  await once(port,'listening')
  const target = port.address()
  assert.ok(target && typeof target === 'object')
  const upstreamPort = target.port
  const proxy = createServer(identity,(req,res) => {
    requests.push({host:req.headers.host, origin:req.headers.origin, path:req.url, authorized:!!req.headers.authorization})
    // Forward exactly the authority and browser origin received over TLS.
    const upstream = request({hostname:'127.0.0.1', port:upstreamPort, method:req.method,
      path:req.url, headers:req.headers, agent:false}, response => {
      res.writeHead(response.statusCode!,response.headers)
      response.pipe(res)
    })
    upstream.on('error', () => res.destroy())
    req.pipe(upstream)
  }).listen(0,'127.0.0.1')
  await once(proxy,'listening')
  cleanup.push(async () => {
    proxy.close()
    proxy.closeAllConnections()
    await once(proxy,'close')
  })
  const address = proxy.address()
  assert.ok(address && typeof address === 'object')
  const origin = 'https://studio.control.test:' + address.port
  const previews = 'https://*.previews.test:' + address.port
  port.close()
  await once(port,'close')
  async function start(wildcard:boolean) {
    const args = ['server','--port',String(upstreamPort),'--origin',origin]
    if (wildcard) args.push('--previews',previews)
    const child = spawn(p.env.DESIGN_BIN,args,{env:{...p.env,...registry},stdio:['ignore','pipe','pipe']})
    const closed = once(child,'close')
    let log = ''
    child.stderr.setEncoding('utf8').on('data',data => log += data)
    const stop = async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await closed
    }
    cleanup.push(stop)
    const lines = createInterface({input:child.stdout})
    const [url] = await Promise.race([
      once(lines,'line',{signal:AbortSignal.timeout(15_000)}),
      closed.then(() => { throw new Error('HTTPS gateway exited before startup. ' + log) }),
    ])
    assert.equal(url,origin + '/?studio=1')
    return stop
  }
  const stop = await start(true)
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,story:'picker'})
  const current = await p.ready(task.id)
  const browser = await chromium.launch({args:[
    '--no-proxy-server',
    '--host-resolver-rules=MAP studio.control.test 127.0.0.1, MAP *.previews.test 127.0.0.1, MAP * ~NOTFOUND',
    '--ignore-certificate-errors-spki-list=' + pin,
  ]})
  cleanup.push(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(12_000)
  const response = await page.goto(origin + '/?studio=1&task=' + task.id)
  assert.equal(response?.status(),200)
  const policy = response.headers()['content-security-policy'].split(';').map(d => d.trim())
  assert.ok(policy.includes('frame-src ' + previews))
  assert.ok(policy.includes("frame-ancestors 'none'"))
  await page.getByLabel('Pairing code').fill(cli('invite','browser','HTTPS Studio'))
  await page.getByRole('button',{name:'Pair browser'}).click()
  const control = page.frameLocator('iframe[data-revision-id="' + current.id + '"]').getByRole('button',{name:'current'})
  await control.click()
  const frame = new URL(await control.evaluate(() => location.href))
  assert.equal(frame.protocol,'https:')
  assert.match(frame.hostname,/^[a-f0-9]{32}\.previews\.test$/)
  assert.equal(frame.port,String(address.port))
  const api = requests.filter(r => r.path?.startsWith('/api/'))
  assert.ok(api.some(r => r.path === '/api/workspace.pair'))
  assert.ok(api.some(r => r.path === '/api/task.get' && r.authorized))
  assert.ok(api.every(r => r.host === new URL(origin).host && r.origin === origin))
  const assets = requests.filter(r => r.host === frame.host)
  assert.ok(assets.some(r => r.path === frame.pathname + frame.search))
  assert.ok(assets.every(r => !r.authorized))

  const [device] = JSON.parse(cli('devices'))
  // Either polling path can be first to detect revocation. Focusing a
  // preview renews the interaction lease and can run before the next task read.
  const revoked = page.waitForResponse(r => r.url().startsWith(origin + '/api/') && r.status() === 401)
  cli('revoke',device.id)
  await revoked
  await page.getByLabel('Pairing code').waitFor()
  assert.equal((await page.goto(frame.href))?.status(),403)

  await stop()
  await start(false)
  const single = await p.call('workspace.url',{taskId:task.id})
  assert.equal(single.link.status,'client-only')
  assert.match(single.link.message,/design client NAME studio/)
  assert.throws(()=>cli('invite','browser','HTTPS Studio','--origin',origin),/requires a client invitation/)
  const instructions = await page.goto(origin)
  assert.match(instructions!.headers()['content-security-policy'],/frame-src 'none'/)
  await page.getByText('design client NAME studio',{exact:true}).waitFor()
  assert.equal(await page.getByLabel('Pairing code').count(),0)
})
