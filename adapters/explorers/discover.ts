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
}
const ignored = new Set(['node_modules','coverage','dist','build','target','storybook-static','histoire-dist','__snapshots__','vendor','cache','out'])
const story = /\.(?:stories|story)\.(?:[mc]?[jt]sx?|vue|mdx)$/
const component = /\.(?:[jt]sx|vue)$/
const histoire = /^histoire\.config\.[cm]?[jt]s$/

// Pure file discovery. Do not execute package managers, load Vite or follow
// symlinks during pre-trust inspection. Keep package ownership explicit.
export async function discover(checkout: string) {
  const root = await realpath(checkout)
  const packages: Package[] = []
  async function visit(dir: string, owner?: Package) {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))
    const files = entries.filter(e => e.isFile()).map(e => e.name)
    const hasPackage = files.includes('package.json')
    const storybook = entries.some(e => e.isDirectory() && e.name === '.storybook')
    const config = files.find(f => histoire.test(f))
    if (dir === root || hasPackage || storybook || config) {
      const pkg = hasPackage ? JSON.parse(await readFile(join(dir,'package.json'),'utf8')) : {}
      const deps = {...pkg.dependencies,...pkg.devDependencies,...pkg.peerDependencies}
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
      }
      packages.push(owner)
    }
    if (!owner) return
    for (const entry of entries) {
      const nested = join(dir,entry.name)
      if (entry.isDirectory() && !entry.name.startsWith('.') && !ignored.has(entry.name)) {
        await visit(nested,owner)
      } else if (entry.isFile()) {
        const path = relative(join(root,owner.path),nested)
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
