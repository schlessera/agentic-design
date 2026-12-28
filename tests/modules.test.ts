// The Rust modules form layers. A module only uses modules that do not use it,
// directly or through others, and the saved data does not know the features.
import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import test from 'node:test'

// What a task is and where it is kept. Everything else is built on these.
const base = ['catalog','checkout','limits','logs','model','runs','runtime','scope','source','status','store']

type Source = { path: string, text: string }
type Use = { from: string, to: string, at: string }

const blank = (text: string) => text.replace(/[^\n]/g,' ')
const lineAt = (text: string, index: number) => text.slice(0,index).split('\n').length

/** The code without comments, text and tests. Lines keep their number. */
function code(source: string) {
  let text = source.replace(/\br(#*)"[\s\S]*?"\1|"(?:\\[\s\S]|[^"\\])*"|\/\/.*|\/\*[\s\S]*?\*\/|'(?:\\[^']+|\\'|[^'\\\n])'/g,blank)
  for (let start; (start = text.indexOf('#[cfg(test)]')) >= 0;) {
    let end = start, depth = 0
    do {
      if (text[end] === '{') depth++
      if (text[end] === '}' && --depth === 0) break
    } while (++end < text.length && (depth || text[end] !== ';'))
    text = text.slice(0,start) + blank(text.slice(start,end + 1)) + text.slice(end + 1)
  }
  return text
}

/** The first name of each path in `{a::{b, c}, d}`. */
function heads(text: string, open: number) {
  const names: [string,number][] = []
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++
    else if (text[i] === '}' && --depth === 0) break
    else if (depth === 1 && /\w/.test(text[i]) && /[{,]\s*$/.test(text.slice(open,i)))
      names.push([text.slice(i).match(/^\w+/)![0],i])
  }
  return names
}

const moduleOf = (path: string) => path.split('/')[0].replace(/\.rs$/,'')

/** `sources` have paths below `src`, such as `api/tasks.rs`. */
function check(sources: Source[]) {
  const files = sources.map(({ path, text }) => ({path, text:code(text), module:moduleOf(path)}))
  const modules = new Set(files.map(file => file.module))
  const uses: Use[] = [], problems: string[] = [], homes = new Map<string,Set<string>>()
  for (const { path, text, module } of files) {
    for (const [,name] of text.matchAll(/\b(?:struct|enum|trait|type|union)\s+(\w+)/g))
      homes.set(name,(homes.get(name) ?? new Set()).add(module))
    // `super` leads to the root from src/a.rs, and `super::super` from src/a/b.rs.
    const root = 'super::'.repeat(path.split('/').length)
    for (const match of text.matchAll(/(?<![\w:])(crate::|(?:super::)+)(?=(\w+|\{))/g)) {
      if (module === 'main' || match[1] !== 'crate::' && match[1] !== root) continue
      const next = match.index + match[0].length
      for (const [name,index] of match[2] === '{' ? heads(text,next) : [[match[2],next] as [string,number]]) {
        const at = `src/${path}:${lineAt(text,index)}`
        if (!modules.has(name) || name === 'main') problems.push(`${at} uses ${name} from main.rs. Move it to a module.`)
        else if (name !== module) uses.push({from:module,to:name,at})
      }
    }
  }
  for (const { path, text, module } of files)
    for (const match of text.matchAll(/^[ \t]*impl\b([^{;]*)\{/gm)) {
      const header = match[1].replace(/^<(?:[^<>]|<[^<>]*>)*>/,'')
      const name = header.match(/^\s*(\w+)/)?.[1]
      if (name && !/\bfor\s/.test(header) && !homes.get(name)?.has(module))
        problems.push(`src/${path}:${lineAt(text,match.index)} adds methods to ${name} outside its module. Callers then depend on ${module} unseen.`)
    }

  const reach = (from: string, seen = new Set<string>()) => {
    for (const use of uses) if (use.from === from && !seen.has(use.to)) reach(use.to,seen.add(use.to))
    return seen
  }
  const below = new Map([...modules].map(name => [name,reach(name)]))
  for (const { from, to, at } of uses) {
    if (below.get(to)!.has(from)) problems.push(`${at} makes a cycle: ${from} uses ${to}, which uses ${from}.`)
    else if (base.includes(from) && !base.includes(to)) problems.push(`${at} makes ${from} depend on ${to}, which is above it.`)
  }
  return {uses,problems:[...new Set(problems)]}
}

test('Rust modules have no dependency cycle and saved data does not depend on features', () => {
  const sources = globSync('src/**/*.rs').sort().map(path => ({
    path:path.slice('src/'.length), text:readFileSync(path,'utf8'),
  }))
  const { uses, problems } = check(sources)
  for (const name of base) assert(sources.some(source => moduleOf(source.path) === name),`Unknown module ${name}`)
  assert(uses.some(use => use.from === 'store' && use.to === 'model'))
  assert.deepEqual(problems,[])
})

test('the module check finds each form of dependency and ignores comments, text and tests', () => {
  const problems = (files: Record<string,string>) =>
    check(Object.entries(files).map(([path,text]) => ({path,text}))).problems.map(problem => problem.split('.rs:')[0])
  const jobs = 'use crate::store::Store;'
  for (const text of [
    'fn open() { crate::jobs::start() }',
    'use crate::{model::{Task, id}, jobs};',
    'use crate::{\n    model::Task,\n    jobs::{self, Jobs},\n};',
    'use super::jobs;',
    '#[cfg(test)]\nmod tests { fn a() { "}" } }\nuse crate::jobs;',
    `fn quote() -> char { '"' }\nuse crate::jobs; // "`,
  ]) assert.deepEqual(problems({'store.rs':text,'jobs.rs':jobs,'model.rs':''}),['src/store','src/jobs'],text)
  assert.deepEqual(problems({'store/inbox.rs':'use super::super::jobs;','store.rs':'','jobs.rs':jobs}),['src/store/inbox','src/jobs'])
  for (const text of [
    '// crate::jobs\n/* crate::jobs */ const A: &str = "crate::jobs";\nconst B: &str = r#"crate::jobs "quoted""#;',
    '#[cfg(test)]\nmod tests {\n    use crate::jobs;\n    fn a() { if true {} }\n}',
    '#[cfg(test)]\nuse crate::{jobs};',
    'mod jobs;\nuse self::jobs::start;',
  ]) assert.deepEqual(problems({'store.rs':text,'jobs.rs':jobs}),[],text)
  // A longer cycle, a use of a feature without a cycle, and hidden dependencies.
  assert.equal(problems({'a.rs':'use crate::b;','b.rs':'use crate::c;','c.rs':'use crate::a;'}).length,3)
  assert.deepEqual(problems({'store.rs':'use crate::jobs;','jobs.rs':''}),['src/store'])
  assert.deepEqual(problems({'jobs.rs':'fn a() { crate::worker("a") }','main.rs':'use crate::jobs;'}),['src/jobs'])
  const model = 'pub struct Task;\nimpl Task {}\nimpl<S> Index<S> for Task\nwhere S: Eq {}'
  assert.deepEqual(problems({'model.rs':model,'model/rules.rs':'impl Task {}'}),[])
  assert.deepEqual(problems({'model.rs':model,'jobs.rs':'use crate::model::Task;\nimpl Drop for Job {}\nimpl Task {}'}),['src/jobs'])
})
