// Exercise npm's real optional-dependency resolution without publishing anything.
import assert from 'node:assert/strict'
import {execFile, execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {once} from 'node:events'
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {homedir, tmpdir} from 'node:os'
import {dirname, join, resolve} from 'node:path'
import {createRequire} from 'node:module'
import {pathToFileURL} from 'node:url'
import {promisify} from 'node:util'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js'

const {version} = JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'))
const output = resolve(process.argv[2] ?? 'target/package')
const name = '@schlessera/agentic-design'
const platform = process.platform + '-' + process.arch
const native = name + '-' + platform
const spec = name + '@' + version
const execute = promisify(execFile)
const entry = (archive:string,path:string) =>
  execFileSync('tar',['-xOzf',join(output,archive),path],{maxBuffer:32 << 20})

// A local build has one native package. Release CI supplies all four so npm
// must select the correct target from the same registry on every runner.
const targets = ['darwin-arm64','darwin-x64','linux-arm64','linux-x64']
const filename = (id:string) => id.slice(1).replace('/','-') + '-' + version + '.tgz'
const others = targets.filter(os => os !== platform).map(os => name + '-' + os)
  .filter(id => existsSync(join(output,filename(id))))
const packages = [name,native,...others].map(id => {
  const file = filename(id)
  const tarball = readFileSync(join(output,file))
  const manifest = JSON.parse(entry(file,'package/package.json').toString())
  assert.equal(manifest.name,id)
  assert.equal(manifest.version,version)
  const integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64')
  return {id,file,manifest,tarball,integrity,path:id + '/-/' + file}
})
assert.deepEqual(packages[0].manifest.optionalDependencies,
  Object.fromEntries(targets.map(os => [name + '-' + os,version])))
assert.deepEqual(packages[1].manifest.os,[process.platform])
assert.deepEqual(packages[1].manifest.cpu,[process.arch])
if (process.platform === 'linux') assert.deepEqual(packages[1].manifest.libc,['glibc'])
const archive = 'agentic-design-' + version + '-' + platform
assert.ok(entry(packages[1].file,'package/design').equals(entry(archive + '.tar.gz',archive + '/design')),
  'The npm and standalone packages must ship the same native binary')

const registry = createServer((req,res) => {
  const path = decodeURIComponent(req.url!.slice(1))
  const pkg = packages.find(item => path === item.id || path === item.path)
  if (!pkg) return res.writeHead(404).end()
  if (path === pkg.path) return res.writeHead(200,{'content-type':'application/octet-stream'}).end(pkg.tarball)
  const dist = {tarball:origin + pkg.path, integrity:pkg.integrity}
  res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
    name:pkg.id, 'dist-tags':{latest:version}, versions:{[version]:{...pkg.manifest,dist}},
  }))
})
registry.listen(0,'127.0.0.1')
await once(registry,'listening')
const address = registry.address()
assert.ok(address && typeof address !== 'string')
const origin = 'http://127.0.0.1:' + address.port + '/'

// Exercise the installed updater against the actual unpublished packages.
// Only this process intercepts registry requests. No alternate registry
// setting or test-only download path exists in the shipped updater.
async function checkStage(runtime:string, profile:string, run:(cmd:string,...args:string[])=>Promise<string>) {
  const {stage} = await import(pathToFileURL(join(runtime,'scripts/network-install.js')).href)
  const fetch = globalThis.fetch
  const requested = new Set<string>()
  try {
    globalThis.fetch = async (input,options) => {
      assert.equal(options?.redirect,'error')
      for (const pkg of packages.slice(0,2)) {
        const base = 'https://registry.npmjs.org/' + pkg.id
        const tarball = base + '/-/' + pkg.id.split('/')[1] + '-' + version + '.tgz'
        if (input === base + '/' + version)
          return Response.json({...pkg.manifest,dist:{tarball,integrity:pkg.integrity}})
        if (input === tarball) {
          requested.add(pkg.id)
          return new Response(new Uint8Array(pkg.tarball))
        }
      }
      throw new Error('Unexpected updater request')
    }
    await stage(profile,version)
  } finally { globalThis.fetch = fetch }
  assert.deepEqual(requested,new Set([name,native]))
  const dir = join(profile,'network/releases',version)
  const binary = join(dir,'design')
  assert.equal(await run(binary,'--version'), 'design ' + version)
  assert.equal(await run(binary,'runtime'), join(dir,'runtime'))
  assert.match(await run(binary,'server','--help'), /design server/)
  assert.ok(!existsSync(join(profile,'network/active')))
}

async function check(mode:'global'|'npx'|'missing') {
  const home = realpathSync(mkdtempSync(join(tmpdir(),'design-npm-')))
  const prefix = join(home,'install')
  const cwd = join(home,'unrelated path')
  const env = {
    HOME:home, DESIGN_HOME:join(home,'profile'), MISE_SKIP_RESHIM:'1',
    PATH:[dirname(process.execPath),'/usr/bin','/bin'].join(':'),
    npm_config_prefix:prefix, npm_config_cache:join(home,'cache'), npm_config_registry:origin,
    npm_config_ignore_scripts:'true', npm_config_audit:'false', npm_config_fund:'false',
    npm_config_update_notifier:'false', npm_config_fetch_retries:'0',
    npm_config_userconfig:join(home,'user.npmrc'), npm_config_globalconfig:join(home,'global.npmrc'),
  }
  const browser = process.env.DESIGN_PACKAGE_BROWSER === '1' && mode === 'global'
  if (browser) {
    const base = process.platform === 'darwin' ? join(homedir(),'Library/Caches') :
      process.env.XDG_CACHE_HOME || join(homedir(),'.cache')
    Object.assign(env,{PLAYWRIGHT_BROWSERS_PATH:process.env.PLAYWRIGHT_BROWSERS_PATH || join(base,'ms-playwright')})
  }
  const run = async (command:string,...args:string[]) =>
    (await execute(command,args,{cwd,env,timeout:120_000})).stdout.trim()
  const command = mode === 'missing' ? join(cwd,'node_modules/.bin/design') : join(prefix,'bin/design')
  const design = (...args:string[]) => mode === 'npx'
    ? run('npx','--yes',spec,...args) : run(command,...args)
  const call = async (op:string,input:object) => JSON.parse(await design('call',op,JSON.stringify(input)))
  try {
    mkdirSync(cwd)
    if (mode === 'global') await run('npm','install','--global',spec)
    if (mode === 'missing') {
      await run('npm','install','--omit=optional',spec)
      await assert.rejects(design('studio'), (error:Error & {stderr:string}) =>
        error.stderr.includes(native) && /optional/i.test(error.stderr))
      return
    }
    await design('init','--project','--agents','t3','--feedback','t3','--yes')
    assert.ok(existsSync(join(cwd,'.agents/skills/agentic-design/SKILL.md')))
    assert.match(await design('connect','t3','--help'), /design connect t3/)
    const mcp = JSON.parse(await design('connect','mcp','--json')).mcpServers['agentic-design']
    if (mode==='npx') assert.deepEqual(mcp,{command:'npx',args:['--yes',spec,'mcp']})
    else assert.equal(mcp.args.at(-1),'mcp')
    if (browser) {
      const report = JSON.parse(await design('doctor','--json'))
      assert.equal(report.ok,true)
      assert.ok(report.checks.some((c:{name:string,status:string})=>c.name==='MCP' && c.status==='ok'))
    }
    assert.match(await design('update','--dry-run'),/up to date/)
    await design('uninstall','--yes')
    assert.ok(!existsSync(join(cwd,'AGENTS.md')))
    assert.ok(!existsSync(join(env.DESIGN_HOME,'service.json')))
    const studio = new URL(await design())
    assert.equal(studio.hostname,'127.0.0.1')
    assert.ok(studio.searchParams.has('studio') && studio.hash.startsWith('#pair='))
    assert.equal(await design('--version'), `design ${version}`)
    const runtime = realpathSync(await design('runtime'))
    assert.ok(runtime.startsWith(home + '/'), 'Expected an isolated installation')
    const page = await fetch(studio.origin)
    assert.equal(page.status,200)
    assert.equal(await page.text(),readFileSync(join(runtime,'web/dist/index.html'),'utf8'))
    const task = await call('project.create',{trusted:true,starter:'static',baseline:false})
    assert.equal(JSON.parse(await design('discover',task.checkout)).packages[0].framework,'static')
    if (mode === 'global') {
      const installed = createRequire(join(runtime,'design.mjs'))
      assert.equal(installed(native + '/package.json').version,version)
      for (const id of others) assert.throws(() => installed.resolve(id + '/package.json'),/Cannot find module/)
      assert.ok(existsSync(join(runtime,'node_modules/playwright/cli.js')))
      assert.ok(existsSync(join(runtime,'adapters/hosts/pi.js')))
      assert.match(readFileSync(join(runtime,'adapters/hosts/pi-rpc.js'),'utf8'),/["']\.\/pi\.js["']/)
      await checkStage(runtime,env.DESIGN_HOME,run)
      const client = new Client({name:'npm-install-test',version:'1'})
      try {
        await client.connect(new StdioClientTransport({command,args:['mcp'],cwd,env}))
        const result = await client.callTool({name:'design_task_get',arguments:{taskId:task.id}})
        assert.partialDeepStrictEqual(result.structuredContent,{id:task.id})
      } finally { await client.close() }
    }
    if (browser) {
      const taskId = task.id
      const event = await call('feedback.submit',{taskId,requestId:'smoke',text:'Change the heading',count:1})
      const slot = await call('round.reserve',{taskId,eventId:event.id})
      const index = join(slot.dir,'index.html')
      writeFileSync(index,readFileSync(index,'utf8').replace('Save a reference','Save this page'))
      const build = await call('preview.build',{taskId,revisionId:slot.id})
      assert.ok(existsSync(build.imagePath) && existsSync(build.screenImagePath))
      await call('review.record',{taskId,revisionId:slot.id,observationId:build.observationId,
        screenObservationId:build.screenObservationId,screenPassed:true,note:'npm installation preview and screen check'})
      const png = await call('artifact.export',{taskId,revisionIds:[slot.id],format:'png'})
      assert.ok(existsSync(png.path))
    }
  } finally {
    try {
      const endpoint = join(env.DESIGN_HOME,'service.json')
      if (existsSync(endpoint)) await design('stop')
      assert.ok(!existsSync(endpoint))
    } finally { rmSync(home,{recursive:true,force:true}) }
  }
}

try {
  for (const mode of ['global','npx','missing'] as const) {
    await check(mode)
    console.log('npm ' + mode + ' smoke passed on ' + platform)
  }
} finally {
  registry.close()
}
