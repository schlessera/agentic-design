import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import ts from 'typescript'
import type { DesignEvent, Task } from '../sdk/client.ts'
import { pilot } from './fixture.ts'

// Use an ephemeral loopback host. Chromium gives route-fulfilled top-level
// documents a different network address space from real loopback documents.
async function hostOrigin(t: TestContext, page: string) {
  const sdk = ts.transpileModule(readFileSync('sdk/embed.ts','utf8'), {
    compilerOptions:{target:ts.ScriptTarget.ES2023, module:ts.ModuleKind.ESNext},
  }).outputText
  const host = createServer((request,response) => {
    if (request.url === '/embed.js') {
      response.writeHead(200, {'Content-Type':'text/javascript'}).end(sdk)
    } else response.writeHead(200, {'Content-Type':'text/html'}).end(page)
  })
  host.listen(0,'127.0.0.1')
  await once(host, 'listening')
  t.after(() => { host.close() })
  const address = host.address()
  assert.ok(address && typeof address === 'object')
  return 'http://127.0.0.1:' + address.port
}
const framePolicy = async (link:string) => (await fetch(link)).headers.get('Content-Security-Policy')!
  .split(';').map(directive => directive.trim()).find(directive => directive.startsWith('frame-ancestors'))

test('one-use embed links open the full paired workspace and preserve reviewer choices', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const {id:taskId, url:standalone} = await p.call('task.bind', {checkout:p.checkout, trusted:true, delegate:true})
  const current = await p.ready(taskId)
  const origin = await hostOrigin(t, `
    <main style="height:900px"></main>
    <script type="module">
      import {embedWorkspace} from '/embed.js'
      window.mount = url => { window.workspace = embedWorkspace(document.querySelector('main'), url) }
    </script>`)
  const {url} = await p.call('workspace.embed', {taskId,origin})
  assert.equal(await framePolicy(standalone), "frame-ancestors 'none'")
  assert.equal(await framePolicy(url), 'frame-ancestors ' + origin)
  const altered = new URL(url)
  altered.searchParams.set('embed','https://other.example')
  assert.equal(await framePolicy(altered.href), "frame-ancestors 'none'")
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

test('AC60 · a host mounts the comparison alone, then a feedback panel that keeps the viewed revision', {timeout:120_000}, async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  const { id:taskId, events } = await p.call('task.bind', {checkout:p.checkout, trusted:true, brief:'Compare four pickers', count:4})
  await p.ready(taskId)
  const { slots }: { slots:{ id:string; label:string; dir:string }[] } =
    await p.call('round.reserve', {taskId, eventId:events[0].id})
  for (const slot of slots) {
    writeFileSync(join(slot.dir,'picker.txt'), 'picker ' + slot.label)
    const input = {taskId, revisionId:slot.id}
    const { observationId } = await p.call('preview.build', input)
    await p.call('review.record', {...input, observationId, note:'Checked ' + slot.label})
  }
  const viewed = slots.find(slot => slot.label === '1d')!
  const task = (): Promise<Task> => p.call('task.get', {taskId})

  const origin = await hostOrigin(t, `
    <body style="margin:0;display:flex">
    <main style="height:850px;flex:1"></main><aside style="height:850px;width:380px"></aside>
    <script type="module">
      import {embedComparison, embedFeedback, embedWorkspace} from '/embed.js'
      const selected = window.selected = [], events = window.events = []
      const options = (name, peer) => ({
        onSelect(design) { selected.push([name, design]); window[peer]?.select(design) },
        onEvent(event) { events.push(name + ' ' + event.type) },
      })
      window.mountViewer = url => { window.viewer = embedComparison(document.querySelector('main'), url, options('viewer','panel')) }
      window.mountPanel = url => { window.panel = embedFeedback(document.querySelector('aside'), url, options('panel','viewer')) }
      window.mountWorkspace = url => embedWorkspace(document.querySelector('main'), url)
    </script>`)
  const link = async (tool?: string): Promise<string> => (await p.call('workspace.embed', {taskId, origin, tool})).url
  await assert.rejects(link('gallery'), /comparison or feedback/)
  const first = await link('comparison')
  assert.equal(await framePolicy(first), 'frame-ancestors ' + origin)
  const altered = new URL(first)
  altered.searchParams.delete('tool')
  assert.equal(await framePolicy(altered.href), "frame-ancestors 'none'")

  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({viewport:{width:1500,height:860}})
  page.setDefaultTimeout(10_000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const host = <T>(name: string, ...args: unknown[]) =>
    page.evaluate(([name, args]) => Reflect.get(window, name as string)(...args as unknown[]), [name, args]) as Promise<T>
  await page.goto(origin)
  await assert.rejects(host('mountWorkspace', first), /single tool/)
  await assert.rejects(host('mountPanel', first), /tool "feedback"/)
  await host('mountViewer', first)
  const viewer = page.frameLocator('main iframe')
  const button = (name: string) => viewer.getByRole('button', {name, exact:true})
  for (const { id, label } of slots) await viewer.frameLocator(`iframe[data-revision-id="${id}"]`).getByText('picker ' + label).waitFor()
  assert.equal(await page.locator('main iframe').getAttribute('title'), 'Agentic Design comparison')
  // Only the comparison. The conversation and the decisions stay out of this frame.
  for (const name of ['Send message','States','Toggle conversation','Export']) assert.equal(await button(name).count(), 0, name)
  assert.equal(await viewer.getByLabel('Message to agent').count(), 0)

  await button('Reference 1d').click()
  await page.waitForFunction('selected.length === 1')
  assert.deepEqual(await page.evaluate('selected'), [['viewer', {revisionId:viewed.id, label:'1d'}]])

  // The panel arrives later and still learns what the reviewer looks at.
  await host('mountPanel', await link('feedback'))
  await page.evaluate('panel.select(selected[0][1])')
  const panel = page.frameLocator('aside iframe')
  const design = panel.getByLabel('Reference design')
  const refersTo = async (id: string) => {
    await design.waitFor()
    for (let i = 0; i < 100 && await design.inputValue() !== id; i++) await delay(50)
    assert.equal(await design.inputValue(), id)
  }
  await refersTo(viewed.id)
  assert.equal(await panel.locator('iframe').count(), 0)
  // The menu to connect an agent is in the header of the full workspace.
  await panel.getByText("Saved requests won't wake an agent. Ask your agent to check the inbox.").waitFor()
  assert.equal(await panel.getByText('Connect agent').count(), 0)

  // Point at a part of the live preview. The panel gets the region and the saved view.
  await button('Reference a region').click()
  await viewer.frameLocator(`iframe[data-revision-id="${viewed.id}"]`).getByRole('button').click()
  await panel.locator('.region-note').getByText('picker 1d').waitFor()
  const captured = (await task()).revisions.find(r => r.id === viewed.id)!.observations.at(-1)!
  assert.equal(captured.region, 'picker 1d')
  await panel.locator(`.references [aria-label="Reference image"]`).waitFor()
  assert.equal(await panel.getByLabel('Reference image').inputValue(), captured.id)
  const submit = async (text: string) => {
    await panel.getByLabel('Message to agent').fill(text)
    const posted = page.waitForResponse(r => r.url().endsWith('/api/feedback.submit'))
    await panel.getByRole('button', {name:'Send message'}).click()
    return await (await posted).json() as DesignEvent
  }
  const receipt = await submit('Keep this button')
  assert.partialDeepStrictEqual(receipt, {revisionId:viewed.id, observationId:captured.id, region:'picker 1d'})

  // The panel can bring the viewer to another design, and back through the history.
  await design.selectOption(slots[1].id)
  await viewer.locator('[aria-label="Reference 1b"][aria-pressed=true]').waitFor()
  await panel.getByRole('log').getByRole('button', {name:'1d picker 1d'}).click()
  await viewer.locator('[aria-label="Reference 1d"][aria-pressed=true]').waitFor()
  await refersTo(viewed.id)

  // An unsent message survives a reload of the host page with its design.
  await panel.getByLabel('Message to agent').fill('Make it wider')
  await page.reload()
  await host('mountViewer', await link('comparison'))
  await host('mountPanel', await link('feedback'))
  await refersTo(viewed.id)
  assert.equal(await panel.getByLabel('Message to agent').inputValue(), 'Make it wider')
  await viewer.locator('[aria-label="Reference 1d"][aria-pressed=true]').waitFor()

  // Changed source replaces 1d. The message still means the revision that was on screen.
  writeFileSync(join(p.checkout,'other.txt'), 'changed')
  await p.call('task.refresh', {taskId})
  for (let i = 0; i < 200 && (await task()).refresh?.status !== 'ready'; i++) await delay(50)
  const replaced = (await task()).revisions.find(r => r.id === viewed.id)!
  assert.equal(replaced.superseded, true)
  await panel.getByText('1d · earlier').first().waitFor()
  assert.equal((await submit('Make it wider than before')).revisionId, viewed.id)
  assert.equal((await task()).events.at(-1)!.revisionId, viewed.id)
  // The canvas shows only the replacement, so the viewer opens the earlier one by itself.
  await panel.getByRole('log').getByRole('button', {name:'1d · earlier'}).last().click()
  await viewer.getByRole('dialog', {name:'Earlier revision'}).frameLocator('iframe').getByText('picker 1d').waitFor()
  assert.deepEqual(errors, [])
})
