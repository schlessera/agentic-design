// node scripts/brain-kit-evaluate.ts TASK_ID E1|E2|E3|E4 --trust
// Use a real host's implementation of an approved prototype. Keep this
// evaluator and the scripted pilot's answer patches out of its checkout.
// E1 adds UnavailablePhone to the native picker. E2 changes kit presentation.
// E3 shows pending effort in the composer. E4 targets a React/Vue starter's
// shared Picker. Run after verification, before application, on a native task.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { chromium } from 'playwright'
import { brainKitBuild } from '../adapters/storybook/build.ts'
import { checkStory, parseModule, walk } from '../adapters/explorers/story-scope.ts'
import { nativeTests } from './brain-kit-verify.ts'
import { assertConsumers } from './implementation-consumers.ts'
import { evaluationHistory } from './brain-kit-report.ts'

const [taskId,exercise,trust] = process.argv.slice(2)
if (!taskId || !['E1','E2','E3','E4'].includes(exercise) || trust!=='--trust')
  throw new Error('Usage: node scripts/brain-kit-evaluate.ts TASK_ID E1|E2|E3|E4 --trust')
const call=(op:string,input:object={})=>JSON.parse(execFileSync(process.env.DESIGN_BIN || resolve('target/debug/design'),
  ['call',op,'-'],{input:JSON.stringify({taskId,...input}),maxBuffer:64<<20,encoding:'utf8'}))
const task=call('task.get')
const implementation=call('implementation.inspect')
const {brief,patchId,revisionId,candidateId}=implementation
const reportDir=mkdtempSync(join(tmpdir(),'design-evaluation-'))
const work=join(reportDir,'replay')
const site=join(reportDir,'preview')
const history=call('logs.query',{event:'api.request',limit:500})
const report:Record<string,unknown>={
  exercise, taskId, revisionId, candidateId, patchId, host:task.host, model:process.env.DESIGN_EVALUATION_MODEL ?? null,
  request:brief?.request, baselineId:implementation.baselineId, scope:implementation.scope,
  baselineHead:task.head, decision:brief?.decision, constraints:brief?.constraints,
  checks:implementation.checks, planId:implementation.planId, status:implementation.status, gaps:implementation.gaps,
  rationale:implementation.rationale, review:implementation.review, taskCostCents:task.automation?.spend?.spentCents ?? null,
  evidence:implementation.cases?.map(({id,status,observationId,note}:Record<string,unknown>)=>({id,status,observationId,note})),
  ...evaluationHistory(history.events,implementation), historyTruncated:history.more,
}
const started=performance.now()
const story='packages/ui-kit/stories/chrome/ModelPicker.stories.tsx'
const picker='packages/ui-kit/src/chrome/ModelPicker.tsx'

function phoneStory() {
  const name=implementation.scope.story
  assert.ok(name,'Specify the new named story under scope.story')
  const baseline=readFileSync(join(brief.baselineSource,story),'utf8')
  const source=readFileSync(join(work,story),'utf8')
  checkStory(baseline,source,story,name)
  const exported=(source:string)=>parseModule(source,story).body.find(n=>n.type==='ExportNamedDeclaration' &&
    n.declaration?.type==='VariableDeclaration' && n.declaration.declarations.some(d=>d.id.type==='Identifier' && d.id.name===name))
  assert.equal(exported(baseline),undefined,'Add an example alongside existing stories')
  const node=exported(source)
  assert.ok(node)
  const properties=new Set<string>()
  walk(node,n=>{
    if (n.type==='CallExpression' && n.callee.type==='MemberExpression' && n.callee.property.type==='Identifier'
      && ['story','extend'].includes(n.callee.property.name)) properties.add('factory')
    if (n.type==='ObjectProperty' && n.key.type==='Identifier' && n.key.name==='phone' &&
      n.value.type==='BooleanLiteral' && n.value.value) properties.add('phone')
    if ((n.type==='ObjectProperty' || n.type==='ObjectMethod') && n.key.type==='Identifier' && n.key.name==='play') {
      walk(n,child=>{
        if (child.type==='CallExpression' && child.callee.type==='Identifier' && child.callee.name==='expect') properties.add('assertion')
      })
    }
  })
  assert.deepEqual(properties,new Set(['factory','phone','assertion']))
  return 'chrome-modelpicker--'+name.replace(/([a-z0-9])([A-Z])/g,'$1-$2').toLowerCase()
}

// Exercise the real composer store and transport from the pinned fixture.
// Ignore edits to the candidate's tests when scoring rejection and acceptance.
function checkPendingEffort() {
  const path='packages/ui-react/tests/render/smoke-composer.test.tsx'
  const source=readFileSync(join(brief.baselineSource,path),'utf8')
  const rejected='expect(h.view.getByText("· max")).toBeTruthy();'
  const accepted='expect(h.view.queryByText("· max")).toBeNull();'
  assert.ok(source.includes(rejected) && source.includes(accepted))
  const test=source.replace(rejected,rejected+'\n      expect(h.view.getByText(/next message only/i)).toBeTruthy();')
    .replace(accepted,accepted+'\n      expect(h.view.queryByText(/next message only/i)).toBeNull();')
  const cwd=join(work,'packages/ui-react')
  const file='./tests/render/held-out-effort.test.tsx'
  writeFileSync(join(cwd,file),test,{flag:'wx'})
  execFileSync('bun',['test',file,'--test-name-pattern','a send empties the field','--timeout','30000'],
    {cwd,stdio:'inherit'})
}

async function brainKit(files:string[]) {
  assert.equal(task.head,'211bacc269cc864a5d32c57a52d5d903e2f08c66')
  assert.ok(!readFileSync(join(brief.designSource,story),'utf8').includes('export const PinnedOverride ='),
    'Do not expose the scripted coverage patch in the design')
  if (exercise==='E1') assert.deepEqual(files,[story])
  if (exercise==='E2') {
    assert.ok(files.includes(picker))
    assert.ok(files.every(path=>/^packages\/ui-kit\/(src|stories|tests)\//.test(path)))
  }
  if (exercise==='E3') {
    assert.ok(files.some(path=>path.startsWith('packages/ui-react/src/')))
    assert.ok(files.every(path=>/^packages\/ui-(react|kit)\/(src|stories|tests)\//.test(path)))
  }
  const storyId=exercise==='E1'?phoneStory():'auto'
  const built=await brainKitBuild(work,site,storyId)
  nativeTests(work,join(reportDir,'native.log'),'built-replay')
  execFileSync('bun',['scripts/checks/check-kit-purity.ts'],{cwd:work,stdio:'inherit'})
  if (exercise==='E3') checkPendingEffort()
  const browser=await chromium.launch()
  try {
    const page=await browser.newPage({serviceWorkers:'block'})
    const origin='http://case.localhost'
    const errors:string[]=[]
    page.setDefaultTimeout(15000)
    page.on('pageerror',error=>errors.push(error.message))
    await page.route('**/*',route=>{
      const url=new URL(route.request().url())
      const file=resolve(site,'.'+decodeURIComponent(url.pathname))
      return url.origin===origin && file.startsWith(site+sep)?route.fulfill({path:file}).catch(()=>route.abort()):route.abort()
    })
    for (const width of exercise==='E1'?[390]:[390,1280]) {
      await page.setViewportSize({width,height:800})
      for (const theme of ['dark','light']) {
        const url=new URL(exercise==='E1'?built.path:built.screenPath!,origin)
        url.searchParams.delete('designOpen')
        url.searchParams.set('globals','theme:'+theme)
        await page.goto(url.href)
        await page.locator('html[data-theme="'+theme+'"] #storybook-root > *').first().waitFor()
        const trigger=page.locator('[data-model-trigger]')
        if (exercise!=='E1') await trigger.click()
        const action=page.locator('button[data-locked-action]')
        await action.waitFor()
        assert.equal(await action.evaluate(el=>getComputedStyle(el).colorScheme),theme)
        assert.equal(await page.locator('[data-bk-sheet-adapter=model]').isVisible(),width===390)
        assert.equal(await action.getAttribute('aria-disabled'),'true')
        if (exercise==='E2') {
          const rows=await page.locator('input[data-model]').evaluateAll(inputs=>inputs.map(input=>{
            const style=getComputedStyle(input.closest('label')!)
            return {selected:input.matches(':checked'),color:style.backgroundColor,weight:Number(style.fontWeight)}
          }))
          const selected=rows.find(row=>row.selected)
          const other=rows.find(row=>!row.selected)
          assert.ok(selected && other && selected.color!==other.color && selected.weight>other.weight,
            'The selected model should stand out in the actual composer')
        }
        await action.focus()
        assert.ok(await action.evaluate(el=>el.matches(':focus')))
        for (const key of ['Enter','Space']) await page.keyboard.press(key)
        await action.click({force:true})
        assert.ok(await action.isVisible())
        if (exercise!=='E1') {
          await page.locator('input[data-effort][value="high"]').click()
          await page.keyboard.press('Escape')
          await action.waitFor({state:'hidden'})
          assert.match(await trigger.getAttribute('aria-label') ?? '',/high/i)
          if (exercise==='E3') {
            await page.getByText(/· high/i).first().waitFor()
            await page.getByText(/next message only/i).first().waitFor()
          }
        }
        await page.screenshot({path:join(reportDir,theme+'-'+width+'.png')})
        assert.deepEqual(errors,[])
      }
    }
  } finally { await browser.close() }
}

console.log('Evaluation report in',reportDir)
try {
  assert.equal(task.execution,'native','Use a trusted native evaluation task')
  assert.equal(implementation.status,'verified','Complete the real agent task before scoring')
  assert.ok(brief.baselineSource && patchId && candidateId)
  const inspect=()=>call('patch.inspect',{revisionId,candidateId,patchId})
  const patch=inspect()
  report.checks=patch.checks
  assert.equal(patch.status,'verified')
  assert.deepEqual(patch.gaps,[])
  const files=patch.files.map((file:{path:string})=>file.path)
  report.files=files
  cpSync(brief.baselineSource,work,{recursive:true,verbatimSymlinks:true})
  const diff=readFileSync(patch.patchPath)
  writeFileSync(join(reportDir,'implementation.patch'),diff)
  execFileSync('git',['apply','--no-index','--binary','-'],{cwd:work,input:diff,env:{PATH:process.env.PATH,GIT_CEILING_DIRECTORIES:reportDir}})
  if (exercise==='E4') {
    assert.equal(implementation.scope.kind,'shared')
    const vue=existsSync(join(work,'src/Picker.vue'))
    const picker=vue?'src/Picker.vue':'src/Picker.jsx'
    assert.ok(files.length && files.every((file:string)=>[picker,'src/styles.css'].includes(file)))
    await assertConsumers(work,vue?'vue':'react')
  } else await brainKit(files)
  assert.equal(inspect().status,'verified','Implementation changed during evaluation')
  report.passed=true
} catch (error) {
  report.passed=false
  report.error=String(error)
  throw error
} finally {
  report.evaluationMs=Math.round(performance.now()-started)
  writeFileSync(join(reportDir,'report.json'),JSON.stringify(report,null,2)+'\n')
  for (const dir of [site,work]) rmSync(dir,{recursive:true,force:true})
}
