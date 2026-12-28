// Local, static input analysis. All decisions about changes use the baseline's
// package boundaries. A candidate cannot relax those rules by editing a manifest.
import { readFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse as parseVue } from 'vue/compiler-sfc'
import { aliases, resembles, resolveFile } from './aliases.ts'
import { discover, type Package } from './discover.ts'
import { checkStory, parseModule, walk } from './story-scope.ts'

type Scope = {kind:string; paths:string[]; story?:string}
type Input = {scope:Scope; changes?:string[]; validateOnly?:boolean}
type Edges = {imports:Map<string,boolean>; uncertain:boolean; signatures:string[]}
const sourceFile = /\.(?:[mc]?[jt]sx?|vue|css|scss|less)$/
const fixture = /(?:^|\/)(?:__tests__|tests?|stories|\.storybook)\/|\.(?:stories|story|test|spec)(?:\.|$)/
const inPath = (file:string, folder:string) => folder === '.' || file === folder || file.startsWith(folder+'/')
const read = (root:string,file:string) => readFileSync(join(root,file),'utf8')

function imports(file:string, text:string):Edges {
  const edges:Edges = {imports:new Map(),uncertain:false,signatures:[]}
  // Keep the strongest edge when a module supplies both types and values.
  const add = (spec:string, typeOnly=false) => edges.imports.set(spec,!typeOnly || edges.imports.get(spec) === true)
  const css = (content:string) => {
    for (const match of content.matchAll(/@(?:import|use|forward)\s+(?:url\(\s*)?['"]([^'"]+)['"]/g)) add(match[1])
  }
  const module = (code:string, path:string) => walk(parseModule(code,path), node => {
    // Escalate changes to a component's declared public surface. Changing
    // only its implementation body does not change the declared contract.
    if (!fixture.test(file)) {
      if (node.type==='ExportNamedDeclaration' || node.type==='ExportDefaultDeclaration') {
        const declaration=node.declaration
        if (declaration?.type==='FunctionDeclaration') {
          edges.signatures.push(code.slice(node.start!,declaration.body.start!))
        } else if (declaration?.type==='VariableDeclaration') {
          for (const {id,init} of declaration.declarations) {
            const end=init?.type==='ArrowFunctionExpression' || init?.type==='FunctionExpression'
              ? init.body.start! : id.end!
            edges.signatures.push(code.slice(id.start!,end))
          }
        } else {
          edges.signatures.push(code.slice(node.start!,node.end!))
        }
      } else if (node.type==='ExportAllDeclaration') {
        edges.signatures.push(code.slice(node.start!,node.end!))
      } else if (file.endsWith('.vue') && node.type==='CallExpression' && node.callee.type==='Identifier'
        && ['defineProps','defineEmits','defineModel','defineSlots','defineExpose'].includes(node.callee.name)) {
        edges.signatures.push(code.slice(node.start!,node.end!))
      }
    }
    if (node.type === 'ImportDeclaration') {
      add(node.source.value,node.importKind === 'type' || (node.specifiers.length > 0 &&
        node.specifiers.every(s => s.type === 'ImportSpecifier' && s.importKind === 'type')))
    } else if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
      if (node.source) add(node.source.value,node.exportKind === 'type' || (node.type === 'ExportNamedDeclaration' &&
        node.specifiers.length > 0 && node.specifiers.every(s => s.type === 'ExportSpecifier' && s.exportKind === 'type')))
    } else if (node.type === 'CallExpression' && (node.callee.type === 'Import' ||
      (node.callee.type === 'Identifier' && node.callee.name === 'require'))) {
      const arg = node.arguments[0]
      if (arg?.type === 'StringLiteral') add(arg.value)
      else edges.uncertain = true
    } else if (node.type === 'TSImportEqualsDeclaration' && node.moduleReference.type === 'TSExternalModuleReference')
      add(node.moduleReference.expression.value,node.importKind === 'type')
  })
  if (file.endsWith('.vue')) {
    const {descriptor,errors} = parseVue(text,{filename:file})
    if (errors.length) throw new Error('Unresolved Vue component')
    for (const block of [descriptor.script,descriptor.scriptSetup]) {
      if (block?.src) add(block.src)
      if (block?.content) module(block.content,file+'.'+(block.lang ?? 'js'))
    }
    for (const block of descriptor.styles) {
      if (block.src) add(block.src)
      css(block.content)
    }
  } else if (/\.(css|scss|less)$/.test(file)) css(text)
  else module(text,file)
  return edges
}

function exported(pkg:Package, key:string) {
  if (!pkg.exports || pkg.exports.includes(key)) return true
  if (pkg.excludedExports?.includes(key)) return false
  // Node resolves exact keys first, then the longest matching pattern prefix
  // and finally the longest pattern. A more specific null target stays private.
  const patterns = [...pkg.exports,...pkg.excludedExports ?? []].filter(rule => {
    const [start,end] = rule.split('*')
    return end !== undefined && key.length >= rule.length && key.startsWith(start) && key.endsWith(end)
  })
  patterns.sort((a,b) => b.indexOf('*')-a.indexOf('*') || b.length-a.length)
  return pkg.exports.includes(patterns[0])
}

function checkEdge(file:string, spec:string, owner:Package, target:Package, path?:string) {
  if (fixture.test(file)) return
  if (/^(?:@storybook\/|storybook(?:\/|$)|@histoire\/|histoire(?:\/|$))/.test(spec))
    throw new Error('Explorer tooling belongs in a story or test')
  if (path && fixture.test(path)) throw new Error('Production imports a story or test')
  if (owner.path === target.path) return
  if (target.application && !owner.application) throw new Error('A library cannot import an application')
  if (spec.startsWith('.')) throw new Error('Use a public package export instead of a cross-package path')
  // The project configured this route between its packages. It still needs review.
  if (path) return
  if (!owner.dependencies.includes(target.name)) throw new Error('Undeclared runtime dependency on ' + target.name)
  const key = '.'+spec.slice(target.name.length)
  if (!exported(target,key) || (!target.exports && /^\.\/src\//.test(key))) throw new Error('Private package entry ' + spec)
}

export async function analyze(base:string, result:string | undefined, input:Input) {
  const {scope,validateOnly} = input
  const stories = scope.kind==='story'
  const packages = (await discover(base,true)).packages.sort((a,b)=>b.path.length-a.path.length)
  const owner = (path:string) => packages.find(pkg => inPath(path,pkg.path))!
  const changed = new Set(input.changes ?? scope.paths)
  const modules = new Set(packages.flatMap(pkg => pkg.modules!.map(file => join(pkg.path,file))))
  const candidate = result ? (await discover(result,true)).packages : packages
  const after = new Set(candidate.flatMap(pkg => pkg.modules!.map(file => join(pkg.path,file))))
  const warnings = new Set<string>()
  const errors = new Set<string>()
  const consumers = new Map<string,Set<string>>()
  const touched = new Set([...changed].map(file => owner(file)))
  const sources = [...new Set([...modules,...after])]
  const files = validateOnly ? [...changed].filter(file => sourceFile.test(file)) : sources
  const exists = (file:string) => after.has(file) || modules.has(file)
  const resolveAlias = aliases(base,packages,exists)
  const unresolved = new Map<string,Set<string>>()
  let dependencyChange = false
  for (const file of files) {
    const pkg = owner(file)
    if (stories && !touched.has(pkg)) continue
    const problem = (detail:string) => errors.add(file+' ('+pkg.name+'): '+detail)
    const edited = result && changed.has(file)
    if (edited && scope.story) {
      if (!modules.has(file) || !after.has(file)) problem('A named grant requires an existing story file')
      else try { checkStory(read(base,file),read(result,file),file,scope.story) }
      catch (error) { problem(String(error)) }
    }
    if (edited && !after.has(file) && !modules.has(file)) {
      problem('Unresolved package ownership')
      continue
    }
    let old:Edges = {imports:new Map(),uncertain:false,signatures:[]}
    let current = old
    try {
      if (modules.has(file)) old = imports(file,read(base,file))
      current = edited ? after.has(file) ? imports(file,read(result,file)) : current : old
    } catch {
      if (edited) problem('Cannot establish dependency boundaries. Review the module syntax.')
      else if (touched.has(pkg)) warnings.add('Check all of '+pkg.path+' because '+file+' could not be parsed')
      continue
    }
    if (edited && !fixture.test(file) && modules.has(file) &&
      JSON.stringify(current.signatures)!==JSON.stringify(old.signatures))
      warnings.add('Review the changed public interface in '+file+' with its consumers')
    if (current.uncertain && touched.has(pkg)) warnings.add('Dynamic dependency in '+file)
    for (const spec of new Set([...old.imports.keys(),...current.imports.keys()])) {
      const added = edited && (!old.imports.has(spec) || (current.imports.get(spec) && !old.imports.get(spec)))
      let target = pkg
      let referenced:string | undefined
      let path:string | undefined
      if (spec.startsWith('.')) {
        path = join(dirname(file),spec)
        if (path === '..' || path.startsWith('../')) {
          if (added) problem('Import escapes the repository: '+spec)
          continue
        }
        target = owner(path)
        referenced = resolveFile(path,exists)
        if (!referenced && changed.has(path)) referenced = path
        if (!referenced && added) warnings.add('Unresolved local dependency '+spec+' in '+file)
      } else {
        const name = spec.split('/').slice(0,spec.startsWith('@') ? 2 : 1).join('/')
        const matched = packages.filter(p => p.manifest && p.name === name)
        if (matched.length > 1 && added) problem('Ambiguous package '+name)
        const declared = (p:Package) => p.dependencies.includes(name) || p.development.includes(name)
        const external = isBuiltin(spec) || declared(pkg)
        if (matched.length === 1 && matched[0] !== pkg) target = matched[0]
        else {
          referenced = path = resolveAlias(file,spec,pkg)
          if (path) target = owner(path)
          else if (added && !external && !matched.length) warnings.add('Unresolved import or alias '+spec+' in '+file)
          else if (!external && !packages.some(p => inPath(file,p.path) && declared(p))) {
            if (!unresolved.has(spec)) unresolved.set(spec,new Set())
            unresolved.get(spec)!.add(file)
          }
        }
        if (added && !fixture.test(file) && pkg.development.includes(name) && !pkg.dependencies.includes(name))
          problem('Production imports development dependency '+name)
      }
      if (added) {
        try { checkEdge(file,spec,pkg,target,path) } catch (error) { problem(String(error)) }
        if (target !== pkg) dependencyChange = true
      }
      if (!validateOnly) {
        const key = referenced ?? (target !== pkg ? target.path : null)
        if (key) {
          if (!consumers.has(key)) consumers.set(key,new Set())
          consumers.get(key)!.add(file)
        }
      }
    }
  }
  if (errors.size) throw new Error([...errors].join('\n'))
  if (validateOnly) return {}
  const affected = new Set(touched)
  const found = new Set<string>()
  const pending = new Set(stories ? changed : [...changed,...[...touched].map(pkg=>pkg.path)])
  for (const path of pending) {
    for (const file of consumers.get(path) ?? []) {
      if (changed.has(file)) continue
      found.add(file)
      pending.add(file)
      const pkg = owner(file)
      affected.add(pkg)
      pending.add(pkg.path)
    }
  }
  // An alias can live in a bundler configuration that we never run. Say so when
  // it could name something affected, instead of leaving out its importer.
  for (const [spec,importers] of unresolved) {
    // "@/ui" cannot be an npm package. "@ui/button" can, so look only nearby.
    const alias = !/^(?:@[a-z\d][\w.-]*\/)?[a-z\d]/i.test(spec)
    const target = [...changed].find(path => resembles(spec,path))
    const indirect = alias && !target ? [...found].filter(path => resembles(spec,path)) : []
    let path:string | undefined
    const missed = [...importers].filter(file => {
      if (changed.has(file) || found.has(file)) return false
      const near = (path:string) => path !== file && owner(path) === owner(file)
      const named = target && (alias || near(target)) ? target : indirect.find(near)
      path ??= named
      return named
    })
    if (missed.length) warnings.add('Unresolved import '+spec+' in '+missed[0]+
      (missed.length > 1 ? ' and '+(missed.length-1)+' more' : '')+' may refer to '+path)
  }
  const facts = [...affected].map(({modules:_,...summary}) => summary)
  const instructions = packages.flatMap(pkg => pkg.instructions.map(file => join(pkg.path,file))).filter(file => {
    const dir = dirname(file.replace('.github/CODEOWNERS','CODEOWNERS'))
    return [...affected].some(pkg => inPath(pkg.path,dir)) || [...changed].some(path=>inPath(path,dir))
  })
  const planners = packages.filter(pkg => stories ? touched.has(pkg) : pkg.path==='.' || affected.has(pkg))
  const suggestedChecks = planners.flatMap(pkg => pkg.scripts.filter(script => stories
    ? /^(test|check|build|lint)[:-](storybook|stories|histoire)(?:[:-].+)?$/.test(script) && !pkg.scripts.includes(script+':ci')
    : /^(check(?:[-:]pr)?|build|lint|typecheck|type-check|format:check|test(?:[-:].+)?|check[:-].*(purity|boundar.*))$/.test(script))
    .filter(script => !/(?:watch|update|fix)(?:$|[:-])/.test(script))
    .map(script => ({script,cwd:pkg.path,origin:pkg.manifest})))
  const neighbors = new Set<string>()
  for (const pkg of affected) {
    for (const file of [...pkg.components,...pkg.stories,...pkg.tests]) {
      const path = join(pkg.path,file)
      if (changed.has(path)) continue
      if ([...changed].some(x => dirname(x) === dirname(path) || x.split('/').at(-1)?.split('.')[0] === file.split('/').at(-1)?.split('.')[0]))
        neighbors.add(path)
    }
  }
  return {
    packages:facts, instructions, adjacent:[...neighbors].slice(0,32),
    consumers:[...found].sort(), affectedPackages:[...affected].map(pkg => pkg.path).sort(),
    uncertainties:[...warnings], suggestedChecks,
    reviewRequired:scope.kind === 'shared' || dependencyChange || touched.size > 1 || warnings.size > 0 ||
      [...changed].some(file=>file === 'package.json' || file.endsWith('/package.json')),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const input:Input = JSON.parse(readFileSync(0,'utf8'))
    console.log(JSON.stringify(await analyze(process.argv[2],process.argv[3],input)))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
