import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import type { Task } from '../sdk/client'

// Record the actual document loads and Storybook theme changes seen by the
// injected preview bridge, including any corrections after its handshake.
async function open(t: TestContext, board: Pick<Task,'revisions'|'cases'|'lockedId'>) {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({viewport:{width:1440,height:900}})
  page.setDefaultTimeout(7500)
  const origin = 'http://127.0.0.1:4545'
  const dist = new URL('./dist/', import.meta.url)
  const task:Task = {
    id:'board', host:'cli', sessionId:'session', mode:'temporary', checkout:'/work/editor',
    connected:false, policy:'reported', delegation:'none', decision:'reviewer', reserved:false,
    permissions:[], story:'picker', events:[], viewSettings:{theme:'dark'}, ...board,
  }
  const loads:URL[] = []
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.hostname.endsWith('.localhost') && url.pathname === '/iframe.html') {
      loads.push(url)
      return route.fulfill({contentType:'text/html',body:`<input><output></output><script>
        window.__STORYBOOK_ADDONS_CHANNEL__ = {emit(event, {globals}) {
          if (event === 'updateGlobals') document.querySelector('output').textContent += globals.theme
        }}
      </script><script src="/__design-bridge.js"></script>`})
    }
    if (url.pathname === '/__design-bridge.js') return route.fulfill({path:'adapters/explorers/bridge.js'})
    if (url.origin !== origin) return route.abort()
    if (url.pathname === '/' || url.pathname.startsWith('/assets/')) {
      return route.fulfill({path:fileURLToPath(new URL(url.pathname.slice(1) || 'index.html', dist))})
    }
    if (url.pathname === '/api/task.get') return route.fulfill({json:task})
    if (url.pathname === '/api/studio.activity') return route.fulfill({json:{}})
    return route.abort()
  })
  if (board.cases) await page.addInitScript(() => sessionStorage.setItem('design.board.board','states'))
  await page.goto(origin + '/?task=board')
  const surface = page.locator('.surface:visible')
  const tile = (label:string) => surface.getByRole('article',{name:label,exact:true})
  const box = await surface.boundingBox()
  assert.ok(box)
  await page.mouse.move(box.x + 8,box.y + box.height / 2)
  return {page, surface, box, tile, loads}
}

test('scrolling between rounds keeps visible and nearby dark previews mounted', async t => {
  const {page, surface, box, tile, loads} = await open(t,{
    revisions:[1,2,3,4,5].flatMap(round => ['a','b','c','d'].map(letter => {
      const label = round + letter
      return {id:label,label,status:'ready' as const,observations:[],url:'http://' + label + '.localhost:4545/iframe.html'}
    })),
  })
  const draft = tile('5b').frameLocator('iframe').getByRole('textbox')
  await draft.fill('Still editing')
  // An iframe with focus is always pinned. Scroll from the canvas instead.
  await surface.focus()
  const last = await tile('5b').boundingBox()
  const previous = await tile('4b').boundingBox()
  assert.ok(last && previous)
  const step = Math.round((last.y - previous.y) * 0.6)
  await page.mouse.wheel(0,-step)
  await page.getByRole('button',{name:'Go to round 4'}).waitFor()
  const visible = await tile('5b').boundingBox()
  assert.ok(visible && visible.y < box.y + box.height)
  assert.equal(await tile('5b').locator('iframe').count(),1,'still visible after crossing the row boundary')
  await tile('4b').frameLocator('iframe').getByRole('textbox').waitFor()
  await page.mouse.wheel(0,-step)
  await page.waitForFunction(() => {
    const tile = document.querySelector('.tile[aria-label="5b"]')!
    return tile.getBoundingClientRect().top > tile.closest('.surface')!.getBoundingClientRect().bottom
  })
  await page.mouse.wheel(0,2 * step)
  await page.getByRole('button',{name:'Go to round 5'}).waitFor()
  assert.equal(await draft.inputValue(),'Still editing')
  for (const label of ['4b','5b']) assert.equal(loads.filter(u => u.hostname === label + '.localhost').length,1,label)
  assert.ok(loads.every(u => u.searchParams.get('globals') === 'theme:dark'))
})

test('same-story state previews start in their own themes and stay warm on a large board', async t => {
  const url = 'http://preview.localhost:4545/iframe.html?id=picker'
  const {page,surface,tile} = await open(t,{
    lockedId:'locked',revisions:[{id:'locked',label:'1a',status:'ready',url,observations:[]}],
    cases:Array.from({length:100},(_,i) => ({
      id:'c'+i, title:'Case '+i, revisionId:'locked', status:'ready', history:[],
      theme:i % 2 ? 'dark' : 'light', url:i===2 ? url + '&designTheme=dark' : url,
    })),
  })
  const preview = (i:number) => tile('Case '+i).frameLocator('iframe')
  const draft = preview(1).getByRole('textbox')
  await draft.fill('Still editing')
  await surface.focus()
  const first = await tile('Case 1').boundingBox()
  const third = await tile('Case 7').boundingBox()
  assert.ok(first && third)
  const distance = Math.round(third.y - first.y)
  await page.mouse.wheel(0,distance)
  await page.getByRole('button',{name:'Go to round 3',exact:true}).waitFor()
  await preview(7).getByRole('textbox').waitFor()
  await page.mouse.wheel(0,-distance)
  await page.getByRole('button',{name:'Go to round 1',exact:true}).waitFor()
  assert.equal(await draft.inputValue(),'Still editing')
  for (const i of [0,1,2,3]) {
    const expected = i % 2 ? 'dark' : 'light'
    const doc = preview(i)
    assert.equal(await doc.locator('output').textContent(),expected,'one theme applied to case ' + i)
    assert.equal(await doc.locator('html').evaluate(() => new URL(location.href).searchParams.get('globals')),'theme:' + expected)
  }
  await page.mouse.wheel(0,5 * distance)
  await page.getByRole('button',{name:'Go to round 11',exact:true}).waitFor()
  await preview(31).getByRole('textbox').waitFor()
  // More than three rows now fit. A fixed center-row window would leave
  // visible cases blank even though the board still has room for them.
  const zoomOut = page.getByRole('button',{name:'Zoom out'})
  for (let i=0; i<7; i++) await zoomOut.click()
  const visible = await surface.evaluate(board => {
    const {top,bottom} = board.getBoundingClientRect()
    return Array.from(board.querySelectorAll('article')).filter(tile => {
      const box = tile.getBoundingClientRect()
      return box.bottom > top && box.top < bottom
    }).map(tile => !!tile.querySelector('iframe'))
  })
  assert.ok(visible.length > 9 && visible.every(Boolean))
  assert.ok(await surface.locator('iframe').count() <= 18)
})
