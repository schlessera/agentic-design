import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { chromium } from 'playwright'
import ts from 'typescript'

// Route independent origins entirely in memory: the page of the host, and the
// frame that the service would serve.
async function openHost(t: TestContext, host: string, control: string) {
  const script = ts.transpileModule(readFileSync('sdk/embed.ts', 'utf8'), {
    compilerOptions: {target:ts.ScriptTarget.ES2023, module:ts.ModuleKind.ESNext},
  }).outputText
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.route('**/*', async route => {
    const {hostname, pathname} = new URL(route.request().url())
    if (pathname === '/embed.js') return route.fulfill({contentType:'text/javascript', body:script})
    const body = hostname === 'host.test' ? host : hostname === 'control.test' ? control : 'Live preview'
    await route.fulfill({contentType:'text/html', body})
  })
  return page
}

test('full workspace pairs per task, validates both message directions and returns focus', async t => {
  // A nested preview and a second workspace have access to postMessage, but
  // neither is this frame.
  const page = await openHost(t, `
      <button>Open</button><main></main>
      <script type="module">
        import {embedWorkspace} from '/embed.js'
        const main = document.querySelector('main')
        document.querySelector('button').focus()
        const link = task => 'https://control.test/?task='+task+'&embed=https%3A%2F%2Fhost.test#pair=once'
        const events = []
        const workspace = embedWorkspace(main, link('a'), {onEvent:event => events.push(event)})
        window.test = {link,workspace,events}
      </script>`, `
      <iframe src="https://preview.test/"></iframe>
      <script type="module">
        import {connectWorkspace} from '/embed.js'
        const bridge = connectWorkspace(() => bridge.send('agentic-design/task'))
        bridge?.send('agentic-design/ready')
      </script>`)
  await page.goto('https://host.test/')
  await page.waitForFunction('test.events.length === 1')
  assert.deepEqual(await page.evaluate('test.events'), [{type:'agentic-design/ready', taskId:'a'}])
  assert.equal(await page.locator('iframe').getAttribute('referrerpolicy'), 'no-referrer')
  const workspace = page.frames().find(frame => frame.url().startsWith('https://control.test/'))!
  const preview = page.frames().find(frame => frame.url().startsWith('https://preview.test/'))!
  await preview.evaluate(() => {
    top!.postMessage({type:'agentic-design/error',taskId:'a'}, 'https://host.test')
    parent.postMessage({type:'agentic-design/navigate',taskId:'a'}, 'https://control.test')
  })
  await workspace.evaluate(() => {
    parent.postMessage({type:'agentic-design/error',taskId:'b'}, 'https://host.test')
    parent.postMessage({type:'other',taskId:'a'}, 'https://host.test')
    for (const [source, origin] of [[window, 'https://host.test'], [parent, 'https://other.test']] as const)
      dispatchEvent(new MessageEvent('message', {source, origin, data:{type:'agentic-design/navigate',taskId:'a'}}))
  })
  await page.evaluate(() => {
    const frame = document.querySelector('iframe')!.contentWindow!
    for (const [source, origin] of [[window, 'https://control.test'], [frame, 'https://other.test']] as const)
      dispatchEvent(new MessageEvent('message', {source, origin, data:{type:'agentic-design/error',taskId:'a'}}))
    frame.postMessage({type:'agentic-design/navigate',taskId:'b'}, 'https://control.test')
  })
  await page.evaluate('test.workspace.navigate()')
  await page.waitForFunction('test.events.length >= 2')
  assert.deepEqual(await page.evaluate('test.events.slice(1)'), [{type:'agentic-design/task',taskId:'a'}])
  for (const url of [
    'https://control.test/?task=b&embed=https://other.test#pair=new',
    'https://host.test/?task=b&embed=https://host.test#pair=new',
    'https://control.test/?task=b&embed=https://host.test',
    'javascript:alert(1)?task=b&embed=https://host.test#pair=new',
  ]) await assert.rejects(page.evaluate(`test.workspace.navigate(${JSON.stringify(url)})`), /fresh workspace.embed/)
  await page.evaluate("test.workspace.navigate(test.link('b'))")
  await page.waitForFunction('test.events.at(-1)?.taskId === "b"')
  assert.equal(workspace.isDetached(), true)
  assert.equal(await page.locator('iframe').count(), 1)
  await page.evaluate('test.workspace.focus()')
  assert.equal(await page.evaluate('document.activeElement.tagName'), 'IFRAME')
  await page.evaluate('test.workspace.dispose(); test.workspace.dispose()')
  assert.equal(await page.evaluate('document.activeElement.tagName'), 'BUTTON')
  assert.equal(await page.locator('iframe').count(), 0)
  await assert.rejects(page.evaluate('test.workspace.navigate()'), /disposed/)
})

test('a separate tool passes only known design fields and keeps the selection through a reconnect', async t => {
  const page = await openHost(t, `
      <main></main>
      <script type="module">
        import {embedComparison, embedWorkspace} from '/embed.js'
        const link = (task, tool) => 'https://control.test/?task='+task+'&embed=https%3A%2F%2Fhost.test'+(tool ? '&tool='+tool : '')+'#pair=once'
        const events = [], selected = []
        const main = document.querySelector('main')
        const open = url => embedComparison(main, url, {
          onEvent:event => events.push(event.type), onSelect:(design, task) => selected.push([task, design])})
        window.test = {link, main, events, selected, open, embedWorkspace, tool:open(link('a','comparison'))}
      </script>`, `
      <script type="module">
        import {connectWorkspace} from '/embed.js'
        window.shown = []
        window.bridge = connectWorkspace(() => {}, design => shown.push(design))
        window.start = () => bridge.send('agentic-design/ready')
      </script>`)
  await page.goto('https://host.test/')
  const frame = async (task: string) => {
    await page.waitForSelector(`iframe[src*="task=${task}"]`)
    const found = page.frames().find(item => item.url().startsWith('https://control.test/?task=' + task))!
    await found.waitForFunction('window.start')
    return found
  }
  let tool = await frame('a')
  assert.equal(await tool.evaluate('bridge.tool'), 'comparison')

  // The tool gets the selection once, when it can show it.
  await page.evaluate(() => Reflect.get(window, 'test').tool.select({
    revisionId:'r1', label:'1d', theme:'dark', width:390, height:-1, view:'other', token:'x', region:'y'.repeat(501)}))
  assert.deepEqual(await tool.evaluate('shown'), [])
  await tool.evaluate('start()')
  await tool.waitForFunction('shown.length')
  const known = {revisionId:'r1', label:'1d', theme:'dark', width:390}
  assert.deepEqual(await tool.evaluate('shown'), [known])
  for (const design of [undefined, {}, {revisionId:7}, {revisionId:''}]) {
    await assert.rejects(page.evaluate(design => Reflect.get(window, 'test').tool.select(design), design), /revisionId/)
  }

  // Messages from the frame are data as well.
  await tool.evaluate(() => {
    const send = (taskId: string, design: unknown) => parent.postMessage({type:'agentic-design/select', taskId, design}, 'https://host.test')
    send('b', {revisionId:'r2'})
    send('a', 'r2')
    send('a', {label:'1a'})
    send('a', {revisionId:'r3', region:'Footer', html:'<b>'})
  })
  await page.waitForFunction('test.selected.length')
  assert.deepEqual(await page.evaluate('test.selected'), [['a', {revisionId:'r3', region:'Footer'}]])

  // Reconnecting shows the last selection again. Another task starts without one.
  await page.evaluate("test.tool.navigate(test.link('a','comparison'))")
  assert.equal(tool.isDetached(), true)
  tool = await frame('a')
  await tool.evaluate('start()')
  await tool.waitForFunction('shown.length')
  assert.deepEqual(await tool.evaluate('shown'), [{revisionId:'r3', region:'Footer'}])
  await page.evaluate("test.tool.navigate(test.link('b','comparison'))")
  tool = await frame('b')
  await tool.evaluate('start()')
  await page.waitForFunction('test.events.length === 3')
  assert.deepEqual(await tool.evaluate('shown'), [])

  // Each function opens only its own kind of link.
  for (const other of ["'a'", "'a','feedback'"]) {
    await assert.rejects(page.evaluate(`test.tool.navigate(test.link(${other}))`), /tool "comparison"/)
  }
  await assert.rejects(page.evaluate("test.embedWorkspace(test.main, test.link('a','feedback'))"), /single tool/)
  assert.equal(await page.locator('iframe').count(), 1)
  await page.evaluate('test.tool.dispose()')
  await assert.rejects(page.evaluate("test.tool.select({revisionId:'r1'})"), /disposed/)
})
