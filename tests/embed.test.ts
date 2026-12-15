import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { chromium } from 'playwright'
import ts from 'typescript'

test('full workspace pairs per task, validates both message directions and returns focus', async t => {
  const script = ts.transpileModule(readFileSync('sdk/embed.ts', 'utf8'), {
    compilerOptions: {target:ts.ScriptTarget.ES2023, module:ts.ModuleKind.ESNext},
  }).outputText
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  // Route independent origins entirely in memory. A nested preview and a
  // second workspace have access to postMessage, but neither is this frame.
  await page.route('**/*', async route => {
    const {hostname, pathname} = new URL(route.request().url())
    if (pathname === '/embed.js') return route.fulfill({contentType:'text/javascript', body:script})
    const body = hostname === 'host.test' ? `
      <button>Open</button><main></main>
      <script type="module">
        import {embedWorkspace} from '/embed.js'
        const main = document.querySelector('main')
        document.querySelector('button').focus()
        const link = task => 'https://control.test/?task='+task+'&embed=https%3A%2F%2Fhost.test#pair=once'
        const events = []
        const workspace = embedWorkspace(main, link('a'), {onEvent:event => events.push(event)})
        window.test = {link,workspace,events}
      </script>` : hostname === 'control.test' ? `
      <iframe src="https://preview.test/"></iframe>
      <script type="module">
        import {connectWorkspace} from '/embed.js'
        const bridge = connectWorkspace(() => bridge.send('agentic-design/task'))
        bridge?.send('agentic-design/ready')
      </script>` : 'Live preview'
    await route.fulfill({contentType:'text/html', body})
  })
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
