// Fast Histoire preview builder and preloader for both cold and warm worker runs.
import { EventEmitter } from 'node:events'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { cpus, tmpdir } from 'node:os'
import { dirname, join, relative, resolve as resolvePath } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MessageChannel } from 'node:worker_threads'
import { recordBuildTiming, runBuildCommandAsync } from './commands.ts'
import type { Options } from './catalog.ts'
import type { Package } from './discover.ts'
import {
  VENDOR_INVALIDATING,
  cleanEnv,
  collectVendorPreloadsForEntry,
  computeVendorKey,
  copyVendorFiles,
  createGraphVendorObservePlugin,
  createVendorExternalPlugin,
  editedFiles,
  executable,
  findInModules,
  forgetVueTypes,
  loadVendorFromDisk,
  prebundleGraphVendor,
  sharedWorkspaceVendorDir,
  viteVersionFromEntry,
  withStdoutToStderr,
  type FileChanges,
  type HistoireModules,
  type VendorCacheEntry,
  type WarmHistoire,
  type WarmState,
} from './fast.ts'

type FastCollectDeps = {
  workerUrl: string
  workerData?: {
    hnode: string
    birpcPath: string
    viteNodeClientPath: string
  }
  tinypoolPath: string
  birpcPath: string
  viteNodeServerPath: string
}

type FastCollectModules = {
  getContextRegistry: any
  slash: (s: string) => string
  formatThrown: any
  finalizeCollectedStoryFile: any
  getCollectThreadCount: any
  createBirpc: any
  ViteNodeServer: any
}

type LeanHistoireModules = {
  hnode: string
  findAllStories: any
  generateEntryHtml: any
  getSerializedStoryData: any
  APP_PATH: string
  getHistoireStyleFiles: any
  getDefaultConfig: any
  mergeConfig: any
  processConfig: any
  getContextRegistry: any
  closeContext: any
  finalizeCollectedStoryFile: any
  mergeHistoireViteConfig: any
  createVirtualFilesPlugin: any
  createFileNamePlugin: any
  hasProjectVitest: any
  histoireSharedPath: string
  resolveBrowserRuntimePaths: any
}

type CachedBuildConfig = {
  cfg: Record<string, any>
  basePlugins: any[]
  bundlerKey: 'rolldownOptions' | 'rollupOptions'
  vueConfigured: boolean
  hasMarkdownPlugins: boolean
}

type FastWarmHistoire = WarmHistoire & {
  hnode: string
  leanMods?: LeanHistoireModules
  buildCfg?: CachedBuildConfig
  hasMarkdownDocs?: boolean
}

type HistoireFound = {
  hnode: string
  viteEntry: string
  pkgPath: string
  leanSupported: boolean
  fastCollect?: FastCollectDeps
}

type GraphObserveState = {
  capturedDefine?: Record<string, any>
  capturedMode?: string
  frontier: any[]
}

type StaticVariantSpec = {
  id?: string
  title?: string
  icon?: string
  iconColor?: string
}

type StaticStorySpec = {
  id?: string
  title?: string
  group?: string
  icon?: string
  iconColor?: string
  docsOnly?: boolean
  variants: StaticVariantSpec[]
}

type StoryFileInspection = {
  hasInlineDocs: boolean
  usesControls: boolean
  usesHstJson: boolean
  staticStory: StaticStorySpec | null
}

const tinypoolCtorCache = new Map<string, any>()
const fastCollectModCache = new Map<string, FastCollectModules>()
const leanHistoireModCache = new Map<string, LeanHistoireModules>()
const fallbackHistoireModCache = new Map<string, HistoireModules>()
const storyInspectCache = new Map<string, { mtimeMs: number; size: number; info: StoryFileInspection }>()
const sandboxIconAliasCache = new Map<string, string | null>()
let configLoadSeq = 0

const HISTOIRE_CONTROLS_URL = new URL('./histoire-controls.html', import.meta.url)
const COLLECT_WORKER_URL = new URL('./histoire-collect-worker.js', import.meta.url)

const MARKDOWN_SCAN_SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage',
  'histoire-dist', 'storybook-static', 'out', 'cache', 'vendor', '__snapshots__',
])

const SAFE_STATIC_PLUGINS = new Set([
  'builtin:vanilla-support',
  'builtin:tailwind-tokens',
  '@histoire/plugin-vue',
  '@histoire/plugin-react',
])

const SAFE_VUE_RUNTIME_ATTRS = new Set([
  'init-state', 'initstate', 'setup-app', 'setupapp',
  'auto-props-disabled', 'autopropsdisabled',
  'responsive-disabled', 'responsivedisabled',
  'source', 'key',
])

const SAFE_REACT_RUNTIME_PROPS = new Set([
  'initState', 'setupApp', 'source', 'autoPropsDisabled', 'responsiveDisabled', 'key',
])

const CONTROLS_USAGE_RE = /(?:<Hst[A-Z]|#controls\b|v-slot:controls\b|slot\s*=\s*["']controls["']|@histoire\/controls|histoire\/client|\bcontrols\s*[:=]\s*(?:\(|function|\{)|\bHst(?:Button|ButtonGroup|Checkbox|CheckboxList|ColorSelect|ColorShades|CopyIcon|Json|Number|PulsatingDisc|Radio|Select|Slider|Switch|Text|Textarea|TokenGrid|TokenList)\b)/
const HST_JSON_RE = /\bHstJson\b/
const INLINE_DOCS_RE = /<docs\b/i

const CONTROLS_ICON_STUB_PREFIX = '\0design-hst-builtin-icon:'
const CONTROLS_PKG_STUB_ID = '\0design-hst-controls-pkg'
const JSON_EDITOR_STUB_ID = '\0design-hst-json-editor'

const CONTROLS_PKG_STUB_CODE = `const Noop = () => null
export const components = {}
export function configureControlsApp() {}
export const BuiltinIcon = Noop
export const HstButton = Noop
export const HstButtonGroup = Noop
export const HstCheckbox = Noop
export const HstCheckboxList = Noop
export const HstColorSelect = Noop
export const HstColorShades = Noop
export const HstCopyIcon = Noop
export const HstJson = Noop
export const HstNumber = Noop
export const HstPulsatingDisc = Noop
export const HstRadio = Noop
export const HstSelect = Noop
export const HstSlider = Noop
export const HstSwitch = Noop
export const HstText = Noop
export const HstTextarea = Noop
export const HstTokenGrid = Noop
export const HstTokenList = Noop
export const LoadingDelayBoundary = Noop
export function useControlsTheme() { return { value: false } }
export function useHistoireControls() { return null }
export function provideHistoireControls() {}
export function useLoadingDelay() { return { value: false } }
`

const JSON_EDITOR_STUB_CODE = `export default { name: 'HstJsonEditor', render: () => null }\n`

// Fast <1ms directory scan checking whether any `.story.md` doc exists.
// Histoire's markdown watcher only indexes `**/*.story.md`.
function hasMarkdownDocs(base: string): boolean {
  const stack = [base]
  while (stack.length) {
    const dir = stack.pop()!
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) }
    catch { continue }
    for (const e of entries) {
      const name = e.name
      if (e.isDirectory()) {
        if (name.startsWith('.') || MARKDOWN_SCAN_SKIP_DIRS.has(name)) continue
        stack.push(join(dir, name))
      } else if (e.isFile() && name.endsWith('.story.md')) {
        return true
      }
    }
  }
  return false
}

// ---------------------------------------------------------------------------
// Conservative static story metadata parsers (Vue `.story.vue` & React JSX/TSX)
// Any dynamic expression, loop, conditional, controls slot, docs block, or
// unknown pattern returns `null`, falling back cleanly to full JSDOM collection.
// ---------------------------------------------------------------------------

function extractOuterVueTemplate(src: string): string | null {
  let i = 0
  const n = src.length
  let outerStart = -1
  let outerContentStart = -1
  let depth = 0
  let foundOuter = false
  let result: string | null = null

  while (i < n) {
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4)
      i = end === -1 ? n : end + 3
      continue
    }
    if (src[i] === '<') {
      // Skip <script ...>...</script> and <style ...>...</style> at top level
      if (depth === 0 && /^<(?:script|style)\b/i.test(src.slice(i, i + 8))) {
        const tag = src[i + 2].toLowerCase() === 'c' ? 'script' : 'style'
        const closeRe = new RegExp(`</${tag}\\s*>`, 'i')
        const rest = src.slice(i)
        const m = closeRe.exec(rest)
        i = m ? i + m.index + m[0].length : n
        continue
      }
      if (/^<template(?:\s|>|\/|$)/i.test(src.slice(i, i + 12))) {
        const tagEnd = findHtmlTagEnd(src, i)
        if (tagEnd === -1) return null
        const selfClosing = src[tagEnd - 1] === '/'
        if (depth === 0) {
          if (foundOuter) return null // multiple top-level <template> blocks
          const tagHeader = src.slice(i + 9, selfClosing ? tagEnd - 1 : tagEnd)
          if (/\b(?:lang|src)\s*=/i.test(tagHeader)) return null
          foundOuter = true
          if (selfClosing) return ''
          outerStart = i
          outerContentStart = tagEnd + 1
          depth = 1
        } else if (!selfClosing) {
          depth++
        }
        i = tagEnd + 1
        continue
      }
      if (/^<\/template\s*>/i.test(src.slice(i, i + 14))) {
        const closeEnd = src.indexOf('>', i)
        if (closeEnd === -1) return null
        depth--
        if (depth === 0 && outerStart !== -1) {
          result = src.slice(outerContentStart, i)
          outerStart = -1
        } else if (depth < 0) {
          return null
        }
        i = closeEnd + 1
        continue
      }
    }
    i++
  }
  return depth === 0 ? result : null
}

function findHtmlTagEnd(src: string, start: number): number {
  let quote = ''
  for (let i = start + 1; i < src.length; i++) {
    const ch = src[i]
    if (quote) {
      if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
  }
  return -1
}

type ParsedAttr = { name: string; value?: string; bound: boolean }

function parseHtmlTagAttrs(raw: string): ParsedAttr[] | null {
  const attrs: ParsedAttr[] = []
  let i = 0
  const n = raw.length
  while (i < n) {
    while (i < n && /\s/.test(raw[i])) i++
    if (i >= n) break
    const nameStart = i
    while (i < n && !/[\s=/>]/.test(raw[i])) i++
    const rawName = raw.slice(nameStart, i)
    if (!rawName) return null
    while (i < n && /\s/.test(raw[i])) i++
    let value: string | undefined
    if (i < n && raw[i] === '=') {
      i++
      while (i < n && /\s/.test(raw[i])) i++
      if (i >= n) return null
      const q = raw[i]
      if (q === '"' || q === "'") {
        const end = raw.indexOf(q, i + 1)
        if (end === -1) return null
        value = raw.slice(i + 1, end)
        i = end + 1
      } else {
        const vStart = i
        while (i < n && !/[\s>]/.test(raw[i])) i++
        value = raw.slice(vStart, i)
      }
    }
    const bound = rawName.startsWith(':') || rawName.startsWith('v-bind:')
    const name = rawName.startsWith(':')
      ? rawName.slice(1)
      : rawName.startsWith('v-bind:')
        ? rawName.slice(7)
        : rawName
    attrs.push({ name, value, bound })
  }
  return attrs
}

function parseStaticVueStory(src: string): StaticStorySpec | null {
  if (INLINE_DOCS_RE.test(src)) return null
  if (/\b(?:defineStory|vitest|vi\.mock|vi\.hoisted|addStory|addVariant)\b/.test(src)) return null
  if (/(?:provide|inject)\s*\(/.test(src)) return null
  if (/(?:#controls\b|v-slot:controls\b|slot\s*=\s*["']controls["'])/.test(src)) return null

  const rawTpl = extractOuterVueTemplate(src)
  if (rawTpl === null) return null
  const tpl = rawTpl.replace(/<!--[\s\S]*?-->/g, '')
  if (/\bv-for\b|<component\b/i.test(tpl)) return null

  // Find all <Story ...> opening tags; require exactly one.
  const storyMatches: Array<{ start: number; tagEnd: number; selfClosing: boolean; attrRaw: string }> = []
  const tagRe = /<story(?=\s|>|\/)/gi
  let m: RegExpExecArray | null
  while ((m = tagRe.exec(tpl)) !== null) {
    const tagEnd = findHtmlTagEnd(tpl, m.index)
    if (tagEnd === -1) return null
    const selfClosing = tpl[tagEnd - 1] === '/'
    const attrRaw = tpl.slice(m.index + 6, selfClosing ? tagEnd - 1 : tagEnd)
    storyMatches.push({ start: m.index, tagEnd, selfClosing, attrRaw })
    tagRe.lastIndex = tagEnd + 1
  }
  if (storyMatches.length !== 1) return null

  const sm = storyMatches[0]
  // Ensure nothing before <Story> has conditional directives.
  const beforeStory = tpl.slice(0, sm.start)
  if (/\bv-(?:if|else|for|bind)\b/.test(beforeStory)) return null

  const storyAttrs = parseHtmlTagAttrs(sm.attrRaw)
  if (!storyAttrs) return null

  const spec: StaticStorySpec = { variants: [] }
  for (const attr of storyAttrs) {
    const low = attr.name.toLowerCase()
    if (low === 'v-bind' || low === 'v-if' || low === 'v-else' || low === 'v-else-if' || low === 'v-for') return null
    if (low === 'layout' || low === 'matrix' || low === 'meta') return null
    if (low.startsWith('#') || low.startsWith('v-slot')) return null
    if (low === 'id' || low === 'title' || low === 'group' || low === 'icon' || low === 'icon-color' || low === 'iconcolor') {
      if (attr.bound || attr.value === undefined || attr.value.includes('&')) return null
      if (low === 'id') spec.id = attr.value
      else if (low === 'title') spec.title = attr.value
      else if (low === 'group') spec.group = attr.value
      else if (low === 'icon') spec.icon = attr.value
      else spec.iconColor = attr.value
    } else if (low === 'docs-only' || low === 'docsonly') {
      if (attr.bound) return null
      spec.docsOnly = attr.value === undefined || attr.value === '' || attr.value === 'true'
    } else if (attr.bound) {
      if (!SAFE_VUE_RUNTIME_ATTRS.has(low)) return null
    }
  }

  let storyInner = ''
  if (!sm.selfClosing) {
    const closeMatch = /<\/story\s*>/i.exec(tpl.slice(sm.tagEnd + 1))
    if (!closeMatch) return null
    storyInner = tpl.slice(sm.tagEnd + 1, sm.tagEnd + 1 + closeMatch.index)
  }

  if (/\bv-(?:if|else(?:-if)?|for)\b/.test(storyInner)) return null

  const varRe = /<variant(?=\s|>|\/)/gi
  while ((m = varRe.exec(storyInner)) !== null) {
    const tagEnd = findHtmlTagEnd(storyInner, m.index)
    if (tagEnd === -1) return null
    const selfClosing = storyInner[tagEnd - 1] === '/'
    const attrRaw = storyInner.slice(m.index + 8, selfClosing ? tagEnd - 1 : tagEnd)
    const attrs = parseHtmlTagAttrs(attrRaw)
    if (!attrs) return null
    const vSpec: StaticVariantSpec = {}
    for (const attr of attrs) {
      const low = attr.name.toLowerCase()
      if (low === 'v-bind' || low === 'v-if' || low === 'v-else' || low === 'v-else-if' || low === 'v-for') return null
      if (low === 'meta' || low.startsWith('#') || low.startsWith('v-slot')) return null
      if (low === 'id' || low === 'title' || low === 'icon' || low === 'icon-color' || low === 'iconcolor') {
        if (attr.bound || attr.value === undefined || attr.value.includes('&')) return null
        if (low === 'id') vSpec.id = attr.value
        else if (low === 'title') vSpec.title = attr.value
        else if (low === 'icon') vSpec.icon = attr.value
        else vSpec.iconColor = attr.value
      } else if (attr.bound) {
        if (!SAFE_VUE_RUNTIME_ATTRS.has(low)) return null
      }
    }
    spec.variants.push(vSpec)
    varRe.lastIndex = tagEnd + 1
  }

  return spec
}

// Strip JS line/block comments while preserving string literals (and template literals).
function stripJsComments(src: string): string {
  let out = ''
  let i = 0
  const n = src.length
  while (i < n) {
    const ch = src[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch
      out += ch
      i++
      while (i < n) {
        const c = src[i]
        out += c
        i++
        if (c === '\\' && i < n) {
          out += src[i]
          i++
        } else if (c === q) {
          break
        }
      }
      continue
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2
      while (i < n && src[i] !== '\n') i++
      continue
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      i = end === -1 ? n : end + 2
      out += ' '
      continue
    }
    out += ch
    i++
  }
  return out
}

function skipBalancedBraces(src: string, openBraceIdx: number): number {
  let depth = 0
  let i = openBraceIdx
  const n = src.length
  while (i < n) {
    const ch = src[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch
      i++
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue }
        if (src[i] === q) { i++; break }
        i++
      }
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  return -1
}

type JsxProp = { name: string; kind: 'string' | 'expr' | 'bool'; value?: string }

function parseJsxOpeningTag(src: string, tagNameEnd: number): { props: JsxProp[]; tagEnd: number; selfClosing: boolean } | null {
  const props: JsxProp[] = []
  let i = tagNameEnd
  const n = src.length
  while (i < n) {
    while (i < n && /\s/.test(src[i])) i++
    if (i >= n) return null
    if (src[i] === '>') return { props, tagEnd: i, selfClosing: false }
    if (src[i] === '/' && src[i + 1] === '>') return { props, tagEnd: i + 1, selfClosing: true }
    if (src[i] === '{') return null // spread `{...props}` -> bail out
    const nameStart = i
    while (i < n && /[A-Za-z0-9_$-]/.test(src[i])) i++
    const name = src.slice(nameStart, i)
    if (!name) return null
    while (i < n && /\s/.test(src[i])) i++
    if (src[i] !== '=') {
      props.push({ name, kind: 'bool' })
      continue
    }
    i++
    while (i < n && /\s/.test(src[i])) i++
    if (i >= n) return null
    const ch = src[i]
    if (ch === '"' || ch === "'") {
      let val = ''
      i++
      while (i < n && src[i] !== ch) {
        if (src[i] === '\\' && i + 1 < n) {
          val += src[i + 1]
          i += 2
        } else {
          val += src[i]
          i++
        }
      }
      if (i >= n) return null
      i++
      props.push({ name, kind: 'string', value: val })
    } else if (ch === '{') {
      const closeBrace = skipBalancedBraces(src, i)
      if (closeBrace === -1) return null
      const expr = src.slice(i + 1, closeBrace).trim()
      props.push({ name, kind: 'expr', value: expr })
      i = closeBrace + 1
    } else {
      return null
    }
  }
  return null
}

function parseStaticReactStory(src: string): StaticStorySpec | null {
  if (!/import\s*\{[^}]*\bStory\b[^}]*\}\s*from\s*['"]@histoire\/plugin-react['"]/.test(src)) return null
  if (/\b(?:Story|Variant)\s+as\b/.test(src)) return null
  if (/\b(?:vitest|vi\.mock|vi\.hoisted|createElement|Array\.from)\b|\.flatMap\s*\(|\.map\s*\(|\bfor\s*\(|\bwhile\s*\(/.test(src)) {
    return null
  }

  const clean = stripJsComments(src)
  // Locate `<Story` outside strings
  const storyPositions: number[] = []
  let i = 0
  while (i < clean.length) {
    const ch = clean[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch
      i++
      while (i < clean.length) {
        if (clean[i] === '\\') { i += 2; continue }
        if (clean[i] === q) { i++; break }
        i++
      }
      continue
    }
    if (ch === '<' && clean.startsWith('<Story', i) && /[\s/>]/.test(clean[i + 6] ?? '')) {
      storyPositions.push(i)
      i += 6
      continue
    }
    i++
  }
  if (storyPositions.length !== 1) return null

  const storyOpen = parseJsxOpeningTag(clean, storyPositions[0] + 6)
  if (!storyOpen) return null

  const spec: StaticStorySpec = { variants: [] }
  for (const p of storyOpen.props) {
    if (p.name === 'layout' || p.name === 'matrix' || p.name === 'meta' || p.name === 'controls') return null
    if (p.name === 'id' || p.name === 'title' || p.name === 'group' || p.name === 'icon' || p.name === 'iconColor') {
      if (p.kind !== 'string' || p.value === undefined || p.value.includes('&')) return null
      spec[p.name] = p.value
    } else if (p.name === 'docsOnly') {
      if (p.kind === 'bool') spec.docsOnly = true
      else if (p.kind === 'expr' && (p.value === 'true' || p.value === 'false')) spec.docsOnly = p.value === 'true'
      else return null
    } else if (p.kind === 'expr' && !SAFE_REACT_RUNTIME_PROPS.has(p.name)) {
      return null
    }
  }

  if (storyOpen.selfClosing) return spec

  // Walk inside <Story>...</Story>
  let cur = storyOpen.tagEnd + 1
  const closeStoryIdx = clean.indexOf('</Story>', cur)
  if (closeStoryIdx === -1) return null
  const innerEnd = closeStoryIdx

  while (cur < innerEnd) {
    const ch = clean[cur]
    if (ch === '{') {
      const endBrace = skipBalancedBraces(clean, cur)
      if (endBrace === -1 || endBrace > innerEnd) return null
      const expr = clean.slice(cur + 1, endBrace)
      if (/\bVariant\b/.test(expr)) return null
      cur = endBrace + 1
      continue
    }
    if (ch === '<' && clean.startsWith('<Variant', cur) && /[\s/>]/.test(clean[cur + 8] ?? '')) {
      const varOpen = parseJsxOpeningTag(clean, cur + 8)
      if (!varOpen || varOpen.tagEnd > innerEnd) return null
      const vSpec: StaticVariantSpec = {}
      for (const p of varOpen.props) {
        if (p.name === 'meta' || p.name === 'controls') return null
        if (p.name === 'id' || p.name === 'title' || p.name === 'icon' || p.name === 'iconColor') {
          if (p.kind !== 'string' || p.value === undefined || p.value.includes('&')) return null
          vSpec[p.name] = p.value
        } else if (p.kind === 'expr' && !SAFE_REACT_RUNTIME_PROPS.has(p.name)) {
          return null
        }
      }
      spec.variants.push(vSpec)
      if (varOpen.selfClosing) {
        cur = varOpen.tagEnd + 1
      } else {
        const varClose = clean.indexOf('</Variant>', varOpen.tagEnd + 1)
        if (varClose === -1 || varClose > innerEnd) return null
        const varBody = clean.slice(varOpen.tagEnd + 1, varClose)
        if (/<Variant\b|<Story\b/.test(varBody)) return null
        cur = varClose + 10
      }
      continue
    }
    cur++
  }

  return spec
}

function inspectStorySource(src: string, filePath: string, allowStatic: boolean): StoryFileInspection {
  const hasInlineDocs = INLINE_DOCS_RE.test(src)
  const usesControls = CONTROLS_USAGE_RE.test(src)
  const usesHstJson = HST_JSON_RE.test(src)
  let staticStory: StaticStorySpec | null = null
  if (allowStatic && !hasInlineDocs && !usesControls) {
    if (filePath.endsWith('.story.vue')) {
      staticStory = parseStaticVueStory(src)
    } else if (filePath.endsWith('.story.jsx') || filePath.endsWith('.story.tsx')) {
      staticStory = parseStaticReactStory(src)
    }
  }
  return { hasInlineDocs, usesControls, usesHstJson, staticStory }
}

function inspectStoryFile(filePath: string): StoryFileInspection {
  try {
    const st = statSync(filePath)
    const cached = storyInspectCache.get(filePath)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.info
    }
    const src = readFileSync(filePath, 'utf8')
    const info = inspectStorySource(src, filePath, true)
    if (storyInspectCache.size > 2048) storyInspectCache.clear()
    storyInspectCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, info })
    return info
  } catch {
    return { hasInlineDocs: true, usesControls: true, usesHstJson: true, staticStory: null }
  }
}

function inspectStoryList(items: Array<string | { path: string; virtual?: boolean; moduleCode?: string }>): {
  hasInlineDocs: boolean
  controlsPruned: boolean
  jsonEditorPruned: boolean
  allStatic: boolean
  byPath: Map<string, StoryFileInspection>
} {
  let hasInlineDocs = false
  let anyControls = false
  let anyJson = false
  let allStatic = items.length > 0
  const byPath = new Map<string, StoryFileInspection>()
  for (const item of items) {
    const p = typeof item === 'string' ? item : item.path
    const info = typeof item !== 'string' && item.virtual
      ? inspectStorySource(String(item.moduleCode ?? ''), p, false)
      : inspectStoryFile(p)
    byPath.set(p, info)
    if (info.hasInlineDocs) hasInlineDocs = true
    if (info.usesControls) anyControls = true
    if (info.usesHstJson) anyJson = true
    if (!info.staticStory) allStatic = false
  }
  const controlsPruned = !anyControls
  const jsonEditorPruned = controlsPruned || !anyJson
  return { hasInlineDocs, controlsPruned, jsonEditorPruned, allStatic, byPath }
}

function canUseStaticProjectCollection(ctx: any): boolean {
  if (!ctx?.config) return false
  if (ctx.config.setupFile) return false
  if (Array.isArray(ctx.config.setupCode) && ctx.config.setupCode.length > 0) return false
  if (Array.isArray(ctx.markdownFiles) && ctx.markdownFiles.length > 0) return false
  const plugins = ctx.config.plugins ?? []
  for (const plugin of plugins) {
    if (!plugin?.name || !SAFE_STATIC_PLUGINS.has(plugin.name)) return false
  }
  return true
}

function applyStaticStory(storyFile: any, spec: StaticStorySpec, ctx: any, finalize: any) {
  const storyId = spec.id ?? storyFile.id
  const isReact = storyFile.supportPluginId === 'react'
  const variants = spec.variants.length > 0
    ? spec.variants.map((v, idx) => ({
        id: v.id ?? `${storyId}-${idx}`,
        title: v.title ?? 'untitled',
        ...(v.icon !== undefined ? { icon: v.icon } : {}),
        ...(v.iconColor !== undefined ? { iconColor: v.iconColor } : {}),
      }))
    : [{ id: '_default', title: 'default' }]
  const storyData: Record<string, any> = {
    id: storyId,
    title: spec.title ?? storyFile.fileName,
    ...(spec.group !== undefined ? { group: spec.group } : {}),
    ...(spec.icon !== undefined ? { icon: spec.icon } : {}),
    ...(spec.iconColor !== undefined ? { iconColor: spec.iconColor } : {}),
    ...(isReact
      ? (spec.docsOnly !== undefined ? { docsOnly: spec.docsOnly } : {})
      : { docsOnly: Boolean(spec.docsOnly), hasCustomControls: false }),
    variants,
  }
  finalize(storyFile, ctx, storyData)
}

function findHistoireModules(dirs: string[]): HistoireFound | undefined {
  const hnode = findInModules(dirs, 'histoire/dist/node')
  const viteEntry = findInModules(dirs, 'vite/dist/node/index.js')
  if (!hnode || !viteEntry) return undefined
  const required = [
    'context.js', 'stories.js', 'markdown.js', 'vite/index.js', 'vite/acquire-server.js',
    'collect/index.js', 'build/vite-config.js', 'build/html.js', 'build-serialize.js', 'alias.js',
  ]
  if (!required.every(f => existsSync(join(hnode, f)))) return undefined

  const leanFiles = [
    'config/defaults.js',
    'config/merge.js',
    'config/process.js',
    'runtime/registry.js',
    'collect/finalize.js',
    'vite/merge-config.js',
    'vite/resolve-paths.js',
    'vite/extra-plugins.js',
    'util/has-vitest.js',
    'virtual/vite-plugin.js',
  ]
  const leanSupported = leanFiles.every(f => existsSync(join(hnode, f)))
  const pkgPath = join(dirname(dirname(hnode)), 'package.json')
  const fastCollect = resolveFastCollectDeps(hnode, pkgPath)
  return { hnode, viteEntry, pkgPath, leanSupported, fastCollect }
}

function resolveFastCollectDeps(hnode: string, pkgPath: string): FastCollectDeps | undefined {
  const internalFiles = [
    'collect/worker.js',
    'collect/finalize.js',
    'collect/errors.js',
    'collect/threads.js',
    'runtime/registry.js',
    'util/fs.js',
  ]
  if (!internalFiles.every(f => existsSync(join(hnode, f)))) return undefined
  try {
    const req = createRequire(pkgPath)
    const tinypoolPath = req.resolve('@akryum/tinypool')
    const birpcPath = req.resolve('birpc')
    const viteNodeServerPath = req.resolve('vite-node/server')

    const customWorkerFiles = ['dom/native-events.js', 'dom/env.js', 'collect/meta.js', 'collect/run.js']
    if (customWorkerFiles.every(f => existsSync(join(hnode, f)))) {
      try {
        const viteNodeClientPath = req.resolve('vite-node/client')
        return {
          workerUrl: COLLECT_WORKER_URL.href,
          workerData: { hnode, birpcPath, viteNodeClientPath },
          tinypoolPath,
          birpcPath,
          viteNodeServerPath,
        }
      } catch {
        // Fall through to Histoire's built-in worker.
      }
    }

    return {
      workerUrl: pathToFileURL(join(hnode, 'collect/worker.js')).href,
      tinypoolPath,
      birpcPath,
      viteNodeServerPath,
    }
  } catch {
    return undefined
  }
}

function estimateCollectThreads(storyCount: number): number {
  const configured = storyCount >= 2
    ? Math.min(storyCount, Math.max(2, Math.min(Math.ceil(storyCount / 8), 4)))
    : 1
  return Math.max(Math.min(configured, cpus().length - 1), 1)
}

// Spawn Tinypool at t = 0 BEFORE heavy histoire/vite module imports start so the
// worker thread boots Node + imports jsdom on another core in true OS parallelism.
async function prewarmTinypool(
  deps: FastCollectDeps | undefined,
  threads: number,
): Promise<{ pool: any; threads: number; Tinypool: any } | undefined> {
  if (!deps) return undefined
  try {
    let Tinypool = tinypoolCtorCache.get(deps.tinypoolPath)
    if (!Tinypool) {
      const mod = await import(pathToFileURL(deps.tinypoolPath).href)
      Tinypool = mod?.default ?? mod?.Tinypool ?? mod
      if (typeof Tinypool !== 'function') return undefined
      tinypoolCtorCache.set(deps.tinypoolPath, Tinypool)
    }
    const pool = new Tinypool({
      filename: deps.workerUrl,
      ...(deps.workerData ? { workerData: deps.workerData } : {}),
      useAtomics: typeof process.versions.webcontainer !== 'string',
      minThreads: threads,
      maxThreads: threads,
    })
    return { pool, threads, Tinypool }
  } catch {
    return undefined
  }
}

async function loadFastCollectModules(
  hnode: string,
  deps: FastCollectDeps | undefined,
): Promise<FastCollectModules | undefined> {
  if (!deps) return undefined
  const cached = fastCollectModCache.get(hnode)
  if (cached) return cached
  try {
    const load = (p: string) => import(pathToFileURL(join(hnode, p)).href)
    // Intentionally omits `collect/catalog-cache.js` because it imports `config/load.js`
    // (pulling in jiti + Babel) solely for `readStorySourceSha256`, which we do not use.
    const [
      { getContextRegistry },
      { slash },
      { formatThrown },
      { finalizeCollectedStoryFile },
      { getCollectThreadCount },
      { createBirpc },
      { ViteNodeServer },
    ] = await Promise.all([
      load('runtime/registry.js'),
      load('util/fs.js'),
      load('collect/errors.js'),
      load('collect/finalize.js'),
      load('collect/threads.js'),
      import(pathToFileURL(deps.birpcPath).href),
      import(pathToFileURL(deps.viteNodeServerPath).href),
    ])
    if (
      typeof getContextRegistry !== 'function' ||
      typeof slash !== 'function' ||
      typeof formatThrown !== 'function' ||
      typeof finalizeCollectedStoryFile !== 'function' ||
      typeof getCollectThreadCount !== 'function' ||
      typeof createBirpc !== 'function' ||
      typeof ViteNodeServer !== 'function'
    ) {
      return undefined
    }
    const mods: FastCollectModules = {
      getContextRegistry,
      slash,
      formatThrown,
      finalizeCollectedStoryFile,
      getCollectThreadCount,
      createBirpc,
      ViteNodeServer,
    }
    fastCollectModCache.set(hnode, mods)
    return mods
  } catch {
    return undefined
  }
}

// Loads only the lean Histoire submodules required for sandbox builds — avoiding
// `context.js` (jiti + Babel), `markdown.js` (markdown-it + shiki), `collect/index.js`,
// `vite/core-plugin.js`, and `build/vite-config.js` unless actually needed.
async function loadLeanHistoireModules(hnode: string): Promise<LeanHistoireModules | undefined> {
  const cached = leanHistoireModCache.get(hnode)
  if (cached) return cached
  try {
    const load = (p: string) => import(pathToFileURL(join(hnode, p)).href)
    const [
      { findAllStories },
      { generateEntryHtml },
      { getSerializedStoryData },
      { APP_PATH, getHistoireStyleFiles },
      { getDefaultConfig },
      { mergeConfig },
      { processConfig },
      { getContextRegistry, closeContext },
      { finalizeCollectedStoryFile },
      { mergeHistoireViteConfig },
      { createVirtualFilesPlugin },
      { createFileNamePlugin },
      { hasProjectVitest },
      { histoireSharedPath, resolveBrowserRuntimePaths },
    ] = await Promise.all([
      load('stories.js'),
      load('build/html.js'),
      load('build-serialize.js'),
      load('alias.js'),
      load('config/defaults.js'),
      load('config/merge.js'),
      load('config/process.js'),
      load('runtime/registry.js'),
      load('collect/finalize.js'),
      load('vite/merge-config.js'),
      load('virtual/vite-plugin.js'),
      load('vite/extra-plugins.js'),
      load('util/has-vitest.js'),
      load('vite/resolve-paths.js'),
    ])
    if (
      typeof findAllStories !== 'function' ||
      typeof generateEntryHtml !== 'function' ||
      typeof getSerializedStoryData !== 'function' ||
      typeof getHistoireStyleFiles !== 'function' ||
      typeof getDefaultConfig !== 'function' ||
      typeof mergeConfig !== 'function' ||
      typeof processConfig !== 'function' ||
      typeof getContextRegistry !== 'function' ||
      typeof finalizeCollectedStoryFile !== 'function' ||
      typeof mergeHistoireViteConfig !== 'function' ||
      typeof createVirtualFilesPlugin !== 'function' ||
      typeof createFileNamePlugin !== 'function' ||
      typeof hasProjectVitest !== 'function' ||
      typeof resolveBrowserRuntimePaths !== 'function' ||
      !APP_PATH
    ) {
      return undefined
    }
    const mods: LeanHistoireModules = {
      hnode,
      findAllStories,
      generateEntryHtml,
      getSerializedStoryData,
      APP_PATH,
      getHistoireStyleFiles,
      getDefaultConfig,
      mergeConfig,
      processConfig,
      getContextRegistry,
      closeContext,
      finalizeCollectedStoryFile,
      mergeHistoireViteConfig,
      createVirtualFilesPlugin,
      createFileNamePlugin,
      hasProjectVitest,
      histoireSharedPath,
      resolveBrowserRuntimePaths,
    }
    leanHistoireModCache.set(hnode, mods)
    return mods
  } catch {
    return undefined
  }
}

// Fallback full Histoire loader for incompatible versions or exotic setups.
// Still keeps `collect/index.js` and `markdown.js` lazy until actually invoked.
async function loadFallbackHistoireModules(hnode: string, state?: WarmState): Promise<HistoireModules> {
  if (state?.hstModules && state.hstModules.hnode === hnode) return state.hstModules
  const cached = fallbackHistoireModCache.get(hnode)
  if (cached) {
    if (state) state.hstModules = cached
    return cached
  }
  const load = (p: string) => import(pathToFileURL(join(hnode, p)).href)
  const [
    { createContext },
    { findAllStories },
    { getViteConfigWithPlugins },
    { acquireViteServer },
    { createBuildViteConfig },
    { generateEntryHtml },
    { getSerializedStoryData },
    { APP_PATH },
  ] = await Promise.all([
    load('context.js'),
    load('stories.js'),
    load('vite/index.js'),
    load('vite/acquire-server.js'),
    load('build/vite-config.js'),
    load('build/html.js'),
    load('build-serialize.js'),
    load('alias.js'),
  ])
  let cachedScanMarkdown: any
  const scanMarkdownFiles = async (ctx: any) => {
    if (!cachedScanMarkdown) {
      cachedScanMarkdown = (await load('markdown.js')).scanMarkdownFiles
    }
    return cachedScanMarkdown(ctx)
  }
  let cachedUseCollect: any
  const useCollectStories = async (...args: any[]) => {
    if (!cachedUseCollect) {
      cachedUseCollect = (await load('collect/index.js')).useCollectStories
    }
    return cachedUseCollect(...args)
  }
  const mods: HistoireModules = {
    hnode,
    createContext,
    findAllStories,
    scanMarkdownFiles,
    getViteConfigWithPlugins,
    acquireViteServer,
    useCollectStories,
    createBuildViteConfig,
    generateEntryHtml,
    getSerializedStoryData,
    APP_PATH,
  }
  fallbackHistoireModCache.set(hnode, mods)
  if (state) state.hstModules = mods
  return mods
}

// Fast native-ESM Histoire context builder that avoids jiti/Babel config parsing,
// duplicate Vite config resolution, and the 4 workbench-only plugin inventory steps
// that `__sandbox.html` never uses. Falls back cleanly to Histoire's `createContext`
// on any error or non-ESM/exotic config.
async function createSandboxContext(
  base: string,
  configPath: string,
  hnode: string,
  viteMod: any,
  leanMods: LeanHistoireModules | undefined,
  preloadedUserConfig?: any,
  preloadedViteConfig?: any,
): Promise<any> {
  if (leanMods) {
    const root = resolvePath(base)
    const ctx: any = {
      root,
      configFile: resolvePath(root, configPath),
      config: undefined,
      resolvedViteConfig: undefined,
      mode: 'build',
      storyFiles: [],
      supportPlugins: [],
      markdownFiles: [],
      registeredCommands: [],
      workbenchPlugins: [],
      commandClientSetupFiles: new Map(),
      pluginMetadata: [],
      pluginInventory: [],
    }
    try {
      let userConfig = preloadedUserConfig
      if (!userConfig) {
        const mtimeMs = statSync(ctx.configFile).mtimeMs
        const loadedMod = await import(`${pathToFileURL(ctx.configFile).href}?design=${mtimeMs}-${++configLoadSeq}`)
        userConfig = loadedMod?.default ?? loadedMod
      }
      if (!userConfig || typeof userConfig !== 'object') {
        throw new Error('Non-object Histoire config export')
      }

      const { pluginContext } = leanMods.getContextRegistry(ctx)
      const viteConfig = preloadedViteConfig ?? await viteMod.resolveConfig({ root }, 'build')
      const viteHistoireConfig = viteConfig.histoire ?? {}
      const preUserConfig = leanMods.mergeConfig(userConfig, viteHistoireConfig)

      let defaultConfig = leanMods.getDefaultConfig()
      for (const plugin of [...defaultConfig.plugins, ...(preUserConfig.plugins ?? [])]) {
        if (plugin?.defaultConfig) {
          const res = await plugin.defaultConfig(defaultConfig, 'build', pluginContext)
          if (res) defaultConfig = leanMods.mergeConfig(res, defaultConfig)
        }
      }

      let config = leanMods.mergeConfig(preUserConfig, defaultConfig)
      for (const plugin of config.plugins) {
        if (plugin?.config) {
          const res = await plugin.config(config, 'build', pluginContext)
          if (res) config = leanMods.mergeConfig(res, config)
        }
      }

      // If any plugin ships a production frame workbench script, fall back to
      // full `createContext` so browser entry resolution populates `workbenchPlugins`.
      if (config.plugins.some((p: any) => p?.workbench?.frame && !p.workbench.devOnly)) {
        throw new Error('Plugin declares frame workbench entry')
      }

      ctx.config = config
      ctx.supportPlugins = config.plugins.map((p: any) => p.supportPlugin).filter(Boolean)
      ctx.resolvedViteConfig = await leanMods.mergeHistoireViteConfig(viteConfig, ctx)
      await leanMods.processConfig(ctx)
      for (const plugin of ctx.config.plugins) {
        await plugin.configResolved?.(ctx.config, pluginContext)
        if (plugin.commands?.length) ctx.registeredCommands.push(...plugin.commands)
      }
      return ctx
    } catch {
      await leanMods.closeContext?.(ctx).catch(() => {})
    }
  }

  const { createContext } = await import(pathToFileURL(join(hnode, 'context.js')).href)
  return createContext({ configFile: configPath, mode: 'build' })
}

// Mirrors Histoire's `useCollectStories`, reusing a pre-spawned Tinypool so
// worker startup and jsdom import overlap with context & Vite server setup.
async function createFastCollector(
  prewarmed: { pool: any; threads: number; Tinypool: any } | undefined,
  collectMods: FastCollectModules | undefined,
  deps: FastCollectDeps | undefined,
  options: { server: any; watcher: EventEmitter; throws?: boolean },
  ctx: any,
  hnode: string,
): Promise<{ collector: any; tookPrewarmed: boolean }> {
  if (!collectMods || !deps) {
    const { useCollectStories } = await import(pathToFileURL(join(hnode, 'collect/index.js')).href)
    return {
      collector: useCollectStories(
        { server: options.server, mainServer: { watcher: options.watcher }, throws: options.throws ?? true },
        ctx,
      ),
      tookPrewarmed: false,
    }
  }

  const { server, watcher } = options
  const workerData = deps.workerData
  const {
    getContextRegistry,
    slash,
    formatThrown,
    finalizeCollectedStoryFile,
    getCollectThreadCount,
    createBirpc,
    ViteNodeServer,
  } = collectMods

  const desiredThreads = getCollectThreadCount(ctx.mode, cpus().length, ctx.config.collectMaxThreads)
  let threadPool: any
  let tookPrewarmed = false
  if (prewarmed && desiredThreads === prewarmed.threads) {
    threadPool = prewarmed.pool
    tookPrewarmed = true
  } else {
    if (prewarmed) {
      await prewarmed.pool.destroy().catch(() => {})
      tookPrewarmed = true
    }
    let Tinypool = prewarmed?.Tinypool ?? tinypoolCtorCache.get(deps.tinypoolPath)
    if (!Tinypool) {
      const mod = await import(pathToFileURL(deps.tinypoolPath).href)
      Tinypool = mod?.default ?? mod?.Tinypool ?? mod
      tinypoolCtorCache.set(deps.tinypoolPath, Tinypool)
    }
    threadPool = new Tinypool({
      filename: deps.workerUrl,
      ...(deps.workerData ? { workerData: deps.workerData } : {}),
      useAtomics: typeof process.versions.webcontainer !== 'string',
      minThreads: desiredThreads,
      maxThreads: desiredThreads,
    })
  }

  const node = new ViteNodeServer(server, {
    deps: {
      inline: [
        /histoire\/dist/,
        /histoire\/client/,
        /histoire\/network/,
        /@histoire\/[\w-]+\/dist/,
        /histoire-[\w-]+\/dist/,
        /@vue\/devtools-api/,
        /vite\w*\/dist\/client\/(client|env).mjs/,
        ...(ctx.config.viteNodeInlineDeps ?? []),
        new RegExp(resolvePath(getContextRegistry(ctx).tempDir, 'plugins').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      ],
      fallbackCJS: true,
    },
    transformMode: ctx.config.viteNodeTransformMode,
  })

  const ports = new Set<any>()
  let stopped = false
  let destroying: Promise<void> | undefined
  let invalidationRevision = 0
  let invalidateAll = false
  const invalidatedFiles = new Set<string>()

  function clearCache() {
    server.moduleGraph.invalidateAll()
    node.fetchCache.clear()
  }

  function createChannel() {
    const channel = new MessageChannel()
    const port = channel.port2
    const workerPort = channel.port1
    ports.add(port)
    createBirpc({
      fetchModule: (id: string) => node.fetchModule(id),
      resolveId: (id: string, importer?: string) => node.resolveId(id, importer),
    }, {
      post: (data: any) => port.postMessage(data),
      on: (data: any) => port.on('message', data),
    })
    return { port, workerPort }
  }

  function invalidate(file: string) {
    if (!stopped) {
      const normalized = slash(file)
      invalidationRevision++
      if (!invalidateAll) {
        invalidatedFiles.add(normalized)
        if (invalidatedFiles.size > 4096) {
          invalidateAll = true
          invalidatedFiles.clear()
        }
      }
      threadPool.broadcastMessage({
        kind: 'hst:invalidate',
        file: normalized,
      })
    }
  }

  watcher.on('change', invalidate)

  async function executeStoryFile(storyFile: any) {
    let port: any
    try {
      const channel = createChannel()
      port = channel.port
      const { workerPort } = channel
      const payload: Record<string, any> = {
        root: server.config.root,
        base: server.config.base,
        storyFile,
        port: workerPort,
        invalidation: { revision: invalidationRevision, files: [...invalidatedFiles], all: invalidateAll },
      }
      if (workerData) payload.workerConfig = workerData
      const { storyData } = await threadPool.run(payload, { transferList: [workerPort] })
      if (!Array.isArray(storyData) || storyData.length === 0) {
        delete storyFile.story
        delete storyFile.treePath
        delete storyFile.treeFile
        return { status: 'empty' }
      }
      const story = structuredClone(storyData[0])
      finalizeCollectedStoryFile(storyFile, ctx, storyData[0])
      return { status: 'collected', story }
    } catch (e: any) {
      delete storyFile.story
      delete storyFile.treePath
      delete storyFile.treeFile
      process.stderr.write(
        `Error while collecting story ${storyFile.path}:\n${e?.frame ? `${e.message}\n${e.frame}` : formatThrown(e)}\n`,
      )
      if (options.throws ?? true) throw e
      return { status: 'failed', error: e }
    } finally {
      if (port) {
        ports.delete(port)
        port.close()
      }
    }
  }

  function destroy() {
    if (!destroying) {
      stopped = true
      watcher.off('change', invalidate)
      destroying = (async () => {
        try {
          await threadPool.destroy()
        } finally {
          for (const port of ports) port.close()
          ports.clear()
        }
      })()
    }
    return destroying
  }

  return {
    collector: { clearCache, executeStoryFile, destroy },
    tookPrewarmed,
  }
}

function computeHistoireVendorKey(
  root: string,
  base: string,
  configRel: string,
  hstPkgPath: string,
  viteVersion: string,
  controlsPruned: boolean,
  jsonEditorPruned: boolean,
): string {
  const extraFiles: Array<{ path: string; label: string }> = [
    { path: join(base, configRel), label: 'HST:config' },
    { path: hstPkgPath, label: 'HST:package.json' },
  ]
  const extraTag = `${configRel}:c${controlsPruned ? 0 : 1}:j${jsonEditorPruned ? 0 : 1}`
  return computeVendorKey('hst-vendor-v6', root, base, viteVersion, extraFiles, extraTag)
}

// Detect the exact export alias `sandbox-shared-*.js` imports from `./controls-*.js`
// (e.g. `import { t as BuiltinIcon } from "./controls-DpdwHd4q.js"`).
// Returns null if `sandbox-shared` imports anything other than `BuiltinIcon`.
function detectSandboxBuiltinIconAlias(importerPath: string): string | null {
  const cached = sandboxIconAliasCache.get(importerPath)
  if (cached !== undefined) return cached
  let alias: string | null = null
  try {
    const head = readFileSync(importerPath, 'utf8').slice(0, 512)
    const m = /import\s*\{([^}]+)\}\s*from\s*["']\.\/controls-[^"']+\.js["']/.exec(head)
    if (m) {
      const spec = m[1].trim()
      const single = /^([\w$]+)\s+as\s+BuiltinIcon$/.exec(spec)
      if (single) alias = single[1]
      else if (spec === 'BuiltinIcon') alias = 'BuiltinIcon'
    }
  } catch {}
  sandboxIconAliasCache.set(importerPath, alias)
  return alias
}

// Prunes dead `@histoire/controls` (~819 KB) and `HstJsonEditor` (~426 KB) bloat
// from `__sandbox.html` whenever project stories do not declare Histoire controls
// or `HstJson`. `histoire-controls.html` uses native postMessage directly and
// never mounts `@histoire/controls` UI.
function createHistoireControlsPrunePlugin(
  controlsPruned: boolean,
  jsonEditorPruned: boolean,
  isRolldown: boolean,
): any | undefined {
  if (!controlsPruned && !jsonEditorPruned) return undefined
  const resolveHandler = (source: string, importer?: string) => {
    if (!importer) return null
    if (controlsPruned) {
      if (source === '@histoire/controls') {
        return CONTROLS_PKG_STUB_ID
      }
      if (
        /(?:^|\/)controls-[^/?#]+\.js$/.test(source) &&
        /(?:^|[\\/])@histoire[\\/]app[\\/]dist[\\/]bundled[\\/]chunks[\\/]sandbox-shared-[^\\/]+\.js$/.test(importer)
      ) {
        const alias = detectSandboxBuiltinIconAlias(importer)
        if (alias) return CONTROLS_ICON_STUB_PREFIX + alias
      }
    }
    if (jsonEditorPruned && /(?:^|\/)HstJsonEditor(?:-[^/?#]+)?\.js$/.test(source)) {
      return JSON_EDITOR_STUB_ID
    }
    return null
  }
  const loadHandler = (id: string) => {
    if (id === CONTROLS_PKG_STUB_ID) return CONTROLS_PKG_STUB_CODE
    if (id === JSON_EDITOR_STUB_ID) return JSON_EDITOR_STUB_CODE
    if (id.startsWith(CONTROLS_ICON_STUB_PREFIX)) {
      const alias = id.slice(CONTROLS_ICON_STUB_PREFIX.length)
      return alias === 'BuiltinIcon'
        ? 'export const BuiltinIcon = () => null\n'
        : `const BuiltinIcon = () => null\nexport { BuiltinIcon as ${alias}, BuiltinIcon }\n`
    }
    return null
  }
  return {
    name: 'design-hst-controls-prune',
    enforce: 'pre' as const,
    resolveId: isRolldown
      ? { filter: { id: /(?:^@histoire\/controls$|controls-[^/?#]+\.js$|HstJsonEditor(?:-[^/?#]+)?\.js$)/ }, handler: resolveHandler }
      : resolveHandler,
    load: isRolldown
      ? { filter: { id: /^\0design-hst-(?:controls-pkg|json-editor|builtin-icon:)/ }, handler: loadHandler }
      : loadHandler,
  }
}

// Mirrors `configureVueBuildAssets` in `histoire/dist/node/build/vite-config.js`.
function configureVueBuildAssets(plugin: any) {
  const options = plugin.api?.options
  const configured = options?.template?.transformAssetUrls
  if (!options || configured === false) return
  const assetOptions = configured && typeof configured === 'object' ? configured : {}
  const overrides = Object.values(assetOptions).some(Array.isArray) ? { tags: assetOptions } : assetOptions
  options.template = {
    ...options.template,
    transformAssetUrls: { base: null, includeAbsolute: true, ...overrides },
  }
}

function createCollectServerStub(ctx: any) {
  return {
    config: {
      ...ctx.resolvedViteConfig,
      server: {
        ...(ctx.resolvedViteConfig?.server ?? {}),
        hmr: false,
      },
    },
    watcher: new EventEmitter(),
    environments: {
      client: {
        config: ctx.resolvedViteConfig,
      },
    },
  }
}

// Builds the sandbox Vite build config directly from lean Histoire submodules,
// avoiding `vite/core-plugin.js`, `markdown.js` (shiki + markdown-it), and
// `build/vite-config.js` when the project has no markdown docs or workbench plugins.
async function createCachedBuildConfig(
  ctx: any,
  server: any,
  hnode: string,
  viteMod: any,
  leanMods: LeanHistoireModules | undefined,
  needsMarkdownPlugins: boolean,
  placeholderOutDir: string,
): Promise<CachedBuildConfig> {
  const effectiveServer = server ?? createCollectServerStub(ctx)
  if (
    leanMods &&
    !process.env.HISTOIRE_DEV &&
    (!ctx.workbenchPlugins || ctx.workbenchPlugins.length === 0)
  ) {
    try {
      const isRolldown = Boolean(viteMod.rolldownVersion) || Number.parseInt(String(viteMod.version ?? '0'), 10) >= 8
      const bundlerKey: 'rolldownOptions' | 'rollupOptions' = isRolldown ? 'rolldownOptions' : 'rollupOptions'
      const preserveEntrySignatures = isRolldown ? 'allow-extension' : 'strict'

      const userViteConfigFile = await viteMod.loadConfigFromFile(
        { command: 'build', mode: 'build' },
        undefined,
        ctx.root,
      )
      const userViteConfig = viteMod.mergeConfig(userViteConfigFile?.config ?? {}, {
        root: ctx.root,
        server: { port: 6006 },
      })
      let inlineConfig = await leanMods.mergeHistoireViteConfig(userViteConfig, ctx)
      for (const plugin of ctx.config.plugins) {
        const override = await plugin.viteConfig?.(inlineConfig, {
          mode: ctx.mode,
          isServer: false,
          browserRuntime: false,
          collecting: false,
        })
        if (override) inlineConfig = viteMod.mergeConfig(inlineConfig, override)
      }

      const projectHasVitest = leanMods.hasProjectVitest(ctx.root)
      const browserRuntimePaths = leanMods.resolveBrowserRuntimePaths(ctx, projectHasVitest)
      const { style, bundledStyle } = leanMods.getHistoireStyleFiles()

      const plugins: any[] = []
      // Lean sandbox equivalent of `createHistoireVitePlugin` (no dev middlewares or workbench Vue resolver).
      plugins.push({
        name: 'histoire-vite-plugin',
        config() {
          return {
            resolve: {
              dedupe: ['vue'],
              alias: [
                { find: 'histoire-style', replacement: style },
                { find: 'histoire-bundled-style', replacement: bundledStyle },
                { find: /^@histoire\/shared$/, replacement: leanMods.histoireSharedPath },
                ...(browserRuntimePaths.mswBrowser
                  ? [{ find: /^msw\/browser$/, replacement: browserRuntimePaths.mswBrowser }]
                  : []),
                ...(browserRuntimePaths.mswCoreHttp
                  ? [{ find: /^msw\/core\/http$/, replacement: browserRuntimePaths.mswCoreHttp }]
                  : []),
                ...(browserRuntimePaths.mswHttpFallback
                  ? [{ find: /^msw\/http$/, replacement: browserRuntimePaths.mswHttpFallback }]
                  : []),
              ],
            },
            define: {
              '__VUE_PROD_DEVTOOLS__': 'true',
              'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'development'),
              'process.env.HST_COLLECT': 'false',
              '__HST_COLLECT__': false,
            },
          }
        },
        options() {
          this.meta.histoire = { isCollecting: false }
        },
      })

      // Histoire virtual files plugin with Rolldown hook filters when available.
      const rawVirtualPlugin = leanMods.createVirtualFilesPlugin(ctx, false)
      if (isRolldown && typeof rawVirtualPlugin.resolveId === 'function' && typeof rawVirtualPlugin.load === 'function') {
        plugins.push({
          ...rawVirtualPlugin,
          resolveId: { filter: { id: /^virtual:/ }, handler: rawVirtualPlugin.resolveId },
          load: { filter: { id: /^(?:\/__resolved__virtual:|\0virtual:|virtual:\$histoire-noop$)/ }, handler: rawVirtualPlugin.load },
        })
      } else {
        plugins.push(rawVirtualPlugin)
      }

      if (projectHasVitest) {
        if (
          browserRuntimePaths.vitestMockerBrowser &&
          (browserRuntimePaths.vitestHasBundledExpect || (browserRuntimePaths.vitestExpect && browserRuntimePaths.vitestSpy))
        ) {
          const { createStoryVitestShimPlugin } = await import(pathToFileURL(join(hnode, 'vite/story-vitest-shim.js')).href)
          plugins.push(createStoryVitestShimPlugin(ctx, browserRuntimePaths))
        }
        const { createMockerPlugins } = await import(pathToFileURL(join(hnode, 'vite/mocker.js')).href)
        plugins.push(...await createMockerPlugins(ctx))
      }

      // Fast build-mode flags transform (replaces `__HISTOIRE_DEV__` with `false`).
      const flagsTransform = (code: string, id: string) => {
        if (!code.includes('__HISTOIRE_DEV__')) return
        if (!/\.(?:vue|[cm]?[jt]sx?)(?:$|\?)/.test(id)) return
        return code.replaceAll('_ctx.__HISTOIRE_DEV__', 'false').replaceAll('__HISTOIRE_DEV__', 'false')
      }
      plugins.push({
        name: 'histoire:flags',
        enforce: 'pre',
        transform: isRolldown
          ? { filter: { code: '__HISTOIRE_DEV__' }, handler: flagsTransform }
          : flagsTransform,
      })

      // Lazily load `markdown.js` (`markdown-it` + `shiki`) ONLY when `.story.md` or `<docs>` exists.
      if (needsMarkdownPlugins) {
        const { createMarkdownPlugins } = await import(pathToFileURL(join(hnode, 'markdown.js')).href)
        plugins.push(...await createMarkdownPlugins(ctx))
      }

      // File name plugin with Rolldown `.vue` filter.
      const rawFileNamePlugin = leanMods.createFileNamePlugin(ctx)
      if (isRolldown && typeof rawFileNamePlugin.transform === 'function') {
        plugins.push({
          ...rawFileNamePlugin,
          transform: { filter: { id: /\.vue$/ }, handler: rawFileNamePlugin.transform },
        })
      } else {
        plugins.push(rawFileNamePlugin)
      }

      for (const plugin of ctx.config.plugins) {
        if (plugin.vitePlugins) await plugin.vitePlugins(plugins)
      }

      const sandboxEntry = join(leanMods.APP_PATH, 'bundle-sandbox.js')
      if (isRolldown && inlineConfig.build?.rollupOptions) {
        inlineConfig.build.rolldownOptions = viteMod.mergeConfig(
          inlineConfig.build.rollupOptions,
          inlineConfig.build.rolldownOptions ?? {},
        )
        delete inlineConfig.build.rollupOptions
      }

      const cfg = viteMod.mergeConfig(inlineConfig, {
        configFile: false,
        mode: 'production',
        plugins,
        build: {
          lib: false,
          outDir: placeholderOutDir,
          emptyOutDir: false,
          cssCodeSplit: false,
          minify: false,
          ssr: false,
          [bundlerKey]: {
            preserveEntrySignatures,
            input: [sandboxEntry],
            external: [],
            plugins: [
              {
                name: 'histoire-build-bundler-options-override',
                enforce: 'post',
                options(options: any) {
                  options.external = []
                },
              },
            ],
          },
        },
      })

      cfg.plugins.push({
        name: 'histoire-vue-plugin-override',
        config(c: any) {
          const vuePlugin = c.plugins.find((p: any) => p?.name === 'vite:vue')
          if (vuePlugin) {
            const original = vuePlugin.configureServer.bind(vuePlugin)
            vuePlugin.configureServer = () => {
              original({
                ...effectiveServer,
                config: {
                  ...effectiveServer.config,
                  server: {
                    ...effectiveServer.config.server,
                    hmr: false,
                  },
                },
              })
            }
            vuePlugin.configureServer(effectiveServer)
            configureVueBuildAssets(vuePlugin)
          }
        },
      })

      cfg.plugins.push({
        name: 'histoire-build-config-override',
        enforce: 'post',
        config(c: any) {
          const bundler = (c.build[bundlerKey] ??= {})
          bundler.external = []
          bundler.preserveEntrySignatures = preserveEntrySignatures
          Object.assign(c.build, {
            cssCodeSplit: false,
            minify: false,
            ssr: false,
          })
          c.define ??= {}
          c.define.__HST_COLLECT__ = false
        },
      })

      if (isRolldown && projectHasVitest) {
        const { routeImportsThroughDynamicFacades } = await import(pathToFileURL(join(hnode, 'build/mock-facades.js')).href)
        cfg.plugins.push({
          name: 'histoire-build-dynamic-facades',
          enforce: 'post',
          generateBundle(_options: any, bundle: any) {
            routeImportsThroughDynamicFacades(bundle)
          },
        })
      }

      const basePlugins = Array.isArray(cfg.plugins) ? [...cfg.plugins] : []
      return { cfg, basePlugins, bundlerKey, vueConfigured: false, hasMarkdownPlugins: needsMarkdownPlugins }
    } catch {
      // Fall through to Histoire's built-in `createBuildViteConfig`.
    }
  }

  const { createBuildViteConfig } = await import(pathToFileURL(join(hnode, 'build/vite-config.js')).href)
  const cfg = await createBuildViteConfig(ctx, effectiveServer, placeholderOutDir)
  const bundlerKey: 'rolldownOptions' | 'rollupOptions' =
    cfg.build?.rolldownOptions ? 'rolldownOptions' : 'rollupOptions'
  const basePlugins = Array.isArray(cfg.plugins) ? [...cfg.plugins] : []
  return { cfg, basePlugins, bundlerKey, vueConfigured: false, hasMarkdownPlugins: true }
}

function prepareBuildConfig(
  cached: CachedBuildConfig,
  output: string,
  sandboxEntry: string,
  root: string,
  base: string,
  hstStaticCss: string[],
  vendorEntry: VendorCacheEntry | undefined,
  observeState: GraphObserveState | undefined,
  controlsPruned: boolean,
  jsonEditorPruned: boolean,
): Record<string, any> {
  const { bundlerKey } = cached
  const isRolldown = bundlerKey === 'rolldownOptions'
  const plugins = cached.basePlugins.filter(p => {
    if (!p) return false
    if (p.name === 'histoire-test-eligibility-transforms') return false
    if (p.name === 'histoire-vue-plugin-override' && cached.vueConfigured) return false
    return true
  })

  if (vendorEntry) {
    plugins.unshift(createVendorExternalPlugin(vendorEntry, '/__vendor/', root, base, {
      allowVirtualImporters: true,
      injectModulePreload: false,
    }))
    if (vendorEntry.cssFile && hstStaticCss.length) {
      const cssSet = new Set(hstStaticCss.map(f => f.replaceAll('\\', '/')))
      const emptyCssId = '\0design-empty-hst-css'
      plugins.unshift({
        name: 'design-hst-static-css',
        enforce: 'pre',
        resolveId(source: string) {
          if (
            source === 'histoire-style' ||
            source === 'histoire-bundled-style' ||
            cssSet.has(source.replaceAll('\\', '/'))
          ) {
            return emptyCssId
          }
          return null
        },
        load(id: string) {
          return id === emptyCssId ? '' : null
        },
      })
    }
  } else if (observeState) {
    plugins.unshift(createGraphVendorObservePlugin(root, base, observeState, isRolldown))
  }

  // Always install controls pruning BEFORE vendor externalization / observation so
  // dead controls & HstJsonEditor chunks are eliminated from cold builds AND vendor cache.
  const prunePlugin = createHistoireControlsPrunePlugin(controlsPruned, jsonEditorPruned, isRolldown)
  if (prunePlugin) {
    plugins.unshift(prunePlugin)
  }

  plugins.push({
    name: 'design-histoire-sandbox-only',
    enforce: 'post',
    config(c: any) {
      c.build ??= {}
      c.build.outDir = output
      c.build.emptyOutDir = false
      c.build[bundlerKey] ??= {}
      c.build[bundlerKey].input = [sandboxEntry]
      if (c.build[bundlerKey].output) {
        delete c.build[bundlerKey].output.codeSplitting
        delete c.build[bundlerKey].output.manualChunks
      }
      const curEnv = c.define?.['process.env.NODE_ENV']
      if (!curEnv || curEnv === '"development"' || curEnv === "'development'") {
        c.define = { ...(c.define ?? {}), 'process.env.NODE_ENV': JSON.stringify('production') }
      }
    },
    configEnvironment(name: string) {
      return name === 'client' ? { build: { outDir: output, emptyOutDir: false } } : null
    },
    configResolved(c: any) {
      if (c.build?.[bundlerKey]) {
        c.build[bundlerKey].input = [sandboxEntry]
        if (c.build[bundlerKey].output) {
          delete c.build[bundlerKey].output.codeSplitting
          delete c.build[bundlerKey].output.manualChunks
        }
      }
      const curEnv = c.define?.['process.env.NODE_ENV']
      if (c.define && (!curEnv || curEnv === '"development"' || curEnv === "'development'")) {
        c.define['process.env.NODE_ENV'] = JSON.stringify('production')
      }
      cached.vueConfigured = true
    },
  })

  const baseBuild = cached.cfg.build ?? {}
  return {
    ...cached.cfg,
    // Keep Vite mode aligned with NODE_ENV="production" so JSX transforms emit
    // production `react/jsx-runtime` instead of `react/jsx-dev-runtime` (`jsxDEV = void 0`).
    mode: 'production',
    logLevel: 'silent',
    ...(cached.cfg.define ? { define: { ...cached.cfg.define } } : {}),
    plugins,
    build: {
      ...baseBuild,
      outDir: output,
      emptyOutDir: false,
      minify: false,
      cssMinify: false,
      sourcemap: false,
      reportCompressedSize: false,
      modulePreload: false,
      cssCodeSplit: false,
      [bundlerKey]: {
        ...(baseBuild[bundlerKey] ?? {}),
        // Cold builds benefit dramatically from Rolldown treeshaking dead dev/unused branches;
        // warm vendor-externalized builds already only bundle tiny story/component chunks.
        treeshake: !vendorEntry,
      },
    },
  }
}

async function scanMarkdownIfPresent(ctx: any, hnode: string, hasMd: boolean) {
  if (!hasMd) {
    ctx.markdownFiles = []
    return
  }
  const { scanMarkdownFiles } = await import(pathToFileURL(join(hnode, 'markdown.js')).href)
  await scanMarkdownFiles(ctx)
}

// Lazily spins up the Vite collection server + Tinypool worker ONLY when a
// project has dynamic stories, setupFile/setupCode, markdown docs, or custom plugins.
async function ensureDynamicCollector(
  session: FastWarmHistoire,
  found: HistoireFound,
  prewarmed?: { pool: any; threads: number; Tinypool: any },
): Promise<{ server: any; collector: any; tookPrewarmed: boolean }> {
  if (session.server && session.collector) {
    return { server: session.server, collector: session.collector, tookPrewarmed: false }
  }
  const viteMod = session.mods.viteMod
  const hnode = session.hnode
  const [
    { getViteConfigWithPlugins },
    { acquireViteServer },
    collectMods,
  ] = await Promise.all([
    import(pathToFileURL(join(hnode, 'vite/index.js')).href),
    import(pathToFileURL(join(hnode, 'vite/acquire-server.js')).href),
    loadFastCollectModules(hnode, found.fastCollect),
  ])

  const { viteConfig } = await getViteConfigWithPlugins(true, session.ctx)
  const serverCfg = viteMod.mergeConfig(viteConfig, {
    optimizeDeps: { include: [], noDiscovery: true },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  })
  serverCfg.plugins = [
    ...(serverCfg.plugins ?? []),
    {
      name: 'design-hst-no-watch',
      enforce: 'post',
      configResolved(c: any) {
        if (c.server) c.server.watch = null
      },
    },
  ]
  const server = await acquireViteServer(serverCfg)
  server.watcher?.setMaxListeners?.(0)
  session.server = server
  await server.pluginContainer.buildStart({})
  const { collector, tookPrewarmed } = await createFastCollector(
    prewarmed,
    collectMods,
    found.fastCollect,
    { server, watcher: session.watcher, throws: true },
    session.ctx,
    hnode,
  )
  session.collector = collector
  return { server, collector, tookPrewarmed }
}

async function initHistoireSession(
  base: string,
  pkg: Package,
  found: HistoireFound,
  state?: WarmState,
  initialOutDir?: string,
): Promise<{ session: FastWarmHistoire; ephemeral: boolean }> {
  // Fast <1ms pre-scan before heavy ESM imports so static-only projects skip
  // spawning Tinypool, booting JSDOM, and loading `markdown.js` / `vite-node`.
  const hasMd = hasMarkdownDocs(base)
  const pkgStoryPaths = pkg.stories.map(s => join(base, s))
  const preScan = inspectStoryList(pkgStoryPaths)
  const likelyNeedsDynamic = hasMd || !preScan.allStatic

  const initialThreads = estimateCollectThreads(pkg.stories.length)
  const prewarmed = likelyNeedsDynamic
    ? await prewarmTinypool(found.fastCollect, initialThreads)
    : undefined
  let poolOwned = false
  let session: FastWarmHistoire | undefined
  try {
    const configPath = join(base, pkg.config!)
    const rootAbs = resolvePath(base)
    const vitePromise = state?.viteEntry === found.viteEntry && state.viteMod
      ? Promise.resolve(state.viteMod)
      : import(pathToFileURL(found.viteEntry).href)

    const leanPromise = found.leanSupported
      ? loadLeanHistoireModules(found.hnode)
      : Promise.resolve(undefined)

    // Overlap Histoire config ESM import and Vite config resolution (including
    // `@vitejs/plugin-vue` / `@vitejs/plugin-react` import) with lean Histoire imports.
    const userConfigPromise = found.leanSupported
      ? (async () => {
          try {
            const absCfg = resolvePath(rootAbs, configPath)
            const mtimeMs = statSync(absCfg).mtimeMs
            const mod = await import(`${pathToFileURL(absCfg).href}?design=${mtimeMs}-${++configLoadSeq}`)
            const cfg = mod?.default ?? mod
            return cfg && typeof cfg === 'object' ? cfg : undefined
          } catch {
            return undefined
          }
        })()
      : Promise.resolve(undefined)

    const viteConfigPromise = found.leanSupported
      ? vitePromise.then((vm: any) => vm.resolveConfig({ root: rootAbs }, 'build').catch(() => undefined))
      : Promise.resolve(undefined)

    const [leanMods, viteMod, preloadedUserConfig, preloadedViteConfig] = await Promise.all([
      leanPromise,
      vitePromise,
      userConfigPromise,
      viteConfigPromise,
    ])
    if (state) {
      state.viteMod = viteMod
      state.viteEntry = found.viteEntry
    }

    const fallbackMods = leanMods ? undefined : await loadFallbackHistoireModules(found.hnode, state)
    const findAllStories = leanMods?.findAllStories ?? fallbackMods!.findAllStories
    const generateEntryHtml = leanMods?.generateEntryHtml ?? fallbackMods!.generateEntryHtml
    const getSerializedStoryData = leanMods?.getSerializedStoryData ?? fallbackMods!.getSerializedStoryData
    const APP_PATH = leanMods?.APP_PATH ?? fallbackMods!.APP_PATH

    const ctx = await createSandboxContext(
      base,
      configPath,
      found.hnode,
      viteMod,
      leanMods,
      preloadedUserConfig,
      preloadedViteConfig,
    )
    ctx.config.collectMaxThreads ??= estimateCollectThreads(pkg.stories.length)

    session = {
      base,
      hnode: found.hnode,
      leanMods,
      ctx,
      watcher: new EventEmitter(),
      collected: false,
      hasMarkdownDocs: hasMd,
      mods: {
        findAllStories,
        generateEntryHtml,
        getSerializedStoryData,
        APP_PATH,
        viteMod,
        closeContext: leanMods?.closeContext,
      },
    }
    if (state) state.histoire = session

    const canStaticProject = canUseStaticProjectCollection(ctx)
    const placeholderOutDir = initialOutDir ?? join(base, '.histoire-build-placeholder')
    // When pre-scan shows static stories without markdown docs, overlap `findAllStories`
    // with preparing the reusable sandbox build Vite config.
    const speculativeBuildCfgPromise = !likelyNeedsDynamic && canStaticProject && !preScan.hasInlineDocs
      ? createCachedBuildConfig(ctx, undefined, found.hnode, viteMod, leanMods, false, placeholderOutDir)
      : undefined

    // Discover story files (and markdown docs only when `.story.md` exists).
    await findAllStories(ctx)
    await scanMarkdownIfPresent(ctx, found.hnode, hasMd)

    const inspection = inspectStoryList(ctx.storyFiles)
    const finalize = leanMods?.finalizeCollectedStoryFile ??
      (await import(pathToFileURL(join(found.hnode, 'collect/finalize.js')).href)).finalizeCollectedStoryFile

    const dynamicFiles: any[] = []
    if (canStaticProject && !hasMd) {
      for (const sf of ctx.storyFiles) {
        const spec = !sf.virtual ? inspection.byPath.get(sf.path)?.staticStory : null
        if (spec) {
          applyStaticStory(sf, spec, ctx, finalize)
        } else {
          dynamicFiles.push(sf)
        }
      }
    } else {
      dynamicFiles.push(...ctx.storyFiles)
    }

    const needsMarkdownPlugins = hasMd || inspection.hasInlineDocs
    if (dynamicFiles.length === 0) {
      // Pure static collection succeeded for every story: skip Tinypool, JSDOM,
      // and the collection Vite server completely!
      session.buildCfg = speculativeBuildCfgPromise && !needsMarkdownPlugins
        ? await speculativeBuildCfgPromise
        : await createCachedBuildConfig(ctx, undefined, found.hnode, viteMod, leanMods, needsMarkdownPlugins, placeholderOutDir)
      session.collected = true
      return { session, ephemeral: !state }
    }

    // Dynamic collection required for at least one story (or setupFile/markdown/custom plugin).
    if (speculativeBuildCfgPromise) await speculativeBuildCfgPromise.catch(() => {})
    const { server, collector, tookPrewarmed } = await ensureDynamicCollector(session, found, prewarmed)
    poolOwned = tookPrewarmed

    const buildCfgPromise = createCachedBuildConfig(
      ctx,
      server,
      found.hnode,
      viteMod,
      leanMods,
      needsMarkdownPlugins,
      placeholderOutDir,
    )
    const [collectRes, cfgRes] = await Promise.allSettled([
      Promise.all(dynamicFiles.map((f: any) => collector.executeStoryFile(f))),
      buildCfgPromise,
    ])
    if (collectRes.status === 'rejected') throw collectRes.reason
    if (cfgRes.status === 'fulfilled') session.buildCfg = cfgRes.value
    session.collected = true

    return { session, ephemeral: !state }
  } catch (err) {
    if (session) {
      await destroyWarmHistoire(session)
      if (state?.histoire === session) state.histoire = undefined
    }
    throw err
  } finally {
    if (prewarmed && !poolOwned) {
      await prewarmed.pool.destroy().catch(() => {})
    }
  }
}

export async function destroyWarmHistoire(h?: WarmHistoire) {
  if (!h) return
  await h.collector?.destroy?.().catch(() => {})
  await h.server?.close?.().catch(() => {})
  await h.mods?.closeContext?.(h.ctx).catch(() => {})
}

// Pre-warm Histoire context, story metadata, build Vite config, and on-disk
// `__vendor/` manifest on peer slots so 4-way parallel builds dispatch concurrently.
export async function preloadHistoire(
  root: string,
  base: string,
  pkg: Package,
  _options: Options,
  state: WarmState,
  cacheDir?: string,
): Promise<boolean> {
  if (!pkg.config) return false
  const found = findHistoireModules([base, root])
  if (!found) return false

  try {
    return await withStdoutToStderr(async () => {
      const vendorRoot = sharedWorkspaceVendorDir(root, cacheDir)
      const prevCwd = process.cwd()
      const prevNodeEnv = process.env.NODE_ENV
      if (prevCwd !== base) process.chdir(base)
      try {
        let session = state.histoire && state.histoire.base === base
          ? (state.histoire as FastWarmHistoire)
          : undefined

        if (!session) {
          if (state.histoire) {
            await destroyWarmHistoire(state.histoire)
            state.histoire = undefined
          }
          const init = await initHistoireSession(base, pkg, found, state)
          session = init.session
        } else if (!session.collected) {
          const { collector } = await ensureDynamicCollector(session, found)
          await Promise.all(session.ctx.storyFiles.map((f: any) => collector.executeStoryFile(f)))
          session.collected = true
        }

        const inspection = inspectStoryList(session.ctx.storyFiles)
        const viteVersion = viteVersionFromEntry(found.viteEntry, session.mods?.viteMod ?? state.viteMod)
        const vendorKey = computeHistoireVendorKey(
          root,
          base,
          pkg.config!,
          found.pkgPath,
          viteVersion,
          inspection.controlsPruned,
          inspection.jsonEditorPruned,
        )
        if (!state.hstVendor || state.hstVendor.key !== vendorKey) {
          const loaded = loadVendorFromDisk(vendorRoot, vendorKey)
          if (loaded) state.hstVendor = loaded
        }

        const vendorReady = Boolean(state.hstVendor && state.hstVendor.key === vendorKey)
        return Boolean(state.histoire && vendorReady)
      } catch {
        if (state.histoire) {
          await destroyWarmHistoire(state.histoire)
          state.histoire = undefined
        }
        return false
      } finally {
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV
        else process.env.NODE_ENV = prevNodeEnv
        if (prevCwd !== base && existsSync(prevCwd)) process.chdir(prevCwd)
      }
    })
  } catch {
    return false
  }
}

export async function buildHistoireFast(
  root: string,
  base: string,
  pkg: Package,
  output: string,
  options: Options,
  state?: WarmState,
  changes?: FileChanges,
  cacheDir?: string,
): Promise<any | undefined> {
  if (!pkg.config) throw new Error('Histoire configuration is missing')
  const found = findHistoireModules([base, root])
  if (!found) {
    // Fallback to native CLI for incompatible Histoire layouts.
    const folder = await mkdtemp(join(base, '.design-config-'))
    try {
      const config = join(folder, 'histoire.config.mjs')
      const threads = Math.max(1, Math.min(Math.ceil((pkg.stories.length || 1) / 8), 4))
      await writeFile(config, `
        import project from '../${pkg.config}'
        export default {
          ...project,
          outDir: ${JSON.stringify(output)},
          collectMaxThreads: project.collectMaxThreads ?? ${threads},
          vite: { ...(project.vite || {}), logLevel: 'silent', build: { ...(project.vite?.build || {}), minify: false, cssMinify: false, sourcemap: false, reportCompressedSize: false } },
        }
      `)
      await runBuildCommandAsync(
        executable(root, base, 'histoire'),
        ['build', '--config', relative(base, config)],
        { cwd: base, env: cleanEnv() },
      )
      if (options.args && Object.keys(options.args).length) {
        await rename(join(output, '__sandbox.html'), join(output, '__design-story.html'))
        await copyFile(HISTOIRE_CONTROLS_URL, join(output, '__sandbox.html'))
      } else {
        await copyFile(HISTOIRE_CONTROLS_URL, join(output, '__design-controls.html'))
      }
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
    return undefined
  }

  if (state?.hstVendorPending) await state.hstVendorPending

  const histoireConfigChanged = Boolean(
    changes && !changes.all &&
    [...changes.changed, ...changes.deleted].some(f => /(?:^|\/)histoire\.config\.[cm]?[jt]s$/.test(f.replaceAll('\\', '/'))),
  )
  const configOrDepsChanged = !changes || changes.all || histoireConfigChanged ||
    [...changes.changed, ...changes.deleted].some(f => VENDOR_INVALIDATING.test(f.replaceAll('\\', '/')))
  if (configOrDepsChanged && state) {
    state.hstVendor = undefined
    state.hstVendorDisabledKey = undefined
    if (state.histoire) {
      ;(state.histoire as FastWarmHistoire).buildCfg = undefined
    }
  }
  if (histoireConfigChanged && state?.histoire) {
    await destroyWarmHistoire(state.histoire)
    state.histoire = undefined
  }

  const start = performance.now()
  let exitCode: number | null = 0
  let ephemeral: FastWarmHistoire | undefined
  let serializedStories: any | undefined
  const prevNodeEnv = process.env.NODE_ENV
  try {
    await withStdoutToStderr(async () => {
      const prevCwd = process.cwd()
      if (prevCwd !== base) process.chdir(base)
      try {
        let session = state?.histoire && state.histoire.base === base
          ? (state.histoire as FastWarmHistoire)
          : undefined

        if (!session) {
          if (state?.histoire) {
            await destroyWarmHistoire(state.histoire)
            state.histoire = undefined
          }
          const init = await initHistoireSession(base, pkg, found, state, output)
          session = init.session
          if (init.ephemeral) ephemeral = session
        } else {
          const { ctx, watcher, mods } = session
          const finalize = session.leanMods?.finalizeCollectedStoryFile ??
            (await import(pathToFileURL(join(session.hnode, 'collect/finalize.js')).href)).finalizeCollectedStoryFile

          const collectStories = async (stories: any[]) => {
            if (!stories.length) return
            const canStaticProject = canUseStaticProjectCollection(ctx)
            const dynamicStories: any[] = []
            for (const sf of stories) {
              const spec = canStaticProject && !sf.virtual
                ? inspectStoryFile(sf.path).staticStory
                : null
              if (spec) {
                applyStaticStory(sf, spec, ctx, finalize)
              } else {
                dynamicStories.push(sf)
              }
            }
            if (dynamicStories.length > 0) {
              const { collector } = await ensureDynamicCollector(session!, found)
              await Promise.all(dynamicStories.map((f: any) => collector.executeStoryFile(f)))
            }
          }

          let storiesToExecute: any[] = ctx.storyFiles
          if (!session.collected) {
            if (changes?.all || !changes) {
              session.hasMarkdownDocs = hasMarkdownDocs(base)
              await mods.findAllStories(ctx)
              await scanMarkdownIfPresent(ctx, session.hnode, session.hasMarkdownDocs)
              session.collector?.clearCache()
            } else {
              const storyTopologyChanged = [...changes.changed, ...changes.deleted].some(
                f => /\.(?:story|stories)\.|(\.md$)/.test(f),
              )
              if (storyTopologyChanged) {
                session.hasMarkdownDocs = hasMarkdownDocs(base)
                await mods.findAllStories(ctx)
                await scanMarkdownIfPresent(ctx, session.hnode, session.hasMarkdownDocs)
              }
              const edited = editedFiles(base, changes)
              forgetVueTypes([base], edited)
              for (const f of edited) watcher.emit('change', f)
              if (storyTopologyChanged || changes.deleted.length > 0) {
                session.collector?.clearCache()
              }
            }
            storiesToExecute = ctx.storyFiles
          } else if (changes?.all || !changes) {
            session.hasMarkdownDocs = hasMarkdownDocs(base)
            await mods.findAllStories(ctx)
            await scanMarkdownIfPresent(ctx, session.hnode, session.hasMarkdownDocs)
            session.collector?.clearCache()
            for (const f of ctx.storyFiles) watcher.emit('change', f.path)
            storiesToExecute = ctx.storyFiles
          } else if (
            changes.changed.length === 0 &&
            changes.deleted.length === 0 &&
            ctx.storyFiles.every((sf: any) => sf.story)
          ) {
            // Zero file edits since last collection (e.g. theme/args-only rebuild).
            storiesToExecute = []
          } else {
            const storyTopologyChanged = [...changes.changed, ...changes.deleted].some(
              f => /\.(?:story|stories)\.|(\.md$)/.test(f),
            )
            const mdChanged = [...changes.changed, ...changes.deleted].some(f => f.endsWith('.story.md'))
            if (storyTopologyChanged) {
              if (mdChanged) session.hasMarkdownDocs = hasMarkdownDocs(base)
              await mods.findAllStories(ctx)
              await scanMarkdownIfPresent(ctx, session.hnode, Boolean(session.hasMarkdownDocs))
            }
            const edited = editedFiles(base, changes)
            forgetVueTypes([base], edited)

            const server = session.server
            const canStaticProject = canUseStaticProjectCollection(ctx)

            // Fast path: non-story component/CSS edits cannot alter purely static
            // `<Story>/<Variant>` metadata (and `server.js` stubs child components anyway).
            if (
              !storyTopologyChanged &&
              changes.deleted.length === 0 &&
              canStaticProject &&
              ctx.storyFiles.every((sf: any) => sf.story && !sf.virtual && inspectStoryFile(sf.path).staticStory !== null)
            ) {
              storiesToExecute = []
            } else {
              // Vue erases type imports, so nothing links a component to the types
              // it was compiled from. Collect every component again instead.
              const components = server && edited.some(f => /\.(?:[cm]?tsx?|json)$/.test(f))
                ? [...server.moduleGraph.fileToModulesMap.keys()].filter((f: string) => f.endsWith('.vue'))
                : []
              const invalidated = new Set([...edited, ...components])

              // When edits are incremental on a multi-story project, walk reverse
              // moduleGraph importers BEFORE invalidation to find only affected story files.
              if (server && !storyTopologyChanged && changes.deleted.length === 0 && ctx.storyFiles.length >= 2) {
                const storyByPath = new Map<string, any>()
                for (const sf of ctx.storyFiles) {
                  storyByPath.set(sf.path, sf)
                  try { storyByPath.set(realpathSync(sf.path), sf) } catch {}
                }
                const affected = new Set<any>()
                const visited = new Set<any>()
                const queue: any[] = []
                let allKnown = true
                for (const file of invalidated) {
                  if (storyByPath.has(file)) affected.add(storyByPath.get(file))
                  let graphMods = server.moduleGraph.fileToModulesMap.get(file)
                  if (!graphMods || !graphMods.size) {
                    try { graphMods = server.moduleGraph.fileToModulesMap.get(realpathSync(file)) } catch {}
                  }
                  if (!graphMods || !graphMods.size) {
                    if (!storyByPath.has(file)) {
                      allKnown = false
                      break
                    }
                    continue
                  }
                  for (const m of graphMods) queue.push(m)
                }
                if (allKnown) {
                  while (queue.length) {
                    const m = queue.pop()
                    if (!m || visited.has(m)) continue
                    visited.add(m)
                    if (m.file && storyByPath.has(m.file)) affected.add(storyByPath.get(m.file))
                    if (m.importers) {
                      for (const imp of m.importers) {
                        if (!visited.has(imp)) queue.push(imp)
                      }
                    }
                  }
                  if (
                    affected.size > 0 &&
                    affected.size < ctx.storyFiles.length &&
                    ctx.storyFiles.every((sf: any) => sf.story)
                  ) {
                    storiesToExecute = [...affected]
                  }
                }
              }

              // Even when some stories are dynamic, skip re-collecting unaffected static stories.
              if (!storyTopologyChanged && changes.deleted.length === 0 && canStaticProject) {
                const editedSet = new Set(edited)
                storiesToExecute = storiesToExecute.filter((sf: any) => {
                  if (!sf.story || sf.virtual || editedSet.has(sf.path)) return true
                  return inspectStoryFile(sf.path).staticStory === null
                })
              }

              if (server) {
                if (!storyTopologyChanged && changes.deleted.length === 0) {
                  const now = Date.now()
                  for (const f of invalidated) {
                    const targets = new Set<string>([f])
                    try { targets.add(realpathSync(f)) } catch {}
                    for (const target of targets) {
                      watcher.emit('change', target)
                      const modsForFile = server.moduleGraph.getModulesByFile(target)
                      if (modsForFile) {
                        for (const m of modsForFile) {
                          server.moduleGraph.invalidateModule(m, undefined, now, true)
                        }
                      }
                    }
                  }
                } else {
                  for (const f of invalidated) {
                    watcher.emit('change', f)
                    try {
                      const real = realpathSync(f)
                      if (real !== f) watcher.emit('change', real)
                    } catch {}
                  }
                  session.collector?.clearCache()
                }
              }
            }
          }
          if (storiesToExecute.length > 0) {
            await collectStories(storiesToExecute)
          }
          session.collected = true
        }

        const { ctx, server, mods } = session
        ctx.config.outDir = output
        const storyInspection = inspectStoryList(ctx.storyFiles)
        const { controlsPruned, jsonEditorPruned, hasInlineDocs } = storyInspection
        const needsMarkdownPlugins = Boolean(session.hasMarkdownDocs) || hasInlineDocs

        if (!session.buildCfg || (needsMarkdownPlugins && !session.buildCfg.hasMarkdownPlugins)) {
          session.buildCfg = await createCachedBuildConfig(
            ctx,
            server,
            session.hnode,
            mods.viteMod,
            session.leanMods,
            needsMarkdownPlugins,
            output,
          )
        }
        const sandboxEntry = join(mods.APP_PATH, 'bundle-sandbox.js')

        const allowVendor = Boolean(state)
        const vendorRoot = allowVendor ? sharedWorkspaceVendorDir(root, cacheDir) : undefined
        const viteVersion = String(mods.viteMod.version ?? '')
        const vendorKey = allowVendor
          ? computeHistoireVendorKey(
              root,
              base,
              pkg.config!,
              found.pkgPath,
              viteVersion,
              controlsPruned,
              jsonEditorPruned,
            )
          : undefined
        let vendorEntry: VendorCacheEntry | undefined
        if (allowVendor && vendorRoot && vendorKey && state!.hstVendorDisabledKey !== vendorKey) {
          vendorEntry = state!.hstVendor?.key === vendorKey ? state!.hstVendor : loadVendorFromDisk(vendorRoot, vendorKey)
          if (vendorEntry) state!.hstVendor = vendorEntry
        }

        const shouldObserve = Boolean(
          allowVendor && !vendorEntry && vendorRoot && vendorKey && state!.hstVendorDisabledKey !== vendorKey,
        )
        const observeState: GraphObserveState | undefined = shouldObserve ? { frontier: [] } : undefined
        const hstStaticCss = [join(mods.APP_PATH, 'style.css'), join(mods.APP_PATH, 'bundled', 'app.css')]
          .filter(f => existsSync(f))

        const cfg = prepareBuildConfig(
          session.buildCfg,
          output,
          sandboxEntry,
          root,
          base,
          hstStaticCss,
          vendorEntry,
          observeState,
          controlsPruned,
          jsonEditorPruned,
        )

        const hasArgs = Boolean(options.args && Object.keys(options.args).length)
        serializedStories = mods.getSerializedStoryData(ctx)

        // Overlap static/vendor I/O with Vite bundling; `emptyOutDir: false` keeps
        // Vite's `assets/*` output disjoint from `__vendor/*`, `histoire.json`, and controls HTML.
        await mkdir(output, { recursive: true })
        const ioTask = Promise.all([
          vendorEntry ? copyVendorFiles(vendorEntry, output) : Promise.resolve(),
          writeFile(join(output, 'histoire.json'), JSON.stringify(serializedStories), 'utf8'),
          copyFile(HISTOIRE_CONTROLS_URL, join(output, hasArgs ? '__sandbox.html' : '__design-controls.html')),
        ])

        let results: any
        // `acquireViteServer` sets `process.env.NODE_ENV = 'development'` during
        // collection; switch to `'production'` for the sandbox bundle so Vite's
        // `isProduction` (and Oxc/esbuild JSX transform) aligns with `NODE_ENV="production"`.
        process.env.NODE_ENV = 'production'
        try {
          ;[results] = await Promise.all([mods.viteMod.build(cfg), ioTask])
        } catch (err) {
          await ioTask.catch(() => {})
          throw err
        } finally {
          if (prevNodeEnv === undefined) delete process.env.NODE_ENV
          else process.env.NODE_ENV = prevNodeEnv
        }

        const result = Array.isArray(results) ? results[0] : results
        const styleOutput = result.output.find((o: any) => o.name === 'style.css' && o.type === 'asset')
        const sandboxOutput = result.output.find((o: any) => o.name === 'bundle-sandbox' && o.type === 'chunk')
        if (!sandboxOutput) throw new Error('Histoire sandbox entry was not emitted')

        let sandboxHtml: string = mods.generateEntryHtml(sandboxOutput.fileName, styleOutput?.fileName ?? '', {}, ctx)
        if (vendorEntry) {
          if (vendorEntry.cssFile) {
            const cssTag = `  <link rel="stylesheet" href="/__vendor/${vendorEntry.cssFile}">`
            if (sandboxHtml.includes('<link rel="stylesheet"')) {
              sandboxHtml = sandboxHtml.replace('<link rel="stylesheet"', cssTag.trimStart() + '\n  <link rel="stylesheet"')
            } else if (sandboxHtml.includes('</head>')) {
              sandboxHtml = sandboxHtml.replace('</head>', cssTag + '\n</head>')
            } else {
              sandboxHtml = cssTag + '\n' + sandboxHtml
            }
          }
          const preloadFiles = collectVendorPreloadsForEntry(result.output, sandboxOutput, '/__vendor/', vendorEntry)
          if (preloadFiles.length) {
            const preloads = preloadFiles
              .map(file => `  <link rel="modulepreload" href="/__vendor/${file}">`)
              .join('\n')
            sandboxHtml = sandboxHtml.includes('</head>')
              ? sandboxHtml.replace('</head>', preloads + '\n</head>')
              : preloads + '\n' + sandboxHtml
          }
        }

        // When controls args are present, histoire-controls.html is already at __sandbox.html
        // and hosts the native sandbox at __design-story.html.
        await writeFile(join(output, hasArgs ? '__design-story.html' : '__sandbox.html'), sandboxHtml, 'utf8')

        if (shouldObserve && observeState && observeState.frontier.length > 0 && state && vendorRoot && vendorKey) {
          const isRolldown = session.buildCfg.bundlerKey === 'rolldownOptions'
          const vendorPrunePlugin = !controlsPruned && jsonEditorPruned
            ? createHistoireControlsPrunePlugin(false, true, isRolldown)
            : undefined
          const pending = prebundleGraphVendor(mods.viteMod, base, {
            mode: observeState.capturedMode || 'production',
            define: observeState.capturedDefine,
            resolve: session.buildCfg.cfg.resolve,
            ...(vendorPrunePlugin ? { extraPlugins: [vendorPrunePlugin] } : {}),
            staticCssFiles: hstStaticCss,
            vendorRoot,
            key: vendorKey,
            frontier: observeState.frontier,
            onReady: entry => { state.hstVendor = entry },
            onDisable: key => { state.hstVendorDisabledKey = key },
          }).catch(() => {}).finally(() => {
            if (state.hstVendorPending === pending) state.hstVendorPending = undefined
          })
          state.hstVendorPending = pending
        }
      } finally {
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV
        else process.env.NODE_ENV = prevNodeEnv
        if (prevCwd !== base && existsSync(prevCwd)) process.chdir(prevCwd)
      }
    })
    return serializedStories
  } catch (error) {
    exitCode = 1
    // If a warm Histoire session errored, discard it so the next build starts fresh.
    if (state?.histoire) {
      await destroyWarmHistoire(state.histoire)
      state.histoire = undefined
    }
    throw error
  } finally {
    recordBuildTiming('histoire', 'build', 3, [], start, exitCode)
    if (ephemeral) await destroyWarmHistoire(ephemeral)
  }
}
