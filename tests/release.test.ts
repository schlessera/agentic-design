import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {name,platforms} from '../scripts/package-npm.ts'
import {publishPlan} from '../scripts/publish-npm.ts'

test('release preflight checks all five packages, skips identical retries and publishes the CLI last',async t=>{
  const dir = mkdtempSync(join(tmpdir(),'release-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const {version} = JSON.parse(readFileSync('package.json','utf8'))
  const files = new Map<string,string>()
  mkdirSync(join(dir,'package'))
  for (const id of [...platforms.map(p=>name + '-' + p),name]) {
    const file = join(dir,id.slice(1).replace('/','-') + '-' + version + '.tgz')
    writeFileSync(join(dir,'package/package.json'),JSON.stringify({name:id,version}))
    execFileSync('tar',['-czf',file,'-C',dir,'package'])
    files.set(id,file)
  }
  const all = await publishPlan(dir,async()=>null)
  assert.equal(all.length,5)
  assert.equal(all.at(-1),files.get(name))
  const integrity = 'sha512-' + createHash('sha512').update(readFileSync(all[0])).digest('base64')
  assert.deepEqual(await publishPlan(dir,async id=>files.get(id) === all[0] ? integrity : null), all.slice(1))
  await assert.rejects(publishPlan(dir,async id=>id === name ? 'sha512-other' : null),/different contents/)
  writeFileSync(all[0],readFileSync(all[1]))
  await assert.rejects(publishPlan(dir,async()=>null),/Unexpected package/)
})
