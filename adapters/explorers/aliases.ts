// Static resolution of import aliases. Read tsconfig, jsconfig and package.json
// as text. Never load a bundler configuration, which is code.
import { lstatSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Package } from './discover.ts'

// All paths are relative to the repository.
type Config = {baseUrl?:string; paths?:Record<string,string[]>}
const configDir = '${configDir}'
const suffixes = ['.tsx','.ts','.jsx','.js','.vue','.css','.scss','.less','.mts','.cts','.mjs','.cjs','.d.ts',
  '/index.ts','/index.tsx','/index.js','/index.jsx','/index.vue']
const outside = (path:string) => path === '..' || path.startsWith('../')

export function resolveFile(path:string, exists:(file:string)=>boolean) {
  const stem = path.replace(/\.[mc]?jsx?$/,'')
  return [path,...suffixes.map(suffix => stem+suffix)].find(exists)
}

// Configuration files allow comments and trailing commas. Keep both in strings.
function parse(text:string) {
  const keep = (_:string, string?:string) => string ?? ''
  return JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,keep)
    .replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g,keep))
}

// An exact key wins, then the longest prefix before the wildcard.
function match<T>(patterns:Record<string,T>, spec:string):[T,string] | undefined {
  if (Object.hasOwn(patterns,spec)) return [patterns[spec],'']
  const found = Object.keys(patterns).filter(key => {
    const [start,end] = key.split('*')
    return end !== undefined && spec.length >= start.length+end.length && spec.startsWith(start) && spec.endsWith(end)
  }).sort((a,b) => b.indexOf('*')-a.indexOf('*'))[0]
  if (found === undefined) return
  const [start,end] = found.split('*')
  return [patterns[found],spec.slice(start.length,spec.length-end.length)]
}

function strings(value:unknown):string[] {
  if (typeof value === 'string') return [value]
  return value && typeof value === 'object' ? Object.values(value).flatMap(strings) : []
}

export function aliases(root:string, packages:Package[], exists:(file:string)=>boolean) {
  const projects = new Map<string,Config[]>()
  const imports = new Map<Package,Record<string,unknown>>()
  function read(file:string) {
    try {
      if (!outside(file) && lstatSync(join(root,file)).isFile()) return parse(readFileSync(join(root,file),'utf8'))
    } catch { /* A missing or invalid file defines no alias. */ }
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
  function load(file:string, project:string, seen:string[] = []):Config {
    const value = seen.includes(file) ? undefined : read(file)
    if (!value) return {}
    const config:Config = {}
    for (const name of [value.extends ?? []].flat()) {
      const parent = typeof name === 'string' && extended(file,name)
      if (parent) Object.assign(config,load(parent,project,[...seen,file]))
    }
    const {baseUrl,paths} = value.compilerOptions ?? {}
    const locate = (base:string, path:string) => path.startsWith(configDir)
      ? join(dirname(project),path.slice(configDir.length)) : join(base,path)
    if (typeof baseUrl === 'string') config.baseUrl = locate(dirname(file),baseUrl)
    if (paths && typeof paths === 'object') config.paths = Object.fromEntries(Object.entries(paths).map(([key,targets]) =>
      [key,strings(targets).map(target => locate(config.baseUrl ?? dirname(file),target))]))
    return config
  }
  // Vite templates keep the paths in a referenced project such as tsconfig.app.json.
  function project(file:string, seen:string[] = []):Config[] {
    const value = seen.includes(file) ? undefined : read(file)
    if (!value) return []
    const references = Array.isArray(value.references) ? value.references : []
    return [load(file,file),...references.flatMap((reference:{path?:unknown}) => {
      if (typeof reference?.path !== 'string') return []
      const path = join(dirname(file),reference.path)
      return project(path.endsWith('.json') ? path : join(path,'tsconfig.json'),[...seen,file])
    })]
  }
  function configs(dir:string):Config[] {
    let found = projects.get(dir)
    if (!found) {
      found = ['tsconfig.json','jsconfig.json'].map(name => project(join(dir,name))).find(list => list.length)
        ?? (dir === '.' ? [] : configs(dirname(dir)))
      projects.set(dir,found)
    }
    return found
  }
  // The file this import names, or undefined when no alias resolves it.
  return (file:string, spec:string, owner:Package) => {
    const locate = (path:string) => outside(path) ? undefined : resolveFile(path,exists)
    if (spec.startsWith('/')) return locate(join(owner.path,spec))
    if (spec.startsWith('#')) {
      if (!imports.has(owner)) imports.set(owner,(owner.manifest && read(owner.manifest)?.imports) || {})
      const [target,rest] = match(imports.get(owner)!,spec) ?? []
      for (const path of strings(target)) {
        const found = path.startsWith('./') && locate(join(owner.path,path.replaceAll('*',rest!)))
        if (found) return found
      }
    }
    for (const {baseUrl,paths} of configs(dirname(file))) {
      const [targets,rest] = match(paths ?? {},spec) ?? []
      for (const target of targets ?? []) {
        const found = locate(target.replace('*',rest!))
        if (found) return found
      }
      const found = baseUrl !== undefined && locate(join(baseUrl,spec))
      if (found) return found
    }
  }
}

// Whether an unresolved import could stand for this file. "@/ui/Button" can
// name src/ui/Button.tsx, and "@kit" can name any file in a kit folder.
export function resembles(spec:string, file:string) {
  const module = file.replace(/(?:\.d)?\.[^./]+$/,'').replace(/\/index$/,'')
  const [first,...rest] = spec.replace(/\.(?:[mc]?[jt]sx?|vue|css|scss|less)$/,'').replace(/\/index$/,'').split('/')
  return rest.length ? ('/'+module).endsWith('/'+rest.join('/')) : module.split('/').includes(first.replace(/^[@~#$]/,''))
}
