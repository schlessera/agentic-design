// Parse with the bundled compiler. Do not evaluate a story or load the target's
// plugins, tsconfig, Babel configuration or framework installation.
import { babelParse, parse as parseVue, walkIdentifiers } from 'vue/compiler-sfc'
import type { ImportDeclaration, Node } from '@babel/types'
import type { TemplateChildNode } from '@vue/compiler-core'

type Range = { start:number; end:number }
type Selection = { shared:string; selected:string; bindings:Map<string,string>; writes:Set<string> }

const SKIP_KEYS = new Set(['loc','extra','leadingComments','trailingComments','innerComments','comments','tokens'])
const TS_NO_JSX = /\.[mc]?ts$/
const OBJECT_WRITE_METHODS = new Set(['assign','defineProperty','defineProperties'])
const ARRAY_WRITE_METHODS = new Set(['push','pop','shift','unshift','splice','sort','reverse','fill'])
const STORY_TEST_MODULES = new Set(['storybook/test','@storybook/test','@storybook/testing-library'])

export function parseModule(source:string, path:string) {
  return babelParse(source, {
    sourceType:'unambiguous',
    plugins: TS_NO_JSX.test(path)
      ? ['decorators-legacy','importAttributes','typescript']
      : ['decorators-legacy','importAttributes','jsx','typescript'],
  }).program
}

export function walk(node:Node, visit:(node:Node) => void) {
  visit(node)
  const record = node as unknown as Record<string, unknown>
  for (const key in record) {
    if (SKIP_KEYS.has(key)) continue
    const child = record[key]
    if (!child || typeof child !== 'object') continue
    if (Array.isArray(child)) {
      for (let i = 0; i < child.length; i++) {
        const item = child[i]
        if (item && typeof item === 'object' && typeof (item as {type?: unknown}).type === 'string') {
          walk(item as Node, visit)
        }
      }
    } else if (typeof (child as {type?: unknown}).type === 'string') {
      walk(child as Node, visit)
    }
  }
}

function slice(node:Node, offset=0):Range {
  if (node.start == null || node.end == null) throw new Error('Unresolved declaration')
  return {start:node.start + offset,end:node.end + offset}
}

function bindingsOf(node:ImportDeclaration, bindings:Map<string,string>) {
  for (const specifier of node.specifiers) {
    const imported = specifier.type === 'ImportSpecifier'
      ? [specifier.importKind,specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value]
      : specifier.type
    bindings.set(specifier.local.name,JSON.stringify([node.source.value,node.importKind,imported]))
  }
}

// A selected initializer or play function can write through a shared binding
// even when the sibling declaration is textually unchanged.
function writtenBinding(node:Node) {
  let target:Node | undefined
  if (node.type === 'AssignmentExpression') target = node.left
  else if (node.type === 'UpdateExpression' || (node.type === 'UnaryExpression' && node.operator === 'delete'))
    target = node.argument
  else if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression') {
    const {object,property,computed} = node.callee
    const method = !computed && property.type === 'Identifier' ? property.name :
      property.type === 'StringLiteral' ? property.value : ''
    if (object.type === 'Identifier' && object.name === 'Object' &&
      OBJECT_WRITE_METHODS.has(method)) target = node.arguments[0]
    else if (ARRAY_WRITE_METHODS.has(method)) target = object
  }
  while (target?.type === 'MemberExpression' || target?.type === 'TSAsExpression' || target?.type === 'TSNonNullExpression')
    target = target.type === 'MemberExpression' ? target.object : target.expression
  if (target?.type === 'Identifier') return target
}

function example(source:string, path:string, name:string):Selection {
  const ranges:Range[] = []
  const bindings = new Map<string,string>()
  const writes = new Set<string>()
  let selected = ''
  const collectWrites = (node:Node) => walkIdentifiers(node,(id,_parent,ancestors,_reference,local) => {
    if (!local && ancestors.some(parent => writtenBinding(parent) === id)) writes.add(id.name)
  },true)
  const select = (span:Range, node?:Node) => {
    if (selected) throw new Error('Ambiguous story or variant ' + name)
    selected = source.slice(span.start,span.end)
    ranges.push(span)
    if (node) collectWrites(node)
  }
  const storybook = path.includes('.stories.')
  const module = (text:string, offset=0) => {
    const program = parseModule(text,path)
    for (const node of program.body) {
      // Only a named import from existing story tooling can be added to a
      // named grant. Other imports, including side effects, are shared setup.
      if (node.type === 'ImportDeclaration' && node.specifiers.length &&
        STORY_TEST_MODULES.has(node.source.value) &&
        !node.attributes?.length && node.specifiers.every(s => s.type === 'ImportSpecifier')) {
        bindingsOf(node,bindings)
        ranges.push(slice(node,offset))
      }
      if (!storybook || node.type !== 'ExportNamedDeclaration') continue
      const decl = node.declaration
      const id = decl?.type === 'VariableDeclaration' && decl.kind === 'const' && decl.declarations.length === 1
        ? decl.declarations[0].id : decl?.type === 'FunctionDeclaration' ? decl.id : null
      if (id?.type !== 'Identifier' || id.name !== name) continue
      const span = slice(node,offset)
      // Storybook displays an export's own JSDoc. Babel also attaches earlier
      // comments and the previous declaration's trailing comments to this node.
      const doc = node.leadingComments?.at(-1)
      if (doc?.type === 'CommentBlock' && doc.value.startsWith('*') && doc.start != null && doc.end != null &&
          !text.slice(text.lastIndexOf('\n',doc.start-1)+1,doc.start).trim() &&
          /^[ \t]*(?:\r?\n[ \t]*)?$/.test(text.slice(doc.end,node.start!))) span.start = offset+doc.start
      select(span,node)
    }
    if (!storybook && !path.endsWith('.vue')) walk(program,node => {
      if (node.type !== 'JSXElement') return
      const {name:tag,attributes} = node.openingElement
      if (tag.type === 'JSXIdentifier' && tag.name === 'Variant' && attributes.some(a =>
        a.type === 'JSXAttribute' && a.name.name === 'id' && a.value?.type === 'StringLiteral' && a.value.value === name))
        select(slice(node),node)
    })
  }
  if (path.endsWith('.vue')) {
    const {descriptor,errors} = parseVue(source,{filename:path})
    if (errors.length || storybook || !descriptor.template?.ast) throw new Error('Expected a native Histoire template')
    const variants = (nodes:TemplateChildNode[], inside=false) => {
      for (const node of nodes) {
        if (node.type !== 1) continue
        const match = node.tag === 'Variant' && node.props.some(p => p.type === 6 && p.name === 'id' && p.value?.content === name)
        if (match) select({start:node.loc.start.offset,end:node.loc.end.offset})
        if (inside || match) {
          for (const prop of node.props) {
            if (prop.type === 7 && prop.exp?.type === 4 && prop.exp.ast) collectWrites(prop.exp.ast)
          }
        }
        variants(node.children,inside || match)
      }
    }
    variants(descriptor.template.ast.children)
    for (const block of [descriptor.script,descriptor.scriptSetup]) if (block) module(block.content,block.loc.start.offset)
  } else module(source)
  let end = 0
  let shared = ''
  for (const range of ranges.sort((a,b) => a.start-b.start)) {
    const lineStart = source.lastIndexOf('\n',range.start-1)+1
    const lineEnd = source.indexOf('\n',range.end)
    const wholeLine = lineStart>=end && lineEnd>=0 && !source.slice(lineStart,range.start).trim() &&
      !source.slice(range.end,lineEnd).trim()
    shared += source.slice(end,wholeLine ? lineStart : range.start)
    end = wholeLine ? lineEnd+1 : range.end
  }
  shared += source.slice(end)
  return {shared:shared.trim(),selected,bindings,writes}
}

function mentions(source:string, name:string) {
  return source.split(/[^\p{ID_Continue}$]+/u).includes(name)
}

export function checkStory(before:string, after:string, path:string, name:string) {
  const base = example(before,path,name)
  const next = example(after,path,name)
  if (!next.selected || next.selected === base.selected) throw new Error('Change only the named story or variant ' + name)
  if (base.shared !== next.shared) throw new Error('A sibling example or shared setup changed outside ' + name)
  if (path.includes('.stories.') && mentions(next.shared,name))
    throw new Error('Shared code references ' + name + '. Review its consumers before expanding scope.')
  if (next.writes.size) throw new Error('A named example cannot mutate shared binding ' + [...next.writes].join(', '))
  for (const [binding,identity] of base.bindings) {
    if (next.bindings.get(binding) !== identity) throw new Error('Shared import changed: ' + binding)
  }
  for (const binding of next.bindings.keys()) {
    if (!base.bindings.has(binding) && (!mentions(next.selected,binding) || mentions(next.shared,binding)))
      throw new Error('Unexpected shared import: ' + binding)
  }
}
