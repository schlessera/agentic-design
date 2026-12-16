import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { TestContext } from 'node:test'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

const binary = resolve('target/debug/design')
const run = promisify(execFile)

// On Node 24.23+ child processes can inherit the original environment if
// process.env is replaced. Override individual variables and restore each one.
export function useTestEnvironment(t: TestContext, overrides: Record<string,string>) {
  for (const [key,value] of Object.entries(overrides)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
}

export function pilot() {
  const checkout = mkdtempSync(join(tmpdir(), 'design-repo-'))
  const state = mkdtempSync(join(tmpdir(), 'design-test-'))
  const adapter = join(state, 'test.mjs')
  writeFileSync(adapter, `
    import {mkdirSync,writeFileSync,readFileSync} from "node:fs"
    const [source,site] = process.argv.slice(2)
    const heading=readFileSync(source + '/picker.txt','utf8')
    mkdirSync(site)
    writeFileSync(site+'/iframe.html','<div id="storybook-root"><button>'+heading+'</button></div>')
    if (heading==="wait") await new Promise(resolve=>setTimeout(resolve,30000))
    console.log(JSON.stringify({path:'/iframe.html?id=pilot'}))
  `)
  const env = {...process.env, DESIGN_BIN: binary, DESIGN_HOME: join(state,'home'), DESIGN_STORYBOOK_ADAPTER: adapter}
  const git = (...args:string[]) => execFileSync('git',args,{cwd:checkout})
  git('init','--quiet')
  writeFileSync(join(checkout,'picker.txt'),'current')
  git('add','picker.txt')
  git('-c','user.name=pilot','-c','user.email=pilot@example.invalid','commit','--no-gpg-sign','-qm','base')
  const call = async (op:string, input:object = {}) => {
    const { stdout } = await run(binary,['call',op,JSON.stringify(input)],{env,cwd:['task.list','project.create'].includes(op) ? checkout : undefined})
    return JSON.parse(stdout)
  }
  async function ready(taskId:string) {
    for (let i=0;i<200;i++) {
      const current = (await call('task.get',{taskId})).revisions[0]
      if (current.status==='ready') return current
      if (current.status==='failed') assert.fail(current.error)
      await delay(50)
    }
    assert.fail('Baseline did not finish')
  }
  function stop() { execFileSync(binary, ['stop'], {env}) }
  return {checkout, state, env, call, ready, stop, cleanup(){
    stop()
    for (const dir of [state,checkout]) rmSync(dir,{recursive:true,force:true})
  }}
}
