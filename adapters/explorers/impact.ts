// Local, static input analysis. All decisions about changes use the baseline's
// package boundaries. A candidate cannot relax those rules by editing a manifest.
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse as parseVue } from 'vue/compiler-sfc'
import { resembles } from './aliases.ts'
import { type Explorer, type Framework, type Package } from './discover.ts'
import { checkStory, parseModule, walk } from './story-scope.ts'

type Scope = {kind:string; paths:string[]; story?:string}
type Input = {scope:Scope; changes?:string[]; validateOnly?:boolean}
type Edges = {imports:Map<string,boolean>; importSpecs:string[]; uncertain:boolean; signatures:string[]}

const sourceFile = /\.(?:[mc]?[jt]sx?|vue|css|scss|less)$/
const jsxFile = /\.[jt]sx$/
const fixture = /(?:^|\/)(?:__tests__|tests?|stories|\.storybook)\/|\.(?:stories|story|test|spec)(?:\.|$)/
const ignoredDirs = new Set(['node_modules','coverage','dist','build','target','storybook-static','histoire-dist','__snapshots__','vendor','cache','out'])
const vueMacros = new Set(['defineProps','defineEmits','defineModel','defineSlots','defineExpose'])
const EMPTY_SPECS: string[] = []
const EMPTY_EDGES: Edges = { imports: new Map(), importSpecs: EMPTY_SPECS, uncertain: false, signatures: [] }
const EMPTY_PKGS: Package[] = []
const builtinCache = new Map<string, boolean>()

function isBuiltinCached(spec: string): boolean {
  let hit = builtinCache.get(spec)
  if (hit === undefined) {
    hit = isBuiltin(spec)
    if (builtinCache.size < 1024) builtinCache.set(spec, hit)
  }
  return hit
}

const storyRe = /\.(?:stories|story)\.(?:[mc]?[jt]sx?|vue|mdx)$/
const histoireRe = /^histoire\.config\.[cm]?[jt]s$/
const toolRe = /^(react|react-dom|vue|storybook|histoire|@storybook\/(?:react|vue3)(?:-vite)?|@histoire\/plugin-(?:vue|react)|vite|typescript|vitest|jest|playwright|@playwright\/test)$/
const instructionNames = new Set(['AGENTS.md','CLAUDE.md','CONTRIBUTING.md','README.md','CODEOWNERS','.editorconfig'])
function classifyExt(name: string, dot: number): number {
  // Returns: 0 = not module, 1 = module (non-component), 2 = component (tsx/jsx/vue)
  const len = name.length - dot - 1
  if (len === 2) {
    const c1 = name.charCodeAt(dot + 1)
    const c2 = name.charCodeAt(dot + 2)
    return ((c1 === 116 || c1 === 106) && c2 === 115) ? 1 : 0 // ts / js
  }
  if (len === 3) {
    const c1 = name.charCodeAt(dot + 1)
    const c2 = name.charCodeAt(dot + 2)
    const c3 = name.charCodeAt(dot + 3)
    if ((c1 === 116 || c1 === 106) && c2 === 115 && c3 === 120) return 2 // tsx / jsx
    if (c1 === 118 && c2 === 117 && c3 === 101) return 2 // vue
    if (c1 === 99 && c2 === 115 && c3 === 115) return 1 // css
    if ((c1 === 109 || c1 === 99) && (c2 === 116 || c2 === 106) && c3 === 115) return 1 // mts/cts/mjs/cjs
    return 0
  }
  if (len === 4) {
    const c1 = name.charCodeAt(dot + 1)
    const c2 = name.charCodeAt(dot + 2)
    const c3 = name.charCodeAt(dot + 3)
    const c4 = name.charCodeAt(dot + 4)
    if ((c1 === 115 && c2 === 99 && c3 === 115 && c4 === 115) ||
        (c1 === 108 && c2 === 101 && c3 === 115 && c4 === 115)) return 1 // scss / less
    if ((c1 === 109 || c1 === 99) && (c2 === 116 || c2 === 106) && c3 === 115 && c4 === 120) return 1 // mtsx/ctsx/mjsx/cjsx
  }
  return 0
}
const testFileRe = /\.(test|spec)\.[mc]?[jt]sx?$/
const testDotRe = /\.(?:test|spec)\./
const explorerDevRe = /^(?:histoire|storybook)\b/
const semverRe = /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/
const lockPriority = new Map<string, number>([
  ['bun.lock', 0],
  ['bun.lockb', 1],
  ['pnpm-lock.yaml', 2],
  ['yarn.lock', 3],
  ['npm-shrinkwrap.json', 4],
  ['package-lock.json', 5],
])

// Fast ASCII collation table matching en-US String.prototype.localeCompare
// without triggering cold ICU table initialization on ASCII filenames.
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

function comparePathSegments(a: string, b: string): number {
  if (a === b) return 0
  let ai = 0, bi = 0
  const alen = a.length, blen = b.length
  while (ai < alen && bi < blen) {
    const aslash = a.indexOf('/', ai)
    const bslash = b.indexOf('/', bi)
    const aend = aslash === -1 ? alen : aslash
    const bend = bslash === -1 ? blen : bslash
    const cmp = compareNames(a.slice(ai, aend), b.slice(bi, bend))
    if (cmp !== 0) return cmp
    ai = aend + 1
    bi = bend + 1
  }
  return alen - blen
}

const RESOLVE_SUFFIXES = ['.tsx','.ts','.jsx','.js','.vue','.css','.scss','.less','.mts','.cts','.mjs','.cjs','.d.ts',
  '/index.ts','/index.tsx','/index.js','/index.jsx','/index.vue']

function stripJsExt(path: string): string {
  const dot = path.lastIndexOf('.')
  if (dot === -1) return path
  const slash = path.lastIndexOf('/')
  if (dot < slash) return path
  const extLen = path.length - dot
  if (extLen === 3 && path.charCodeAt(dot + 1) === 106 && path.charCodeAt(dot + 2) === 115) {
    return path.slice(0, dot) // .js
  }
  if (extLen === 4) {
    const c1 = path.charCodeAt(dot + 1)
    const c2 = path.charCodeAt(dot + 2)
    const c3 = path.charCodeAt(dot + 3)
    if ((c1 === 106 && c2 === 115 && c3 === 120) || // .jsx
        ((c1 === 109 || c1 === 99) && c2 === 106 && c3 === 115)) { // .mjs / .cjs
      return path.slice(0, dot)
    }
  }
  if (extLen === 5) {
    const c1 = path.charCodeAt(dot + 1)
    if ((c1 === 109 || c1 === 99) && path.charCodeAt(dot + 2) === 106 &&
        path.charCodeAt(dot + 3) === 115 && path.charCodeAt(dot + 4) === 120) {
      return path.slice(0, dot) // .mjsx / .cjsx
    }
  }
  return path
}

function fastResolveFile(
  path: string,
  exists: (file: string) => boolean,
  cache: Map<string, string | undefined>,
  moduleSet?: Set<string>,
): string | undefined {
  const cached = cache.get(path)
  if (cached !== undefined || cache.has(path)) return cached
  let found: string | undefined
  if (moduleSet) {
    if (moduleSet.has(path)) {
      found = path
    } else {
      const stem = stripJsExt(path)
      for (let i = 0; i < RESOLVE_SUFFIXES.length; i++) {
        const candidate = stem + RESOLVE_SUFFIXES[i]
        if (moduleSet.has(candidate)) {
          found = candidate
          break
        }
      }
    }
  } else if (exists(path)) {
    found = path
  } else {
    const stem = stripJsExt(path)
    for (let i = 0; i < RESOLVE_SUFFIXES.length; i++) {
      const candidate = stem + RESOLVE_SUFFIXES[i]
      if (exists(candidate)) {
        found = candidate
        break
      }
    }
  }
  cache.set(path, found)
  return found
}

// Content-addressed cache of extracted Edges split by (file kind, parse mode)
// so cache lookups key directly on `text` with zero string concatenation.
const MAX_EDGE_CACHE = 8000
const MAX_CACHEABLE_BYTES = 256 * 1024
const edgeBuckets: Map<string, Edges>[] = Array.from({ length: 12 }, () => new Map<string, Edges>())
let edgeCacheTotal = 0

function fileKindIdx(file: string): number {
  const len = file.length
  const dot = file.lastIndexOf('.')
  if (dot === -1) return 3
  const extLen = len - dot - 1
  if (extLen === 2) {
    // .ts
    if (file.charCodeAt(dot + 1) === 116 && file.charCodeAt(dot + 2) === 115) return 2
    return 3
  }
  if (extLen === 3) {
    const c1 = file.charCodeAt(dot + 1)
    const c2 = file.charCodeAt(dot + 2)
    const c3 = file.charCodeAt(dot + 3)
    if (c1 === 118 && c2 === 117 && c3 === 101) return 0 // vue
    if (c1 === 99 && c2 === 115 && c3 === 115) return 1 // css
    if ((c1 === 109 || c1 === 99) && c2 === 116 && c3 === 115) return 2 // mts / cts
    return 3
  }
  if (extLen === 4) {
    const c1 = file.charCodeAt(dot + 1)
    const c2 = file.charCodeAt(dot + 2)
    const c3 = file.charCodeAt(dot + 3)
    const c4 = file.charCodeAt(dot + 4)
    if ((c1 === 115 && c2 === 99 && c3 === 115 && c4 === 115) ||
        (c1 === 108 && c2 === 101 && c3 === 115 && c4 === 115)) return 1 // scss / less
  }
  return 3
}

function isJsxFile(file: string): boolean {
  const len = file.length
  return len >= 4 && file.charCodeAt(len - 4) === 46 &&
    file.charCodeAt(len - 1) === 120 && file.charCodeAt(len - 2) === 115 &&
    (file.charCodeAt(len - 3) === 116 || file.charCodeAt(len - 3) === 106)
}

function setCachedEdges(bucketIdx: number, text: string, edges: Edges) {
  if (edgeCacheTotal >= MAX_EDGE_CACHE) {
    let drop = MAX_EDGE_CACHE >> 3
    for (let i = 0; i < edgeBuckets.length && drop > 0; i++) {
      const b = edgeBuckets[i]
      for (const k of b.keys()) {
        b.delete(k)
        edgeCacheTotal--
        if (--drop <= 0) break
      }
    }
  }
  const bucket = edgeBuckets[bucketIdx]
  if (!bucket.has(text)) edgeCacheTotal++
  bucket.set(text, edges)
}

const inPath = (file:string, folder:string) => folder === '.' || file === folder || file.startsWith(folder+'/')

function fastDirname(p: string): string {
  const slash = p.lastIndexOf('/')
  return slash === -1 ? '.' : slash === 0 ? '/' : p.slice(0, slash)
}

function joinRelative(dir: string, spec: string): string {
  const len = spec.length
  if (len > 2 && spec.charCodeAt(len - 1) !== 47) {
    const c1 = spec.charCodeAt(1)
    if (c1 === 47 /* ./ */ && !spec.includes('..') && !spec.includes('//') && spec.indexOf('/.', 2) === -1) {
      return dir === '.' ? spec.slice(2) : dir + '/' + spec.slice(2)
    }
    if (c1 === 46 && len > 3 && spec.charCodeAt(2) === 47 /* ../ */ && dir !== '.' &&
        spec.indexOf('..', 3) === -1 && !spec.includes('//') && spec.indexOf('/.', 3) === -1) {
      const slash = dir.lastIndexOf('/')
      const tail = spec.slice(3)
      return slash === -1 ? tail : dir.slice(0, slash) + '/' + tail
    }
  }
  return join(dir, spec)
}

function addEdge(importsMap: Map<string, boolean>, spec: string, typeOnly = false) {
  // Keep the strongest edge when a module supplies both types and values.
  importsMap.set(spec, !typeOnly || importsMap.get(spec) === true)
}

function scanCss(content: string, importsMap: Map<string, boolean>) {
  if (!content.includes('@')) return
  for (const match of content.matchAll(/@(?:import|use|forward)\s+(?:url\(\s*)?['"]([^'"]+)['"]/g)) {
    addEdge(importsMap, match[1])
  }
}

// Fast single-pass JS/TS/JSX/TSX import/export scanner for unedited files.
// Uses flat reusable module-level state (zero per-call closure allocations) and
// a 128-entry ASCII char-class table for fast V8 startup & execution.
// Returns false whenever any construct is ambiguous, dynamic, or syntactically
// suspicious so the caller falls back to full Babel AST parsing.
const T_EOF = 0
const T_IDENT = 1
const T_STR = 2
const T_PUNCT = 3
const T_OTHER = 4
const P_ARROW = 1001
const P_OPT_CHAIN = 1002
const P_INC_DEC = 1003
const P_JSX_CLOSE = 1004
const P_JSX_SELF_CLOSE = 1005
const P_SPREAD = 1006
const JSX_DYNAMIC_RE = /\b(?:require|import)\s*\(/

// Bit flags: 1 = whitespace, 2 = ident start, 4 = ident part, 8 = digit
const CC_WS = 1
const CC_ID_START = 2
const CC_ID_PART = 4
const CC_DIGIT = 8
const CHAR_CLASS = new Uint8Array(128)
{
  CHAR_CLASS[9] = CC_WS
  CHAR_CLASS[10] = CC_WS
  CHAR_CLASS[11] = CC_WS
  CHAR_CLASS[12] = CC_WS
  CHAR_CLASS[13] = CC_WS
  CHAR_CLASS[32] = CC_WS
  CHAR_CLASS[36] = CC_ID_START | CC_ID_PART // $
  CHAR_CLASS[95] = CC_ID_START | CC_ID_PART // _
  for (let i = 48; i <= 57; i++) CHAR_CLASS[i] = CC_DIGIT | CC_ID_PART
  for (let i = 65; i <= 90; i++) CHAR_CLASS[i] = CC_ID_START | CC_ID_PART
  for (let i = 97; i <= 122; i++) CHAR_CLASS[i] = CC_ID_START | CC_ID_PART
}

function isRegexPrecedingWord(code: string, start: number, end: number): boolean {
  const wlen = end - start
  if (wlen < 2 || wlen > 10) return false
  const c0 = code.charCodeAt(start)
  switch (wlen) {
    case 2:
      return (c0 === 105 && code.charCodeAt(start + 1) === 110) || // in
        (c0 === 111 && code.charCodeAt(start + 1) === 102) || // of
        (c0 === 100 && code.charCodeAt(start + 1) === 111) // do
    case 3:
      return c0 === 110 && code.charCodeAt(start + 1) === 101 && code.charCodeAt(start + 2) === 119 // new
    case 4:
      return (c0 === 99 && code.startsWith('case', start)) ||
        (c0 === 118 && code.startsWith('void', start)) ||
        (c0 === 101 && code.startsWith('else', start))
    case 5:
      return (c0 === 116 && code.startsWith('throw', start)) ||
        (c0 === 121 && code.startsWith('yield', start)) ||
        (c0 === 97 && code.startsWith('await', start))
    case 6:
      return (c0 === 114 && code.startsWith('return', start)) ||
        (c0 === 116 && code.startsWith('typeof', start)) ||
        (c0 === 100 && code.startsWith('delete', start)) ||
        (c0 === 101 && code.startsWith('export', start))
    case 7:
      return c0 === 100 && code.startsWith('default', start)
    case 10:
      return c0 === 105 && code.startsWith('instanceof', start)
    default:
      return false
  }
}

function isRequireDeclPrefix(code: string, start: number, end: number): boolean {
  const wlen = end - start
  if (wlen < 3 || wlen > 9) return false
  const c0 = code.charCodeAt(start)
  switch (wlen) {
    case 3:
      return (c0 === 103 && code.startsWith('get', start)) ||
        (c0 === 115 && code.startsWith('set', start))
    case 5:
      return c0 === 97 && code.startsWith('async', start)
    case 6:
      return (c0 === 115 && code.startsWith('static', start)) ||
        (c0 === 112 && code.startsWith('public', start))
    case 7:
      return c0 === 112 && code.startsWith('private', start)
    case 8:
      return (c0 === 102 && code.startsWith('function', start)) ||
        (c0 === 114 && code.startsWith('readonly', start)) ||
        (c0 === 111 && code.startsWith('override', start)) ||
        (c0 === 97 && code.startsWith('abstract', start))
    case 9:
      return c0 === 112 && code.startsWith('protected', start)
    default:
      return false
  }
}

function isWord(code: string, start: number, end: number, word: string): boolean {
  return end - start === word.length && code.startsWith(word, start)
}

function isIdentPart(c: number): boolean {
  return c < 128
    ? (CHAR_CLASS[c] & CC_ID_PART) !== 0
    : c !== 0x00a0 && c !== 0xfeff && c !== 0x2028 && c !== 0x2029
}

// Reusable synchronous JS lexer state (no per-call closure or array allocations).
const sc = {
  code: '',
  len: 0,
  isJsx: false,
  pos: 0,
  stack: [] as number[],
  regexAllowed: true,
  prevWasRBrace: false,
  prevKind: T_EOF as number,
  prevCh: 0,
  prevStart: 0,
  prevEnd: 0,
  tokKind: T_EOF as number,
  tokStart: 0,
  tokEnd: 0,
  tokCh: 0,
  tokHasEscape: false,
  syntaxError: false,
}

function scScanTemplateBody(startPos: number): number {
  const code = sc.code
  const len = sc.len
  let i = startPos
  while (i < len) {
    const c = code.charCodeAt(i)
    if (c === 92) {
      i += 2
      continue
    }
    if (c === 96) {
      sc.regexAllowed = false
      sc.prevWasRBrace = false
      return i + 1
    }
    if (c === 36 && i + 1 < len && code.charCodeAt(i + 1) === 123) {
      sc.stack.push(96)
      sc.regexAllowed = true
      sc.prevWasRBrace = false
      return i + 2
    }
    i++
  }
  sc.syntaxError = true
  return len
}

function scNextToken(expectSpec = false): number {
  sc.prevKind = sc.tokKind
  sc.prevCh = sc.tokCh
  sc.prevStart = sc.tokStart
  sc.prevEnd = sc.tokEnd
  const wasRBrace = sc.prevWasRBrace
  sc.prevWasRBrace = false

  const code = sc.code
  const len = sc.len
  const isJsx = sc.isJsx
  let pos = sc.pos

  while (pos < len) {
    const c = code.charCodeAt(pos)
    // Fast ASCII classification
    if (c < 128) {
      const cls = CHAR_CLASS[c]
      if (cls === CC_WS) {
        pos++
        continue
      }
      if ((cls & CC_ID_START) !== 0) {
        sc.tokStart = pos
        pos++
        while (pos < len) {
          const ch = code.charCodeAt(pos)
          if (ch < 128 ? (CHAR_CLASS[ch] & CC_ID_PART) !== 0 : isIdentPart(ch)) pos++
          else break
        }
        sc.pos = pos
        sc.tokKind = T_IDENT
        sc.tokEnd = pos
        sc.tokCh = 0
        sc.regexAllowed = isRegexPrecedingWord(code, sc.tokStart, pos)
        return T_IDENT
      }
      // String literals
      if (c === 39 || c === 34) {
        sc.tokStart = pos
        sc.tokHasEscape = false
        pos++
        let closed = false
        while (pos < len) {
          const ch = code.charCodeAt(pos)
          if (ch === 92) {
            sc.tokHasEscape = true
            if (pos + 1 >= len) break
            if (code.charCodeAt(pos + 1) === 13 && pos + 2 < len && code.charCodeAt(pos + 2) === 10) pos += 3
            else pos += 2
            continue
          }
          if (ch === c) {
            pos++
            closed = true
            break
          }
          if (ch === 10 || ch === 13) break
          pos++
        }
        sc.pos = pos
        if (!closed) {
          sc.syntaxError = true
          sc.tokKind = T_EOF
          return T_EOF
        }
        sc.tokKind = T_STR
        sc.tokEnd = pos
        sc.tokCh = 0
        if (isJsx && !expectSpec && c === 39) {
          const raw = code.slice(sc.tokStart + 1, pos - 1)
          if (raw.includes('import ') || raw.includes('export ') || raw.includes('require(') || raw.includes('import(')) {
            sc.syntaxError = true
            sc.tokKind = T_EOF
            return T_EOF
          }
        }
        sc.regexAllowed = false
        return T_STR
      }
      // Brackets & template continuations
      if (c === 40 || c === 91 || c === 123) {
        sc.stack.push(c)
        sc.tokKind = T_PUNCT
        sc.tokStart = pos
        sc.pos = sc.tokEnd = pos + 1
        sc.tokCh = c
        sc.regexAllowed = true
        return T_PUNCT
      }
      if (c === 41 || c === 93) {
        const expected = c === 41 ? 40 : 91
        if (sc.stack.pop() !== expected) {
          sc.syntaxError = true
          sc.pos = pos
          sc.tokKind = T_EOF
          return T_EOF
        }
        sc.tokKind = T_PUNCT
        sc.tokStart = pos
        sc.pos = sc.tokEnd = pos + 1
        sc.tokCh = c
        sc.regexAllowed = false
        return T_PUNCT
      }
      if (c === 125) {
        const open = sc.stack.pop()
        if (open === 96) {
          sc.tokStart = pos
          pos = scScanTemplateBody(pos + 1)
          sc.pos = pos
          if (sc.syntaxError) { sc.tokKind = T_EOF; return T_EOF }
          sc.tokKind = T_OTHER
          sc.tokEnd = pos
          sc.tokCh = 0
          return T_OTHER
        }
        if (open !== 123) {
          sc.syntaxError = true
          sc.pos = pos
          sc.tokKind = T_EOF
          return T_EOF
        }
        sc.tokKind = T_PUNCT
        sc.tokStart = pos
        sc.pos = sc.tokEnd = pos + 1
        sc.tokCh = 125
        sc.regexAllowed = false
        sc.prevWasRBrace = true
        return T_PUNCT
      }
      // Slash: comment, regex, JSX />, or division
      if (c === 47) {
        const next = pos + 1 < len ? code.charCodeAt(pos + 1) : 0
        if (next === 47) {
          if (isJsx && pos > 0 && code.charCodeAt(pos - 1) === 58) {
            sc.syntaxError = true
            sc.pos = pos
            sc.tokKind = T_EOF
            return T_EOF
          }
          pos += 2
          while (pos < len) {
            const ch = code.charCodeAt(pos)
            if (ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029) break
            pos++
          }
          continue
        }
        if (next === 42) {
          pos += 2
          let closed = false
          while (pos + 1 < len) {
            if (code.charCodeAt(pos) === 42 && code.charCodeAt(pos + 1) === 47) {
              pos += 2
              closed = true
              break
            }
            pos++
          }
          if (!closed) {
            sc.syntaxError = true
            sc.pos = pos
            sc.tokKind = T_EOF
            return T_EOF
          }
          continue
        }
        if (isJsx && next === 62) {
          sc.tokKind = T_PUNCT
          sc.tokCh = P_JSX_SELF_CLOSE
          sc.tokStart = pos
          sc.pos = sc.tokEnd = pos + 2
          sc.regexAllowed = false
          return T_PUNCT
        }
        if (wasRBrace) {
          sc.syntaxError = true
          sc.pos = pos
          sc.tokKind = T_EOF
          return T_EOF
        }
        if (sc.regexAllowed) {
          sc.tokStart = pos
          pos++
          let inClass = false
          let closed = false
          while (pos < len) {
            const ch = code.charCodeAt(pos)
            if (ch === 92) {
              if (pos + 1 >= len) break
              const esc = code.charCodeAt(pos + 1)
              if (esc === 10 || esc === 13 || esc === 0x2028 || esc === 0x2029) break
              pos += 2
              continue
            }
            if (ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029) break
            if (ch === 91) inClass = true
            else if (ch === 93) inClass = false
            else if (ch === 47 && !inClass) {
              pos++
              closed = true
              break
            }
            pos++
          }
          if (!closed) {
            sc.syntaxError = true
            sc.pos = pos
            sc.tokKind = T_EOF
            return T_EOF
          }
          while (pos < len && isIdentPart(code.charCodeAt(pos))) pos++
          sc.pos = pos
          sc.tokKind = T_OTHER
          sc.tokEnd = pos
          sc.tokCh = 0
          sc.regexAllowed = false
          return T_OTHER
        }
        sc.tokKind = T_PUNCT
        sc.tokStart = pos
        sc.tokCh = 47
        sc.pos = sc.tokEnd = pos + (next === 61 ? 2 : 1)
        sc.regexAllowed = true
        return T_PUNCT
      }
      // Template literal
      if (c === 96) {
        sc.tokStart = pos
        pos = scScanTemplateBody(pos + 1)
        sc.pos = pos
        if (sc.syntaxError) { sc.tokKind = T_EOF; return T_EOF }
        sc.tokKind = T_OTHER
        sc.tokEnd = pos
        sc.tokCh = 0
        return T_OTHER
      }
      // Numbers
      if ((cls & CC_DIGIT) !== 0 || (c === 46 && pos + 1 < len && (CHAR_CLASS[code.charCodeAt(pos + 1)] & CC_DIGIT) !== 0)) {
        sc.tokStart = pos
        pos++
        while (pos < len) {
          const ch = code.charCodeAt(pos)
          if (ch < 128 && ((CHAR_CLASS[ch] & CC_ID_PART) !== 0 || ch === 46)) {
            if ((ch === 101 || ch === 69) && pos + 1 < len) {
              const sign = code.charCodeAt(pos + 1)
              if (sign === 43 || sign === 45) { pos += 2; continue }
            }
            pos++
          } else break
        }
        sc.pos = pos
        sc.tokKind = T_OTHER
        sc.tokEnd = pos
        sc.tokCh = 0
        sc.regexAllowed = false
        return T_OTHER
      }
      // Private identifiers `#foo`
      if (c === 35) {
        sc.tokStart = pos
        pos++
        while (pos < len && isIdentPart(code.charCodeAt(pos))) pos++
        sc.pos = pos
        sc.tokKind = T_OTHER
        sc.tokEnd = pos
        sc.tokCh = 0
        sc.regexAllowed = false
        return T_OTHER
      }
      // Multi-char punctuation
      sc.tokStart = pos
      const next = pos + 1 < len ? code.charCodeAt(pos + 1) : 0
      if (isJsx && c === 60 && next === 47) {
        sc.tokKind = T_PUNCT
        sc.tokCh = P_JSX_CLOSE
        sc.pos = sc.tokEnd = pos + 2
        sc.regexAllowed = false
        return T_PUNCT
      }
      if (c === 61 && next === 62) {
        sc.tokKind = T_PUNCT
        sc.tokCh = P_ARROW
        sc.pos = sc.tokEnd = pos + 2
        sc.regexAllowed = true
        return T_PUNCT
      }
      if (c === 63 && next === 46 && !(pos + 2 < len && code.charCodeAt(pos + 2) >= 48 && code.charCodeAt(pos + 2) <= 57)) {
        sc.tokKind = T_PUNCT
        sc.tokCh = P_OPT_CHAIN
        sc.pos = sc.tokEnd = pos + 2
        sc.regexAllowed = false
        return T_PUNCT
      }
      if ((c === 43 && next === 43) || (c === 45 && next === 45)) {
        sc.tokKind = T_PUNCT
        sc.tokCh = P_INC_DEC
        sc.pos = sc.tokEnd = pos + 2
        sc.regexAllowed = false
        return T_PUNCT
      }
      if (c === 46 && next === 46 && pos + 2 < len && code.charCodeAt(pos + 2) === 46) {
        sc.tokKind = T_PUNCT
        sc.tokCh = P_SPREAD
        sc.pos = sc.tokEnd = pos + 3
        sc.regexAllowed = true
        return T_PUNCT
      }
      sc.tokKind = T_PUNCT
      sc.tokCh = c
      sc.pos = sc.tokEnd = pos + 1
      sc.regexAllowed = c !== 46 && c !== 64
      return T_PUNCT
    }

    // Non-ASCII characters
    if (c === 0x00a0 || c === 0xfeff || c === 0x2028 || c === 0x2029) {
      pos++
      continue
    }
    sc.tokStart = pos
    pos++
    while (pos < len && isIdentPart(code.charCodeAt(pos))) pos++
    sc.pos = pos
    sc.tokKind = T_IDENT
    sc.tokEnd = pos
    sc.tokCh = 0
    sc.regexAllowed = false
    return T_IDENT
  }

  sc.pos = pos
  sc.tokKind = T_EOF
  sc.tokCh = 0
  sc.tokStart = pos
  sc.tokEnd = pos
  return T_EOF
}

function scNextPunct(expectedCh: number): boolean {
  return scNextToken() === T_PUNCT && sc.tokCh === expectedCh
}

function scReadSpec(): string | null {
  if (sc.tokKind !== T_STR || sc.tokHasEscape) return null
  return sc.code.slice(sc.tokStart + 1, sc.tokEnd - 1)
}

function scParseSpecifiers(allowStringAlias: boolean): number {
  // Returns -1 on error, otherwise (count << 1) | (allType ? 1 : 0)
  let count = 0
  let allType = 1
  const code = sc.code
  while (true) {
    let k = scNextToken()
    if (k === T_EOF) return -1
    if (k === T_PUNCT && sc.tokCh === 125) return (count << 1) | allType
    if (k !== T_IDENT && k !== T_STR) return -1
    if (k === T_IDENT && isWord(code, sc.tokStart, sc.tokEnd, 'type')) {
      k = scNextToken()
      if (k === T_EOF) return -1
      if (k === T_PUNCT && (sc.tokCh === 44 || sc.tokCh === 125)) {
        count++
        allType = 0
        if (sc.tokCh === 125) return (count << 1) | allType
        continue
      }
      if (k === T_IDENT && isWord(code, sc.tokStart, sc.tokEnd, 'as')) {
        return -1
      }
      if (k !== T_IDENT && k !== T_STR) return -1
      count++
    } else {
      count++
      allType = 0
    }
    k = scNextToken()
    if (k === T_EOF) return -1
    if (k === T_IDENT && isWord(code, sc.tokStart, sc.tokEnd, 'as')) {
      k = scNextToken()
      if (k !== T_IDENT && !(allowStringAlias && k === T_STR)) return -1
      k = scNextToken()
      if (k === T_EOF) return -1
    }
    if (k === T_PUNCT && sc.tokCh === 125) return (count << 1) | allType
    if (k === T_PUNCT && sc.tokCh === 44) continue
    return -1
  }
}

function scanJsImports(code: string, isJsx: boolean, importsMap: Map<string, boolean>): boolean {
  // In JSX/TSX files, fall back to Babel if dynamic import(...) or require(...)
  // appears anywhere so JSX text apostrophes can never mask a dynamic edge.
  if (isJsx && JSX_DYNAMIC_RE.test(code)) return false

  const len = code.length
  let pos = 0
  if (len >= 2 && code.charCodeAt(0) === 35 && code.charCodeAt(1) === 33) {
    while (pos < len && code.charCodeAt(pos) !== 10) pos++
  }

  sc.code = code
  sc.len = len
  sc.isJsx = isJsx
  sc.pos = pos
  sc.stack.length = 0
  sc.regexAllowed = true
  sc.prevWasRBrace = false
  sc.prevKind = T_EOF
  sc.prevCh = 0
  sc.prevStart = 0
  sc.prevEnd = 0
  sc.tokKind = T_EOF
  sc.tokStart = 0
  sc.tokEnd = 0
  sc.tokCh = 0
  sc.tokHasEscape = false
  sc.syntaxError = false

  let reuseCurrent = false
  while (reuseCurrent || scNextToken() !== T_EOF) {
    reuseCurrent = false
    if (sc.syntaxError) return false
    if (sc.tokKind !== T_IDENT) continue

    const wlen = sc.tokEnd - sc.tokStart
    // Fast-path length filter: only 'import' (6), 'export' (6), 'require' (7)
    if (wlen !== 6 && wlen !== 7) continue

    const first = code.charCodeAt(sc.tokStart)
    if (first === 105 /* i */ && wlen === 6 && code.startsWith('import', sc.tokStart)) {
      if (sc.prevKind === T_PUNCT && (sc.prevCh === 46 || sc.prevCh === P_OPT_CHAIN)) continue
      const depthAtImport = sc.stack.length
      let k = scNextToken(true)
      if (k === T_EOF) return !sc.syntaxError && sc.stack.length === 0
      if (k === T_PUNCT && (sc.tokCh === 46 || sc.tokCh === 58 || sc.tokCh === 44 || sc.tokCh === 125 || sc.tokCh === 41 || sc.tokCh === 93 || sc.tokCh === 59 || sc.tokCh === 61)) {
        reuseCurrent = true
        continue
      }
      if (k === T_PUNCT && sc.tokCh === 40) return false
      if (depthAtImport !== 0) return false
      if (k === T_STR) {
        const spec = scReadSpec()
        if (spec === null) return false
        addEdge(importsMap, spec, false)
        continue
      }
      let isTypeDecl = false
      let haveBindingAfterType = false
      if (k === T_IDENT && isWord(code, sc.tokStart, sc.tokEnd, 'type')) {
        k = scNextToken()
        if (k === T_EOF) return false
        if (k === T_IDENT && isWord(code, sc.tokStart, sc.tokEnd, 'from')) {
          if (scNextToken(true) === T_EOF) return false
          const spec = scReadSpec()
          if (spec === null) return false
          addEdge(importsMap, spec, false)
          continue
        }
        if (k === T_PUNCT && sc.tokCh === 61) {
          k = scNextToken()
          if (k === T_EOF) return false
          if (k === T_IDENT && isWord(code, sc.tokStart, sc.tokEnd, 'require')) {
            if (!scNextPunct(40)) return false
            if (scNextToken(true) === T_EOF) return false
            const spec = scReadSpec()
            if (spec === null) return false
            if (!scNextPunct(41)) return false
            addEdge(importsMap, spec, false)
            continue
          }
          if (k === T_IDENT) continue
          return false
        }
        if (k === T_PUNCT && sc.tokCh === 44) {
          haveBindingAfterType = true
        } else {
          isTypeDecl = true
        }
      }
      if (haveBindingAfterType) {
        k = scNextToken()
        if (k === T_EOF) return false
        if (k === T_PUNCT && sc.tokCh === 42) {
          if (scNextToken() !== T_IDENT || !isWord(code, sc.tokStart, sc.tokEnd, 'as')) return false
          if (scNextToken() !== T_IDENT) return false
        } else if (k === T_PUNCT && sc.tokCh === 123) {
          if (scParseSpecifiers(false) < 0) return false
        } else {
          return false
        }
        if (scNextToken() !== T_IDENT || !isWord(code, sc.tokStart, sc.tokEnd, 'from')) return false
        if (scNextToken(true) === T_EOF) return false
        const spec = scReadSpec()
        if (spec === null) return false
        addEdge(importsMap, spec, false)
        continue
      }
      if (k === T_PUNCT && sc.tokCh === 42) {
        if (scNextToken() !== T_IDENT || !isWord(code, sc.tokStart, sc.tokEnd, 'as')) return false
        if (scNextToken() !== T_IDENT) return false
        if (scNextToken() !== T_IDENT || !isWord(code, sc.tokStart, sc.tokEnd, 'from')) return false
        if (scNextToken(true) === T_EOF) return false
        const spec = scReadSpec()
        if (spec === null) return false
        addEdge(importsMap, spec, isTypeDecl)
        continue
      }
      if (k === T_PUNCT && sc.tokCh === 123) {
        const parsed = scParseSpecifiers(false)
        if (parsed < 0) return false
        if (scNextToken() !== T_IDENT || !isWord(code, sc.tokStart, sc.tokEnd, 'from')) return false
        if (scNextToken(true) === T_EOF) return false
        const spec = scReadSpec()
        if (spec === null) return false
        addEdge(importsMap, spec, isTypeDecl || ((parsed >> 1) > 0 && (parsed & 1) === 1))
        continue
      }
      if (k === T_IDENT) {
        k = scNextToken()
        if (k === T_EOF) return false
        if (k === T_PUNCT && sc.tokCh === 61) {
          k = scNextToken()
          if (k === T_EOF) return false
          if (k === T_IDENT && isWord(code, sc.tokStart, sc.tokEnd, 'require')) {
            if (!scNextPunct(40)) return false
            if (scNextToken(true) === T_EOF) return false
            const spec = scReadSpec()
            if (spec === null) return false
            if (!scNextPunct(41)) return false
            addEdge(importsMap, spec, isTypeDecl)
            continue
          }
          if (k === T_IDENT) continue
          return false
        }
        if (k === T_IDENT && isWord(code, sc.tokStart, sc.tokEnd, 'from')) {
          if (scNextToken(true) === T_EOF) return false
          const spec = scReadSpec()
          if (spec === null) return false
          addEdge(importsMap, spec, isTypeDecl)
          continue
        }
        if (k === T_PUNCT && sc.tokCh === 44) {
          if (isTypeDecl) return false
          k = scNextToken()
          if (k === T_EOF) return false
          const ch2: number = sc.tokCh
          if (k === T_PUNCT && ch2 === 42) {
            if (scNextToken() !== T_IDENT || !isWord(code, sc.tokStart, sc.tokEnd, 'as')) return false
            if (scNextToken() !== T_IDENT) return false
          } else if (k === T_PUNCT && ch2 === 123) {
            if (scParseSpecifiers(false) < 0) return false
          } else {
            return false
          }
          if (scNextToken() !== T_IDENT || !isWord(code, sc.tokStart, sc.tokEnd, 'from')) return false
          if (scNextToken(true) === T_EOF) return false
          const spec = scReadSpec()
          if (spec === null) return false
          addEdge(importsMap, spec, false)
          continue
        }
        return false
      }
      return false
    }

    if (first === 101 /* e */ && wlen === 6 && code.startsWith('export', sc.tokStart)) {
      if (sc.prevKind === T_PUNCT && (sc.prevCh === 46 || sc.prevCh === P_OPT_CHAIN)) continue
      const depthAtExport = sc.stack.length
      let k = scNextToken()
      if (k === T_EOF) return !sc.syntaxError && sc.stack.length === 0
      if (k === T_PUNCT && (sc.tokCh === 58 || sc.tokCh === 44 || sc.tokCh === 125 || sc.tokCh === 41 || sc.tokCh === 93 || sc.tokCh === 59 || sc.tokCh === 61)) {
        reuseCurrent = true
        continue
      }
      if (depthAtExport !== 0) {
        if ((k === T_PUNCT && (sc.tokCh === 123 || sc.tokCh === 42)) ||
            (k === T_IDENT && isWord(code, sc.tokStart, sc.tokEnd, 'type'))) {
          return false
        }
        reuseCurrent = true
        continue
      }
      let isTypeDecl = false
      if (k === T_IDENT && isWord(code, sc.tokStart, sc.tokEnd, 'type')) {
        k = scNextToken()
        if (k === T_EOF) return !sc.syntaxError && sc.stack.length === 0
        if (k === T_PUNCT && (sc.tokCh === 123 || sc.tokCh === 42)) {
          isTypeDecl = true
        } else {
          reuseCurrent = true
          continue
        }
      }
      if (k === T_PUNCT && sc.tokCh === 42) {
        k = scNextToken()
        if (k === T_EOF) return false
        if (k === T_IDENT && isWord(code, sc.tokStart, sc.tokEnd, 'as')) {
          k = scNextToken()
          if (k !== T_IDENT && k !== T_STR) return false
          k = scNextToken()
          if (k === T_EOF) return false
        }
        if (k !== T_IDENT || !isWord(code, sc.tokStart, sc.tokEnd, 'from')) return false
        if (scNextToken(true) === T_EOF) return false
        const spec = scReadSpec()
        if (spec === null) return false
        addEdge(importsMap, spec, isTypeDecl)
        continue
      }
      if (k === T_PUNCT && sc.tokCh === 123) {
        const parsed = scParseSpecifiers(true)
        if (parsed < 0) return false
        k = scNextToken()
        if (k === T_EOF) return !sc.syntaxError && sc.stack.length === 0
        if (k === T_IDENT && isWord(code, sc.tokStart, sc.tokEnd, 'from')) {
          if (scNextToken(true) === T_EOF) return false
          const spec = scReadSpec()
          if (spec === null) return false
          addEdge(importsMap, spec, isTypeDecl || ((parsed >> 1) > 0 && (parsed & 1) === 1))
          continue
        }
        reuseCurrent = true
        continue
      }
      reuseCurrent = true
      continue
    }

    if (first === 114 /* r */ && wlen === 7 && code.startsWith('require', sc.tokStart)) {
      if (sc.prevKind === T_PUNCT && (sc.prevCh === 46 || sc.prevCh === P_OPT_CHAIN)) continue
      const savedPrevKind = sc.prevKind
      const savedPrevCh = sc.prevCh
      const savedPrevStart = sc.prevStart
      const savedPrevEnd = sc.prevEnd
      const k = scNextToken()
      if (k === T_EOF) return !sc.syntaxError && sc.stack.length === 0
      if (k !== T_PUNCT || sc.tokCh !== 40) {
        reuseCurrent = true
        continue
      }
      if (savedPrevKind === T_IDENT && isRequireDeclPrefix(code, savedPrevStart, savedPrevEnd)) {
        continue
      }
      const clearExprPos =
        (savedPrevKind === T_PUNCT && (
          savedPrevCh === 61 || savedPrevCh === 40 || savedPrevCh === 91 || savedPrevCh === 44 ||
          savedPrevCh === 59 || savedPrevCh === 58 || savedPrevCh === 63 || savedPrevCh === 33 ||
          savedPrevCh === P_ARROW || savedPrevCh === 38 || savedPrevCh === 124
        )) ||
        (savedPrevKind === T_IDENT && (
          isWord(code, savedPrevStart, savedPrevEnd, 'return') ||
          isWord(code, savedPrevStart, savedPrevEnd, 'throw') ||
          isWord(code, savedPrevStart, savedPrevEnd, 'await') ||
          isWord(code, savedPrevStart, savedPrevEnd, 'yield')
        ))
      if (!clearExprPos) return false
      if (scNextToken(true) === T_EOF) return false
      const spec = scReadSpec()
      if (spec === null) return false
      if (!scNextPunct(41)) return false
      addEdge(importsMap, spec, false)
    }
  }

  return !sc.syntaxError && sc.stack.length === 0
}

function finalizeSpecs(importsMap: Map<string, boolean>): string[] {
  return importsMap.size === 0 ? EMPTY_SPECS : [...importsMap.keys()]
}

function extractEdges(file: string, text: string, strictParse: boolean, needSignatures: boolean): Edges {
  const modeIdx = needSignatures ? 2 : strictParse ? 1 : 0
  const cacheable = text.length <= MAX_CACHEABLE_BYTES
  const kindIdx = fileKindIdx(file)
  const bucketIdx = kindIdx * 3 + modeIdx
  if (cacheable) {
    const cached = edgeBuckets[bucketIdx].get(text)
    if (cached) return cached
    if (!strictParse) {
      // A strictly parsed entry for the same content is also valid for unedited use.
      const alt = edgeBuckets[kindIdx * 3 + 1].get(text) ?? edgeBuckets[kindIdx * 3 + 2].get(text)
      if (alt) return alt
    }
  }
  if (kindIdx === 1) {
    const imports = new Map<string, boolean>()
    scanCss(text, imports)
    const edges: Edges = { imports, importSpecs: finalizeSpecs(imports), uncertain: false, signatures: [] }
    if (cacheable) setCachedEdges(bucketIdx, text, edges)
    return edges
  }
  if (!strictParse && kindIdx !== 0) {
    const importsMap = new Map<string, boolean>()
    if (scanJsImports(text, isJsxFile(file), importsMap)) {
      const edges: Edges = { imports: importsMap, importSpecs: finalizeSpecs(importsMap), uncertain: false, signatures: [] }
      if (cacheable) setCachedEdges(bucketIdx, text, edges)
      return edges
    }
  }

  const edges: Edges = { imports: new Map(), importSpecs: EMPTY_SPECS, uncertain: false, signatures: [] }
  const add = (spec: string, typeOnly = false) => addEdge(edges.imports, spec, typeOnly)

  const parseWithBabel = (code: string, path: string, isVueFile: boolean) => {
    walk(parseModule(code, path), node => {
      // Escalate changes to a component's declared public surface. Changing
      // only its implementation body does not change the declared contract.
      if (needSignatures) {
        if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration') {
          const declaration = node.declaration
          if (declaration?.type === 'FunctionDeclaration') {
            edges.signatures.push(code.slice(node.start!, declaration.body.start!))
          } else if (declaration?.type === 'VariableDeclaration') {
            for (const { id, init } of declaration.declarations) {
              const end = init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression'
                ? init.body.start! : id.end!
              edges.signatures.push(code.slice(id.start!, end))
            }
          } else {
            edges.signatures.push(code.slice(node.start!, node.end!))
          }
        } else if (node.type === 'ExportAllDeclaration') {
          edges.signatures.push(code.slice(node.start!, node.end!))
        } else if (isVueFile && node.type === 'CallExpression' && node.callee.type === 'Identifier'
          && vueMacros.has(node.callee.name)) {
          edges.signatures.push(code.slice(node.start!, node.end!))
        }
      }
      if (node.type === 'ImportDeclaration') {
        add(node.source.value, node.importKind === 'type' || (node.specifiers.length > 0 &&
          node.specifiers.every(s => s.type === 'ImportSpecifier' && s.importKind === 'type')))
      } else if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration') {
        if (node.source) add(node.source.value, node.exportKind === 'type' || (node.type === 'ExportNamedDeclaration' &&
          node.specifiers.length > 0 && node.specifiers.every(s => s.type === 'ExportSpecifier' && s.exportKind === 'type')))
      } else if (node.type === 'CallExpression' && (node.callee.type === 'Import' ||
        (node.callee.type === 'Identifier' && node.callee.name === 'require'))) {
        const arg = node.arguments[0]
        if (arg?.type === 'StringLiteral') add(arg.value)
        else edges.uncertain = true
      } else if (node.type === 'TSImportEqualsDeclaration' && node.moduleReference.type === 'TSExternalModuleReference') {
        add(node.moduleReference.expression.value, node.importKind === 'type')
      }
    })
  }

  if (file.endsWith('.vue')) {
    const { descriptor, errors } = parseVue(text, { filename: file })
    if (errors.length) throw new Error('Unresolved Vue component')
    for (const block of [descriptor.script, descriptor.scriptSetup]) {
      if (block?.src) add(block.src)
      if (block?.content) {
        const scriptPath = file + '.' + (block.lang ?? 'js')
        if (strictParse || !scanJsImports(block.content, isJsxFile(scriptPath), edges.imports)) {
          parseWithBabel(block.content, scriptPath, true)
        }
      }
    }
    for (const block of descriptor.styles) {
      if (block.src) add(block.src)
      scanCss(block.content, edges.imports)
    }
  } else {
    parseWithBabel(text, file, false)
  }

  edges.importSpecs = finalizeSpecs(edges.imports)
  if (cacheable) setCachedEdges(bucketIdx, text, edges)
  return edges
}

function publicEntries(exports: unknown): Pick<Package, 'exports' | 'excludedExports'> {
  if (exports === undefined) return {}
  if (exports === null) return { exports: [] }
  if (typeof exports !== 'object' || Array.isArray(exports)) return { exports: ['.'] }
  const entries = Object.entries(exports).filter(([key]) => key.startsWith('.'))
  if (!entries.length) return { exports: Object.keys(exports).length ? ['.'] : [] }
  return {
    exports: entries.filter(([, value]) => value !== null).map(([key]) => key),
    excludedExports: entries.filter(([, value]) => value === null).map(([key]) => key),
  }
}

type Lock = { file: string; version: (pkg: Package, name: string) => unknown }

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
            i++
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

function hasTopLevelDependencies(source: string): boolean {
  let i = 0
  const len = source.length
  while (i < len && source.charCodeAt(i) <= 32) i++
  if (i >= len || source.charCodeAt(i) !== 123) return false
  i++
  let depth = 1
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
      if (depth === 1 && key === 'dependencies') {
        while (i < len && source.charCodeAt(i) <= 32) i++
        if (source.charCodeAt(i) === 58) return true
      }
      continue
    }
    if (ch === 123 || ch === 91) depth++
    else if (ch === 125 || ch === 93) depth--
    i++
  }
  return false
}

const npmLockCache = new Map<string, {
  packagesStart: number
  hasDepsKey: boolean | undefined
  tools: Map<string, Map<string, string | undefined>>
}>()

function scanNpmToolEntries(source: string, name: string, startPos = 0): { entries: Map<string, string | undefined>; ambiguous: boolean } {
  const entries = new Map<string, string | undefined>()
  const needle = 'node_modules/' + name + '"'
  let pos = startPos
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
          } else if (next !== 110) {
            entries.set(key, undefined)
          }
        }
      }
    }
    pos += needle.length
  }
  return { entries, ambiguous: false }
}

function createLock(dir: string, dirRel: string, file: string): Lock {
  const relFile = dirRel ? dirRel + '/' + file : file
  if (file === 'bun.lockb') return { file: relFile, version: () => undefined }
  let resolver: ((pkg: Package, name: string) => unknown) | undefined
  const init = (): (pkg: Package, name: string) => unknown => {
    const source = readFileSync(dir + '/' + file, 'utf8')
    if (file === 'yarn.lock' || file === 'pnpm-lock.yaml') {
      const versions = new Map<string, Set<string>>()
      const pattern = file === 'yarn.lock'
        ? /^["']?(@?[^@\s"']+)@[^\n]+:\s*\n\s+version:?\s+["']?([\w.+-]+)/gm
        : /^  ["']?\/?(@?[^@\s"']+)@(\d+\.\d+\.\d+[\w.+-]*)[("':]/gm
      for (const [, name, version] of source.matchAll(pattern)) {
        if (!toolRe.test(name)) continue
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
    let parsedJson: { packages?: Record<string, { version?: unknown }>; dependencies?: Record<string, { version?: unknown }> } | null | undefined
    const parseFull = () => {
      if (parsedJson !== undefined) return parsedJson
      try { parsedJson = JSON.parse(source) }
      catch { parsedJson = null }
      return parsedJson
    }
    const useTargetedScan = source.length >= 32768 && hasPackagesObject(source)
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
    let lockState = npmLockCache.get(source)
    if (!lockState) {
      if (npmLockCache.size >= 8) npmLockCache.clear()
      const pkgPos = source.indexOf('"packages"')
      lockState = {
        packagesStart: pkgPos >= 0 ? pkgPos : 0,
        hasDepsKey: undefined,
        tools: new Map(),
      }
      npmLockCache.set(source, lockState)
    }
    const state = lockState
    return (pkg, name) => {
      if (parsedJson !== undefined) return fullLookup(pkg, name)
      let entries = state.tools.get(name)
      if (!entries) {
        const scanned = scanNpmToolEntries(source, name, state.packagesStart)
        if (scanned.ambiguous) return fullLookup(pkg, name)
        entries = scanned.entries
        state.tools.set(name, entries)
      }
      const scoped = keyFor(pkg, name)
      if (entries.has(scoped)) return entries.get(scoped)
      const hoisted = 'node_modules/' + name
      if (entries.has(hoisted)) return entries.get(hoisted)
      state.hasDepsKey ??= hasTopLevelDependencies(source)
      if (state.hasDepsKey) return fullLookup(pkg, name)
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

type RawTsConfig = { baseUrl?: string; paths?: Record<string, string[]> }
type Wildcard<T> = { start: string; end: string; minLen: number; value: T }
type CompiledPatterns<T> = { exact: Map<string, T>; wildcards: Wildcard<T>[] }
type CompiledConfig = { baseUrl?: string; paths?: CompiledPatterns<string[]> }
const CONFIG_DIR_TOKEN = '${configDir}'
const EMPTY_CONFIGS: CompiledConfig[] = []

function parseJsonc(text: string) {
  const keep = (_: string, str?: string) => str ?? ''
  return JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, keep)
    .replace(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, keep))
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

function collectStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  return value && typeof value === 'object' ? Object.values(value).flatMap(collectStrings) : []
}

function compileImportsField(raw: unknown): CompiledPatterns<string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { exact: new Map(), wildcards: [] }
  }
  const mapped: Record<string, string[]> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    mapped[key] = collectStrings(value)
  }
  return compilePatterns(mapped)
}

function outsideRepo(path: string): boolean {
  return path === '..' || path.startsWith('../')
}

// Config-aware alias resolver matching adapters/explorers/aliases.ts while
// skipping lstatSync probes for directories already known to lack tsconfig/jsconfig.
function createFastAliases(
  root: string,
  packages: Package[],
  exists: (file: string) => boolean,
  resolveCache: Map<string, string | undefined>,
  configDirs: Set<string>,
  pkgRawImports: Map<Package, unknown>,
) {
  const fileCache = new Map<string, any>()
  const projects = new Map<string, CompiledConfig[]>()
  const projectIds = new Map<CompiledConfig[], number>()
  let nextProjectId = 1
  const compiledImports = new Map<Package, CompiledPatterns<string[]>>()
  const specCacheByConfig = new Map<number, Map<string, string | undefined>>()
  const slashHashCache = new Map<string, string | undefined>()
  const hasAnyConfig = configDirs.size > 0
  const rootPrefix = root.endsWith('/') ? root : root + '/'
  const locate = (path: string) => outsideRepo(path) ? undefined : fastResolveFile(path, exists, resolveCache)

  function read(file: string) {
    if (fileCache.has(file)) return fileCache.get(file)
    let parsed: any
    try {
      if (!outsideRepo(file) && lstatSync(rootPrefix + file).isFile()) {
        parsed = parseJsonc(readFileSync(rootPrefix + file, 'utf8'))
      }
    } catch { /* A missing or invalid file defines no alias. */ }
    fileCache.set(file, parsed)
    return parsed
  }

  function extended(from: string, name: string) {
    let path = join(dirname(from), name)
    if (!name.startsWith('.')) {
      const pkg = packages.find(p => p.manifest && (name === p.name || name.startsWith(p.name + '/')))
      if (!pkg) return
      path = join(pkg.path, name.slice(pkg.name.length) || 'tsconfig.json')
    }
    return path.endsWith('.json') ? path : path + '.json'
  }

  function load(file: string, projectFile: string, seen: string[] = []): RawTsConfig {
    const value = seen.includes(file) ? undefined : read(file)
    if (!value) return {}
    const config: RawTsConfig = {}
    for (const name of [value.extends ?? []].flat()) {
      const parent = typeof name === 'string' && extended(file, name)
      if (parent) Object.assign(config, load(parent, projectFile, [...seen, file]))
    }
    const { baseUrl, paths } = value.compilerOptions ?? {}
    const resolveTarget = (base: string, path: string) => path.startsWith(CONFIG_DIR_TOKEN)
      ? join(dirname(projectFile), path.slice(CONFIG_DIR_TOKEN.length)) : join(base, path)
    if (typeof baseUrl === 'string') config.baseUrl = resolveTarget(dirname(file), baseUrl)
    if (paths && typeof paths === 'object') {
      config.paths = Object.fromEntries(Object.entries(paths).map(([key, targets]) =>
        [key, collectStrings(targets).map(target => resolveTarget(config.baseUrl ?? dirname(file), target))]))
    }
    return config
  }

  function project(file: string, seen: string[] = []): CompiledConfig[] {
    const value = seen.includes(file) ? undefined : read(file)
    if (!value) return []
    const references = Array.isArray(value.references) ? value.references : []
    const raw = load(file, file)
    const compiled: CompiledConfig = {
      baseUrl: raw.baseUrl,
      paths: raw.paths ? compilePatterns(raw.paths) : undefined,
    }
    return [compiled, ...references.flatMap((reference: { path?: unknown }) => {
      if (typeof reference?.path !== 'string') return []
      const path = join(dirname(file), reference.path)
      return project(path.endsWith('.json') ? path : join(path, 'tsconfig.json'), [...seen, file])
    })]
  }

  function configs(dir: string): CompiledConfig[] {
    if (!hasAnyConfig) return EMPTY_CONFIGS
    let found = projects.get(dir)
    if (!found) {
      if (configDirs.has(dir)) {
        found = project(dir === '.' ? 'tsconfig.json' : dir + '/tsconfig.json')
        if (!found.length) found = project(dir === '.' ? 'jsconfig.json' : dir + '/jsconfig.json')
      }
      if (!found || !found.length) {
        found = dir === '.' ? EMPTY_CONFIGS : configs(fastDirname(dir))
      }
      projects.set(dir, found)
    }
    return found
  }

  function resolveWithConfigs(list: CompiledConfig[], spec: string): string | undefined {
    if (list.length === 0) return undefined
    let pid = projectIds.get(list)
    if (pid === undefined) {
      pid = nextProjectId++
      projectIds.set(list, pid)
    }
    let cache = specCacheByConfig.get(pid)
    if (!cache) {
      cache = new Map()
      specCacheByConfig.set(pid, cache)
    }
    if (cache.has(spec)) return cache.get(spec)
    let found: string | undefined
    for (let i = 0; i < list.length; i++) {
      const cfg = list[i]
      if (cfg.paths) {
        const hit = matchCompiled(cfg.paths, spec)
        if (hit) {
          const [targets, rest] = hit
          for (let j = 0; j < targets.length; j++) {
            const candidate = locate(targets[j].replace('*', rest))
            if (candidate) { found = candidate; break }
          }
          if (found) break
        }
      }
      if (cfg.baseUrl !== undefined) {
        const candidate = locate(join(cfg.baseUrl, spec))
        if (candidate) { found = candidate; break }
      }
    }
    cache.set(spec, found)
    return found
  }

  return (file: string, spec: string, owner: Package): string | undefined => {
    const c0 = spec.charCodeAt(0)
    if (c0 === 47 /* / */) {
      const key = owner.path + '\0' + spec
      if (slashHashCache.has(key)) return slashHashCache.get(key)
      const found = locate(join(owner.path, spec))
      slashHashCache.set(key, found)
      return found
    }
    if (c0 === 35 /* # */) {
      const dir = fastDirname(file)
      const key = dir + '\0' + owner.path + '\0' + spec
      if (slashHashCache.has(key)) return slashHashCache.get(key)
      let compiled = compiledImports.get(owner)
      if (!compiled) {
        const raw = pkgRawImports.has(owner)
          ? pkgRawImports.get(owner)
          : (owner.manifest ? read(owner.manifest)?.imports : undefined)
        compiled = compileImportsField(raw)
        compiledImports.set(owner, compiled)
      }
      let found: string | undefined
      const hit = matchCompiled(compiled, spec)
      if (hit) {
        const [paths, rest] = hit
        for (let i = 0; i < paths.length; i++) {
          const p = paths[i]
          if (p.startsWith('./')) {
            const candidate = locate(join(owner.path, p.replaceAll('*', rest)))
            if (candidate) { found = candidate; break }
          }
        }
      }
      if (!found && hasAnyConfig) {
        found = resolveWithConfigs(configs(dir), spec)
      }
      slashHashCache.set(key, found)
      return found
    }
    if (!hasAnyConfig) return undefined
    return resolveWithConfigs(configs(fastDirname(file)), spec)
  }
}

// Fast single-pass discovery for full impact analysis: avoids sorting hundreds
// of untouched module filenames during traversal, defers lockfile resolution
// until affected packages are known, records owning package per module directly,
// and records tsconfig/jsconfig locations.
function discoverForImpact(checkout: string): {
  packages: Package[]
  modules: Set<string>
  moduleFiles: string[]
  moduleOwners: Package[]
  configDirs: Set<string>
  pkgLocks: Map<Package, Lock>
  pkgRawImports: Map<Package, unknown>
} {
  const root = realpathSync(checkout)
  const packages: Package[] = []
  const modules = new Set<string>()
  const moduleFiles: string[] = []
  const moduleOwners: Package[] = []
  const configDirs = new Set<string>()
  const pkgLocks = new Map<Package, Lock>()
  const pkgRawImports = new Map<Package, unknown>()

  function visit(dir: string, dirRel: string, ownerRel: string, owner?: Package, lock?: Lock) {
    const entries = readdirSync(dir, { withFileTypes: true })
    let hasPackage = false
    let hasIndexHtml = false
    let storybook = false
    let config: string | undefined
    let local: string | undefined
    let bestPrio = 99
    let hasGithub = false
    const subdirs: string[] = []
    const files: string[] = []

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]
      const name = e.name
      if (e.isDirectory()) {
        if (name.charCodeAt(0) === 46) {
          if (name === '.storybook') storybook = true
          else if (name === '.github') hasGithub = true
        } else if (!ignoredDirs.has(name)) {
          subdirs.push(name)
        }
      } else if (e.isFile()) {
        files.push(name)
        const c0 = name.charCodeAt(0)
        if (c0 === 112 /* p */) {
          if (name === 'package.json') hasPackage = true
          else if (name === 'package-lock.json' || name === 'pnpm-lock.yaml') {
            const prio = lockPriority.get(name)!
            if (prio < bestPrio) { bestPrio = prio; local = name }
          }
        } else if (c0 === 105 /* i */ && name === 'index.html') {
          hasIndexHtml = true
        } else if ((c0 === 116 /* t */ && name === 'tsconfig.json') || (c0 === 106 /* j */ && name === 'jsconfig.json')) {
          configDirs.add(dirRel || '.')
        } else if (c0 === 104 /* h */ && name.startsWith('histoire.config.') && histoireRe.test(name)) {
          if (config === undefined || compareNames(name, config) < 0) config = name
        } else if (c0 === 98 || c0 === 121 || c0 === 110 /* b/y/n */) {
          const prio = lockPriority.get(name)
          if (prio !== undefined && prio < bestPrio) {
            bestPrio = prio
            local = name
          }
        }
      }
    }

    if (local) lock = createLock(dir, dirRel, local)

    if (dir === root || hasPackage) {
      const pkg = hasPackage ? JSON.parse(readFileSync(dir + '/package.json', 'utf8')) : {}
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
        (!publishesLibrary && !!pkg.scripts?.build && !!pkg.scripts?.dev && !explorerDevRe.test(pkg.scripts.dev))
      const versions: Record<string, string> = {}
      for (const key in deps) {
        const value = deps[key]
        if (toolRe.test(key) && typeof value === 'string') {
          versions[key] = value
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
      }
      if (lock) pkgLocks.set(owner, lock)
      if (hasPackage) pkgRawImports.set(owner, pkg.imports)
      packages.push(owner)
      ownerRel = ''
    } else if (owner) {
      if (storybook && !owner.explorers.includes('storybook')) owner.explorers.push('storybook')
      if (config && !owner.explorers.includes('histoire')) owner.explorers.push('histoire')
    }

    if (!owner) return

    if (hasGithub) {
      try {
        if (lstatSync(dir + '/.github/CODEOWNERS').isFile()) {
          owner.instructions.push(ownerRel ? ownerRel + '/.github/CODEOWNERS' : '.github/CODEOWNERS')
        }
      } catch { /* CODEOWNERS absent */ }
    }

    const dirPrefix = dirRel ? dirRel + '/' : ''
    const ownerPrefix = ownerRel ? ownerRel + '/' : ''
    for (let i = 0; i < files.length; i++) {
      const name = files[i]
      if (instructionNames.has(name)) owner.instructions.push(ownerPrefix + name)
      const lastDot = name.lastIndexOf('.')
      if (lastDot !== -1) {
        const kind = classifyExt(name, lastDot)
        if (kind !== 0) {
          const relPath = dirPrefix + name
          modules.add(relPath)
          moduleFiles.push(relPath)
          moduleOwners.push(owner)
        }
        const hasMultiDot = name.indexOf('.') !== lastDot
        if (hasMultiDot) {
          if (testFileRe.test(name)) owner.tests.push(ownerPrefix + name)
          if (storyRe.test(name)) owner.stories.push(ownerPrefix + name)
          else if (kind === 2 && !testDotRe.test(name)) {
            owner.components.push(ownerPrefix + name)
          }
        } else if (kind === 2) {
          owner.components.push(ownerPrefix + name)
        }
      }
    }

    if (subdirs.length > 1) subdirs.sort(compareNames)
    for (let i = 0; i < subdirs.length; i++) {
      const name = subdirs[i]
      visit(dir + '/' + name, dirPrefix + name, ownerPrefix + name, owner, lock)
    }
  }

  visit(root, '', '')
  return { packages, modules, moduleFiles, moduleOwners, configDirs, pkgLocks, pkgRawImports }
}

// Fast manifest-only discovery for validateOnly mode: finds every package.json
// boundary without parsing lockfiles or indexing untouched source files.
function discoverManifests(checkout: string): {
  root: string
  packages: Package[]
  configDirs: Set<string>
  pkgRawImports: Map<Package, unknown>
} {
  const root = realpathSync(checkout)
  const packages: Package[] = []
  const configDirs = new Set<string>()
  const pkgRawImports = new Map<Package, unknown>()
  function visit(dir: string, relDir: string) {
    const entries = readdirSync(dir, { withFileTypes: true })
    let hasPackage = false
    let hasIndexHtml = false
    const subdirs: string[] = []
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      const name = entry.name
      if (entry.isDirectory()) {
        if (name.charCodeAt(0) !== 46 && !ignoredDirs.has(name)) subdirs.push(name)
      } else if (entry.isFile()) {
        if (name === 'package.json') hasPackage = true
        else if (name === 'index.html') hasIndexHtml = true
        else if (name === 'tsconfig.json' || name === 'jsconfig.json') configDirs.add(relDir || '.')
      }
    }
    if (!relDir || hasPackage) {
      const pkg = hasPackage ? JSON.parse(readFileSync(dir + '/package.json', 'utf8')) : {}
      const runtime = { ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies }
      const publishesLibrary = pkg.main || pkg.module || pkg.exports
      const application = hasIndexHtml ||
        (!publishesLibrary && !!pkg.scripts?.build && !!pkg.scripts?.dev && !explorerDevRe.test(pkg.scripts.dev))
      const entryPkg: Package = {
        path: relDir || '.',
        name: typeof pkg.name === 'string' ? pkg.name : basename(dir),
        framework: 'unknown',
        explorers: [],
        stories: [],
        components: [],
        application,
        uiSdk: false,
        manifest: hasPackage ? (relDir ? relDir + '/package.json' : 'package.json') : undefined,
        versions: {},
        lockedVersions: {},
        scripts: [],
        dependencies: Object.keys(runtime).sort(),
        development: Object.keys(pkg.devDependencies ?? {}).sort(),
        ...publicEntries(pkg.exports),
        workspaces: [],
        instructions: [],
        tests: [],
      }
      if (hasPackage) pkgRawImports.set(entryPkg, pkg.imports)
      packages.push(entryPkg)
    }
    if (subdirs.length > 1) subdirs.sort(compareNames)
    for (let i = 0; i < subdirs.length; i++) {
      const name = subdirs[i]
      visit(dir + '/' + name, relDir ? relDir + '/' + name : name)
    }
  }
  visit(root, '')
  return { root, packages, configDirs, pkgRawImports }
}

// Fast module path indexer for candidate snapshots in full analysis mode.
function collectModules(checkout: string): Set<string> {
  const result = new Set<string>()
  function visit(dir: string, relDir: string) {
    const entries = readdirSync(dir, { withFileTypes: true })
    const prefix = relDir ? relDir + '/' : ''
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      const name = entry.name
      if (entry.isDirectory()) {
        if (name.charCodeAt(0) !== 46 && !ignoredDirs.has(name)) {
          visit(dir + '/' + name, prefix + name)
        }
      } else if (entry.isFile()) {
        const dot = name.lastIndexOf('.')
        if (dot !== -1 && classifyExt(name, dot) !== 0) {
          result.add(prefix + name)
        }
      }
    }
  }
  visit(checkout, '')
  return result
}

function isIndexedPath(rel: string): boolean {
  if (!rel || rel === '..' || rel.startsWith('../') || rel.startsWith('/')) return false
  if (!sourceFile.test(rel)) return false
  let start = 0
  while (true) {
    const slash = rel.indexOf('/', start)
    if (slash === -1) break
    const seg = rel.slice(start, slash)
    if (seg.startsWith('.') || ignoredDirs.has(seg)) return false
    start = slash + 1
  }
  return true
}

function makeFileChecker(root: string): (file: string) => boolean {
  const cache = new Map<string, boolean>()
  return (file: string) => {
    const cached = cache.get(file)
    if (cached !== undefined) return cached
    let ok = false
    if (isIndexedPath(file)) {
      try {
        ok = lstatSync(join(root, file)).isFile()
      } catch {
        ok = false
      }
    }
    cache.set(file, ok)
    return ok
  }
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

function checkEdge(file:string, spec:string, owner:Package, target:Package, ownerDeps:Set<string>, path?:string) {
  if (fixture.test(file)) return
  if (/^(?:@storybook\/|storybook(?:\/|$)|@histoire\/|histoire(?:\/|$))/.test(spec))
    throw new Error('Explorer tooling belongs in a story or test')
  if (path && fixture.test(path)) throw new Error('Production imports a story or test')
  if (owner.path === target.path) return
  if (target.application && !owner.application) throw new Error('A library cannot import an application')
  if (spec.startsWith('.')) throw new Error('Use a public package export instead of a cross-package path')
  // The project configured this route between its packages. It still needs review.
  if (path) return
  if (!ownerDeps.has(target.name)) throw new Error('Undeclared runtime dependency on ' + target.name)
  const key = '.'+spec.slice(target.name.length)
  if (!exported(target,key) || (!target.exports && /^\.\/src\//.test(key))) throw new Error('Private package entry ' + spec)
}

function stemOf(s: string): string {
  const slash = s.lastIndexOf('/')
  const name = slash === -1 ? s : s.slice(slash + 1)
  const dot = name.indexOf('.')
  return dot === -1 ? name : name.slice(0, dot)
}

export async function analyze(base:string, result:string | undefined, input:Input) {
  const {scope,validateOnly} = input
  const stories = scope.kind==='story'
  const changed = new Set(input.changes ?? scope.paths)
  const basePrefix = base.endsWith('/') ? base : base + '/'
  const resultPrefix = result ? (result.endsWith('/') ? result : result + '/') : ''

  let packages: Package[]
  let hasBase: (file: string) => boolean
  let hasAfter: (file: string) => boolean
  let exists: (file: string) => boolean
  let fastModuleSet: Set<string> | undefined
  let fileList: string[]
  let baseFileCount = 0
  let fileOwners: (Package | undefined)[] | undefined
  let configDirs: Set<string>
  let pkgLocks: Map<Package, Lock> | undefined
  let pkgRawImports: Map<Package, unknown>

  if (validateOnly) {
    const found = discoverManifests(base)
    packages = found.packages.sort((a, b) => b.path.length - a.path.length)
    configDirs = found.configDirs
    pkgRawImports = found.pkgRawImports
    hasBase = makeFileChecker(found.root)
    hasAfter = result ? makeFileChecker(realpathSync(result)) : hasBase
    exists = result ? (file: string) => hasAfter(file) || hasBase(file) : hasBase
    const filtered: string[] = []
    for (const file of changed) {
      if (sourceFile.test(file)) filtered.push(file)
    }
    fileList = filtered
  } else {
    const discovered = discoverForImpact(base)
    packages = discovered.packages.sort((a, b) => b.path.length - a.path.length)
    configDirs = discovered.configDirs
    pkgLocks = discovered.pkgLocks
    pkgRawImports = discovered.pkgRawImports
    const modules = discovered.modules
    fileList = discovered.moduleFiles
    baseFileCount = fileList.length
    fileOwners = discovered.moduleOwners
    hasBase = (file: string) => modules.has(file)

    if (!result) {
      hasAfter = hasBase
      exists = hasBase
      fastModuleSet = modules
    } else if (input.changes !== undefined) {
      // Explicit delta list: only paths in `input.changes` can be added or removed in `result`.
      let addedOnly: string[] | undefined
      let addedSet: Set<string> | undefined
      let deletedSet: Set<string> | undefined
      for (let i = 0; i < input.changes.length; i++) {
        const rel = input.changes[i]
        if (!isIndexedPath(rel)) continue
        let isFile = false
        try { isFile = lstatSync(resultPrefix + rel).isFile() } catch { isFile = false }
        if (isFile) {
          if (!modules.has(rel)) {
            (addedOnly ??= []).push(rel);
            (addedSet ??= new Set()).add(rel)
          }
        } else if (modules.has(rel)) {
          (deletedSet ??= new Set()).add(rel)
        }
      }
      if (!addedSet && !deletedSet) {
        hasAfter = hasBase
        exists = hasBase
        fastModuleSet = modules
      } else {
        const aSet = addedSet
        const dSet = deletedSet
        hasAfter = (file: string) => (dSet ? !dSet.has(file) : true) && (modules.has(file) || (aSet ? aSet.has(file) : false))
        if (aSet) {
          exists = (file: string) => modules.has(file) || aSet.has(file)
        } else {
          exists = hasBase
          fastModuleSet = modules
        }
        if (addedOnly) {
          if (addedOnly.length > 1) addedOnly.sort(comparePathSegments)
          for (let i = 0; i < addedOnly.length; i++) {
            fileList.push(addedOnly[i])
            fileOwners.push(undefined)
          }
        }
      }
    } else {
      const after = collectModules(result)
      hasAfter = (file: string) => after.has(file)
      const addedOnly: string[] = []
      for (const file of after) {
        if (!modules.has(file)) addedOnly.push(file)
      }
      if (addedOnly.length === 0) {
        exists = hasBase
        fastModuleSet = modules
      } else {
        exists = (file: string) => modules.has(file) || after.has(file)
        if (addedOnly.length > 1) addedOnly.sort(comparePathSegments)
        for (let i = 0; i < addedOnly.length; i++) {
          fileList.push(addedOnly[i])
          fileOwners.push(undefined)
        }
      }
    }
  }

  // Fast O(1) amortized package owner, name, dependency, and ancestor lookups.
  const pkgByPath = new Map<string, Package>()
  const packagesByName = new Map<string, Package[]>()
  const pkgDeps = new Map<Package, { deps: Set<string>; dev: Set<string> }>()
  for (let i = 0; i < packages.length; i++) {
    const pkg = packages[i]
    pkgByPath.set(pkg.path, pkg)
    if (pkg.manifest) {
      let bucket = packagesByName.get(pkg.name)
      if (!bucket) { bucket = []; packagesByName.set(pkg.name, bucket) }
      bucket.push(pkg)
    }
    pkgDeps.set(pkg, { deps: new Set(pkg.dependencies), dev: new Set(pkg.development) })
  }
  const rootPkg = pkgByPath.get('.')
  const ownerDirCache = new Map<string, Package>()
  const owner = (path: string): Package => {
    const exact = pkgByPath.get(path)
    if (exact) return exact
    const dir = fastDirname(path)
    const cached = ownerDirCache.get(dir)
    if (cached) return cached
    let cur = dir
    while (true) {
      const hit = pkgByPath.get(cur)
      if (hit) {
        ownerDirCache.set(dir, hit)
        return hit
      }
      if (cur === '.' || cur === '') break
      const parent = fastDirname(cur)
      if (parent === cur) break
      cur = parent
    }
    const found = rootPkg ?? packages.find(pkg => inPath(path, pkg.path))!
    ownerDirCache.set(dir, found)
    return found
  }
  const ancestorsOf = new Map<Package, Package[]>()
  const leafPkgPrefix = new Map<Package, string>()
  for (let i = 0; i < packages.length; i++) {
    const pkg = packages[i]
    const list: Package[] = []
    let hasChild = false
    for (let j = 0; j < packages.length; j++) {
      if (inPath(pkg.path, packages[j].path)) list.push(packages[j])
      if (i !== j && inPath(packages[j].path, pkg.path)) hasChild = true
    }
    ancestorsOf.set(pkg, list)
    if (!hasChild && pkg.path !== '.') leafPkgPrefix.set(pkg, pkg.path + '/')
  }

  const warnings = new Set<string>()
  const errors = new Set<string>()
  const consumers = new Map<string, string[]>()
  const touched = new Set<Package>()
  for (const file of changed) touched.add(owner(file))
  const resolveCache = new Map<string, string | undefined>()
  const resolveAlias = createFastAliases(base, packages, exists, resolveCache, configDirs, pkgRawImports)
  const unresolved = new Map<string,Set<string>>()
  let dependencyChange = false

  for (let fi = 0; fi < fileList.length; fi++) {
    const file = fileList[fi]
    const pkg = fileOwners?.[fi] ?? owner(file)
    if (stories && !touched.has(pkg)) continue
    const edited = !!(result && changed.has(file))
    const inBase = fi < baseFileCount ? true : hasBase(file)
    const inAfter = edited ? hasAfter(file) : inBase
    let baseText: string | undefined
    let afterText: string | undefined
    if (edited && scope.story) {
      if (!inBase || !inAfter) errors.add(file+' ('+pkg.name+'): A named grant requires an existing story file')
      else {
        baseText = readFileSync(basePrefix + file, 'utf8')
        afterText = readFileSync(resultPrefix + file, 'utf8')
        try {
          checkStory(baseText, afterText, file, scope.story)
        } catch (error) { errors.add(file+' ('+pkg.name+'): '+String(error)) }
      }
    }
    if (edited && !inAfter && !inBase) {
      errors.add(file+' ('+pkg.name+'): Unresolved package ownership')
      continue
    }
    let old: Edges = EMPTY_EDGES
    let current: Edges = EMPTY_EDGES
    const needSignatures = edited && !fixture.test(file)
    try {
      if (inBase) {
        const text = baseText ?? readFileSync(basePrefix + file, 'utf8')
        old = extractEdges(file, text, edited, needSignatures)
      }
      if (edited) {
        if (inAfter) {
          const text = afterText ?? readFileSync(resultPrefix + file, 'utf8')
          current = extractEdges(file, text, true, needSignatures)
        }
      } else {
        current = old
      }
    } catch {
      if (edited) errors.add(file+' ('+pkg.name+'): Cannot establish dependency boundaries. Review the module syntax.')
      else if (touched.has(pkg)) warnings.add('Check all of '+pkg.path+' because '+file+' could not be parsed')
      continue
    }
    if (needSignatures && inBase &&
      JSON.stringify(current.signatures) !== JSON.stringify(old.signatures))
      warnings.add('Review the changed public interface in '+file+' with its consumers')
    if (current.uncertain && touched.has(pkg)) warnings.add('Dynamic dependency in '+file)

    let specs: string[]
    if (!edited || old.imports.size === 0) {
      specs = current.importSpecs
    } else if (current.imports.size === 0) {
      specs = old.importSpecs
    } else {
      const union = new Set<string>(old.importSpecs)
      for (let k = 0; k < current.importSpecs.length; k++) union.add(current.importSpecs[k])
      specs = [...union]
    }
    if (specs.length === 0) continue

    const pkgDepInfo = pkgDeps.get(pkg)!
    const pkgAncestors = ancestorsOf.get(pkg)!
    const leafPrefix = leafPkgPrefix.get(pkg)
    let fileDir: string | undefined

    for (let si = 0; si < specs.length; si++) {
      const spec = specs[si]
      const added = edited && (!old.imports.has(spec) || (current.imports.get(spec) === true && !old.imports.get(spec)))
      let target = pkg
      let referenced:string | undefined
      let path:string | undefined
      if (spec.charCodeAt(0) === 46 /* . */) {
        fileDir ??= fastDirname(file)
        path = joinRelative(fileDir,spec)
        if (path === '..' || path.startsWith('../')) {
          if (added) errors.add(file+' ('+pkg.name+'): Import escapes the repository: '+spec)
          continue
        }
        target = leafPrefix !== undefined && path.startsWith(leafPrefix) ? pkg : owner(path)
        referenced = fastResolveFile(path, exists, resolveCache, fastModuleSet)
        if (!referenced && changed.has(path)) referenced = path
        if (!referenced && added) warnings.add('Unresolved local dependency '+spec+' in '+file)
      } else {
        let name: string
        const firstSlash = spec.indexOf('/')
        const isScoped = spec.charCodeAt(0) === 64 /* @ */
        if (isScoped) {
          if (firstSlash === -1) name = spec
          else {
            const secondSlash = spec.indexOf('/', firstSlash + 1)
            name = secondSlash === -1 ? spec : spec.slice(0, secondSlash)
          }
        } else {
          name = firstSlash === -1 ? spec : spec.slice(0, firstSlash)
        }
        const matched = packagesByName.get(name) ?? EMPTY_PKGS
        if (matched.length > 1 && added) errors.add(file+' ('+pkg.name+'): Ambiguous package '+name)
        if (matched.length === 1 && matched[0] !== pkg) {
          target = matched[0]
        } else {
          const external = (!isScoped && isBuiltinCached(spec)) || pkgDepInfo.deps.has(name) || pkgDepInfo.dev.has(name)
          referenced = path = resolveAlias(file,spec,pkg)
          if (path) target = leafPrefix !== undefined && path.startsWith(leafPrefix) ? pkg : owner(path)
          else if (added && !external && !matched.length) warnings.add('Unresolved import or alias '+spec+' in '+file)
          else if (!external && !pkgAncestors.some(p => {
            const d = pkgDeps.get(p)!
            return d.deps.has(name) || d.dev.has(name)
          })) {
            let bucket = unresolved.get(spec)
            if (!bucket) { bucket = new Set(); unresolved.set(spec, bucket) }
            bucket.add(file)
          }
        }
        if (added && !fixture.test(file) && pkgDepInfo.dev.has(name) && !pkgDepInfo.deps.has(name))
          errors.add(file+' ('+pkg.name+'): Production imports development dependency '+name)
      }
      if (added) {
        try { checkEdge(file,spec,pkg,target,pkgDepInfo.deps,path) } catch (error) { errors.add(file+' ('+pkg.name+'): '+String(error)) }
        if (target !== pkg) dependencyChange = true
      }
      if (!validateOnly) {
        const key = referenced ?? (target !== pkg ? target.path : null)
        if (key) {
          let bucket = consumers.get(key)
          if (!bucket) { bucket = [file]; consumers.set(key, bucket) }
          else bucket.push(file)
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
    const list = consumers.get(path)
    if (!list) continue
    for (let i = 0; i < list.length; i++) {
      const file = list[i]
      if (changed.has(file) || found.has(file)) continue
      found.add(file)
      pending.add(file)
      const pkg = owner(file)
      affected.add(pkg)
      pending.add(pkg.path)
    }
  }
  // An alias can live in a bundler configuration that we never run. Say so when
  // it could name something affected, instead of leaving out its importer.
  const changedArr = [...changed]
  for (const [spec,importers] of unresolved) {
    // "@/ui" cannot be an npm package. "@ui/button" can, so look only nearby.
    const alias = !/^(?:@[a-z\d][\w.-]*\/)?[a-z\d]/i.test(spec)
    const target = changedArr.find(path => resembles(spec,path))
    const indirect = alias && !target ? [...found].filter(path => resembles(spec,path)) : []
    let path:string | undefined
    const missed = [...importers].filter(file => {
      if (changed.has(file) || found.has(file)) return false
      const near = (p:string) => p !== file && owner(p) === owner(file)
      const named = target && (alias || near(target)) ? target : indirect.find(near)
      path ??= named
      return named
    })
    if (missed.length) {
      if (missed.length > 1) missed.sort(comparePathSegments)
      warnings.add('Unresolved import '+spec+' in '+missed[0]+
        (missed.length > 1 ? ' and '+(missed.length-1)+' more' : '')+' may refer to '+path)
    }
  }
  const affectedArr = [...affected]
  for (let i = 0; i < affectedArr.length; i++) {
    const pkg = affectedArr[i]
    if (pkg.components.length > 1) pkg.components.sort(comparePathSegments)
    if (pkg.stories.length > 1) pkg.stories.sort(comparePathSegments)
    if (pkg.tests.length > 1) pkg.tests.sort(comparePathSegments)
    if (pkg.instructions.length > 1) pkg.instructions.sort(comparePathSegments)
    if (pkg.framework === 'unknown') {
      let vue = false, react = false
      for (let j = 0; j < pkg.components.length; j++) {
        const f = pkg.components[j]
        if (f.endsWith('.vue')) vue = true
        else if (f.endsWith('.jsx') || f.endsWith('.tsx')) react = true
      }
      for (let j = 0; j < pkg.stories.length; j++) {
        const f = pkg.stories[j]
        if (f.endsWith('.vue')) vue = true
        else if (f.endsWith('.jsx') || f.endsWith('.tsx')) react = true
      }
      if (vue !== react) pkg.framework = vue ? 'vue' : 'react'
      else if (!vue && pkg.application) pkg.framework = 'static'
    }
    if (!pkg.explorers.length && pkg.components.length && (pkg.framework === 'vue' || pkg.framework === 'react')) {
      pkg.explorers.push('temporary')
    }
    if (pkg.application && !pkg.explorers.includes('app')) {
      pkg.explorers.push('app')
    }
    const lock = pkgLocks?.get(pkg)
    if (lock) {
      for (const name in pkg.versions) {
        const version = lock.version(pkg, name)
        if (typeof version === 'string' && semverRe.test(version)) pkg.lockedVersions[name] = version
      }
    }
  }
  const facts = affectedArr
  const instructions = packages.flatMap(pkg => {
    if (pkg.instructions.length > 1) pkg.instructions.sort(comparePathSegments)
    return pkg.instructions.map(file => join(pkg.path, file))
  }).filter(file => {
    const dir = dirname(file.replace('.github/CODEOWNERS','CODEOWNERS'))
    return affectedArr.some(pkg => inPath(pkg.path,dir)) || changedArr.some(path=>inPath(path,dir))
  })
  const planners = packages.filter(pkg => stories ? touched.has(pkg) : pkg.path==='.' || affected.has(pkg))
  const suggestedChecks = planners.flatMap(pkg => pkg.scripts.filter(script => stories
    ? /^(test|check|build|lint)[:-](storybook|stories|histoire)(?:[:-].+)?$/.test(script) && !pkg.scripts.includes(script+':ci')
    : /^(check(?:[-:]pr)?|build|lint|typecheck|type-check|format:check|test(?:[-:].+)?|check[:-].*(purity|boundar.*))$/.test(script))
    .filter(script => !/(?:watch|update|fix)(?:$|[:-])/.test(script))
    .map(script => ({script,cwd:pkg.path,origin:pkg.manifest})))
  const changedDirs = new Set(changedArr.map(dirname))
  const changedStems = new Set(changedArr.map(stemOf))
  const neighbors = new Set<string>()
  outer: for (const pkg of affected) {
    for (const list of [pkg.components, pkg.stories, pkg.tests]) {
      for (let i = 0; i < list.length; i++) {
        const file = list[i]
        const path = join(pkg.path,file)
        if (changed.has(path)) continue
        if (changedDirs.has(dirname(path)) || changedStems.has(stemOf(file))) {
          neighbors.add(path)
          if (neighbors.size >= 32) break outer
        }
      }
    }
  }
  return {
    packages:facts, instructions, adjacent:[...neighbors],
    consumers:[...found].sort(), affectedPackages:affectedArr.map(pkg => pkg.path).sort(),
    uncertainties:[...warnings], suggestedChecks,
    reviewRequired:scope.kind === 'shared' || dependencyChange || touched.size > 1 || warnings.size > 0 ||
      changedArr.some(file=>file === 'package.json' || file.endsWith('/package.json')),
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
