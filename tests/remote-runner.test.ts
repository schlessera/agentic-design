import assert from 'node:assert/strict'
import {execFileSync, spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {IncomingMessage, ServerResponse} from 'node:http'
import {Socket} from 'node:net'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {test, type TestContext} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {Devices} from '../scripts/network-auth.ts'
import {encodeRequest,request} from '../scripts/network-build-protocol.ts'
import {BuildServer} from '../scripts/network-build-server.ts'
import {pack} from '../scripts/network-bundle.ts'
import {useTestEnvironment} from './fixture.ts'

const binary = resolve('target/debug/design')
const skip = process.env.DESIGN_CONTAINER_TESTS !== '1'

function job(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(),'design-remote-'))
  const src = join(cwd,'src')
  const attempt = randomBytes(16).toString('hex')
  const env: NodeJS.ProcessEnv = {...process.env,DESIGN_HOME:join(cwd,'home'),DESIGN_STORYBOOK_ADAPTER:'not-the-server-adapter'}
  const cleanup: Array<()=>Promise<void>> = []
  mkdirSync(src)
  writeFileSync(join(src,'index.html'),'<button>From server</button>')
  writeFileSync(join(cwd,'request.json'),JSON.stringify({story:'auto',options:{explorer:'app'}}))
  const launch = () => {
    const child = spawn(binary,['__preview_build',attempt],{cwd,env,stdio:'pipe'})
    let output = '', error = ''
    child.stdout.on('data',data=>output+=data)
    child.stderr.on('data',data=>error+=data)
    const done = once(child,'close').then(([code])=>({code,output,error}))
    cleanup.push(async () => {child.stdin.end(); await done})
    return {child,done}
  }
  t.after(async()=>{
    try { await Promise.all(cleanup.map(stop=>stop())) }
    finally { rmSync(cwd,{recursive:true,force:true}) }
  })
  return {cwd,src,attempt,env,launch}
}

test('server builds reject invalid jobs and never fall back to a native build', async t => {
  const {cwd,env,launch,attempt} = job(t)
  Object.assign(env,{DOCKER_HOST:'unix://'+join(cwd,'missing.sock')})
  const run = (...args:string[])=>execFileSync(binary,args,{cwd,env,stdio:'pipe'})
  assert.throws(()=>run('__preview_stop','invalid'),/Invalid server preview attempt/)
  assert.throws(()=>run('__preview_stop',attempt),/Docker|docker/)
  assert.throws(()=>execFileSync(binary,['__preview_stop',attempt],{cwd,env:{...env,PATH:cwd},stdio:'pipe'}),/Docker/)
  assert.throws(()=>run('__preview_build',attempt,'another-argument'),/Expected one/)
  const failed = await launch().done
  assert.equal(failed.code,1)
  assert.match(failed.error,/Docker/)
  assert.equal(failed.output,'')
  assert.ok(!existsSync(join(cwd,'site')))
  assert.ok(!existsSync(join(cwd,'stop-pending')))
  writeFileSync(join(cwd,'request.json'),JSON.stringify({story:'auto',options:{},command:'anything'}))
  assert.throws(()=>run('__preview_build',attempt),/Invalid server preview request/)
  writeFileSync(join(cwd,'request.json'),'x'.repeat(128*1024+1))
  assert.throws(()=>run('__preview_build',attempt),/metadata too large/)
})

function gatewayFixture(t:TestContext) {
  const {cwd,env,src,attempt} = job(t)
  const home = env.DESIGN_HOME!
  const root = join(home,'network','build-jobs')
  const devices = new Devices(home)
  const {device} = devices.pair(devices.invite('worker','build',false,false,true),'worker')
  useTestEnvironment(t,{DESIGN_BIN:binary,DESIGN_HOME:home,PATH:cwd+':'+process.env.PATH,DOCKER_HOST:'unix:///missing.sock'})
  const start = () => new BuildServer(home,devices)
  return {cwd,src,attempt,device,root,start}
}

test('abrupt runner exit and failed Docker cleanup retain only a retry ID until recovery',async t=>{
  const {cwd,src,attempt,device,root,start} = gatewayFixture(t)
  const gateway = start()
  await gateway.recover()
  const payload = request({taskId:attempt,revisionId:attempt,attempt},{story:'auto',options:{}},await pack(src,'source'))
  const id = 'a'.repeat(64)
  writeFileSync(join(cwd,'docker'),`#!/bin/sh
    root=$(dirname "$0")
    case "$1 $2" in
      "info "*) echo 'linux ["name=rootless"]' ;;
      "image "*) echo 'image' ;;
      "run "*)
        echo 'unpublished' > container-site/index.html
        if [ -e "$root/kill" ]; then kill -KILL "$PPID"; fi
        exit 1 ;;
      "container ls") [ -e "$root/absent" ] || echo '${id}' ;;
      "container rm")
        [ "$4" = '${id}' ] || exit 2
        echo "$PWD" >> "$root/stops"
        [ -e "$root/available" ] || exit 1
        # Another cleanup won the race. The failed removal must be rechecked.
        touch "$root/absent"
        exit 1 ;;
      *) exit 2 ;;
    esac
  `,{mode:0o700})
  for (const killed of [false,true]) {
    if (killed) writeFileSync(join(cwd,'kill'),'')
    const req = new IncomingMessage(new Socket())
    req.push(encodeRequest(payload))
    req.push(null)
    await assert.rejects(gateway.handle(device,req,new ServerResponse(req)),killed ? /interrupted/ : /cleanup pending/)
    assert.equal(gateway.busy(),false)
    const files = readdirSync(root)
    assert.equal(files.length,1)
    assert.match(files[0],/^retry-[a-f0-9]{32}$/)
    assert.equal(readFileSync(join(root,files[0])).length,0)
    assert.ok(existsSync(join(cwd,'stops')))
    await start().recover()
    assert.deepEqual(readdirSync(root),files)
    writeFileSync(join(cwd,'available'),'')
    await start().recover()
    assert.deepEqual(readdirSync(root),[])
    for (const file of ['stops','available','absent']) rmSync(join(cwd,file))
  }
})

test('recovery drops an orphaned upload even if Docker is offline, leaving live jobs alone',async t=>{
  const {cwd,attempt,root,start} = gatewayFixture(t)
  writeFileSync(join(cwd,'docker'),'#!/bin/sh\nexit 1\n',{mode:0o700})
  const dead = spawn(process.execPath,['-e',''])
  await once(dead,'close')
  const other = spawn(process.execPath,['-e','setInterval(() => {}, 1000)'])
  t.after(() => other.kill())
  const orphan = dead.pid+'-'+attempt
  const live = other.pid+'-'+randomBytes(16).toString('hex')
  for (const dir of [orphan,live]) {
    mkdirSync(join(root,dir,'src'),{recursive:true})
    writeFileSync(join(root,dir,'src','index.html'),'private')
  }
  await start().recover()
  assert.deepEqual(readdirSync(root).sort(),[live,'retry-'+attempt].sort())
  assert.equal(readFileSync(join(root,live,'src','index.html'),'utf8'),'private')
  writeFileSync(join(cwd,'docker'),'#!/bin/sh\nexit 0\n')
  await start().recover()
  assert.deepEqual(readdirSync(root),[live])
})

test('a Docker query that does not respond leaves recovery retryable', {timeout:15_000},async t=>{
  const {cwd,env,attempt} = job(t)
  writeFileSync(join(cwd,'docker'),'#!/bin/sh\nexec sleep 30\n',{mode:0o700})
  const child = spawn(binary,['__preview_stop',attempt],{cwd,env:{...env,PATH:cwd+':'+process.env.PATH},timeout:10_000})
  let error=''
  child.stderr.on('data',data=>error+=data)
  assert.deepEqual(await once(child,'close'),[1,null])
  assert.match(error,/Docker did not respond/)
})

test('a malformed adapter result cannot publish a partial site or forward project diagnostics',async t=>{
  const {cwd,env,launch} = job(t)
  env.PATH = cwd+':'+process.env.PATH
  writeFileSync(join(cwd,'docker'),`#!/bin/sh
    case "$1" in
      info) echo 'linux ["name=rootless"]' ;;
      image) echo 'image' ;;
      run)
        echo 'incomplete' > container-site/index.html
        echo 'project log' >&2
        echo 'invalid'
        ;;
    esac
  `,{mode:0o700})
  const result = await launch().done
  assert.equal(result.code,1)
  assert.match(result.error,/Invalid server preview output/)
  assert.doesNotMatch(result.error,/project log/)
  assert.equal(result.output,'')
  assert.ok(existsSync(join(cwd,'container-site/index.html')))
  assert.ok(!existsSync(join(cwd,'site')))
})

test('server keeps adapter timings local and ignores unrecognized project data', async t=>{
  const {cwd,env,launch} = job(t)
  env.PATH = cwd+':'+process.env.PATH
  const event = {command:'npm',action:'ci',timeUs:Date.now()*1000,durationUs:1234,
    exitCode:0,argCount:2,flags:['--ignore-scripts','private-canary'],other:'private-canary'}
  const response = {path:'/index.html',designCommands:[event,{...event,command:'private-canary'}]}
  writeFileSync(join(cwd,'docker'),`#!/bin/sh
    case "$1" in
      info) echo 'linux ["name=rootless"]' ;;
      image) echo 'image' ;;
      run) echo '${JSON.stringify(response)}' ;;
    esac
  `,{mode:0o700})
  const result = await launch().done
  assert.equal(result.code,0,result.error)
  assert.deepEqual(JSON.parse(result.output),{path:response.path})
  const {events} = JSON.parse(execFileSync(binary,['logs','--source','adapter'],{env,encoding:'utf8'}))
  assert.equal(events.length,1)
  assert.partialDeepStrictEqual(events[0],{command:'npm',flags:['--ignore-scripts'],durationMs:1.234})
  assert.doesNotMatch(JSON.stringify(events),/canary/)
})

test('server builds publish only the completed Docker site and adapter JSON', {skip,timeout:30_000},async t=>{
  const {src,cwd,launch} = job(t)
  const result = await launch().done
  assert.equal(result.code,0,result.error)
  assert.equal(JSON.parse(result.output).path,'/index.html?view=screen')
  assert.deepEqual(readFileSync(join(cwd,'site/index.html')),readFileSync(join(src,'index.html')))
  assert.ok(!existsSync(join(cwd,'container-site')))
})

test('closing the request lease stops the bounded server build and its container', {skip,timeout:30_000},async t=>{
  const {src,cwd,env,launch,attempt} = job(t)
  // Use a file dependency to keep the real adapter busy without a registry.
  mkdirSync(join(src,'vite'))
  writeFileSync(join(src,'package.json'),'{"private":true,"dependencies":{"vite":"file:./vite"}}')
  writeFileSync(join(src,'vite/package.json'),'{"name":"vite","version":"0.0.0","bin":"index.js"}')
  writeFileSync(join(src,'vite/index.js'),`#!/usr/bin/env node
    require('node:fs').writeFileSync('running','')
    setTimeout(() => process.exit(1),60000)
  `,{mode:0o700})
  const name = 'agentic-design-'+attempt
  const docker = (...args:string[])=>execFileSync('docker',['container',...args],{encoding:'utf8'}).trim()
  const {child,done} = launch()
  for(let i=0;i<200 && !existsSync(join(src,'running'));i++) {
    if(child.exitCode!==null) assert.fail((await done).error)
    await delay(50)
  }
  assert.ok(existsSync(join(src,'running')))
  const config = JSON.parse(docker('inspect','--format','{{json .HostConfig}}',name))
  assert.equal(config.ReadonlyRootfs,true)
  assert.equal(config.Memory,4*1024**3)
  assert.equal(config.PidsLimit,512)
  assert.equal(config.LogConfig.Type,'none')
  assert.deepEqual(config.Mounts.map((m:{Target:string})=>m.Target).sort(),['/tmp/site','/tmp/src'])
  child.stdin.end()
  const result = await done
  assert.equal(result.code,1)
  assert.match(result.error,/canceled/)
  assert.equal(result.output,'')
  assert.equal(docker('ls','-aq','--filter','name=^/'+name+'$'),'')
  assert.ok(!existsSync(join(cwd,'site')))
  execFileSync(binary,['__preview_stop',attempt],{cwd,env})
})

test('server recovery only removes a matching server job, even when a local preview has the same ID', {skip},t=>{
  const {cwd,env,attempt} = job(t)
  const name = 'agentic-design-'+attempt
  const docker = (...args:string[])=>execFileSync('docker',['container',...args],{encoding:'utf8'}).trim()
  for(const kind of ['attempt','server-attempt']) {
    const id = docker('create','--pull=never','--network=none','--name',name,
      '--label','org.agentic-design.'+kind+'='+attempt,'agentic-design-preview:2')
    try {
      execFileSync(binary,['__preview_stop',attempt],{cwd,env})
      assert.equal(docker('ls','-aq','--no-trunc','--filter','name=^/'+name+'$'),kind==='attempt'?id:'')
    } finally {
      if(docker('ls','-aq','--filter','id='+id)) docker('rm',id)
    }
  }
})
