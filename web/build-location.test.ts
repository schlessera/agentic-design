import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import type { Task } from '../sdk/client'

test('Studio distinguishes checkout ownership, future builds and the server that built each preview', async t => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  page.setDefaultTimeout(7500)
  const origin = 'http://127.0.0.1:7010'
  const previewBuild = {server:'https://preview-build-coordinator.long-network-name.example.test', profile:'builds'}
  const previous = 'https://previous.example.test'
  const task:Task = {
    id:'shared', checkout:'/work/editor', story:'picker', sessionId:'session', host:'cli',
    worker:{name:'Notebook',id:'worker',taskId:'local',online:true,allowApply:false},
    previewBuild, mode:'temporary', connected:false, policy:'reported', delegation:'none',
    decision:'reviewer', reserved:false, permissions:[], events:[], lockedId:'locked',
    revisions:[
      {id:'base',label:'Current',status:'ready',observations:[],url:'http://127.0.0.1:7011/'},
      {id:'locked',label:'1a',status:'ready',observations:[],url:'http://127.0.0.1:7012/',buildServer:previous},
      {id:'retry',label:'1b',status:'interrupted',observations:[],error:'Build server unavailable'},
    ],
  }
  const unexpected:string[] = []
  await page.route('**/*', route => {
    const req = route.request()
    const {origin:target, pathname} = new URL(req.url())
    if (target !== origin) return route.fulfill({ contentType:'text/html', body:'<p>Preview</p>' })
    if (!pathname.startsWith('/api/')) return route.fulfill({
      path:fileURLToPath(new URL('./dist' + (pathname === '/' ? '/index.html' : pathname), import.meta.url)),
    })
    const send = (json:unknown) => route.fulfill({json})
    switch (pathname) {
      case '/api/workspace.pair': return send({token:'test'})
      case '/api/studio.activity':
        assert.equal(req.postDataJSON().taskId,task.id)
        assert.doesNotMatch(req.postData()!, /Try a compact heading|Edited in the preview|https?:|checkout/)
        return send({})
      case '/api/workspace.info': return send({manager:true})
      case '/api/project.defaults': return send({starter:'static', explorer:'app', execution:'native'})
      case '/api/project.discover': return send({
        previewBuild:req.postDataJSON().checkout === task.checkout ? previewBuild : undefined,
        packages:[{path:'.',name:'editor',framework:'static',explorers:['app'],stories:[]}],
      })
      case '/api/task.list': return send([task])
      case '/api/task.get': return send(task)
      default: unexpected.push(pathname); return route.abort()
    }
  })
  const text = (value:string) => page.getByText(value,{exact:true})
  const checkout = page.getByLabel('Local Git checkout')
  const discover = page.getByRole('button',{name:'Find components'})
  await page.goto(origin + '/?studio=1#pair=code')
  await checkout.fill(task.checkout)
  await discover.click()
  await page.getByLabel('Verification environment').waitFor()
  await page.getByText(/including uncommitted changes/).waitFor()
  await page.getByRole('checkbox',{name:/source to be sent/}).check()
  await checkout.fill('/work/local-only')
  await discover.click()
  await page.getByLabel('Build environment').waitFor()
  assert.equal(await page.getByText(/including uncommitted changes/).count(),0)
  assert.equal(await page.getByRole('checkbox',{name:/I trust/}).isChecked(),false)
  await page.getByRole('button',{name:/Worker · Notebook · Online/}).click()
  await text('Preview builds · ' + previewBuild.server).waitFor()
  await text('Checkout, agent & patch · Notebook').waitFor()
  await text('Built on ' + previous).waitFor()
  await text('Built on Notebook').waitFor()
  await text('Build server unavailable').waitFor()
  assert.equal(await text('Built on ' + previewBuild.server).count(),0)
  await page.setViewportSize({width:390,height:844})
  assert.ok(await page.locator('.build-locations').evaluate(el =>
    el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= window.innerWidth))
  await page.setViewportSize({width:1280,height:720})
  await page.locator('.binding summary').click()
  await text(previewBuild.server + ' · builds · Docker').waitFor()
  task.previewBuild = undefined
  await text('Notebook · server builds off').waitFor()
  await text('Built on ' + previous).waitFor()
  await page.getByRole('button',{name:'Review',exact:true}).click()
  await text('Preview built on ' + previous + '. Patch verification and delivery run on Notebook.').waitFor()
  const upgrade = page.getByText(/Upgrade Agentic Design on the checkout machine/)
  await upgrade.waitFor()
  assert.equal(await page.getByRole('button',{name:'Verify patch'}).count(),0)
  await page.getByRole('button',{name:'Implement',exact:true}).click()
  await upgrade.waitFor()
  assert.equal(await page.getByRole('button',{name:'Start implementation'}).count(),0)
  assert.deepEqual(unexpected,[])
})
