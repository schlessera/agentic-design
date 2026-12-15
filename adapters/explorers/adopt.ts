// Optional, explicitly requested setup for an editable revision only.
// Usage: node adapters/explorers/adopt.ts RESERVED_DIR [JSON]
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { temporarySubject } from './build.ts'
import type { Options } from './catalog.ts'
import { discover, selectPackage } from './discover.ts'
import { runSync } from '../../scripts/network-transport.ts'

function verify(source:string, home:string) {
  const match = /^tasks\/([a-f0-9]{32})\/([a-f0-9]{32})\/source$/.exec(relative(home,source))
  if (!match || existsSync(join(source,'.git'))) throw new Error('Use the reserved directory returned by round.reserve')
  const db = new DatabaseSync(join(home,'design.sqlite'),{readOnly:true})
  try {
    const row = db.prepare('SELECT state FROM tasks WHERE id=?').get(match[1])
    if (typeof row?.state !== 'string') throw new Error('Unknown design task')
    const task = JSON.parse(row.state)
    type Draft = {workingCopy?:{id:string}; label:string; status:string; superseded:boolean}
    if (!task.revisions.some((r:Draft) => r.workingCopy?.id === match[2] && r.label !== 'Current' &&
      !r.superseded && ['draft','interrupted','failed'].includes(r.status))) throw new Error('Reserve an editable revision first')
    return {options:task.options as Options,checkout:task.checkout as string,execution:task.execution as string | undefined}
  } finally { db.close() }
}

// A reservation can predate a mandate in the checkout, and a draft can
// introduce its own. Match the project settings accepted by src/policy.rs.
function requiresContainer(root:string) {
  if (!lstatSync(root).isDirectory()) throw new Error('Cannot verify the project execution policy')
  const dir = join(root,'.agentic-design')
  const parent = lstatSync(dir,{throwIfNoEntry:false})
  if (!parent) return false
  if (!parent.isDirectory()) throw new Error('Expected an ordinary .agentic-design directory')
  const path = join(dir,'project.json')
  const file = lstatSync(path,{throwIfNoEntry:false})
  if (!file) return false
  if (!file.isFile() || file.size > 1024*1024) throw new Error('Invalid project settings file')
  const settings = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(path)))
  if (!settings || typeof settings !== 'object' || Array.isArray(settings) ||
      ('execution' in settings && !['container','native'].includes(settings.execution))) {
    throw new Error('Invalid project execution settings')
  }
  return settings.execution === 'container'
}

function requireNativeLockfile(task:ReturnType<typeof verify>, source:string) {
  if ((task.execution !== undefined && task.execution !== 'native') ||
      requiresContainer(task.checkout) || requiresContainer(source)) {
    throw new Error('Container isolation is required. Keep temporary Storybook or prepare the setup and lockfile together in a project container.')
  }
}

export async function adopt(directory:string, overrides:Options={}) {
  const source = await realpath(directory)
  const home = await realpath(process.env.DESIGN_HOME ?? join(homedir(),'.local/share/agentic-design'))
  const task = verify(source,home)
  const options = {...task.options,...overrides}
  const {packages} = await discover(source)
  const {pkg} = selectPackage(packages,options.package,'temporary',options.component)
  const base = join(source,pkg.path)
  const {component,componentName,renderer} = temporarySubject(pkg,options)
  const manifest = join(base,'package.json')
  const config = join(base,'.storybook')
  const story = join(base,'Design.stories.js')
  if (existsSync(config) || existsSync(story)) throw new Error('Existing explorer files must be preserved')
  const before = await readFile(manifest,'utf8')
  const json = JSON.parse(before)
  json.scripts ??= {}
  json.scripts.storybook ??= 'storybook dev -p 6006'
  json.devDependencies ??= {}
  for (const [name,version] of Object.entries({storybook:'11.0.5',[renderer]:'11.0.5',typescript:'5.9.3'})) {
    if (!json.dependencies?.[name]) json.devDependencies[name] ??= version
  }
  const installAt = [base,source].find(root =>
    ['package-lock.json','pnpm-lock.yaml','bun.lock','bun.lockb','yarn.lock'].some(path => existsSync(join(root,path))))
  if (installAt) requireNativeLockfile(task,source)
  const text = JSON.stringify(json,null,before.match(/\n([ \t]+)"/)?.[1] ?? '  ') + '\n'
  const setup = join(config,'main.mjs')
  const files = [manifest,setup,story]
  const draft = join(base,'.design-package.json')
  await mkdir(config)
  let written = false
  let staged = false
  let addedStory = false
  try {
    await writeFile(setup,`export default { stories: ['../Design.stories.js'], framework: '${renderer}' }\n`,{flag:'wx'})
    await writeFile(story,`import ${componentName} from ${JSON.stringify('./'+component)}
export default { title: 'Preview/Component', component: Subject }
export const Default = { args: ${JSON.stringify(options.args ?? {})} }
`,{flag:'wx'})
    addedStory = true
    await writeFile(draft,text,{flag:'wx'})
    staged = true
    await rename(draft,manifest)
    written = true
    if (installAt) {
      const lock = ['package-lock.json','pnpm-lock.yaml','bun.lock','bun.lockb','yarn.lock']
        .find(path => existsSync(join(installAt,path)))!
      const command:['npm'|'pnpm'|'yarn'|'bun',...string[]] = lock === 'package-lock.json' ? ['npm','install','--package-lock-only','--no-fund','--no-audit'] :
        lock === 'pnpm-lock.yaml' ? ['pnpm','install','--lockfile-only'] :
        lock === 'yarn.lock' ? ['yarn','install'] : ['bun','install','--lockfile-only']
      requireNativeLockfile(verify(source,home),source)
      runSync(command[0],'install',command.length,() => execFileSync(command[0],[...command.slice(1),'--ignore-scripts'],{
        cwd:installAt,stdio:['ignore',2,2],env:{...process.env,CI:'1'},
      }))
      files.push(join(installAt,lock))
    }
    return {story:'preview-component--default',files:files.map(file => relative(source,file))}
  } catch (error) {
    if (written) await writeFile(manifest,before)
    if (staged) await rm(draft,{force:true})
    if (addedStory) await rm(story,{force:true})
    await rm(config,{recursive:true})
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [directory,options='{}'] = process.argv.slice(2)
  if (!directory) throw new Error('Usage: adopt.ts RESERVED_DIR [JSON]')
  console.log(JSON.stringify(await adopt(directory,JSON.parse(options) ?? {})))
}
