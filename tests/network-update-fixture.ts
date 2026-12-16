import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Fleet, version } from '../scripts/network-update.ts'
import { pilot } from './fixture.ts'

export const future = version.split('.').map((v,i)=>i===2?Number(v)+1:v).join('.')

// Use the same CLI code under a future runtime version to exercise re-exec.
// Archive validation is covered separately against real npm and native files.
export function staged(home:string) {
  const dir = join(home,'network/releases',future)
  const root = join(dir,'runtime')
  mkdirSync(join(root,'scripts'),{mode:0o700,recursive:true})
  const name = '@schlessera/agentic-design'
  const native = name + '-' + process.platform + '-' + process.arch
  writeFileSync(join(root,'package.json'),JSON.stringify({
    name,type:'module',version:future,optionalDependencies:{[native]:future},
  }))
  cpSync('scripts',join(root,'scripts'),{recursive:true})
  cpSync('packaging/container',join(root,'packaging/container'),{recursive:true})
  cpSync('adapters',join(root,'adapters'),{recursive:true})
  writeFileSync(join(root,'scripts/network.js'),"import './network.ts'")
  symlinkSync(resolve('web'),join(root,'web'))
  symlinkSync(resolve('node_modules'),join(root,'node_modules'))
  writeFileSync(join(dir,'design'), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "design ${future}"; exit; fi
case "$1" in
  server|worker)
    printf '%s\\n' "$DESIGN_HOME" >> "$DESIGN_TEST_RESTARTS"
    if [ "$1" = server ]; then
      while [ -e "$DESIGN_TEST_PAUSE" ]; do sleep 0.1; done
    fi
    ;;
esac
export DESIGN_SKIP_UPGRADE=1
exec "${resolve('target/debug/design')}" "$@"
`,{mode:0o700})
}

export const notes = 'Preserve pending feedback through a restart.'

// Stub the release feed in gateway processes only. Ordinary Studio tests see
// their current version, and rollout tests opt into a synthetic newer one.
export function offlineRegistry(state:string, available = version) {
  const registry = join(state,'registry.mjs')
  writeFileSync(registry,`
    const original = globalThis.fetch
    const base = 'https://registry.npmjs.org/@schlessera/agentic-design'
    globalThis.fetch = async (url,...args) => {
      if (url === base + '/latest') return Response.json({
        name:'@schlessera/agentic-design',version:'${available}',
        dist:{tarball:base+'/-/agentic-design-${available}.tgz',integrity:'sha512-'+'a'.repeat(86)+'=='}
      })
      if (url === 'https://api.github.com/repos/schlessera/agentic-design/releases/tags/v${available}')
        return Response.json({tag_name:'v${available}',draft:false,prerelease:false,body:${JSON.stringify(notes)}})
      if (!String(url).startsWith('http://127.0.0.1:')) throw new Error('Unexpected request')
      return original(url,...args)
    }
  `)
  return {NODE_OPTIONS:'--import=' + pathToFileURL(registry).href}
}

export function updatePilot(t:TestContext) {
  const p = pilot()
  const restarts = join(p.state,'restarts')
  const pause = join(p.state,'pause')
  const server = {...p.env,...offlineRegistry(p.state,future),
    DESIGN_TEST_RESTARTS:restarts,DESIGN_TEST_PAUSE:pause}
  const nodes = new Set<typeof server>()
  const node = (name:string) => {
    const env = {...server,DESIGN_HOME:join(p.state,name)}
    nodes.add(env)
    return env
  }
  const binary = p.env.DESIGN_BIN
  const cli = (env:typeof server,args:string[],input?:string) =>
    execFileSync(binary,args,{env,encoding:'utf8',input,timeout:15_000,stdio:'pipe'}).trim()
  const children:Array<ReturnType<typeof spawn>> = []
  let log = ''
  t.after(async () => {
    rmSync(pause,{force:true})
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return
      const stopped = once(child,'close')
      child.kill()
      await stopped
    }))
    try {
      for (const env of nodes) cli(env,['stop'])
    } finally { p.cleanup() }
  })
  async function start(env:typeof server,...args:string[]) {
    const child = spawn(binary,args,{env,stdio:['ignore','pipe','pipe']})
    children.push(child)
    child.stderr.on('data',v=>log+=v)
    const out = createInterface({input:child.stdout})
    const [line] = await Promise.race([once(out,'line',{signal:AbortSignal.timeout(10_000)}),
      once(child,'exit').then(()=>assert.fail(log))])
    return line
  }
  const fleet = new Fleet(server.DESIGN_HOME)
  const wait = async (check:()=>boolean, timeout = 32_000) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      if (check()) return
      if (children.some(child=>child.exitCode!==null)) assert.fail(log)
      await sleep(200)
    }
    assert.fail(JSON.stringify(fleet.versions()) + ' ' + log)
  }
  return {p,server,node,cli,start,wait,fleet,restarts,pause}
}
