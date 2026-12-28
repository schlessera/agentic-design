import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { analyze } from '../adapters/explorers/impact.ts'
import { discover } from '../adapters/explorers/discover.ts'
import { checkStory } from '../adapters/explorers/story-scope.ts'

test('Named CSF grants keep siblings, decorators, import bindings and shared setup intact', () => {
  const name = 'UnavailablePhone'
  const story = 'Picker.stories.tsx'
  const baseline = [
    "import { expect } from 'storybook/test'",
    'const meta = preview.meta({ decorators:[withTheme] })',
    'export const Pinned = meta.story({ args: { locked: true } })',
  ].join('\n')
  const after = baseline.replace('{ expect }','{ expect, waitFor }') + '\n' +
    'export const UnavailablePhone = Pinned.extend({ args: {phone:true}, play: async ({canvas}) => waitFor(() => expect(canvas.getByRole("button")).toHaveFocus()) })'
  checkStory(baseline, after, story, name)
  const documented = after.replace('export const UnavailablePhone',
    '/** A locked picker in the phone sheet. */\nexport const UnavailablePhone')
  checkStory(baseline, documented, story, name)
  for (const comment of ['// unrelated','/* unrelated */','/** Detached */\n','/** Unrelated */\n/** Attached */']) {
    assert.throws(()=>checkStory(baseline,documented.replace('/** A locked picker in the phone sheet. */',comment),story,name),/sibling/)
  }
  const prior = '/** This describes the pinned story. */\n'
  assert.throws(()=>checkStory(prior+baseline,prior.replace('pinned','changed')+documented,story,name),/sibling/)
  const revised = after.replace('phone:true','phone:false')
  checkStory(after, revised, story, name)
  for (const change of [
    after.replace('withTheme','other'),
    after.replace('locked: true','locked: false'),
    after.replace('expect, waitFor','foo as expect, waitFor'),
    after.replace('expect, waitFor','expect, waitFor, other'),
    after + '\nexport const Second = {}',
    after + '\nPinned.args = { locked: false }',
    "import './side-effects'\n" + after,
    after.replace(name,'Other'),
  ]) assert.throws(() => checkStory(baseline,change,story,name))
  const shared = after + '\nexport const Another = UnavailablePhone.extend({})'
  assert.throws(()=>checkStory(shared,shared.replace('phone:true','phone:false'),story,name),/consumers/)
})

test('A named CSF example cannot change sibling arguments through its initializer or play function',()=>{
  const baseline = 'export const Default = { args: { disabled: false } }'
  const check = (body:string) => checkStory(baseline,baseline+'\nexport const Phone = '+body,'Button.stories.ts','Phone')
  check('{ args: { ...Default.args, disabled: true } }')
  for (const body of [
    '{ args: Object.assign(Default.args, { disabled: true }) }',
    '{ play: async () => { Default.args.disabled = true } }',
  ]) assert.throws(()=>check(body),/shared.*Default/i)
})

test('A local play counter can share the name of a sibling argument',()=>{
  const baseline = 'export const Default = { args: { count: 2 } }'
  const play = "async ({canvas}) => { let count = 0; for (const item of canvas.getAllByRole('button')) if (item.disabled) count++; expect(count).toBe(1) }"
  checkStory(baseline,baseline+'\nexport const Phone = {play: '+play+'}','Button.stories.ts','Phone')
})

for (const vue of [true,false]) {
  const path = vue ? 'Picker.story.vue' : 'Picker.story.jsx'
  const wrap = (content:string) => vue ?
    '<template><Story title="Picker">'+content+'</Story></template>' :
    'export default function Example() {return <Story title="Picker">'+content+'</Story>}'
  test('Named Histoire grant permits one variant in ' + path,()=>{
    const source = '<Variant id="base"><Picker/></Variant>'
    const next = source+'<Variant id="phone"><Picker phone/></Variant>'
    checkStory(wrap(source),wrap(next),path,'phone')
    checkStory(wrap(next),wrap(next.replace(' phone',' disabled')),path,'phone')
    assert.throws(()=>checkStory(wrap(source),wrap(next.replace('base','sibling')),path,'phone'),/sibling/)
    assert.throws(()=>checkStory(wrap(source),wrap(next).replace('title="Picker"','title="Other"'),path,'phone'),/shared/)
    assert.throws(()=>checkStory(wrap(source),wrap(next+next),path,'phone'),/Ambiguous/)
    const setup = vue ? '<script setup>const shared = reactive({ disabled:false })</script>' : 'const shared = { disabled:false };'
    const write = vue ? '@click="shared.disabled = true"' : 'onClick={() => shared.disabled = true}'
    assert.throws(()=>checkStory(setup+wrap(source),setup+wrap(next.replace(' phone/>',' '+write+'/>')),path,'phone'),/shared binding/)
  })
}

async function workspace(t:TestContext) {
  const root = await mkdtemp(join(tmpdir(),'design-ownership-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const base = join(root,'baseline')
  const result = join(root,'candidate')
  const put = async (path:string, value:string|object, dir=base) => {
    await mkdir(dirname(join(dir,path)),{recursive:true})
    await writeFile(join(dir,path),typeof value==='string'?value:JSON.stringify(value))
  }
  await put('AGENTS.md','Use the public package exports.')
  await put('package.json',{name:'example',workspaces:['apps/*','packages/*'],scripts:{'check:pr':'exit 1'}})
  await put('package-lock.json',{packages:{'node_modules/react':{version:'19.2.0'}}})
  await put('packages/tokens/package.json',{name:'@acme/tokens',exports:{'.':'./index.js'}})
  await put('packages/tokens/index.js','export const spacing = 12')
  await put('packages/kit/package.json',{name:'@acme/kit',exports:{'.':'./src/Button.tsx'},
    dependencies:{'@acme/tokens':'*',react:'^19'},devDependencies:{storybook:'10'},
    scripts:{'test:watch':'exit 1',build:'exit 1',typecheck:'exit 1',test:'exit 1'}})
  await put('packages/kit/AGENTS.md','Use tokens.')
  const button = 'packages/kit/src/Button.tsx'
  await put(button,"import {spacing} from '@acme/tokens'; export const Button = () => <button>{spacing}</button>")
  await put('packages/kit/src/Button.test.tsx',"import {Button} from './Button'")
  for (const app of ['checkout','settings']) {
    await put('apps/'+app+'/package.json',{name:'@acme/'+app,dependencies:{'@acme/kit':'*'},scripts:{build:'exit 1'}})
    await put('apps/'+app+'/index.html','<main/>')
    await put('apps/'+app+'/src/App.tsx',"import {Button} from '@acme/kit'; export const App = () => <Button/>")
  }
  await cp(base,result,{recursive:true})
  const scope={kind:'component',paths:[button]}
  return {base,result,button,scope,put,edit:(code:string)=>put(button,code,result)}
}

test('Baseline exports and dependency direction still bind the implementation in a wider build',async t=>{
  const {base,result,button,scope,edit}=await workspace(t)
  for (const [module,reason] of [
    ['@acme/checkout',/application/],
    ['@acme/tokens/src/index',/Private package/],
    ['../../tokens/index.js',/public package export/],
    ['storybook/test',/Explorer tooling/],
    ['./Button.test',/story or test/],
  ] as const) {
    await edit('export { component } from "'+module+'"')
    await assert.rejects(analyze(base,result,{scope,changes:[button]}),reason)
  }
  await edit('export const load = (name:string) => import(name)')
  const uncertain=await analyze(base,result,{scope,changes:[button]})
  assert.equal(uncertain.reviewRequired,true)
  assert.match(uncertain.uncertainties!.join(),/Dynamic dependency/)
})

test('Promoting an existing type dependency to a runtime application import checks the new edge',async t=>{
  const {base,result,button,scope,edit}=await workspace(t)
  await edit("import {Theme} from '@acme/checkout'; export const Button = () => <Theme/>")
  for (const binding of ['type {Theme}','{type Theme}']) {
    await writeFile(join(base,button),"import "+binding+" from '@acme/checkout'")
    await assert.rejects(analyze(base,result,{scope,changes:[button],validateOnly:true}),/application/)
  }
})

test('Package export exclusions take precedence over broader wildcard grants',async t=>{
  const {base,result,button,scope,edit}=await workspace(t)
  await writeFile(join(base,'packages/tokens/package.json'),JSON.stringify({
    name:'@acme/tokens',exports:{'./*':'./src/*.js','./internal/*':null,'./internal/public':'./src/public.js','./private':null},
  }))
  const check=async (key:string)=>{
    await edit("import '@acme/tokens/"+key+"'")
    await analyze(base,result,{scope,changes:[button],validateOnly:true})
  }
  await check('palette')
  await check('internal/public')
  await assert.rejects(check('internal/secret'),/Private package/)
  await assert.rejects(check('private'),/Private package/)
})

test('Changing the public barrel re-export requires review even when the new target is local',async t=>{
  const {base,result,button,scope,edit}=await workspace(t)
  for (const root of [base,result]) {
    await writeFile(join(root,'packages/kit/src/Old.ts'),'export const Old = {}')
    await writeFile(join(root,'packages/kit/src/New.ts'),'export const New = {}')
  }
  await writeFile(join(base,button),"export * from './Old'")
  await edit("export * from './New'")
  const info=await analyze(base,result,{scope,changes:[button]})
  assert.equal(info.reviewRequired,true)
  assert.match(info.uncertainties!.join(),/changed public interface/)
})

test('The affected package graph includes both consumers, relevant checks and local instructions without running project scripts',async t=>{
  const {base,result,button,scope,edit}=await workspace(t)
  await edit('export const Button = () => <button>Choose</button>')
  const info=await analyze(base,result,{scope,changes:[button]})
  assert.deepEqual(info.affectedPackages,['apps/checkout','apps/settings','packages/kit'])
  assert.deepEqual(info.consumers,['apps/checkout/src/App.tsx','apps/settings/src/App.tsx','packages/kit/src/Button.test.tsx'])
  assert.ok(info.instructions!.includes('AGENTS.md'))
  assert.ok(info.instructions!.includes('packages/kit/AGENTS.md'))
  const pkg=info.packages!.find(p=>p.path==='packages/kit')!
  assert.equal(pkg.versions.react,'^19')
  assert.equal(pkg.lockedVersions.react,'19.2.0')
  assert.deepEqual(pkg.exports,['.'])
  assert.deepEqual(pkg.tests,['src/Button.test.tsx'])
  assert.deepEqual(info.suggestedChecks!.filter(c=>c.cwd===pkg.path).map(c=>c.script),['build','test','typecheck'])
  assert.ok(info.suggestedChecks!.some(c=>c.script==='check:pr'))
  assert.doesNotMatch(JSON.stringify(info),/exit 1/)
  assert.equal(info.reviewRequired,false)
  await edit('export const Button = ({value}:{value:string}) => <button>{value}</button>')
  const contract=await analyze(base,result,{scope,changes:[button]})
  assert.equal(contract.reviewRequired,true)
  assert.match(contract.uncertainties!.join(),/changed public interface/)
})

test('Importers through tsconfig paths and package imports count as affected',async t=>{
  const {base,result,button,scope,put,edit}=await workspace(t)
  await put('tsconfig.base.json',`{
    // Shared by every package. "@/*" is not an alias here.
    "compilerOptions": {"paths": {"@kit/*": ["packages/kit/src/*"], "*": ["types/*"]},}, /* end */
  }`)
  await put('apps/checkout/tsconfig.json',{extends:'../../tsconfig.base'})
  await put('apps/checkout/src/Direct.tsx',"import {Button} from '@kit/Button'")
  await put('packages/config/package.json',{name:'@acme/config'})
  await put('packages/config/tsconfig.json',{compilerOptions:{paths:{'~/*':['${configDir}/src/*']}}})
  await put('packages/kit/tsconfig.json',{files:[],references:[{path:'./tsconfig.app.json'}]})
  await put('packages/kit/tsconfig.app.json',{extends:'@acme/config',compilerOptions:{
    baseUrl:'.',paths:{'@/*':['./src/*'],'@/lib/*':['./other/*']}}})
  await put('packages/kit/package.json',{name:'@acme/kit',exports:{'.':'./src/Button.tsx'},dependencies:{'@acme/tokens':'*',react:'^19'},
    imports:{'#ui/*':{types:'./dist/*.d.ts',default:'./src/*.tsx'},'#date':'react'}})
  await put('packages/kit/src/Alias.tsx',"import {Button} from '@/Button'; import 'react'; import '#date'")
  await put('packages/kit/src/Hash.tsx',"import {Button} from '#ui/Button'")
  await put('packages/kit/src/Base.tsx',"export * from 'src/Button.js'")
  await put('packages/kit/src/Barrel.vue',"<script setup>import {Button} from '@/Base'</script>")
  await put('packages/kit/src/Other.tsx',"import {Button} from '@/lib/Button'; import 'virtual:pwa'")
  await cp(base,result,{recursive:true})
  await edit('export const Button = () => <button>Choose</button>')
  const info=await analyze(base,result,{scope,changes:[button]})
  assert.deepEqual(info.consumers,['apps/checkout/src/App.tsx','apps/checkout/src/Direct.tsx','apps/settings/src/App.tsx',
    ...['Alias.tsx','Barrel.vue','Base.tsx','Button.test.tsx','Hash.tsx'].map(file=>'packages/kit/src/'+file)])
  assert.deepEqual(info.uncertainties,[],'A longer alias points elsewhere')
  assert.equal(info.reviewRequired,false)
  for (const [module,reason] of [
    ['@/Button.test',/story or test/],
    ['../../../apps/checkout/src/App',/application/],
  ] as const) {
    await edit('export { component } from "'+module+'"')
    await assert.rejects(analyze(base,result,{scope,changes:[button]}),reason)
  }
})

test('An alias that only a bundler knows requires review when it could name an affected file',async t=>{
  const {base,result,button,scope,put,edit}=await workspace(t)
  await put('packages/kit/src/Panel.jsx',"import {Button} from '@/Button'")
  await put('packages/kit/src/Card.jsx',"import {Button} from '@/Button'; import '@/Footer'; import 'virtual:icons'")
  await put('packages/kit/tsconfig.json','{ not json')
  await cp(base,result,{recursive:true})
  await edit('export const Button = () => <button>Choose</button>')
  const info=await analyze(base,result,{scope,changes:[button]})
  assert.equal(info.reviewRequired,true)
  assert.deepEqual(info.uncertainties,
    ['Unresolved import @/Button in packages/kit/src/Card.jsx and 1 more may refer to '+button])
})

test('Story-only guidance stays with the example and picks the native CI command',async t=>{
  const {base}=await workspace(t)
  await mkdir(join(base,'.github'))
  await writeFile(join(base,'.github/CODEOWNERS'),'packages/kit @design')
  const folder='packages/kit'
  const story=folder+'/Button.stories.tsx'
  await writeFile(join(base,story),'export const Default = {}')
  await writeFile(join(base,folder,'package.json'),JSON.stringify({
    name:'@acme/kit',devDependencies:{storybook:'^10'},
    scripts:{'test-storybook:ci':'vitest run','test-storybook':'vitest','test':'exit 1','build-storybook':'storybook build'},
  }))
  const info=await analyze(base,undefined,{scope:{kind:'story',paths:[story]}})
  assert.deepEqual(info.affectedPackages,[folder])
  assert.deepEqual(info.consumers,[])
  assert.deepEqual(info.suggestedChecks!.map(c=>c.script),['build-storybook','test-storybook:ci'])
  assert.ok(info.instructions!.includes('.github/CODEOWNERS'))
  assert.ok(info.instructions!.includes('AGENTS.md'))
  assert.ok(info.instructions!.includes('packages/kit/AGENTS.md'))
})

test('A nested explorer without a manifest keeps the workspace owner and its story checks',async t=>{
  const {base}=await workspace(t)
  const folder='packages/kit'
  const story=folder+'/demo/Button.stories.tsx'
  await mkdir(join(base,folder,'demo/.storybook'),{recursive:true})
  await writeFile(join(base,story),'export const Default = {}')
  await writeFile(join(base,folder,'package.json'),JSON.stringify({
    name:'@acme/kit',scripts:{'test-storybook:ci':'vitest run'},
  }))
  const info=await analyze(base,undefined,{scope:{kind:'story',paths:[story]}})
  assert.deepEqual(info.affectedPackages,[folder])
  assert.deepEqual(info.packages![0].explorers,['storybook'])
  assert.deepEqual(info.suggestedChecks!.map(c=>c.script),['test-storybook:ci'])
  assert.ok((await discover(base)).packages.some(pkg=>pkg.path===folder+'/demo'))
})

test('Static discovery distinguishes declarations from unambiguous per-workspace lock resolutions',async t=>{
  const {base}=await workspace(t)
  const kit=join(base,'packages/kit')
  const inspect=async ()=>(await discover(base)).packages.find(p=>p.path==='packages/kit')!
  const initial=await inspect()
  assert.equal(initial.versions.react,'^19')
  assert.equal(initial.lockfile,'package-lock.json')
  assert.equal(initial.lockedVersions.react,'19.2.0')
  for (const [file,source] of [
    ['bun.lock','{"packages":{"react":["react@19.3.0","",{},], "storybook":["storybook@10.6.0","",{},],},}'],
    ['pnpm-lock.yaml',"packages:\n  react@19.3.0:\n    resolution: {}\n  'storybook@10.6.0':\n    resolution: {}"],
    ['yarn.lock','"react@npm:^19":\n  version: 19.3.0\n\nstorybook@10:\n  version "10.6.0"\n'],
  ]) {
    await writeFile(join(kit,file),source)
    const pkg=await inspect()
    assert.equal(pkg.lockfile,'packages/kit/'+file)
    assert.deepEqual(pkg.lockedVersions,{react:'19.3.0',storybook:'10.6.0'})
    if (file==='pnpm-lock.yaml') {
      await writeFile(join(kit,file),source+'\n  react@19.2.0:\n    resolution: {}')
      assert.equal((await inspect()).lockedVersions.react,undefined)
    }
    await rm(join(kit,file))
  }
})
