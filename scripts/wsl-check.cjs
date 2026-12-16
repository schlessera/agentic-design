// Run from the source root. The Windows child reads its one-use link from stdin.
const assert = require('node:assert/strict')
const {execFileSync} = require('node:child_process')
const {readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync,
  realpathSync, symlinkSync} = require('node:fs')
const {join, resolve, dirname} = require('node:path')
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const note = 'Keep the footer and simplify the heading.'

async function browserCheck() {
  const {runtime, link, pilot, receipt, rehearsal} = json(0)
  assert.equal(process.platform, rehearsal ? 'linux' : 'win32')
  const {chromium} = require(join(runtime,'node_modules/playwright'))
  const browser = await chromium.launch(rehearsal ? {} : {channel:'msedge'})
  try {
    const page = await browser.newPage({viewport:{width:2600,height:1000}, serviceWorkers:'block'})
    const origin = new URL(link)
    assert.equal(origin.hostname,'127.0.0.1')
    await page.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.protocol==='http:' && url.port===origin.port &&
          (url.origin===origin.origin || /^[a-f0-9]{32}\.localhost$/.test(url.hostname))) return route.continue()
      return route.abort()
    })
    const task = page.waitForResponse(r => r.url().endsWith('/api/task.get') && r.ok())
    await page.goto(link)
    const snapshot = await (await task).json()
    assert.equal(snapshot.id, origin.searchParams.get('task'))
    const labels = pilot ? ['Current','1a','1b','1c','1d','1e'] : ['1a','1b']
    const origins = new Set([origin.origin])
    const frames = labels.map(label => {
      const revision = snapshot.revisions.find(r => r.label===label && !r.superseded)
      return page.frameLocator('iframe[data-revision-id="'+revision.id+'"]:not([data-case-id])')
    })
    for (const frame of frames) {
      const control = pilot ? frame.locator('input[data-effort][value=high]').first() : frame.getByRole('combobox')
      await control.waitFor()
      origins.add(await control.evaluate(() => location.origin))
      assert.equal(await control.evaluate(() => sessionStorage.getItem('design.session')),null)
    }
    assert.equal(origins.size,labels.length+1)
    if (pilot) {
      await frames.at(-1).locator('input[data-effort][value=high]').first().click()
      for (const frame of frames) await frame.locator('input[data-effort][value=high]:checked').first().waitFor()
    } else {
      await frames[0].getByRole('combobox').press('Home')
      for (const frame of frames) await frame.getByText('Saved in Personal').waitFor()
    }
    const source = snapshot.revisions.find(r => r.label===(pilot ? '1d' : '1b'))
    let event
    if (!receipt) {
      await page.getByLabel('Reference design').selectOption(source.id)
      await page.getByLabel('Message to agent').fill(note)
      const submitted = page.waitForResponse(r => r.url().endsWith('/api/feedback.submit'))
      await page.getByRole('button',{name:'Send message'}).click()
      event = await (await submitted).json()
    } else {
      const matches = snapshot.events.filter(e => e.id===receipt)
      assert.equal(matches.length,1)
      event = matches[0]
      await page.getByText(note,{exact:true}).waitFor()
    }
    assert.equal(event.text,note)
    assert.equal(event.revisionId,source.id)
    assert.equal(event.status,'saved')
    return {receipt:event.id, revisionId:source.id, browser:browser.version(), previews:labels.length}
  } finally {await browser.close()}
}

// WSL2 distributions share a kernel. Detect a restarted distribution even if
// another one kept the kernel running.
function instance() {
  const pid1 = readFileSync('/proc/1/stat','utf8').split(') ').at(-1).split(' ')
  return readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim()+':'+pid1[19]
}

function check() {
  process.umask(0o077)
  const args = process.argv.slice(2)
  const rehearsal = args[0]==='--rehearse'
  if (rehearsal) args.shift()
  const resume = args[0]==='resume'
  assert.ok(resume ? args.length===2 : !args.length || args.length===2 && args[1]==='--trust',
    'Usage: node scripts/wsl-check.cjs [--rehearse] [CHECKOUT --trust | resume DIRECTORY]')
  assert.equal(process.platform,'linux')
  const distro = process.env.WSL_DISTRO_NAME
  if (!rehearsal) {
    assert.ok(distro && /microsoft.*WSL2/i.test(require('node:os').release()),'Requires WSL2')
    assert.equal(execFileSync('node.exe',['-p','process.platform'],{encoding:'utf8'}).trim(),'win32')
  }
  for (const key of ['DESIGN_HOME','DESIGN_BIN','DESIGN_ROOT','DESIGN_STORYBOOK_ADAPTER',
    'DESIGN_STORYBOOK_TESTS','DESIGN_PI_MANAGED','DEBUG']) delete process.env[key]
  const root = resolve(__dirname,'..')
  process.chdir(root)
  mkdirSync('target',{recursive:true})
  const work = resume ? realpathSync(args[1]) : mkdtempSync(resolve('target/wsl-check.'))
  assert.equal(dirname(work),realpathSync('target'))
  assert.match(work,/\/wsl-check\.[a-zA-Z0-9]{6}$/)
  const file = join(work,'result.json')
  const install = join(work,'target/debug')
  const cli = join(install,'design')
  const runtime = join(install,'runtime')
  const run = (...args) => execFileSync(process.execPath,args,{cwd:work,stdio:'inherit'})
  let report
  if (resume) {
    report = json(file)
    assert.equal(dirname(realpathSync(report.home)),report.pilot ? join(work,'.local-tools') : work)
    assert.equal(report.rehearsal,rehearsal)
    assert.equal(report.distro,distro)
    if (!rehearsal) assert.notEqual(instance(),report.instance,'Distribution restart still pending')
  } else {
    console.log('Private test directory',work)
    const env = {...process.env, DESIGN_PACKAGE_BROWSER:'1'}
    if (rehearsal) {
      execFileSync(process.execPath,['scripts/package-smoke.ts'],{env,stdio:'inherit'})
    } else {
      execFileSync(process.execPath,['scripts/package.ts',work],{env,stdio:'inherit'})
      execFileSync(process.execPath,['scripts/npm-smoke.ts',work],{env,stdio:'inherit'})
    }
    const dir = rehearsal ? resolve('target/package') : work
    const release = readdirSync(dir).find(f=>f.endsWith('-linux-'+process.arch+'.tar.gz'))
    assert.ok(release,'Missing matching Linux package')
    execFileSync('tar',['-xzf',join(dir,release),'-C',work])
    run(join(work,release.slice(0,-7),'install.mjs'),install)
    symlinkSync(join(runtime,'adapters'),join(work,'adapters'))
    run('--test','--test-concurrency=2',resolve('tests/service.test.ts'),
      resolve('tests/recovery.test.ts'),resolve('tests/adapter-recovery.test.ts'))
    const pilot = !!args.length
    if (pilot) run(resolve('scripts/brain-kit-v1.ts'),realpathSync(args[0]),'--trust')
    const tools = join(work,'.local-tools')
    const home = pilot ? join(tools,readdirSync(tools).find(d=>d.startsWith('native-v1-'))) : join(work,'profile')
    report = {rehearsal,distro,instance:instance(),pilot,home}
    if (pilot) report.taskId = json(join(home,'report.json')).taskId
  }
  const env = {...process.env, DESIGN_HOME:report.home}
  const design = (...args) => execFileSync(cli,args,{env,encoding:'utf8',maxBuffer:8<<20})
  const call = (op,input) => JSON.parse(design('call',op,JSON.stringify(input)))
  try {
    if (!report.taskId) {
      const task = call('project.create',{starter:'static',trusted:true,brief:'Show two alternatives',count:2})
      const taskId = report.taskId = task.id
      const {slots} = call('round.reserve',{taskId,eventId:task.events[0].id})
      assert.equal(slots.length,2)
      for (const slot of slots) {
        const path = join(slot.dir,'index.html')
        writeFileSync(path,readFileSync(path,'utf8').replace('Save a reference','Save '+slot.label))
        const ref = {taskId,revisionId:slot.id}
        const {observationId,screenObservationId} = call('preview.build',ref)
        call('review.record',{...ref,observationId,screenObservationId,screenPassed:true,note:'Scripted WSL fixture.'})
      }
    }
    const link = JSON.parse(design('compare',report.taskId,'1')).workspaceUrl
    const path = value => rehearsal ? value : execFileSync('wslpath',['-w',value],{encoding:'utf8'}).trim()
    const result = JSON.parse(execFileSync(rehearsal ? process.execPath : 'node.exe',[path(__filename),'--browser'],{
      input:JSON.stringify({link,runtime:path(runtime),rehearsal,pilot:report.pilot,receipt:report.before?.receipt}),
      encoding:'utf8',timeout:120_000,
    }))
    if (resume) {
      assert.equal(result.receipt,report.before.receipt)
      assert.equal(result.revisionId,report.before.revisionId)
    }
    const snapshot = call('task.get',{taskId:report.taskId})
    assert.deepEqual(snapshot.events.filter(e=>e.text===note).map(e=>e.id),[result.receipt])
    report[resume?'after':'before'] = {...result,instance:instance()}
  } finally {
    if (existsSync(join(report.home,'service.json'))) design('stop')
    assert.ok(!existsSync(join(report.home,'service.json')))
  }
  writeFileSync(file,JSON.stringify(report,null,2)+'\n')
  console.log(rehearsal?'Linux rehearsal only.':'Windows Edge connected to WSL2.',report.pilot?'Brain Kit.':'Static fixture only.')
  if (resume) console.log('Recovered one saved receipt.',file)
  else console.log(rehearsal?'Resume the rehearsal.':'After an operator-controlled distribution restart, resume.',
    '\nnode scripts/wsl-check.cjs '+(rehearsal?'--rehearse ':'')+'resume "'+work+'"')
}

if (process.argv[2]==='--browser') {
  browserCheck().then(result => console.log(JSON.stringify(result))).catch(error => {
    // Playwright diagnostics can include private pairing links.
    console.error(String(error.message).split('\n')[0].replace(/#pair=.*/,'[private]'))
    process.exitCode = 1
  })
} else check()
