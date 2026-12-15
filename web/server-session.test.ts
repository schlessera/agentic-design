import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

// Keep the control origin fixed so local, gateway and server storage cannot
// accidentally alias one another even when the same loopback port is reused.
test('Studio pairs browser devices, handles revocation and isolates local and temporary credentials', async t => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const context = await browser.newContext()
  context.setDefaultTimeout(7500)
  const origin = 'http://127.0.0.1:4545'
  const studio = origin + '/?studio=1'
  const dist = new URL('./dist/', import.meta.url)
  const html = readFileSync(new URL('index.html', dist), 'utf8')
  const codeRequests: string[] = []
  let server = true
  let token = ''
  await context.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname === '/') return route.fulfill({ contentType:'text/html',
      body:server ? html.replace('<head>', '<head><meta name="design-server" content="1">') : html })
    if (url.pathname.startsWith('/assets/')) return route.fulfill({path:fileURLToPath(new URL(url.pathname.slice(1), dist))})
    if (url.pathname === '/api/workspace.pair') {
      const { code } = request.postDataJSON()
      codeRequests.push(code)
      if (code === 'used') return route.fulfill({status:401, json:{error:'Code already used'}})
      token = 'token-' + code
      return route.fulfill({json:{token, temporary:code === 'gateway'}})
    }
    if (request.headers().authorization !== 'Bearer ' + token) return route.fulfill({status:401, json:{error:'Revoked'}})
    if (url.pathname === '/api/workspace.info') return route.fulfill({json:{manager:true, server}})
    if (url.pathname === '/api/task.list') return route.fulfill({json:[]})
    if (url.pathname === '/api/project.defaults') return route.fulfill({json:{starter:'static', explorer:'app', execution:'native'}})
    return route.abort()
  })

  const page = await context.newPage()
  const invite = page.getByLabel('Pairing code')
  const pair = async (value: string) => {
    await invite.fill(value)
    await page.getByRole('button', {name:'Pair browser'}).click()
  }
  const projects = page.getByLabel('Server Git checkout')
  await page.goto(studio)
  await pair('used')
  await page.getByText('Code already used').waitFor()
  await pair('first')
  await projects.waitFor()
  assert.equal(await page.getByRole('button', {name:'Import'}).count(), 0)
  const other = await context.newPage()
  await other.goto(studio)
  await other.getByLabel('Server Git checkout').waitFor()
  assert.deepEqual(codeRequests, ['used', 'first'])
  await other.getByRole('button', {name:'Forget this browser'}).click()
  await invite.waitFor()
  await other.close()

  await pair('second')
  await projects.waitFor()
  token = 'revoked'
  await invite.waitFor()
  assert.match(await page.getByRole('alert').innerText(), /revoked/)
  await page.reload()
  await invite.waitFor()
  await page.goto(studio + '#pair=gateway')
  await projects.waitFor()
  assert.equal(page.url(), studio)
  assert.equal(await page.evaluate(() => localStorage.length), 0)
  await page.reload()
  await projects.waitFor()
  const fresh = await context.newPage()
  await fresh.goto(studio)
  await fresh.getByLabel('Pairing code').waitFor()
  await fresh.close()

  server = false
  await page.goto('about:blank')
  await page.goto(studio + '#pair=local')
  await page.getByLabel('Local Git checkout').waitFor()
  await page.getByRole('button', {name:'Import'}).waitFor()
  assert.equal(await page.evaluate(() => sessionStorage.getItem('design.session')), 'token-local')
  assert.equal(await page.evaluate(() => localStorage.length), 0)
  assert.deepEqual(codeRequests, ['used', 'first', 'second', 'gateway', 'local'])
})
