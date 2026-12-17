import { readdir, readFile, realpath } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'

export const starters = ['react', 'react-ui-sdk', 'vue', 'vue-ui-sdk', 'static'] as const
export type Explorer = 'storybook' | 'histoire' | 'temporary' | 'app'
export type Framework = 'react' | 'vue' | 'static' | 'unknown'
export type Package = {
  path: string
  name: string
  framework: Framework
  explorers: Explorer[]
  stories: string[]
  components: string[]
  application: boolean
  uiSdk: boolean
  config?: string
  manifest?: string
  versions: Record<string,string>
  lockfile?: string
  lockedVersions: Record<string,string>
  scripts: string[]
  dependencies: string[]
  development: string[]
  exports?: string[]
  excludedExports?: string[]
  workspaces: string[]
  instructions: string[]
  tests: string[]
  modules?: string[]
}
const ignored = new Set(['node_modules','coverage','dist','build','target','storybook-static','histoire-dist','__snapshots__','vendor','cache','out'])
const story = /\.(?:stories|story)\.(?:[mc]?[jt]sx?|vue|mdx)$/
const component = /\.(?:[jt]sx|vue)$/
const histoire = /^histoire\.config\.[cm]?[jt]s$/
const tool = /^(react|react-dom|vue|storybook|histoire|@storybook\/(?:react|vue3)(?:-vite)?|@histoire\/plugin-(?:vue|react)|vite|typescript|vitest|jest|playwright|@playwright\/test)$/
const instruction = /^(AGENTS\.md|CLAUDE\.md|CONTRIBUTING\.md|README\.md|CODEOWNERS|\.editorconfig)$/

// Lockfiles describe the resolution, while package.json only declares ranges.
// Never load the target's installation or resolve a package manager plugin.
type Lock = {file:string; version:(pkg:Package,name:string)=>unknown}
async function lockfile(root:string,dir:string,file:string):Promise<Lock> {
  const path = join(dir,file)
  const lock:Lock = {file:relative(root,path),version:()=>undefined}
  if (file==='bun.lockb') return lock
  const source = await readFile(path,'utf8')
  if (file==='yarn.lock' || file==='pnpm-lock.yaml') {
    // Report only unambiguous exact resolutions in the common text formats.
    const versions = new Map<string,Set<string>>()
    const pattern = file==='yarn.lock'
      ? /^["']?(@?[^@\s"']+)@[^\n]+:\s*\n\s+version:?\s+["']?([\w.+-]+)/gm
      : /^  ["']?\/?(@?[^@\s"']+)@(\d+\.\d+\.\d+[\w.+-]*)[("':]/gm
    for (const [,name,version] of source.matchAll(pattern)) {
      if (!tool.test(name)) continue
      if (!versions.has(name)) versions.set(name,new Set())
      versions.get(name)!.add(version)
    }
    lock.version = (_,name) => versions.get(name)?.size===1 ? versions.get(name)?.values().next().value : undefined
    return lock
  }
  try {
    if (file==='bun.lock') {
      // Bun emits JSON with trailing commas. Leave commas in strings intact.
      const {packages} = JSON.parse(source.replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g,'$1'))
      lock.version = (pkg,name) => {
        const row = packages?.[pkg.name+'/'+name] ?? packages?.[name]
        const ref = Array.isArray(row) ? row[0] : null
        if (typeof ref==='string' && ref.startsWith(name+'@')) return ref.slice(name.length+1)
      }
    } else {
      const {packages,dependencies} = JSON.parse(source)
      lock.version = (pkg,name) => (packages?.[join(relative(dir,join(root,pkg.path)),'node_modules',name)]
        ?? packages?.['node_modules/'+name] ?? dependencies?.[name])?.version
    }
  } catch { /* An unreadable resolution is not an installed version. */ }
  return lock
}

function publicEntries(exports: unknown): Pick<Package,'exports'|'excludedExports'> {
  if (exports === undefined) return {}
  if (exports === null) return {exports:[]}
  if (typeof exports !== 'object' || Array.isArray(exports)) return {exports:['.']}
  const entries = Object.entries(exports).filter(([key]) => key.startsWith('.'))
  if (!entries.length) return {exports:Object.keys(exports).length ? ['.'] : []}
  return {
    exports:entries.filter(([,value]) => value !== null).map(([key]) => key),
    excludedExports:entries.filter(([,value]) => value === null).map(([key]) => key),
  }
}

// Pure file discovery. Do not execute package managers, load Vite or follow
// symlinks during pre-trust inspection. Keep package ownership explicit.
export async function discover(checkout: string, indexModules = false) {
  const root = await realpath(checkout)
  const packages: Package[] = []
  async function visit(dir: string, owner?: Package, lock?:Lock) {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))
    const files = entries.filter(e => e.isFile()).map(e => e.name)
    const hasPackage = files.includes('package.json')
    const storybook = entries.some(e => e.isDirectory() && e.name === '.storybook')
    const config = files.find(f => histoire.test(f))
    const local = ['bun.lock','bun.lockb','pnpm-lock.yaml','yarn.lock','npm-shrinkwrap.json','package-lock.json'].find(f=>files.includes(f))
    if (local) lock = await lockfile(root,dir,local)
    // Explorer roots are selectable preview targets. For impact analysis only
    // manifests create package owners, matching the write-scope validator.
    if (dir === root || hasPackage || (!indexModules && (storybook || config))) {
      const pkg = hasPackage ? JSON.parse(await readFile(join(dir,'package.json'),'utf8')) : {}
      const runtime = {...pkg.dependencies,...pkg.optionalDependencies,...pkg.peerDependencies}
      const deps = {...runtime,...pkg.devDependencies}
      const workspace = pkg.workspaces?.packages ?? pkg.workspaces
      const framework: Framework = deps.vue && !deps.react ? 'vue' : deps.react && !deps.vue ? 'react'
        : deps['@storybook/vue3-vite'] ? 'vue' : deps['@storybook/react-vite'] ? 'react'
        : !hasPackage && files.includes('index.html') ? 'static' : 'unknown'
      const explorers: Explorer[] = []
      if (storybook) explorers.push('storybook')
      if (config) explorers.push('histoire')
      const publishesLibrary = pkg.main || pkg.module || pkg.exports
      const application = files.includes('index.html') ||
        (!publishesLibrary && !!pkg.scripts?.build && !!pkg.scripts?.dev && !/^(?:histoire|storybook)\b/.test(pkg.scripts.dev))
      owner = {
        path: relative(root,dir) || '.', name: typeof pkg.name === 'string' ? pkg.name : basename(dir),
        framework, explorers, application, stories: [], components: [],
        uiSdk: !!(deps['@ui-sdk/core'] || deps['@ui-sdk/react'] || deps['@ui-sdk/vue']), config,
        manifest:hasPackage ? relative(root,join(dir,'package.json')) : undefined,
        versions:Object.fromEntries(Object.entries(deps).filter(([key,value]) => tool.test(key) && typeof value === 'string')) as Record<string,string>,
        lockfile:lock?.file, lockedVersions:{},
        scripts:Object.keys(pkg.scripts ?? {}).sort(),
        dependencies:Object.keys(runtime).sort(), development:Object.keys(pkg.devDependencies ?? {}).sort(),
        ...publicEntries(pkg.exports), workspaces:Array.isArray(workspace) ? workspace.filter(x => typeof x === 'string') : [],
        instructions:[], tests:[], modules:indexModules ? [] : undefined,
      }
      for (const name of Object.keys(owner.versions)) {
        const version = lock?.version(owner,name)
        if (typeof version==='string' && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)) owner.lockedVersions[name] = version
      }
      packages.push(owner)
    } else if (owner) {
      if (storybook && !owner.explorers.includes('storybook')) owner.explorers.push('storybook')
      if (config && !owner.explorers.includes('histoire')) owner.explorers.push('histoire')
    }
    if (!owner) return
    for (const entry of entries) {
      const nested = join(dir,entry.name)
      if (entry.isDirectory() && !entry.name.startsWith('.') && !ignored.has(entry.name)) {
        await visit(nested,owner,lock)
      } else if (entry.isDirectory() && entry.name==='.github') {
        if ((await readdir(nested,{withFileTypes:true})).some(e=>e.isFile() && e.name==='CODEOWNERS'))
          owner.instructions.push(relative(join(root,owner.path),join(nested,'CODEOWNERS')))
      } else if (entry.isFile()) {
        const path = relative(join(root,owner.path),nested)
        if (/\.(?:[mc]?[jt]sx?|vue|css|scss|less)$/.test(path)) owner.modules?.push(path)
        if (instruction.test(entry.name)) owner.instructions.push(path)
        if (/\.(test|spec)\.[mc]?[jt]sx?$/.test(entry.name)) owner.tests.push(path)
        if (story.test(entry.name)) owner.stories.push(path)
        else if (component.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name)) owner.components.push(path)
      }
    }
  }
  await visit(root)
  for (const pkg of packages) {
    if (pkg.framework === 'unknown') {
      const files = pkg.components.concat(pkg.stories)
      const vue = files.some(f => f.endsWith('.vue'))
      const react = files.some(f => /\.[jt]sx$/.test(f))
      if (vue !== react) pkg.framework = vue ? 'vue' : 'react'
      else if (!vue && pkg.application) pkg.framework = 'static'
    }
    if (!pkg.explorers.length && pkg.components.length && ['vue','react'].includes(pkg.framework)) pkg.explorers.push('temporary')
    if (pkg.application) pkg.explorers.push('app')
  }
  return { packages, starters }
}

export function selectPackage(packages: Package[], requested?: string, explorer?: Explorer, component?: string) {
  const possible = packages.filter(p => requested ? p.path === requested :
    (!explorer || p.explorers.includes(explorer)) && (!component || p.components.includes(component) || p.stories.includes(component)))
  const native = possible.filter(p => p.explorers.some(e => e === 'storybook' || e === 'histoire'))
  const targets = requested ? possible : native.length ? native : possible.filter(p => p.explorers.length)
  if (targets.length !== 1) throw new Error(targets.length
    ? 'Choose a package with the package field: ' + targets.map(p => p.path).join(', ')
    : 'No matching package. Specify a React or Vue project or a static app.')
  const pkg = targets[0]
  const catalogs = pkg.explorers.filter(e => e === 'storybook' || e === 'histoire')
  if (explorer && !pkg.explorers.includes(explorer)) throw new Error('Explorer not found in ' + pkg.path)
  let mode = explorer
  if (!mode && catalogs.length > 1) {
    const base = component?.replace(/\.(vue|[jt]sx)$/, '')
    const nearby = pkg.stories.filter(s => base && s.startsWith(base + '.'))
    const someStorybook = nearby.some(s => s.includes('.stories.'))
    const someHistoire = nearby.some(s => s.includes('.story.'))
    if (someStorybook === someHistoire) throw new Error('Both explorers are configured. Choose storybook or histoire for this component.')
    mode = someStorybook ? 'storybook' : 'histoire'
  }
  return { pkg, explorer: mode ?? pkg.explorers[0] }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error('Usage: discover.ts CHECKOUT')
  const discovery = await discover(process.argv[2])
  if (process.argv[3] === '--select') {
    const {explorer,component} = JSON.parse(process.argv[4])
    let path
    try { path = selectPackage(discovery.packages,undefined,explorer,component).pkg.path }
    catch { /* Leave ambiguous projects to the normal package picker. */ }
    console.log(JSON.stringify(path ?? null))
  } else console.log(JSON.stringify(discovery))
}
