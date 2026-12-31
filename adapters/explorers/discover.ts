import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'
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
const histoire = /^histoire\.config\.[cm]?[jt]s$/
const tool = /^(react|react-dom|vue|storybook|histoire|@storybook\/(?:react|vue3)(?:-vite)?|@histoire\/plugin-(?:vue|react)|vite|typescript|vitest|jest|playwright|@playwright\/test)$/
const instructions = new Set(['AGENTS.md','CLAUDE.md','CONTRIBUTING.md','README.md','CODEOWNERS','.editorconfig'])
const moduleExts = new Set(['js','jsx','ts','tsx','mjs','mjsx','mts','mtsx','cjs','cjsx','cts','ctsx','vue','css','scss','less'])
const testFile = /\.(test|spec)\.[mc]?[jt]sx?$/
const testDot = /\.(?:test|spec)\./
const explorerDev = /^(?:histoire|storybook)\b/
const semver = /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/
const lockPriority = new Map<string,number>([
  ['bun.lock', 0],
  ['bun.lockb', 1],
  ['pnpm-lock.yaml', 2],
  ['yarn.lock', 3],
  ['npm-shrinkwrap.json', 4],
  ['package-lock.json', 5],
])

function hasPackagesObject(source: string): boolean {
  let start = 0
  while (start < source.length && source.charCodeAt(start) <= 32) start++
  if (source.charCodeAt(start) !== 123) return false
  let end = source.length - 1
  while (end > start && source.charCodeAt(end) <= 32) end--
  if (source.charCodeAt(end) !== 125) return false
  let pos = source.indexOf('"packages"', start)
  while (pos !== -1) {
    let i = pos + 10
    while (i < source.length && source.charCodeAt(i) <= 32) i++
    if (source.charCodeAt(i) === 58) {
      i++
      while (i < source.length && source.charCodeAt(i) <= 32) i++
      if (source.charCodeAt(i) === 123) return true
    }
    pos = source.indexOf('"packages"', pos + 10)
  }
  return false
}

// Fast ASCII collation table matching en-US String.prototype.localeCompare without
// triggering cold ICU table initialization on ASCII filenames.
const primaryWeight = new Uint8Array(128)
{
  for (let i = 0; i < 32; i++) primaryWeight[i] = i
  const order = ' _-,;:!?.\'"()[]{}@*/\\&#%`^+<=>|~$0123456789'
  let w = 32
  for (let i = 0; i < order.length; i++) primaryWeight[order.charCodeAt(i)] = w++
  for (let i = 0; i < 26; i++) {
    primaryWeight[97 + i] = w
    primaryWeight[65 + i] = w
    w++
  }
  primaryWeight[127] = w
}

function compareNames(a: string, b: string): number {
  const len = Math.min(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const ca = a.charCodeAt(i), cb = b.charCodeAt(i)
    if (ca >= 128 || cb >= 128) return a.localeCompare(b)
    const diff = primaryWeight[ca] - primaryWeight[cb]
    if (diff !== 0) return diff
  }
  if (a.length !== b.length) {
    const longer = a.length > b.length ? a : b
    if (longer.charCodeAt(len) >= 128) return a.localeCompare(b)
    return a.length - b.length
  }
  for (let i = 0; i < len; i++) {
    const ca = a.charCodeAt(i), cb = b.charCodeAt(i)
    if (ca !== cb) return cb - ca
  }
  return 0
}

function extractObjectVersion(source: string, objStart: number): { version: string | undefined; truncated: boolean } {
  let i = objStart + 1, depth = 1
  const len = source.length
  let version: string | undefined
  while (i < len && depth > 0) {
    const ch = source.charCodeAt(i)
    if (ch === 34) {
      const start = i + 1
      let escaped = false
      i++
      while (i < len) {
        const c = source.charCodeAt(i)
        if (c === 92) { escaped = true; i += 2; continue }
        if (c === 34) break
        i++
      }
      const key = depth === 1 && !escaped ? source.slice(start, i) : ''
      i++
      if (depth === 1 && key === 'version') {
        while (i < len && source.charCodeAt(i) <= 32) i++
        if (source.charCodeAt(i) === 58) {
          i++
          while (i < len && source.charCodeAt(i) <= 32) i++
          if (source.charCodeAt(i) === 34) {
            const vStart = i + 1
            let vEscaped = false
            i++
            while (i < len) {
              const c = source.charCodeAt(i)
              if (c === 92) { vEscaped = true; i += 2; continue }
              if (c === 34) break
              i++
            }
            const raw = source.slice(vStart, i)
            if (!vEscaped) version = raw
            else {
              try { version = JSON.parse('"' + raw + '"') } catch { version = undefined }
            }
          } else {
            version = undefined
          }
        }
      }
      continue
    }
    if (ch === 123 || ch === 91) depth++
    else if (ch === 125 || ch === 93) depth--
    i++
  }
  return { version, truncated: depth !== 0 }
}

function scanNpmToolEntries(source: string, name: string): { entries: Map<string, string | undefined>; ambiguous: boolean } {
  const entries = new Map<string, string | undefined>()
  const needle = 'node_modules/' + name + '"'
  let pos = 0
  while ((pos = source.indexOf(needle, pos)) !== -1) {
    const prev = pos > 0 ? source.charCodeAt(pos - 1) : 0
    if (prev === 34 || prev === 47) {
      let kStart = prev === 34 ? pos : pos - 1
      let hasEscape = false
      if (prev === 47) {
        while (kStart > 0) {
          const c = source.charCodeAt(kStart - 1)
          if (c === 34 || c === 10) break
          if (c === 92) hasEscape = true
          kStart--
        }
      }
      if (hasEscape) return { entries, ambiguous: true }
      if (kStart > 0 && source.charCodeAt(kStart - 1) === 34) {
        const key = source.slice(kStart, pos + needle.length - 1)
        let after = pos + needle.length
        while (after < source.length && source.charCodeAt(after) <= 32) after++
        if (source.charCodeAt(after) === 58) {
          after++
          while (after < source.length && source.charCodeAt(after) <= 32) after++
          const next = source.charCodeAt(after)
          if (next === 123) {
            const extracted = extractObjectVersion(source, after)
            if (extracted.truncated) return { entries, ambiguous: true }
            entries.set(key, extracted.version)
          } else if (next !== 110) { // not 'null'
            entries.set(key, undefined)
          }
        }
      }
    }
    pos += needle.length
  }
  return { entries, ambiguous: false }
}

// Lockfiles describe the resolution, while package.json only declares ranges.
// Never load the target's installation or resolve a package manager plugin.
type Lock = { file: string; version: (pkg: Package, name: string) => unknown }

function createLock(dir: string, dirRel: string, file: string): Lock {
  const relFile = dirRel ? dirRel + '/' + file : file
  if (file === 'bun.lockb') return { file: relFile, version: () => undefined }

  let resolver: ((pkg: Package, name: string) => unknown) | undefined
  const init = (): (pkg: Package, name: string) => unknown => {
    const source = readFileSync(join(dir, file), 'utf8')
    if (file === 'yarn.lock' || file === 'pnpm-lock.yaml') {
      // Report only unambiguous exact resolutions in the common text formats.
      const versions = new Map<string, Set<string>>()
      const pattern = file === 'yarn.lock'
        ? /^["']?(@?[^@\s"']+)@[^\n]+:\s*\n\s+version:?\s+["']?([\w.+-]+)/gm
        : /^  ["']?\/?(@?[^@\s"']+)@(\d+\.\d+\.\d+[\w.+-]*)[("':]/gm
      for (const [, name, version] of source.matchAll(pattern)) {
        if (!tool.test(name)) continue
        let set = versions.get(name)
        if (!set) versions.set(name, set = new Set())
        set.add(version)
      }
      return (_, name) => {
        const set = versions.get(name)
        return set?.size === 1 ? set.values().next().value : undefined
      }
    }
    if (file === 'bun.lock') {
      try {
        // Bun emits JSON with trailing commas. Leave commas in strings intact.
        const { packages } = JSON.parse(source.replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, '$1'))
        return (pkg, name) => {
          const row = packages?.[pkg.name + '/' + name] ?? packages?.[name]
          const ref = Array.isArray(row) ? row[0] : null
          if (typeof ref === 'string' && ref.startsWith(name + '@')) return ref.slice(name.length + 1)
        }
      } catch {
        return () => undefined
      }
    }

    // package-lock.json / npm-shrinkwrap.json: targeted scan of only requested
    // tool keys avoids full JSON.parse() on multi-megabyte lockfiles.
    let parsedJson: { packages?: Record<string, { version?: unknown }>; dependencies?: Record<string, { version?: unknown }> } | null | undefined
    const parseFull = () => {
      if (parsedJson !== undefined) return parsedJson
      try { parsedJson = JSON.parse(source) }
      catch { parsedJson = null }
      return parsedJson
    }
    const useTargetedScan = source.length >= 32768 && hasPackagesObject(source)
    let hasDepsKey: boolean | undefined
    const toolCache = new Map<string, Map<string, string | undefined>>()

    const keyFor = (pkg: Package, name: string) => {
      const pkgRel = pkg.path === '.' ? '' : pkg.path
      const fromLock = !dirRel ? pkgRel : pkgRel === dirRel ? '' : pkgRel.slice(dirRel.length + 1)
      return fromLock ? fromLock + '/node_modules/' + name : 'node_modules/' + name
    }

    const fullLookup = (pkg: Package, name: string) => {
      const doc = parseFull()
      if (!doc) return undefined
      return (doc.packages?.[keyFor(pkg, name)] ?? doc.packages?.['node_modules/' + name] ?? doc.dependencies?.[name])?.version
    }

    if (!useTargetedScan) return fullLookup

    return (pkg, name) => {
      if (parsedJson !== undefined) return fullLookup(pkg, name)
      let entries = toolCache.get(name)
      if (!entries) {
        const scanned = scanNpmToolEntries(source, name)
        if (scanned.ambiguous) return fullLookup(pkg, name)
        entries = scanned.entries
        toolCache.set(name, entries)
      }
      const scoped = keyFor(pkg, name)
      if (entries.has(scoped)) return entries.get(scoped)
      const hoisted = 'node_modules/' + name
      if (entries.has(hoisted)) return entries.get(hoisted)
      hasDepsKey ??= source.includes('"dependencies"')
      if (hasDepsKey) return fullLookup(pkg, name)
      return undefined
    }
  }

  return {
    file: relFile,
    version(pkg, name) {
      resolver ??= init()
      return resolver(pkg, name)
    },
  }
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
  const root = realpathSync(checkout)
  const packages: Package[] = []

  function visit(dir: string, dirRel: string, ownerRel: string, owner?: Package, lock?: Lock) {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareNames(a.name, b.name))
    let hasPackage = false
    let hasIndexHtml = false
    let storybook = false
    let config: string | undefined
    let local: string | undefined
    let bestPrio = 99

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]
      const name = e.name
      if (e.isDirectory()) {
        if (name === '.storybook') storybook = true
      } else if (e.isFile()) {
        if (name === 'package.json') hasPackage = true
        else if (name === 'index.html') hasIndexHtml = true
        if (!config && histoire.test(name)) config = name
        const prio = lockPriority.get(name)
        if (prio !== undefined && prio < bestPrio) {
          bestPrio = prio
          local = name
        }
      }
    }

    if (local) lock = createLock(dir, dirRel, local)

    // Explorer roots are selectable preview targets. For impact analysis only
    // manifests create package owners, matching the write-scope validator.
    if (dir === root || hasPackage || (!indexModules && (storybook || config))) {
      const pkg = hasPackage ? JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) : {}
      const runtime = { ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies }
      const deps = { ...runtime, ...pkg.devDependencies }
      const workspace = pkg.workspaces?.packages ?? pkg.workspaces
      const framework: Framework = deps.vue && !deps.react ? 'vue' : deps.react && !deps.vue ? 'react'
        : deps['@storybook/vue3-vite'] ? 'vue' : deps['@storybook/react-vite'] ? 'react'
        : !hasPackage && hasIndexHtml ? 'static' : 'unknown'
      const explorers: Explorer[] = []
      if (storybook) explorers.push('storybook')
      if (config) explorers.push('histoire')
      const publishesLibrary = pkg.main || pkg.module || pkg.exports
      const application = hasIndexHtml ||
        (!publishesLibrary && !!pkg.scripts?.build && !!pkg.scripts?.dev && !explorerDev.test(pkg.scripts.dev))
      const versions: Record<string, string> = {}
      let hasVersions = false
      for (const key in deps) {
        const value = deps[key]
        if (tool.test(key) && typeof value === 'string') {
          versions[key] = value
          hasVersions = true
        }
      }
      owner = {
        path: dirRel || '.',
        name: typeof pkg.name === 'string' ? pkg.name : basename(dir),
        framework,
        explorers,
        application,
        stories: [],
        components: [],
        uiSdk: !!(deps['@ui-sdk/core'] || deps['@ui-sdk/react'] || deps['@ui-sdk/vue']),
        config,
        manifest: hasPackage ? (dirRel ? dirRel + '/package.json' : 'package.json') : undefined,
        versions,
        lockfile: lock?.file,
        lockedVersions: {},
        scripts: Object.keys(pkg.scripts ?? {}).sort(),
        dependencies: Object.keys(runtime).sort(),
        development: Object.keys(pkg.devDependencies ?? {}).sort(),
        ...publicEntries(pkg.exports),
        workspaces: Array.isArray(workspace) ? workspace.filter((x: unknown) => typeof x === 'string') : [],
        instructions: [],
        tests: [],
        modules: indexModules ? [] : undefined,
      }
      if (hasVersions && lock) {
        for (const name in versions) {
          const version = lock.version(owner, name)
          if (typeof version === 'string' && semver.test(version)) owner.lockedVersions[name] = version
        }
      }
      packages.push(owner)
      ownerRel = ''
    } else if (owner) {
      if (storybook && !owner.explorers.includes('storybook')) owner.explorers.push('storybook')
      if (config && !owner.explorers.includes('histoire')) owner.explorers.push('histoire')
    }

    if (!owner) return

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      const name = entry.name
      if (entry.isDirectory()) {
        if (name.charCodeAt(0) !== 46) {
          if (!ignored.has(name)) {
            visit(
              join(dir, name),
              dirRel ? dirRel + '/' + name : name,
              ownerRel ? ownerRel + '/' + name : name,
              owner,
              lock,
            )
          }
        } else if (name === '.github') {
          try {
            if (lstatSync(join(dir, '.github', 'CODEOWNERS')).isFile()) {
              owner.instructions.push(ownerRel ? ownerRel + '/.github/CODEOWNERS' : '.github/CODEOWNERS')
            }
          } catch { /* CODEOWNERS absent */ }
        }
      } else if (entry.isFile()) {
        const path = ownerRel ? ownerRel + '/' + name : name
        if (instructions.has(name)) owner.instructions.push(path)
        const lastDot = name.lastIndexOf('.')
        if (lastDot !== -1) {
          const ext = name.slice(lastDot + 1)
          if (indexModules && moduleExts.has(ext)) owner.modules!.push(path)
          const hasMultiDot = name.indexOf('.') !== lastDot
          if (hasMultiDot) {
            if (testFile.test(name)) owner.tests.push(path)
            if (story.test(name)) owner.stories.push(path)
            else if ((ext === 'tsx' || ext === 'jsx' || ext === 'vue') && !testDot.test(name)) owner.components.push(path)
          } else if (ext === 'tsx' || ext === 'jsx' || ext === 'vue') {
            owner.components.push(path)
          }
        }
      }
    }
  }

  visit(root, '', '')

  for (const pkg of packages) {
    if (pkg.framework === 'unknown') {
      let vue = false, react = false
      for (const f of pkg.components) {
        if (f.endsWith('.vue')) vue = true
        else if (f.endsWith('.jsx') || f.endsWith('.tsx')) react = true
      }
      for (const f of pkg.stories) {
        if (f.endsWith('.vue')) vue = true
        else if (f.endsWith('.jsx') || f.endsWith('.tsx')) react = true
      }
      if (vue !== react) pkg.framework = vue ? 'vue' : 'react'
      else if (!vue && pkg.application) pkg.framework = 'static'
    }
    if (!pkg.explorers.length && pkg.components.length && (pkg.framework === 'vue' || pkg.framework === 'react')) {
      pkg.explorers.push('temporary')
    }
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
