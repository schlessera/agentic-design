import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright'
import { prepareImage, verifyImage } from '../scripts/network-image.ts'
import { rpc } from '../scripts/network-transport.ts'
import { version } from '../scripts/network-update.ts'
import { future, staged, updatePilot } from './network-update-fixture.ts'
import { useTestEnvironment } from './fixture.ts'

const dockerfile = 'packaging/container/Dockerfile'
const ignore = dockerfile + '.dockerignore'
const inputs = [dockerfile,ignore,...readFileSync(ignore,'utf8').trim().split('\n').slice(1).map(row => row.slice(1))]
const namespace = 'agentic-design-preview:sha256-'

function fixture(t:TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'design-image-test-'))
  t.after(() => rmSync(dir,{recursive:true,force:true}))
  const runtime = join(dir,'runtime')
  const log = join(dir,'commands')
  const mode = join(dir,'mode')
  for (const file of inputs) {
    mkdirSync(dirname(join(runtime,file)),{recursive:true})
    cpSync(file,join(runtime,file))
  }
  writeFileSync(join(runtime,'adapters/explorers/unrelated.ts'),'unrelated')
  writeFileSync(join(runtime,'.npmrc'),'private')
  writeFileSync(mode,'ok')
  useTestEnvironment(t,{PATH:dir + ':' + process.env.PATH,DOCKER_HOST:'unix:///local/docker.sock',
    DOCKER_CONFIG:'/docker-config',DESIGN_HOME:'/private',HTTPS_PROXY:'private',DOCKER_CONTEXT:'remote'})
  writeFileSync(join(dir,'docker'),`#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
const [action,op] = args
const dir = __dirname + '/'
const mode = fs.readFileSync(dir+'mode','utf8')
const last = args.at(-1)
const row = {args,cwd:process.cwd(),env:Object.keys(process.env)}
if (process.env.DOCKER_HOST !== 'unix:///local/docker.sock' || process.env.DOCKER_CONFIG === '/docker-config') process.exit(1)
if (action === 'build') {
  row.files = fs.readdirSync('.',{recursive:true}).filter(path=>fs.statSync(path).isFile())
  row.manifest = JSON.parse(fs.readFileSync('package.json','utf8'))
}
fs.appendFileSync(dir+'commands',JSON.stringify(row)+'\\n')
if (action === 'image' && op === 'ls') {
  if (mode === 'offline') process.exit(1)
  if (fs.existsSync(dir+last)) console.log(fs.readFileSync(dir+last,'utf8'))
} else if (action === 'build') {
  if (mode === 'build-failed') { console.error('private details'); process.exit(1) }
  if (mode === 'wait') setInterval(()=>{},1000)
  const digest = args[args.indexOf('--label')+1].split('=')[1]
  console.log('sha256:'+digest)
} else if (action === 'image' && op === 'inspect') {
  const digest = mode === 'stale' ? 'f'.repeat(64) : last.slice(7)
  console.log(last,digest,'["node","build.js"]')
} else if (action === 'run') {
  if (mode === 'bad-adapter') {
    fs.writeFileSync(args[args.indexOf('--cidfile')+1],'a'.repeat(64))
    process.exit(1)
  }
} else if (action === 'image' && op === 'tag') {
  fs.writeFileSync(dir+last,args[2])
} else if (action !== 'container' || op !== 'rm') process.exit(1)
`,{mode:0o700})
  type Row = {args:string[],cwd:string,env:string[],files?:string[],manifest?:unknown}
  const commands = ():Row[] => existsSync(log) ? readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line)) : []
  return {runtime,commands,mode:(value:string)=>writeFileSync(mode,value)}
}

test('prepare only packaged inputs, pin a tested ID and reuse unchanged images across releases',async t => {
  const {runtime,commands} = fixture(t)
  const image = await prepareImage(runtime)
  await verifyImage(image)
  const tag = namespace + image.digest
  const rows = commands()
  assert.deepEqual(rows.map(({args})=>args[0]==='image' ? args[1] : args[0]),['ls','build','inspect','run','tag','inspect'])
  assert.ok(rows.every(row=>!row.env.some(key=>['DESIGN_HOME','HTTPS_PROXY','DOCKER_CONTEXT'].includes(key))))
  assert.equal(rows[0].args.at(-1),tag)
  assert.deepEqual(rows[1].files?.sort(),inputs.toSorted())
  assert.deepEqual(rows[1].manifest,{type:'module'})
  assert.equal(existsSync(rows[1].cwd),false)
  assert.ok(rows[1].args.includes('org.agentic-design.inputs='+image.digest))
  assert.equal(rows[1].args.includes('-t'),false)
  assert.ok(['--network=none','--pull=never','--read-only',image.id].every(arg=>rows[3].args.includes(arg)))
  assert.deepEqual(rows[4].args,['image','tag',image.id,tag])
  assert.equal(rows[5].args.at(-1),image.id)
  writeFileSync(join(runtime,'package.json'),'{"version":"9.0.0"}')
  assert.deepEqual(await prepareImage(runtime),image)
  assert.equal(commands().filter(row=>row.args[0]==='build').length,1)
  appendFileSync(join(runtime,'adapters/explorers/build.ts'),'\n// updated adapter')
  const next = await prepareImage(runtime)
  assert.notEqual(next.digest,image.digest)
  assert.deepEqual(commands().filter(row=>row.args[1]==='tag').map(row=>row.args.at(-1)),[tag,namespace+next.digest])
})

test('failed builds, unavailable Docker and failed smoke tests never publish a candidate',async t => {
  const {runtime,commands,mode} = fixture(t)
  mode('offline')
  await assert.rejects(prepareImage(runtime),/Docker preview image/)
  assert.equal(commands().length,1)
  mode('build-failed')
  await assert.rejects(prepareImage(runtime),{message:'Docker preview image build failed'})
  mode('bad-adapter')
  await assert.rejects(prepareImage(runtime),/smoke test failed/)
  assert.deepEqual(commands().at(-1)?.args,['container','rm','--force','a'.repeat(64)])
  assert.equal(commands().some(row=>row.args[1]==='tag'),false)
  mode('ok')
  const image = await prepareImage(runtime)
  mode('stale')
  await assert.rejects(verifyImage(image),/does not match/)
  await assert.rejects(prepareImage(runtime),/does not match/)
  assert.equal(commands().filter(row=>row.args[1]==='tag').length,1)
})

test('cancellation stops the build and removes its context without tagging',async t => {
  const {runtime,commands,mode} = fixture(t)
  mode('wait')
  const controller = new AbortController()
  const result = assert.rejects(prepareImage(runtime,controller.signal),{name:'AbortError'})
  for (let n=0;n<200 && commands().length<2;n++) await sleep(20)
  controller.abort()
  await result
  const last = commands().at(-1)
  assert.equal(last?.args[0],'build')
  assert.equal(existsSync(last!.cwd),false)
})

test('remote engines, linked inputs and unexpected allowlist entries fail before contacting Docker',async t => {
  const {runtime,commands} = fixture(t)
  process.env.DOCKER_HOST = 'tcp://remote:2376'
  await assert.rejects(prepareImage(runtime),/local Docker socket/)
  process.env.DOCKER_HOST = 'unix:///local/docker.sock'
  const build = join(runtime,'adapters/explorers/build.ts')
  rmSync(build)
  symlinkSync(join(runtime,'.npmrc'),build)
  await assert.rejects(prepareImage(runtime),/Invalid packaged/)
  rmSync(build)
  writeFileSync(build,'')
  appendFileSync(join(runtime,ignore),'!adapters/../.npmrc\n')
  await assert.rejects(prepareImage(runtime),/Unexpected packaged/)
  assert.deepEqual(commands(),[])
})

test('real Docker builds and runs a cached preview without changing legacy tags',
  {skip:process.env.DESIGN_CONTAINER_TESTS !== '1'},async () => {
    const legacy = () => ['1','2'].map(tag=>execFileSync('docker',
      ['image','ls','--quiet','--no-trunc','agentic-design-preview:'+tag],{encoding:'utf8'}))
    const before = legacy()
    const image = await prepareImage(resolve('.'))
    await verifyImage(image)
    assert.deepEqual(await prepareImage(resolve('.')),image)
    assert.deepEqual(legacy(),before)
  })

test('a legacy activation prepares the current image before accepting source and reports failed upgrades',async t=>{
  const {mode,commands} = fixture(t)
  const {server,p,fleet,cli,start,wait,node} = updatePilot(t)
  const dir = join(server.DESIGN_HOME,'network')
  const pin = (release:string) => join(dir,'preview-images',release+'.json')
  writeFileSync(join(dir,'active'),version,{mode:0o600})
  const {origin} = new URL(await start(server,'server','--auto-update','--port','0'))
  await wait(()=>fleet.versions().server.phase === 'current')
  assert.equal(commands().length,0)
  // A renewed build grant makes a previously idle host a builder again.
  const profile = {origin,...fleet.devices.pair(fleet.devices.invite('worker','builder',false,false,true),'worker')}
  await assert.rejects(rpc(profile,'/network/build/check',{}),/Docker image is not ready/)
  await wait(()=>existsSync(pin(version)) && fleet.versions().server.phase === 'current')
  assert.equal((await rpc(profile,'/network/build/check',{})).protocol,1)
  const current = readFileSync(pin(version),'utf8')
  const pid = (await p.call('service.status')).pid
  staged(server.DESIGN_HOME)
  appendFileSync(join(dir,'releases',future,'runtime/adapters/explorers/build.ts'),'\n// staged change')
  mode('bad-adapter')
  cli(server,['server','upgrade','--yes'])
  await wait(()=>fleet.versions().server.phase === 'failed')
  assert.equal(fleet.versions().server.image,true)
  assert.equal(readFileSync(join(dir,'active'),'utf8'),version)
  assert.equal(readFileSync(pin(version),'utf8'),current)
  assert.equal(existsSync(pin(future)),false)
  assert.equal(existsSync(join(dir,'switching')),false)
  assert.equal((await p.call('service.status')).pid,pid)
  assert.equal((await rpc(profile,'/network/build/check',{})).protocol,1)
  assert.equal(commands().filter(row=>row.args[0]==='build').length,2)
  const viewer = node('viewer')
  cli(viewer,['client','pair','hub',origin],cli(server,['server','invite','client','viewer']))
  const browser = await chromium.launch()
  t.after(()=>browser.close())
  const page = await browser.newPage()
  await page.goto(await start(viewer,'client','hub','studio'))
  await page.getByRole('button',{name:'Update paused'}).hover()
  await page.getByText('Docker image failed · retrying',{exact:true}).waitFor()
})

test('a staged image removed during an idle wait cannot switch or drain the service',async t=>{
  const {mode} = fixture(t)
  const {p,server,cli,fleet,start,wait} = updatePilot(t)
  const dir = join(server.DESIGN_HOME,'network')
  const images = join(dir,'preview-images')
  mkdirSync(images,{mode:0o700})
  writeFileSync(join(images,'used'),'',{mode:0o600})
  await start(server,'server','--auto-update','--port','0')
  await wait(()=>fleet.versions().server.phase === 'current')
  const pid = (await p.call('service.status')).pid
  writeFileSync(join(p.checkout,'picker.txt'),'wait')
  const task = await p.call('task.bind',{checkout:p.checkout,trusted:true,story:'picker'})
  staged(server.DESIGN_HOME)
  cli(server,['server','upgrade','--yes'])
  await wait(()=>fleet.versions().server.phase === 'waiting for idle')
  assert.equal(readFileSync(join(images,future+'.json'),'utf8'),readFileSync(join(images,version+'.json'),'utf8'))
  mode('stale')
  await p.call('job.cancel',{taskId:task.id,revisionId:task.revisions[0].id})
  await wait(()=>fleet.versions().server.phase === 'failed')
  assert.equal(fleet.versions().server.image,true)
  assert.equal(existsSync(join(dir,'active')),false)
  assert.equal((await p.call('service.status')).pid,pid)
  assert.equal((await p.call('task.get',{taskId:task.id})).id,task.id)
})
