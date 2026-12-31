// Local, static input analysis. All decisions about changes use the baseline's
// package boundaries. A candidate cannot relax those rules by editing a manifest.
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse as parseVue } from 'vue/compiler-sfc'
import { aliases, resembles, resolveFile } from './aliases.ts'
import { discover, type Package } from './discover.ts'
import { checkStory, parseModule, walk } from './story-scope.ts'

type Scope = {kind:string; paths:string[]; story?:string}
type Input = {scope:Scope; changes?:string[]; validateOnly?:boolean}
type Edges = {imports:Map<string,boolean>; uncertain:boolean; signatures:string[]}

const sourceFile = /\.(?:[mc]?[jt]sx?|vue|css|scss|less)$/
const cssFile = /\.(?:css|scss|less)$/
const tsNoJsx = /\.[mc]?ts$/
const jsxFile = /\.[jt]sx$/
const fixture = /(?:^|\/)(?:__tests__|tests?|stories|\.storybook)\/|\.(?:stories|story|test|spec)(?:\.|$)/
const ignoredDirs = new Set(['node_modules','coverage','dist','build','target','storybook-static','histoire-dist','__snapshots__','vendor','cache','out'])
const vueMacros = new Set(['defineProps','defineEmits','defineModel','defineSlots','defineExpose'])
const EMPTY_EDGES: Edges = { imports: new Map(), uncertain: false, signatures: [] }
const EMPTY_PKGS: Package[] = []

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

// Content-addressed cache of extracted Edges. Keys include exact file text and
// parse mode so in-place edits never return stale entries.
const MAX_EDGE_CACHE = 8000
const MAX_CACHEABLE_BYTES = 256 * 1024
const edgeCache = new Map<string, Edges>()

function makeCacheKey(file: string, text: string, mode: '0' | '1' | '2'): string | null {
  if (text.length > MAX_CACHEABLE_BYTES) return null
  const kind = file.endsWith('.vue')
    ? 'v'
    : cssFile.test(file)
      ? 'c'
      : tsNoJsx.test(file)
        ? 't'
        : 'j'
  return kind + mode + ':' + text
}

function setCachedEdges(key: string, edges: Edges) {
  if (edgeCache.size >= MAX_EDGE_CACHE) {
    let drop = MAX_EDGE_CACHE >> 3
    for (const k of edgeCache.keys()) {
      edgeCache.delete(k)
      if (--drop <= 0) break
    }
  }
  edgeCache.set(key, edges)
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
// Returns null whenever any construct is ambiguous, dynamic, or syntactically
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

const REGEX_PRECEDING_WORDS = new Set([
  'return','case','throw','in','of','instanceof','typeof','void',
  'delete','new','yield','await','else','do','export','default',
])
const REQUIRE_DECL_PREFIXES = new Set([
  'function','async','get','set','static','public','private','protected','readonly','override','abstract',
])

function isWord(code: string, start: number, end: number, word: string): boolean {
  return end - start === word.length && code.startsWith(word, start)
}

function isIdentStart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 ||
    (c >= 128 && c !== 0x00a0 && c !== 0xfeff && c !== 0x2028 && c !== 0x2029)
}

function isIdentPart(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36 ||
    (c >= 128 && c !== 0x00a0 && c !== 0xfeff && c !== 0x2028 && c !== 0x2029)
}

function scanJsImports(code: string, isJsx: boolean, importsMap: Map<string, boolean>): boolean {
  // In JSX/TSX files, fall back to Babel if dynamic import(...) or require(...)
  // appears anywhere so JSX text apostrophes can never mask a dynamic edge.
  if (isJsx && JSX_DYNAMIC_RE.test(code)) return false

  const len = code.length
  let pos = 0
  if (len >= 2 && code.charCodeAt(0) === 35 && code.charCodeAt(1) === 33) {
    // Skip shebang line
    while (pos < len && code.charCodeAt(pos) !== 10) pos++
  }

  const stack: number[] = []
  let regexAllowed = true
  let prevWasRBrace = false
  let prevKind = T_EOF
  let prevCh = 0
  let prevStart = 0
  let prevEnd = 0

  let tokKind: number = T_EOF
  let tokStart = 0
  let tokEnd = 0
  let tokCh = 0
  let tokHasEscape = false
  let syntaxError = false

  const curKind = (): number => tokKind
  const curCh = (): number => tokCh

  function scanTemplateBody(startPos: number): number {
    let i = startPos
    while (i < len) {
      const c = code.charCodeAt(i)
      if (c === 92) {
        i += 2
        continue
      }
      if (c === 96) {
        regexAllowed = false
        prevWasRBrace = false
        return i + 1
      }
      if (c === 36 && i + 1 < len && code.charCodeAt(i + 1) === 123) {
        stack.push(96)
        regexAllowed = true
        prevWasRBrace = false
        return i + 2
      }
      i++
    }
    syntaxError = true
    return len
  }

  function nextToken(expectSpec = false): boolean {
    prevKind = tokKind
    prevCh = tokCh
    prevStart = tokStart
    prevEnd = tokEnd
    const wasRBrace = prevWasRBrace
    prevWasRBrace = false

    while (pos < len) {
      const c = code.charCodeAt(pos)
      // Whitespace
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12 ||
          c === 0x00a0 || c === 0xfeff || c === 0x2028 || c === 0x2029) {
        pos++
        continue
      }
      // Slash: comment, regex, JSX />, or division
      if (c === 47) {
        const next = pos + 1 < len ? code.charCodeAt(pos + 1) : 0
        if (next === 47) {
          // Guard against URLs like https:// inside JSX text
          if (isJsx && pos > 0 && code.charCodeAt(pos - 1) === 58) {
            syntaxError = true
            return false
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
            syntaxError = true
            return false
          }
          continue
        }
        if (isJsx && next === 62) {
          tokKind = T_PUNCT
          tokCh = P_JSX_SELF_CLOSE
          tokStart = pos
          pos += 2
          tokEnd = pos
          regexAllowed = false
          return true
        }
        if (wasRBrace) {
          // Ambiguous `}` followed by `/` (block + regex vs object / expr)
          syntaxError = true
          return false
        }
        if (regexAllowed) {
          tokStart = pos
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
            syntaxError = true
            return false
          }
          while (pos < len && isIdentPart(code.charCodeAt(pos))) pos++
          tokKind = T_OTHER
          tokEnd = pos
          tokCh = 0
          regexAllowed = false
          return true
        }
        tokKind = T_PUNCT
        tokStart = pos
        tokCh = 47
        pos += next === 61 ? 2 : 1
        tokEnd = pos
        regexAllowed = true
        return true
      }
      // String literals
      if (c === 39 || c === 34) {
        tokStart = pos
        tokHasEscape = false
        pos++
        let closed = false
        while (pos < len) {
          const ch = code.charCodeAt(pos)
          if (ch === 92) {
            tokHasEscape = true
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
        if (!closed) {
          syntaxError = true
          return false
        }
        tokKind = T_STR
        tokEnd = pos
        tokCh = 0
        if (isJsx && !expectSpec && c === 39) {
          // Guard against two apostrophes in JSX text swallowing a same-line statement.
          const raw = code.slice(tokStart + 1, tokEnd - 1)
          if (raw.includes('import ') || raw.includes('export ') || raw.includes('require(') || raw.includes('import(')) {
            syntaxError = true
            return false
          }
        }
        regexAllowed = false
        return true
      }
      // Template literal
      if (c === 96) {
        tokStart = pos
        pos = scanTemplateBody(pos + 1)
        if (syntaxError) return false
        tokKind = T_OTHER
        tokEnd = pos
        tokCh = 0
        return true
      }
      // Identifiers & keywords
      if (isIdentStart(c)) {
        tokStart = pos
        pos++
        while (pos < len && isIdentPart(code.charCodeAt(pos))) pos++
        tokKind = T_IDENT
        tokEnd = pos
        tokCh = 0
        const wlen = tokEnd - tokStart
        if (wlen >= 2 && wlen <= 10 && REGEX_PRECEDING_WORDS.has(code.slice(tokStart, tokEnd))) {
          regexAllowed = true
        } else {
          regexAllowed = false
        }
        return true
      }
      // Numbers
      if ((c >= 48 && c <= 57) || (c === 46 && pos + 1 < len && code.charCodeAt(pos + 1) >= 48 && code.charCodeAt(pos + 1) <= 57)) {
        tokStart = pos
        pos++
        while (pos < len) {
          const ch = code.charCodeAt(pos)
          if ((ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 46) {
            if ((ch === 101 || ch === 69) && pos + 1 < len) {
              const sign = code.charCodeAt(pos + 1)
              if (sign === 43 || sign === 45) { pos += 2; continue }
            }
            pos++
          } else break
        }
        tokKind = T_OTHER
        tokEnd = pos
        tokCh = 0
        regexAllowed = false
        return true
      }
      // Private identifiers `#foo`
      if (c === 35) {
        tokStart = pos
        pos++
        while (pos < len && isIdentPart(code.charCodeAt(pos))) pos++
        tokKind = T_OTHER
        tokEnd = pos
        tokCh = 0
        regexAllowed = false
        return true
      }
      // Brackets & template continuations
      if (c === 40 || c === 91 || c === 123) {
        stack.push(c)
        tokKind = T_PUNCT
        tokStart = pos
        pos++
        tokEnd = pos
        tokCh = c
        regexAllowed = true
        return true
      }
      if (c === 41 || c === 93) {
        const expected = c === 41 ? 40 : 91
        if (stack.pop() !== expected) {
          syntaxError = true
          return false
        }
        tokKind = T_PUNCT
        tokStart = pos
        pos++
        tokEnd = pos
        tokCh = c
        regexAllowed = false
        return true
      }
      if (c === 125) {
        const open = stack.pop()
        if (open === 96) {
          tokStart = pos
          pos = scanTemplateBody(pos + 1)
          if (syntaxError) return false
          tokKind = T_OTHER
          tokEnd = pos
          tokCh = 0
          return true
        }
        if (open !== 123) {
          syntaxError = true
          return false
        }
        tokKind = T_PUNCT
        tokStart = pos
        pos++
        tokEnd = pos
        tokCh = 125
        regexAllowed = false
        prevWasRBrace = true
        return true
      }
      // Multi-char punctuation
      tokStart = pos
      const next = pos + 1 < len ? code.charCodeAt(pos + 1) : 0
      if (isJsx && c === 60 && next === 47) {
        tokKind = T_PUNCT
        tokCh = P_JSX_CLOSE
        pos += 2
        tokEnd = pos
        regexAllowed = false
        return true
      }
      if (c === 61 && next === 62) {
        tokKind = T_PUNCT
        tokCh = P_ARROW
        pos += 2
        tokEnd = pos
        regexAllowed = true
        return true
      }
      if (c === 63 && next === 46 && !(pos + 2 < len && code.charCodeAt(pos + 2) >= 48 && code.charCodeAt(pos + 2) <= 57)) {
        tokKind = T_PUNCT
        tokCh = P_OPT_CHAIN
        pos += 2
        tokEnd = pos
        regexAllowed = false
        return true
      }
      if ((c === 43 && next === 43) || (c === 45 && next === 45)) {
        tokKind = T_PUNCT
        tokCh = P_INC_DEC
        pos += 2
        tokEnd = pos
        regexAllowed = false
        return true
      }
      if (c === 46 && next === 46 && pos + 2 < len && code.charCodeAt(pos + 2) === 46) {
        tokKind = T_PUNCT
        tokCh = P_SPREAD
        pos += 3
        tokEnd = pos
        regexAllowed = true
        return true
      }
      tokKind = T_PUNCT
      tokCh = c
      pos++
      tokEnd = pos
      regexAllowed = c !== 46 && c !== 64
      return true
    }

    tokKind = T_EOF
    tokCh = 0
    tokStart = pos
    tokEnd = pos
    return false
  }

  function readSpec(): string | null {
    if (curKind() !== T_STR || tokHasEscape) return null
    return code.slice(tokStart + 1, tokEnd - 1)
  }

  function parseSpecifiers(allowStringAlias: boolean): { count: number; allType: boolean } | null {
    let count = 0
    let allType = true
    while (true) {
      if (!nextToken()) return null
      if (curKind() === T_PUNCT && curCh() === 125) return { count, allType }
      if (curKind() !== T_IDENT && curKind() !== T_STR) return null
      if (curKind() === T_IDENT && isWord(code, tokStart, tokEnd, 'type')) {
        if (!nextToken()) return null
        if (curKind() === T_PUNCT && (curCh() === 44 || curCh() === 125)) {
          count++
          allType = false
          if (curCh() === 125) return { count, allType }
          continue
        }
        if (curKind() === T_IDENT && isWord(code, tokStart, tokEnd, 'as')) {
          return null
        }
        if (curKind() !== T_IDENT && curKind() !== T_STR) return null
        count++
      } else {
        count++
        allType = false
      }
      if (!nextToken()) return null
      if (curKind() === T_IDENT && isWord(code, tokStart, tokEnd, 'as')) {
        if (!nextToken()) return null
        if (curKind() !== T_IDENT && !(allowStringAlias && curKind() === T_STR)) return null
        if (!nextToken()) return null
      }
      if (curKind() === T_PUNCT && curCh() === 125) return { count, allType }
      if (curKind() === T_PUNCT && curCh() === 44) continue
      return null
    }
  }

  let reuseCurrent = false
  while (reuseCurrent || nextToken()) {
    reuseCurrent = false
    if (syntaxError) return false
    if (curKind() !== T_IDENT) continue

    const wlen = tokEnd - tokStart
    // Fast-path length filter: only 'import' (6), 'export' (6), 'require' (7)
    if (wlen !== 6 && wlen !== 7) continue

    const first = code.charCodeAt(tokStart)
    if (first === 105 /* i */ && isWord(code, tokStart, tokEnd, 'import')) {
      if (prevKind === T_PUNCT && (prevCh === 46 || prevCh === P_OPT_CHAIN)) continue
      const depthAtImport = stack.length
      if (!nextToken(true)) return !syntaxError && stack.length === 0
      if (curKind() === T_PUNCT && (curCh() === 46 || curCh() === 58 || curCh() === 44 || curCh() === 125 || curCh() === 41 || curCh() === 93 || curCh() === 59 || curCh() === 61)) {
        reuseCurrent = true
        continue
      }
      if (curKind() === T_PUNCT && curCh() === 40) {
        // Dynamic import(...), TSImportType, or method import() -> Babel fallback
        return false
      }
      if (depthAtImport !== 0) {
        // Import inside a module/namespace block -> Babel fallback
        return false
      }
      // Side-effect import: `import 'spec'`
      if (curKind() === T_STR) {
        const spec = readSpec()
        if (spec === null) return false
        addEdge(importsMap, spec, false)
        continue
      }
      let isTypeDecl = false
      let haveBindingAfterType = false
      if (curKind() === T_IDENT && isWord(code, tokStart, tokEnd, 'type')) {
        if (!nextToken()) return false
        if (curKind() === T_IDENT && isWord(code, tokStart, tokEnd, 'from')) {
          // `import type from 'spec'`
          if (!nextToken(true)) return false
          const spec = readSpec()
          if (spec === null) return false
          addEdge(importsMap, spec, false)
          continue
        }
        if (curKind() === T_PUNCT && curCh() === 61) {
          // `import type = require('spec')` (binding named `type`)
          if (!nextToken()) return false
          if (curKind() === T_IDENT && isWord(code, tokStart, tokEnd, 'require')) {
            if (!nextToken() || curKind() !== T_PUNCT || curCh() !== 40) return false
            if (!nextToken(true)) return false
            const spec = readSpec()
            if (spec === null) return false
            if (!nextToken() || curKind() !== T_PUNCT || curCh() !== 41) return false
            addEdge(importsMap, spec, false)
            continue
          }
          if (curKind() === T_IDENT) continue
          return false
        }
        if (curKind() === T_PUNCT && curCh() === 44) {
          // `import type, { ... } from 'spec'`
          haveBindingAfterType = true
        } else {
          isTypeDecl = true
        }
      }
      if (haveBindingAfterType) {
        // Already consumed default binding `type` and `,`
        if (!nextToken()) return false
        if (curKind() === T_PUNCT && curCh() === 42) {
          if (!nextToken() || curKind() !== T_IDENT || !isWord(code, tokStart, tokEnd, 'as')) return false
          if (!nextToken() || curKind() !== T_IDENT) return false
        } else if (curKind() === T_PUNCT && curCh() === 123) {
          if (!parseSpecifiers(false)) return false
        } else {
          return false
        }
        if (!nextToken() || curKind() !== T_IDENT || !isWord(code, tokStart, tokEnd, 'from')) return false
        if (!nextToken(true)) return false
        const spec = readSpec()
        if (spec === null) return false
        addEdge(importsMap, spec, false)
        continue
      }
      if (curKind() === T_PUNCT && curCh() === 42) {
        // `import [type] * as ns from 'spec'`
        if (!nextToken() || curKind() !== T_IDENT || !isWord(code, tokStart, tokEnd, 'as')) return false
        if (!nextToken() || curKind() !== T_IDENT) return false
        if (!nextToken() || curKind() !== T_IDENT || !isWord(code, tokStart, tokEnd, 'from')) return false
        if (!nextToken(true)) return false
        const spec = readSpec()
        if (spec === null) return false
        addEdge(importsMap, spec, isTypeDecl)
        continue
      }
      if (curKind() === T_PUNCT && curCh() === 123) {
        // `import [type] { ... } from 'spec'`
        const parsed = parseSpecifiers(false)
        if (!parsed) return false
        if (!nextToken() || curKind() !== T_IDENT || !isWord(code, tokStart, tokEnd, 'from')) return false
        if (!nextToken(true)) return false
        const spec = readSpec()
        if (spec === null) return false
        addEdge(importsMap, spec, isTypeDecl || (parsed.count > 0 && parsed.allType))
        continue
      }
      if (curKind() === T_IDENT) {
        // Default import or TS `import [type] x = require('spec')`
        if (!nextToken()) return false
        if (curKind() === T_PUNCT && curCh() === 61) {
          if (!nextToken()) return false
          if (curKind() === T_IDENT && isWord(code, tokStart, tokEnd, 'require')) {
            if (!nextToken() || curKind() !== T_PUNCT || curCh() !== 40) return false
            if (!nextToken(true)) return false
            const spec = readSpec()
            if (spec === null) return false
            if (!nextToken() || curKind() !== T_PUNCT || curCh() !== 41) return false
            addEdge(importsMap, spec, isTypeDecl)
            continue
          }
          if (curKind() === T_IDENT) continue
          return false
        }
        if (curKind() === T_IDENT && isWord(code, tokStart, tokEnd, 'from')) {
          if (!nextToken(true)) return false
          const spec = readSpec()
          if (spec === null) return false
          addEdge(importsMap, spec, isTypeDecl)
          continue
        }
        if (curKind() === T_PUNCT && curCh() === 44) {
          if (isTypeDecl) return false
          if (!nextToken()) return false
          if (curKind() === T_PUNCT && curCh() === 42) {
            if (!nextToken() || curKind() !== T_IDENT || !isWord(code, tokStart, tokEnd, 'as')) return false
            if (!nextToken() || curKind() !== T_IDENT) return false
          } else if (curKind() === T_PUNCT && curCh() === 123) {
            if (!parseSpecifiers(false)) return false
          } else {
            return false
          }
          if (!nextToken() || curKind() !== T_IDENT || !isWord(code, tokStart, tokEnd, 'from')) return false
          if (!nextToken(true)) return false
          const spec = readSpec()
          if (spec === null) return false
          addEdge(importsMap, spec, false)
          continue
        }
        return false
      }
      return false
    }

    if (first === 101 /* e */ && isWord(code, tokStart, tokEnd, 'export')) {
      if (prevKind === T_PUNCT && (prevCh === 46 || prevCh === P_OPT_CHAIN)) continue
      const depthAtExport = stack.length
      if (!nextToken()) return !syntaxError && stack.length === 0
      if (curKind() === T_PUNCT && (curCh() === 58 || curCh() === 44 || curCh() === 125 || curCh() === 41 || curCh() === 93 || curCh() === 59 || curCh() === 61)) {
        reuseCurrent = true
        continue
      }
      if (depthAtExport !== 0) {
        if ((curKind() === T_PUNCT && (curCh() === 123 || curCh() === 42)) ||
            (curKind() === T_IDENT && isWord(code, tokStart, tokEnd, 'type'))) {
          return false
        }
        reuseCurrent = true
        continue
      }
      let isTypeDecl = false
      if (curKind() === T_IDENT && isWord(code, tokStart, tokEnd, 'type')) {
        if (!nextToken()) return !syntaxError && stack.length === 0
        if (curKind() === T_PUNCT && (curCh() === 123 || curCh() === 42)) {
          isTypeDecl = true
        } else {
          reuseCurrent = true
          continue
        }
      }
      if (curKind() === T_PUNCT && curCh() === 42) {
        // `export [type] * [as ns] from 'spec'`
        if (!nextToken()) return false
        if (curKind() === T_IDENT && isWord(code, tokStart, tokEnd, 'as')) {
          if (!nextToken() || (curKind() !== T_IDENT && curKind() !== T_STR)) return false
          if (!nextToken()) return false
        }
        if (curKind() !== T_IDENT || !isWord(code, tokStart, tokEnd, 'from')) return false
        if (!nextToken(true)) return false
        const spec = readSpec()
        if (spec === null) return false
        addEdge(importsMap, spec, isTypeDecl)
        continue
      }
      if (curKind() === T_PUNCT && curCh() === 123) {
        // `export [type] { ... } [from 'spec']`
        const parsed = parseSpecifiers(true)
        if (!parsed) return false
        if (!nextToken()) return !syntaxError && stack.length === 0
        if (curKind() === T_IDENT && isWord(code, tokStart, tokEnd, 'from')) {
          if (!nextToken(true)) return false
          const spec = readSpec()
          if (spec === null) return false
          addEdge(importsMap, spec, isTypeDecl || (parsed.count > 0 && parsed.allType))
          continue
        }
        reuseCurrent = true
        continue
      }
      // `export const/function/class/default/import/...` — reprocess next token
      reuseCurrent = true
      continue
    }

    if (first === 114 /* r */ && isWord(code, tokStart, tokEnd, 'require')) {
      if (prevKind === T_PUNCT && (prevCh === 46 || prevCh === P_OPT_CHAIN)) continue
      const savedPrevKind = prevKind
      const savedPrevCh = prevCh
      const savedPrevStart = prevStart
      const savedPrevEnd = prevEnd
      if (!nextToken()) return !syntaxError && stack.length === 0
      if (curKind() !== T_PUNCT || curCh() !== 40) {
        reuseCurrent = true
        continue
      }
      if (savedPrevKind === T_IDENT && REQUIRE_DECL_PREFIXES.has(code.slice(savedPrevStart, savedPrevEnd))) {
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
      if (!nextToken(true)) return false
      const spec = readSpec()
      if (spec === null) return false
      if (!nextToken() || curKind() !== T_PUNCT || curCh() !== 41) return false
      addEdge(importsMap, spec, false)
    }
  }

  return !syntaxError && stack.length === 0
}

function extractEdges(file: string, text: string, strictParse: boolean, needSignatures: boolean): Edges {
  const mode: '0' | '1' | '2' = needSignatures ? '2' : strictParse ? '1' : '0'
  const key = makeCacheKey(file, text, mode)
  if (key !== null) {
    const cached = edgeCache.get(key)
    if (cached) return cached
    if (!strictParse) {
      // A strictly parsed entry for the same content is also valid for unedited use.
      const alt = edgeCache.get(key[0] + '1:' + text) ?? edgeCache.get(key[0] + '2:' + text)
      if (alt) return alt
    }
  }
  if (cssFile.test(file)) {
    const edges: Edges = { imports: new Map(), uncertain: false, signatures: [] }
    scanCss(text, edges.imports)
    if (key !== null) setCachedEdges(key, edges)
    return edges
  }
  if (!strictParse && !file.endsWith('.vue')) {
    const importsMap = new Map<string, boolean>()
    if (scanJsImports(text, jsxFile.test(file), importsMap)) {
      const edges: Edges = { imports: importsMap, uncertain: false, signatures: [] }
      if (key !== null) setCachedEdges(key, edges)
      return edges
    }
  }

  const edges: Edges = { imports: new Map(), uncertain: false, signatures: [] }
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
        if (strictParse || !scanJsImports(block.content, jsxFile.test(scriptPath), edges.imports)) {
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

  if (key !== null) setCachedEdges(key, edges)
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

// Fast manifest-only discovery for validateOnly mode: finds every package.json
// boundary without parsing lockfiles or indexing untouched source files.
function discoverManifests(checkout: string): { root: string; packages: Package[] } {
  const root = realpathSync(checkout)
  const packages: Package[] = []
  function visit(dir: string, relDir: string) {
    const entries = readdirSync(dir, { withFileTypes: true })
    let hasPackage = false
    let hasIndexHtml = false
    const subdirs: string[] = []
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (entry.isDirectory()) {
        const name = entry.name
        if (!name.startsWith('.') && !ignoredDirs.has(name)) subdirs.push(name)
      } else if (entry.isFile()) {
        if (entry.name === 'package.json') hasPackage = true
        else if (entry.name === 'index.html') hasIndexHtml = true
      }
    }
    if (!relDir || hasPackage) {
      const pkg = hasPackage ? JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) : {}
      const runtime = { ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies }
      const publishesLibrary = pkg.main || pkg.module || pkg.exports
      const application = hasIndexHtml ||
        (!publishesLibrary && !!pkg.scripts?.build && !!pkg.scripts?.dev && !/^(?:histoire|storybook)\b/.test(pkg.scripts.dev))
      packages.push({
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
      })
    }
    if (subdirs.length > 1) subdirs.sort((a, b) => a.localeCompare(b))
    for (let i = 0; i < subdirs.length; i++) {
      const name = subdirs[i]
      visit(join(dir, name), relDir ? relDir + '/' + name : name)
    }
  }
  visit(root, '')
  return { root, packages }
}

// Fast module path indexer for candidate snapshots in full analysis mode.
function collectModules(checkout: string): Set<string> {
  const result = new Set<string>()
  function visit(dir: string, relDir: string) {
    const entries = readdirSync(dir, { withFileTypes: true })
    const subdirs: string[] = []
    const files: string[] = []
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      if (entry.isDirectory()) {
        const name = entry.name
        if (!name.startsWith('.') && !ignoredDirs.has(name)) subdirs.push(name)
      } else if (entry.isFile() && sourceFile.test(entry.name)) {
        files.push(entry.name)
      }
    }
    if (files.length > 1) files.sort((a, b) => a.localeCompare(b))
    for (let i = 0; i < files.length; i++) {
      result.add(relDir ? relDir + '/' + files[i] : files[i])
    }
    if (subdirs.length > 1) subdirs.sort((a, b) => a.localeCompare(b))
    for (let i = 0; i < subdirs.length; i++) {
      const name = subdirs[i]
      visit(join(dir, name), relDir ? relDir + '/' + name : name)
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

  let packages: Package[]
  let hasBase: (file: string) => boolean
  let hasAfter: (file: string) => boolean
  let files: Iterable<string>

  if (validateOnly) {
    const { root: baseRoot, packages: found } = discoverManifests(base)
    packages = found.sort((a, b) => b.path.length - a.path.length)
    hasBase = makeFileChecker(baseRoot)
    hasAfter = result ? makeFileChecker(realpathSync(result)) : hasBase
    const filtered: string[] = []
    for (const file of changed) {
      if (sourceFile.test(file)) filtered.push(file)
    }
    files = filtered
  } else {
    const [discovered, afterSet] = result
      ? await Promise.all([discover(base, true), Promise.resolve().then(() => collectModules(result))])
      : [await discover(base, true), undefined]
    packages = discovered.packages.sort((a, b) => b.path.length - a.path.length)
    const modules = new Set<string>()
    for (let i = 0; i < packages.length; i++) {
      const pkg = packages[i]
      const list = pkg.modules!
      const prefix = pkg.path === '.' ? '' : pkg.path + '/'
      for (let j = 0; j < list.length; j++) {
        modules.add(prefix + list[j])
      }
    }
    const after = afterSet ?? modules
    hasBase = (file: string) => modules.has(file)
    hasAfter = (file: string) => after.has(file)
    if (after === modules) {
      files = modules
    } else {
      const all: string[] = [...modules]
      for (const file of after) {
        if (!modules.has(file)) all.push(file)
      }
      files = all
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
  for (let i = 0; i < packages.length; i++) {
    const pkg = packages[i]
    const list: Package[] = []
    for (let j = 0; j < packages.length; j++) {
      if (inPath(pkg.path, packages[j].path)) list.push(packages[j])
    }
    ancestorsOf.set(pkg, list)
  }

  const warnings = new Set<string>()
  const errors = new Set<string>()
  const consumers = new Map<string,Set<string>>()
  const touched = new Set<Package>()
  for (const file of changed) touched.add(owner(file))
  const exists = (file:string) => hasAfter(file) || hasBase(file)
  const resolveAlias = aliases(base,packages,exists)
  const unresolved = new Map<string,Set<string>>()
  const basePrefix = base.endsWith('/') ? base : base + '/'
  const resultPrefix = result ? (result.endsWith('/') ? result : result + '/') : ''
  let dependencyChange = false

  for (const file of files) {
    const pkg = owner(file)
    if (stories && !touched.has(pkg)) continue
    const problem = (detail:string) => errors.add(file+' ('+pkg.name+'): '+detail)
    const edited = !!(result && changed.has(file))
    const inBase = hasBase(file)
    const inAfter = hasAfter(file)
    let baseText: string | undefined
    let afterText: string | undefined
    if (edited && scope.story) {
      if (!inBase || !inAfter) problem('A named grant requires an existing story file')
      else {
        baseText = readFileSync(basePrefix + file, 'utf8')
        afterText = readFileSync(resultPrefix + file, 'utf8')
        try {
          checkStory(baseText, afterText, file, scope.story)
        } catch (error) { problem(String(error)) }
      }
    }
    if (edited && !inAfter && !inBase) {
      problem('Unresolved package ownership')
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
      if (edited) problem('Cannot establish dependency boundaries. Review the module syntax.')
      else if (touched.has(pkg)) warnings.add('Check all of '+pkg.path+' because '+file+' could not be parsed')
      continue
    }
    if (needSignatures && inBase &&
      JSON.stringify(current.signatures) !== JSON.stringify(old.signatures))
      warnings.add('Review the changed public interface in '+file+' with its consumers')
    if (current.uncertain && touched.has(pkg)) warnings.add('Dynamic dependency in '+file)

    let specs: Iterable<string>
    if (!edited || old.imports.size === 0) {
      specs = current.imports.keys()
    } else if (current.imports.size === 0) {
      specs = old.imports.keys()
    } else {
      const union = new Set<string>(old.imports.keys())
      for (const s of current.imports.keys()) union.add(s)
      specs = union
    }

    const pkgDepInfo = pkgDeps.get(pkg)!
    const pkgAncestors = ancestorsOf.get(pkg)!
    let fileDir: string | undefined

    for (const spec of specs) {
      const added = edited && (!old.imports.has(spec) || (current.imports.get(spec) === true && !old.imports.get(spec)))
      let target = pkg
      let referenced:string | undefined
      let path:string | undefined
      if (spec.charCodeAt(0) === 46 /* . */) {
        fileDir ??= fastDirname(file)
        path = joinRelative(fileDir,spec)
        if (path === '..' || path.startsWith('../')) {
          if (added) problem('Import escapes the repository: '+spec)
          continue
        }
        target = owner(path)
        referenced = resolveFile(path,exists)
        if (!referenced && changed.has(path)) referenced = path
        if (!referenced && added) warnings.add('Unresolved local dependency '+spec+' in '+file)
      } else {
        let name: string
        const firstSlash = spec.indexOf('/')
        if (spec.charCodeAt(0) === 64 /* @ */) {
          if (firstSlash === -1) name = spec
          else {
            const secondSlash = spec.indexOf('/', firstSlash + 1)
            name = secondSlash === -1 ? spec : spec.slice(0, secondSlash)
          }
        } else {
          name = firstSlash === -1 ? spec : spec.slice(0, firstSlash)
        }
        const matched = packagesByName.get(name) ?? EMPTY_PKGS
        if (matched.length > 1 && added) problem('Ambiguous package '+name)
        const external = isBuiltin(spec) || pkgDepInfo.deps.has(name) || pkgDepInfo.dev.has(name)
        if (matched.length === 1 && matched[0] !== pkg) target = matched[0]
        else {
          referenced = path = resolveAlias(file,spec,pkg)
          if (path) target = owner(path)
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
          problem('Production imports development dependency '+name)
      }
      if (added) {
        try { checkEdge(file,spec,pkg,target,pkgDepInfo.deps,path) } catch (error) { problem(String(error)) }
        if (target !== pkg) dependencyChange = true
      }
      if (!validateOnly) {
        const key = referenced ?? (target !== pkg ? target.path : null)
        if (key) {
          let bucket = consumers.get(key)
          if (!bucket) { bucket = new Set(); consumers.set(key, bucket) }
          bucket.add(file)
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
    for (const file of list) {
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
    if (missed.length) warnings.add('Unresolved import '+spec+' in '+missed[0]+
      (missed.length > 1 ? ' and '+(missed.length-1)+' more' : '')+' may refer to '+path)
  }
  const affectedArr = [...affected]
  const facts = affectedArr.map(({modules:_,...summary}) => summary)
  const instructions = packages.flatMap(pkg => pkg.instructions.map(file => join(pkg.path,file))).filter(file => {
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
