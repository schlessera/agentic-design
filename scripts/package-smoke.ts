import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const {version} = JSON.parse(readFileSync(new URL('../package.json',import.meta.url), 'utf8'))
export const releaseName = ['agentic-design',version,process.platform,process.arch].join('-')

export async function smoke(archive: string) {
  const temp = mkdtempSync(join(tmpdir(),'design-release-'))
  const unpacked = join(temp,releaseName)
  const install = join(temp,'clean install')
  const runtime = join(install,'runtime')
  const work = join(temp,'unrelated path')
  const env = {
    HOME:temp, DESIGN_HOME:join(temp,'profile'), DESIGN_BIN:join(install,'design'),
    PATH:[install,dirname(process.execPath),'/usr/bin','/bin'].join(':'),
  }
  const browser=process.env.DESIGN_PACKAGE_BROWSER === '1'
  if(browser){
    const base=process.platform==='darwin'?join(homedir(),'Library/Caches'):
      process.env.XDG_CACHE_HOME || join(homedir(),'.cache')
    Object.assign(env,{PLAYWRIGHT_BROWSERS_PATH:process.env.PLAYWRIGHT_BROWSERS_PATH || join(base,'ms-playwright')})
  }
  const run = (binary:string, ...args:string[]) => execFileSync(binary, args, {cwd:work,env,encoding:'utf8'})
  const node = (...args:string[]) => run(process.execPath,...args)
  try {
    mkdirSync(work)
    run('tar','-xzf',resolve(archive),'-C',temp)
    node(join(unpacked,'install.mjs'),install)
    rmSync(unpacked,{recursive:true})
    assert.match(run('design','--help'), /Agentic Design/)
    assert.match(run('design','connect','t3','--help'), /design connect t3/)
    run('design','init','--agents','t3,claude','--skills','design,review','--mode','auto','--yes')
    for (const dir of ['.agents','.claude']) {
      assert.ok(existsSync(join(work,dir,'skills/agentic-design-review/SKILL.md')))
      assert.ok(!existsSync(join(work,dir,'skills/agentic-design-explore/SKILL.md')))
    }
    assert.match(run('design','update','--dry-run'), /up to date/)
    run('design','uninstall','--yes')
    assert.ok(!existsSync(join(work,'AGENTS.md')))
    assert.ok(!existsSync(join(env.DESIGN_HOME,'service.json')))
    assert.match(readFileSync(join(install,'LICENSE'),'utf8'), /Apache License/)
    const notices = readFileSync(join(install,'THIRD_PARTY_NOTICES.txt'),'utf8')
    for (const name of ['rusqlite','@fontsource-variable/inter','@modelcontextprotocol/sdk','playwright','@ui-sdk/core'])
      assert.ok(notices.includes(name), 'Missing notice for ' + name)
    for (const script of ['browser','portable','reference','render'])
      assert.ok(existsSync(join(runtime,'scripts',script + '.ts')), 'Missing worker ' + script)
    assert.match(node(join(runtime,'node_modules/playwright/cli.js'),'--version'), /Version/)
    assert.deepEqual(JSON.parse(run('design','call','task.list','{}')), [])
    // Explicitly trust only the package's own static fixture. Leave the initial
    // browser build off so installation can be checked before installing Chromium.
    const project = JSON.parse(run('design','call','project.create',
      JSON.stringify({starter:'static',trusted:true,baseline:false})))
    const discovery = JSON.parse(run('design','discover',project.checkout))
    assert.equal(discovery.packages[0].framework,'static')
    const site = join(temp,'site')
    node(join(runtime,'adapters/explorers/build.ts'),project.checkout,site,'auto')
    assert.ok(existsSync(join(site,'index.html')))

    const url = new URL(project.url).origin
    const sdk = pathToFileURL(join(runtime,'sdk/index.js')).href
    const receipt = execFileSync(process.execPath,['--input-type=module','-e',`
      import assert from 'node:assert/strict'
      import {readFileSync} from 'node:fs'
      import {DesignClient, embedWorkspace, embedComparison, embedFeedback} from ${JSON.stringify(sdk)}
      const url = new URL(readFileSync(0,'utf8'))
      const code = new URLSearchParams(url.hash.slice(1)).get('pair')
      const response = await fetch(url.origin + '/api/workspace.pair', {
        method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({code}),
      })
      assert.ok(response.ok)
      const client = new DesignClient(url.origin,(await response.json()).token)
      const [task] = await client.tasks()
      assert.equal(task.id,url.searchParams.get('task'))
      for (const embed of [embedWorkspace,embedComparison,embedFeedback]) assert.equal(typeof embed,'function')
      const event = await client.submit(task.id,{requestId:'smoke',text:'Keep the footer'})
      process.stdout.write(event.id)
    `],{env,cwd:work,encoding:'utf8',input:project.url})
    const client = new Client({name:'install-test', version:'1'})
    try {
      await client.connect(new StdioClientTransport({command:env.DESIGN_BIN,args:['mcp'],cwd:work,env}))
      const result = await client.callTool({name:'design_task_get', arguments:{taskId:project.id}})
      assert.partialDeepStrictEqual(result.structuredContent, {id:project.id,events:[{id:receipt}]})
    } finally { await client.close() }
    const index = await fetch(url)
    assert.equal(index.status, 200)
    assert.equal(await index.text(), readFileSync(join(runtime,'web/dist/index.html'),'utf8'))
    // An identical checkout build can mask incorrect runtime lookup on the build host.
    writeFileSync(join(runtime,'web/dist/install-check.txt'),releaseName)
    assert.equal(await (await fetch(url + '/install-check.txt')).text(),releaseName,
      'The installed service must serve web assets from its adjacent runtime')
    if(browser){
      const call=(op:string,input:object={})=>JSON.parse(run('design','call',op,JSON.stringify(input)))
      const taskId=project.id
      const slot=call('round.reserve',{taskId,eventId:receipt})
      const revisionId=slot.id
      const index=join(slot.dir,'index.html')
      writeFileSync(index,readFileSync(index,'utf8').replace('Save a reference','Save this page'))
      const build=call('preview.build',{taskId,revisionId})
      assert.ok(existsSync(build.imagePath) && existsSync(build.screenImagePath))
      const inspected=call('preview.foundations',{taskId,revisionId})
      assert.ok(inspected.foundations.controls.length)
      call('review.record',{taskId,revisionId,observationId:build.observationId,
        screenObservationId:build.screenObservationId,screenPassed:true,note:'Installation fixture. Verified the bundled preview and controls.'})
      const comparison=JSON.parse(run('design','compare',taskId,'1'))
      assert.equal(comparison.tiles[0].revisionId,revisionId)
      assert.equal(comparison.tiles[0].label,'1a')
      assert.equal(comparison.kind,'captures')
      const moduleUrl=pathToFileURL(join(runtime,'node_modules/playwright/index.mjs')).href
      execFileSync(process.execPath,['--input-type=module','-e',`
        import {chromium} from ${JSON.stringify(moduleUrl)}
        import {readFileSync} from 'node:fs'
        const browser=await chromium.launch()
        try {
          const page=await browser.newPage({viewport:{width:1280,height:840}})
          await page.goto(readFileSync(0,'utf8'))
          const frame=page.frameLocator('iframe[data-revision-id="${revisionId}"]')
          await frame.getByRole('heading',{name:'Save this page'}).waitFor({timeout:10000})
          await frame.getByRole('combobox').selectOption({label:'Personal'})
          await frame.getByText('Saved in Personal').waitFor({timeout:5000})
        } finally {await browser.close()}
      `],{env,cwd:work,encoding:'utf8',input:comparison.workspaceUrl})
      run('design','stop')
      const reopened=call('task.get',{taskId})
      assert.equal(reopened.revisions.find((r:{id:string})=>r.id===revisionId).status,'ready')
      for(const format of ['png','pdf','html']){
        const artifact=call('artifact.export',{taskId,revisionIds:[revisionId],format})
        assert.ok(existsSync(artifact.path),format)
      }
      console.log('Installed browser, comparison, interaction, restart and export checks passed')
    }
    console.log('Clean install smoke passed on ' + process.platform + ' ' + process.arch)
  } finally {
    try {
      if (existsSync(join(env.DESIGN_HOME,'service.json'))) run(env.DESIGN_BIN,'stop')
    } finally { rmSync(temp,{recursive:true,force:true}) }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href)
  await smoke(process.argv[2] ?? join('target/package', releaseName + '.tar.gz'))
