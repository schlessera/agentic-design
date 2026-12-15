import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { chromium } from 'playwright'
import ts from 'typescript'
import { pilot } from './fixture.ts'

test('one-use embed links open the full paired workspace and preserve reviewer choices', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const {id:taskId, url:standalone} = await p.call('task.bind', {checkout:p.checkout, trusted:true, delegate:true})
  const current = await p.ready(taskId)
  // Use an ephemeral loopback host. Chromium gives route-fulfilled top-level
  // documents a different network address space from real loopback documents.
  const sdk = ts.transpileModule(readFileSync('sdk/embed.ts','utf8'), {
    compilerOptions:{target:ts.ScriptTarget.ES2023, module:ts.ModuleKind.ESNext},
  }).outputText
  const host = createServer((request,response) => {
    if (request.url === '/embed.js') {
      response.writeHead(200, {'Content-Type':'text/javascript'}).end(sdk)
    } else {
      response.writeHead(200, {'Content-Type':'text/html'}).end(`
        <main style="height:900px"></main>
        <script type="module">
          import {embedWorkspace} from '/embed.js'
          window.mount = url => { window.workspace = embedWorkspace(document.querySelector('main'), url) }
        </script>`)
    }
  })
  host.listen(0,'127.0.0.1')
  await once(host, 'listening')
  t.after(() => { host.close() })
  const address = host.address()
  assert.ok(address && typeof address === 'object')
  const origin = 'http://127.0.0.1:' + address.port
  const {url} = await p.call('workspace.embed', {taskId,origin})
  const policy = async (link:string) => (await fetch(link)).headers.get('Content-Security-Policy')!
    .split(';').map(directive => directive.trim()).find(directive => directive.startsWith('frame-ancestors'))
  assert.equal(await policy(standalone), "frame-ancestors 'none'")
  assert.equal(await policy(url), 'frame-ancestors ' + origin)
  const altered = new URL(url)
  altered.searchParams.set('embed','https://other.example')
  assert.equal(await policy(altered.href), "frame-ancestors 'none'")
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({viewport:{width:1440,height:940}})
  page.setDefaultTimeout(7500)
  await page.goto(origin)
  await page.evaluate(link => Reflect.get(window,'mount')(link), url)
  const app = page.frameLocator('iframe')
  await app.frameLocator('iframe[data-revision-id="' + current.id + '"]').getByText('current').waitFor()
  const paired = new URL(url)
  const code = new URLSearchParams(paired.hash.slice(1)).get('pair')
  const replay = await fetch(paired.origin + '/api/workspace.pair', {
    method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({code}),
  })
  assert.equal(replay.ok,false)
  const decision = page.waitForResponse(response => response.url().endsWith('/api/decision.set'))
  await app.getByRole('group',{name:'Who chooses next'}).getByRole('button',{name:'Me',exact:true}).click()
  assert.ok((await decision).ok())
  const text = 'Keep the footer and simplify the heading'
  await app.getByLabel('Message to agent').fill(text)
  const submit = page.waitForResponse(response => response.url().endsWith('/api/feedback.submit'))
  await app.getByRole('button',{name:'Send message'}).click()
  const receipt = await (await submit).json()
  assert.ok(receipt.id)
  assert.partialDeepStrictEqual(await p.call('task.get',{taskId}), {
    id:taskId, reserved:true, events:[{id:receipt.id,text}],
  })
  await assert.rejects(p.call('decision.set',{taskId,decision:'agent'}), /reserved/)
  await page.evaluate('window.workspace.dispose()')
  await page.goto(standalone)
  await page.getByText(text,{exact:true}).first().waitFor()
  await page.getByText('Task details').click()
  await page.getByText('Reserved by you',{exact:true}).waitFor()
})
