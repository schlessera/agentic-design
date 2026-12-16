// node scripts/brain-kit-v1.ts CHECKOUT --trust
// This opt-in proof substitutes deterministic fixture edits and Playwright
// checks for a generating agent. The service alone captures the checkout.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { DesignClient, type DesignEvent, type Reference, type Task } from '../sdk/client.ts'
import { inspect, inspectCase, inspectStateBoard, nativeTests } from './brain-kit-verify.ts'

const [target,trust] = process.argv.slice(2)
if (!target || trust !== '--trust') throw new Error('Usage: node scripts/brain-kit-v1.ts CHECKOUT --trust')
const checkout = realpathSync(target)
const binary = resolve('target/debug/design')
assert.match(execFileSync(binary, ['--help'], {encoding:'utf8'}), /design lock/, 'Build the v1 CLI first')
assert.ok(existsSync('adapters/explorers/build.ts'), 'Missing native explorer adapter')

const git = (...args:string[]) => execFileSync('git',['--no-optional-locks','-C',checkout,...args])
const head = git('rev-parse','HEAD').toString().trim()
assert.equal(head,'211bacc269cc864a5d32c57a52d5d903e2f08c66','Expected pinned Brain Kit checkout')
function fingerprint() {
  const sha = createHash('sha256')
  sha.update(git('rev-parse','HEAD'))
  sha.update(readFileSync(git('rev-parse','--path-format=absolute','--git-path','index').toString().trim()))
  sha.update(git('status','--porcelain','-z'))
  sha.update(git('diff','--binary','--no-ext-diff','--no-textconv'))
  for (const file of git('ls-files','--others','--exclude-standard','-z').toString().split('\0').filter(Boolean))
    sha.update(readFileSync(join(checkout,file)))
  return sha.digest('hex')
}
const before = fingerprint()
const tools = resolve('.local-tools')
mkdirSync(tools,{recursive:true})
const home = mkdtempSync(join(tools,'native-v1-'))
const env: NodeJS.ProcessEnv = { ...process.env, DESIGN_HOME:home, DESIGN_BIN:binary }
delete env.DESIGN_STORYBOOK_ADAPTER
delete env.DESIGN_STORYBOOK_TESTS
function call(op:string, input:object = {}) {
  return JSON.parse(execFileSync(binary,['call',op,'-'],{env,input:JSON.stringify(input),encoding:'utf8',maxBuffer:8<<20}))
}

type Slot = {id:string, label:string, dir:string}
type Preview = {
  status:string, url:string, screenUrl:string, imagePath:string, screenImagePath:string,
  observationId:string, screenObservationId:string, diffPath:string
}
const directions: Record<string,[title:string,intent:string,...patches:string[]]> = {
  '1a':['Compact list','Place models side by side to shorten the picker.','compact'],
  '1b':['Two scopes','Highlight the model fixed for this chat above one-message effort.','model'],
  '1c':['Beside Send','Lead with effort and show it next to Send in Screen view.','reminder'],
  '1d':['Linked chat','Explain the switch and its availability together in the footer.','handoff'],
  '1e':['Two steps','Review the fixed model separately from choosing effort.','steps'],
  // These reservations inherit the 1b header. Apply the same 1d footer to each.
  '2a':['Single list','Keep the labels aligned and move radio buttons to the right.','handoff','list'],
  '2b':['Default and overrides','Separate the default from the next-message choices in a grid.','handoff','grid','coverage'],
  '2c':['Wrapping choices','Fit short effort choices together and wrap longer ones.','handoff','chips'],
}

const results: Record<string,Awaited<ReturnType<typeof inspect>>> = {}
const timings: Record<string,number> = {}
const failures: string[] = []
const revisions: Record<string,object> = {}
const report: Record<string,unknown> = {
  checkout,head,before,review:'Scripted fixture. No model review.',timings,revisions,failures,
}
const save = () => writeFileSync(join(home,'report.json'),JSON.stringify(report,null,2)+'\n')
const elapsed = (start:number) => Math.round(performance.now()-start)
console.log('Retaining proof and report in',home)

function edit(slot:Slot) {
  const cwd = realpathSync(slot.dir)
  assert.ok(cwd.startsWith(home+sep) && !existsSync(join(cwd,'.git')), 'Expected a private service reservation')
  for (const patch of directions[slot.label].slice(2)) {
    const file = resolve('adapters/storybook/v1-fixtures',patch+'.patch')
    execFileSync('git',['apply','--no-index',file],{cwd,env:{...env,GIT_CEILING_DIRECTORIES:dirname(cwd)}})
  }
}

const browser = await chromium.launch()
try {
  const started = performance.now()
  const task:Task = call('task.bind',{checkout,trusted:true,name:'Model picker'})
  const taskId = task.id
  report.taskId = taskId
  save()
  const read = ():Task => call('task.get',{taskId})
  while (true) {
    const baseline = read().revisions[0]
    if (baseline.status === 'ready') break
    if (['failed','interrupted'].includes(baseline.status)) assert.fail(baseline.error)
    assert.ok(elapsed(started) < 650000,'Current timed out')
    await delay(500)
  }
  const current = read().revisions[0]
  revisions.Current = {id:current.id, observations:current.observations}
  const link = () => new URL(call('workspace.url',{taskId}).url)
  const workspace = link()
  const page = await browser.newPage({viewport:{width:3100,height:1100}})
  page.setDefaultTimeout(20000)
  const frame = (id:string) => page.locator('iframe[data-revision-id="'+id+'"]:not([data-case-id])')
  const row = (id:string,level = 'high') => frame(id).contentFrame().locator('input[data-effort][value="'+level+'"]')
  const ui = async (name:string, check:()=>Promise<void>) => {
    try { await check() }
    catch (error) {
      // Preserve the rest of the evidence if the matching UI has not been built.
      failures.push(name+' — '+String(error))
      console.error(name,error)
      await page.screenshot({path:join(home,name+'-failed.png')}).catch(()=>{})
    }
    save()
  }
  await ui('current', async () => {
    await page.goto(workspace.href)
    await row(current.id).waitFor()
    timings.bindToFirstLiveMs = elapsed(started)
  })

  function reserve(event: DesignEvent, labels:string[]) {
    const response:{slots:Slot[]} = call('round.reserve',{taskId,eventId:event.id,requireScreen:true})
    assert.deepEqual(response.slots.map(slot=>slot.label),labels)
    assert.equal(new Set(response.slots.map(slot=>slot.dir)).size,labels.length)
    for (const slot of response.slots) edit(slot)
    return Object.fromEntries(response.slots.map(slot=>[slot.label,slot]))
  }

  async function reveal(slot:Slot) {
    const {id:revisionId,label} = slot
    const [title,intent] = directions[label]
    console.log('Building',label,title)
    const start = performance.now()
    const preview:Preview = call('preview.build',{taskId,revisionId})
    timings[label+'BuildMs'] = elapsed(start)
    const {imagePath,screenImagePath,observationId,screenObservationId,diffPath} = preview
    revisions[label] = {revisionId,title,intent,imagePath,screenImagePath,observationId,screenObservationId,diffPath}
    save()
    assert.equal(preview.status,'pending')
    const pending = read().revisions.find(r=>r.id===revisionId)!
    assert.equal(pending.status,'pending')
    assert.ok(!pending.url && !pending.screenUrl)
    assert.ok(existsSync(imagePath) && existsSync(screenImagePath))
    const result = await inspect(browser,label,preview.url,preview.screenUrl,home)
    results[label] = result
    if (label.startsWith('2')) {
      for (const view of ['story','caller'] as const) {
        assert.equal(result[view].header,results['1b'][view].header)
        assert.equal(result[view].footer,results['1d'][view].footer)
      }
    }
    Object.assign(revisions[label],result)
    const note = 'Scripted fixture. Playwright checked the pinned model, effort layout and disabled handoff in both views. No model review.'
    call('review.record',{taskId,revisionId,note,observationId,screenObservationId,screenPassed:true,title,intent})
    assert.equal(read().revisions.find(r=>r.id===revisionId)?.status,'ready')
    save()
  }

  const brief:DesignEvent = call('feedback.submit',{taskId,requestId:'explore',count:5,
    text:'Make the chat model and one-message effort clear. Show five directions.'})
  const first = reserve(brief,['1a','1b','1c','1d','1e'])
  const focused = first['1d'].id
  await reveal(first['1d'])
  await ui('initial-focus',async () => {
    await row(focused).waitFor()
    // The canvas can be panned while a build is running. Use the same fit
    // control a reviewer uses before interacting with the whole comparison.
    await page.getByRole('button',{name:'Fit comparison',exact:true}).click()
    const tile = await frame(focused).boundingBox()
    assert.ok(tile && tile.x >= 0 && tile.x + tile.width <= page.viewportSize()!.width)
    await row(focused).click()
    assert.equal(await frame(first['1c'].id).count(),0)
    assert.ok(await row(focused).evaluate(el=>el.matches(':focus')))
    await page.screenshot({path:join(home,'progress.png')})
  })
  for (const label of ['1b','1a','1e','1c']) await reveal(first[label])
  const ids = [current.id,...Object.values(first).map(s=>s.id)]
  const allLive = () => Promise.all(ids.map(id=>row(id).waitFor()))
  await ui('progressive-focus',async () => {
    await allLive()
    timings.bindToSixLiveMs = elapsed(started)
    assert.ok(await frame(focused).evaluate(el=>document.activeElement===el))
    assert.ok(await row(focused).evaluate(el=>el.matches(':focus') && el.matches(':checked')))
    report.focusPreserved = true
    await page.screenshot({path:join(home,'round-one.png')})
  })
  await ui('live-comparison',async () => {
    const warm = performance.now()
    await page.reload({waitUntil:'domcontentloaded'})
    await Promise.race(ids.map(id=>row(id).waitFor()))
    timings.reloadToFirstLiveMs = elapsed(warm)
    await allLive()
    timings.reloadToSixLiveMs = elapsed(warm)
    const origins = await Promise.all(ids.map(async id => new URL((await frame(id).getAttribute('src'))!).origin))
    assert.equal(new Set([...origins, workspace.origin]).size,7)
    const action = performance.now()
    await row(focused,'medium').click()
    await Promise.all(ids.map(id=>frame(id).contentFrame().locator('input[data-effort][value=medium]:checked').waitFor()))
    timings.syncSixMs = elapsed(action)
    const sync = page.getByRole('button',{name:'Sync interactions'})
    await sync.click()
    await page.locator('button[aria-label="Sync interactions"][aria-pressed=false]').waitFor()
    await row(focused).click()
    assert.ok(await row(current.id,'medium').isChecked())
    await sync.click()
    await page.locator('button[aria-label="Sync interactions"][aria-pressed=true]').waitFor()
    await page.getByRole('button',{name:'Screen',exact:true}).click()
    await Promise.all(ids.map(id=>frame(id).contentFrame().locator('[data-model-trigger]').waitFor()))
    await page.screenshot({path:join(home,'round-one-screen.png')})
    await page.getByRole('button',{name:'Component',exact:true}).click()
    await allLive()
  })

  // The headless SDK and CLI must see the same references and receipt.
  const pair = link()
  const paired = await fetch(pair.origin+'/api/workspace.pair',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({code:new URLSearchParams(pair.hash.slice(1)).get('pair')})})
  assert.ok(paired.ok)
  const sdk = new DesignClient(pair.origin,(await paired.json()).token)
  const references:Reference[] = [
    {revisionId:first['1b'].id,region:'header',role:'preference'},
    {revisionId:focused,region:'footer',role:'constraint'},
  ]
  const feedback = await sdk.submit(taskId,{requestId:'combine',count:3,revisionId:first['1b'].id,references,
    text:'I like the header of 1b. Keep the footer of 1d. Show three ways to simplify the middle.'})
  assert.deepEqual(read().events.find(e=>e.id===feedback.id)?.references,references)
  const second = reserve(feedback,['2a','2b','2c'])
  const winner = second['2b']
  report.nativeLog = join(home,'native.log')
  console.log('Testing the 2b app and native stories')
  try {
    nativeTests(winner.dir,join(home,'native.log'))
    report.nativeTests = 'passed'
  } catch (error) {
    report.nativeTests = 'failed'
    failures.push('Native tests — '+String(error))
    console.error(error)
  }
  save()
  for (const slot of Object.values(second)) await reveal(slot)
  const ready = await sdk.get(taskId)
  assert.deepEqual(ready.events.map(e=>e.status),['acted','acted'])
  assert.deepEqual(ready.revisions.find(r=>r.id===winner.id)?.references,references)
  report.events = ready.events
  await ui('round-two',async () => {
    await row(winner.id).waitFor()
    await page.getByRole('button',{name:'Show lineage'}).click()
    await page.screenshot({path:join(home,'round-two.png')})
  })
  execFileSync(binary,['lock',taskId,winner.id],{env,input:'yes\n'})
  const locked = read()
  assert.equal(locked.lockedId,winner.id)
  report.lockedId = locked.lockedId
  await ui('states',async () => {
    await page.getByRole('button',{name:/^States\b/}).click()
    await inspectStateBoard(page,join(home,'locked-states.png'))
  })
  const states = await browser.newPage({viewport:{width:390,height:640},serviceWorkers:'block'})
  states.setDefaultTimeout(15000)
  const origin = new URL(locked.revisions.find(r=>r.id===winner.id)!.url!).origin
  await states.route('**/*',route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  const cases = locked.cases ?? []
  for (const story of ['default','pinned','pinned-with-handoff','pinned-handoff-unavailable',
    'without-effort','unknown-default','pinned-override']) {
    assert.ok(cases.some(item=>item.story==='chrome-modelpicker--'+story),'Missing story '+story)
  }
  for (const item of cases) {
    assert.ok(item.url && item.story && /^[\w-]+$/.test(item.story))
    const caseId = item.id
    const png = await inspectCase(states,item.story,item.url,join(home,'case-'+item.story+'.png'))
    const evidence = call('observation.record',{taskId,caseId,revisionId:winner.id,png,
      width:390,height:640,theme:'dark',view:'component'})
    await sdk.reviewCase(taskId,caseId,winner.id,evidence.id,
      'Scripted fixture. Playwright checked the native story and captured the picker. No model review.')
  }
  await states.close()
  report.cases = read().cases
  report.gaps = read().gaps
  assert.deepEqual(report.gaps,[])
  report.serviceRssKiB = Number(execFileSync('ps',['-o','rss=','-p',String(call('service.status').pid)]))
  report.retainedKiB = Number(execFileSync('du',['-sk',home]).toString().split(/\s/)[0])
  assert.deepEqual(failures,[])
  console.log('Locked 2b in',taskId)
} catch (error) {
  report.error = String(error)
  throw error
} finally {
  try {
    await browser.close()
  } finally {
    execFileSync(binary,['stop'],{env})
    report.after = fingerprint()
    save()
    assert.equal(report.after,before,'Checkout or index changed')
  }
}
