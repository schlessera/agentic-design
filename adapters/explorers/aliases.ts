// Static resolution of import aliases. Read tsconfig, jsconfig and package.json
// as text. Never load a bundler configuration, which is code.
import { lstatSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Package } from './discover.ts'

// All paths are relative to the repository.
type RawConfig = { baseUrl?: string; paths?: Record<string, string[]> }
type Wildcard<T> = { start: string; end: string; minLen: number; value: T }
type CompiledPatterns<T> = { exact: Map<string, T>; wildcards: Wildcard<T>[] }
type CompiledConfig = { baseUrl?: string; paths?: CompiledPatterns<string[]> }

const configDir = '${configDir}'
const suffixes = ['.tsx','.ts','.jsx','.js','.vue','.css','.scss','.less','.mts','.cts','.mjs','.cjs','.d.ts',
  '/index.ts','/index.tsx','/index.js','/index.jsx','/index.vue']
const jsExt = /\.[mc]?jsx?$/
const outside = (path:string) => path === '..' || path.startsWith('../')

export function resolveFile(path:string, exists:(file:string)=>boolean) {
  if (exists(path)) return path
  const stem = path.replace(jsExt,'')
  for (let i = 0; i < suffixes.length; i++) {
    const candidate = stem + suffixes[i]
    if (exists(candidate)) return candidate
  }
  return undefined
}

// Configuration files allow comments and trailing commas. Keep both in strings.
function parse(text:string) {
  const keep = (_:string, string?:string) => string ?? ''
  return JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,keep)
    .replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g,keep))
}

function compilePatterns<T>(patterns: Record<string, T>): CompiledPatterns<T> {
  const exact = new Map<string, T>()
  const wildcards: Wildcard<T>[] = []
  for (const key of Object.keys(patterns)) {
    const value = patterns[key]
    exact.set(key, value)
    if (key.includes('*')) {
      const [start, end] = key.split('*')
      wildcards.push({ start, end, minLen: start.length + end.length, value })
    }
  }
  wildcards.sort((a, b) => b.start.length - a.start.length)
  return { exact, wildcards }
}

// An exact key wins, then the longest prefix before the wildcard.
function matchCompiled<T>(compiled: CompiledPatterns<T>, spec: string): [T, string] | undefined {
  if (compiled.exact.has(spec)) return [compiled.exact.get(spec)!, '']
  const list = compiled.wildcards
  for (let i = 0; i < list.length; i++) {
    const w = list[i]
    if (spec.length >= w.minLen && spec.startsWith(w.start) && spec.endsWith(w.end)) {
      return [w.value, spec.slice(w.start.length, spec.length - w.end.length)]
    }
  }
  return undefined
}

function strings(value:unknown):string[] {
  if (typeof value === 'string') return [value]
  return value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []
}

function compileImports(raw: unknown): CompiledPatterns<string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { exact: new Map(), wildcards: [] }
  }
  const mapped: Record<string, string[]> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    mapped[key] = strings(value)
  }
  return compilePatterns(mapped)
}

function compileConfig(raw: RawConfig): CompiledConfig {
  return {
    baseUrl: raw.baseUrl,
    paths: raw.paths ? compilePatterns(raw.paths) : undefined,
  }
}

export function aliases(root:string, packages:Package[], exists:(file:string)=>boolean) {
  const fileCache = new Map<string, any>()
  const projects = new Map<string, CompiledConfig[]>()
  const imports = new Map<Package, CompiledPatterns<string[]>>()
  const resolvedCache = new Map<string, string | undefined>()
  const locate = (path:string) => outside(path) ? undefined : resolveFile(path,exists)

  function read(file:string) {
    if (fileCache.has(file)) return fileCache.get(file)
    let parsed: any
    try {
      if (!outside(file) && lstatSync(join(root,file)).isFile()) parsed = parse(readFileSync(join(root,file),'utf8'))
    } catch { /* A missing or invalid file defines no alias. */ }
    fileCache.set(file, parsed)
    return parsed
  }
  function extended(from:string, name:string) {
    let path = join(dirname(from),name)
    if (!name.startsWith('.')) {
      const pkg = packages.find(p => p.manifest && (name === p.name || name.startsWith(p.name+'/')))
      if (!pkg) return
      path = join(pkg.path,name.slice(pkg.name.length) || 'tsconfig.json')
    }
    return path.endsWith('.json') ? path : path+'.json'
  }
  function load(file:string, projectFile:string, seen:string[] = []):RawConfig {
    const value = seen.includes(file) ? undefined : read(file)
    if (!value) return {}
    const config:RawConfig = {}
    for (const name of [value.extends ?? []].flat()) {
      const parent = typeof name === 'string' && extended(file,name)
      if (parent) Object.assign(config,load(parent,projectFile,[...seen,file]))
    }
    const {baseUrl,paths} = value.compilerOptions ?? {}
    const resolveTarget = (base:string, path:string) => path.startsWith(configDir)
      ? join(dirname(projectFile),path.slice(configDir.length)) : join(base,path)
    if (typeof baseUrl === 'string') config.baseUrl = resolveTarget(dirname(file),baseUrl)
    if (paths && typeof paths === 'object') config.paths = Object.fromEntries(Object.entries(paths).map(([key,targets]) =>
      [key,strings(targets).map(target => resolveTarget(config.baseUrl ?? dirname(file),target))]))
    return config
  }
  // Vite templates keep the paths in a referenced project such as tsconfig.app.json.
  function project(file:string, seen:string[] = []):CompiledConfig[] {
    const value = seen.includes(file) ? undefined : read(file)
    if (!value) return []
    const references = Array.isArray(value.references) ? value.references : []
    return [compileConfig(load(file,file)),...references.flatMap((reference:{path?:unknown}) => {
      if (typeof reference?.path !== 'string') return []
      const path = join(dirname(file),reference.path)
      return project(path.endsWith('.json') ? path : join(path,'tsconfig.json'),[...seen,file])
    })]
  }
  function configs(dir:string):CompiledConfig[] {
    let found = projects.get(dir)
    if (!found) {
      found = project(join(dir,'tsconfig.json'))
      if (!found.length) found = project(join(dir,'jsconfig.json'))
      if (!found.length) found = dir === '.' ? [] : configs(dirname(dir))
      projects.set(dir,found)
    }
    return found
  }
  function resolveUncached(dir:string, spec:string, owner:Package): string | undefined {
    if (spec.startsWith('/')) return locate(join(owner.path,spec))
    if (spec.startsWith('#')) {
      let compiled = imports.get(owner)
      if (!compiled) {
        const raw = owner.manifest ? read(owner.manifest)?.imports : undefined
        compiled = compileImports(raw)
        imports.set(owner, compiled)
      }
      const hit = matchCompiled(compiled, spec)
      if (hit) {
        const [paths, rest] = hit
        for (let i = 0; i < paths.length; i++) {
          const p = paths[i]
          if (p.startsWith('./')) {
            const found = locate(join(owner.path, p.replaceAll('*', rest)))
            if (found) return found
          }
        }
      }
    }
    const list = configs(dir)
    for (let i = 0; i < list.length; i++) {
      const cfg = list[i]
      if (cfg.paths) {
        const hit = matchCompiled(cfg.paths, spec)
        if (hit) {
          const [targets, rest] = hit
          for (let j = 0; j < targets.length; j++) {
            const found = locate(targets[j].replace('*', rest))
            if (found) return found
          }
        }
      }
      if (cfg.baseUrl !== undefined) {
        const found = locate(join(cfg.baseUrl, spec))
        if (found) return found
      }
    }
    return undefined
  }
  // The file this import names, or undefined when no alias resolves it.
  return (file:string, spec:string, owner:Package) => {
    const dir = dirname(file)
    const cacheKey = dir + '\0' + owner.path + '\0' + spec
    if (resolvedCache.has(cacheKey)) return resolvedCache.get(cacheKey)
    const found = resolveUncached(dir, spec, owner)
    resolvedCache.set(cacheKey, found)
    return found
  }
}

// Whether an unresolved import could stand for this file. "@/ui/Button" can
// name src/ui/Button.tsx, and "@kit" can name any file in a kit folder.
export function resembles(spec:string, file:string) {
  const module = file.replace(/(?:\.d)?\.[^./]+$/,'').replace(/\/index$/,'')
  const [first,...rest] = spec.replace(/\.(?:[mc]?[jt]sx?|vue|css|scss|less)$/,'').replace(/\/index$/,'').split('/')
  return rest.length ? ('/'+module).endsWith('/'+rest.join('/')) : module.split('/').includes(first.replace(/^[@~#$]/,''))
}
