// Fast Histoire preview builder and preloader for both cold and warm worker runs.
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { copyFile, link, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { cpus, tmpdir } from 'node:os'
import { basename, dirname, extname, join, relative, resolve as resolvePath } from 'node:path'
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

type DirectStaticCssPlan = {
  hash: string
  urlBase: string
  cssLinks: string[]
  files: Array<{ src: string; rel: string }>
  sourcePaths: string[]
}

type SandboxOptimizationPlan = {
  controlsPruned: boolean
  jsonEditorPruned: boolean
  sandboxVendorPruned: boolean
  dedupeVue: boolean
  directCss: DirectStaticCssPlan | null
}

type PreviewRuntimeTrimSections = {
  framePlugins: string
  elementInspection: string
  runtimeService: string
}

type LeanVirtualSubmodules = {
  previewRuntime: (ctx: any) => string
  previewStoryEntry?: (ctx: any, id: string) => string
  resolvedTheme: (ctx: any) => string
  resolvedSupportPluginsClient: (ctx: any) => string
  idSeparator: string
  previewStoryEntryPrefix?: string
  resolvedPreviewStoryEntryPrefix?: string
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
  createVirtualFilesPlugin?: any
  leanVirtual?: LeanVirtualSubmodules
  createFileNamePlugin: any
  hasProjectVitest: any
  histoireSharedPath: string
  resolveBrowserRuntimePaths: any
  previewRuntimeTrim?: PreviewRuntimeTrimSections
}

type CachedBuildConfig = {
  cfg: Record<string, any>
  basePlugins: any[]
  bundlerKey: 'rolldownOptions' | 'rollupOptions'
  vueConfigured: boolean
  hasMarkdownPlugins: boolean
}

type RolldownHistoirePlan = {
  base: string
  framework: 'vue' | 'react'
  configRel: string
  configKey: string
}

type RolldownHistoireModules = {
  hnode: string
  APP_PATH: string
  histoireSharedPath: string
  vendorsVuePath?: string
  generateEntryHtml: any
  defaultColors: any
  defaultThemeFonts: Record<string, any>
  matrixNumericValues: any[]
  defaultCollectTimeout: number
  defaultStoryCollectTimeout: number
  defaultRunStallTimeout: number
  leanVirtual: LeanVirtualSubmodules
  previewRuntimeTrim?: PreviewRuntimeTrimSections
}

type CompiledVueSfcEntry = {
  mtimeMs: number
  size: number
  code: string
  moduleType: 'js' | 'ts'
  styles: string[]
}

type RolldownHistoireSession = {
  plan: RolldownHistoirePlan
  rdMods: RolldownHistoireModules
  rolldownMod: any
  rolldownEntry: string
  vueSfcMod?: any
  vueSfcEntry?: string
  optPlan: SandboxOptimizationPlan
  prebundleSandbox: boolean
  sfcCache: Map<string, CompiledVueSfcEntry>
  cachedVendorKey?: string
}

type FastWarmHistoire = WarmHistoire & {
  hnode: string
  leanMods?: LeanHistoireModules
  buildCfg?: CachedBuildConfig
  hasMarkdownDocs?: boolean
  loadedViteConfigFile?: { path?: string; config?: Record<string, any> } | null
  previewRuntimeCache?: { key: string; code: string }
  rolldown?: RolldownHistoireSession
  rolldownOnly?: boolean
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
const rolldownModCache = new Map<string, any>()
const vueSfcModCache = new Map<string, any>()
const rolldownHstModCache = new Map<string, RolldownHistoireModules>()
const rolldownDisabledKeyByState = new WeakMap<WarmState, string>()
const storyInspectCache = new Map<string, { mtimeMs: number; size: number; info: StoryFileInspection }>()
const sandboxIconAliasCache = new Map<string, string | null>()
const directStaticCssCache = new Map<string, DirectStaticCssPlan | null>()
const sandboxVueUseSafeCache = new Map<string, boolean>()
const vue35CompatCache = new Map<string, { mtimeMs: number; compatible: boolean }>()
let configLoadSeq = 0

const ROLLDOWN_BAILOUT = Symbol('hst-rolldown-bailout')
const ROLLDOWN_INVALIDATING = /(?:^|\/)(?:postcss\.config\.[^/]+|\.postcssrc(?:\.[^/]+)?|tailwind\.config\.[^/]+|\.env(?:\.[^/]+)?|public\/|histoire\.config\.[^/]+|vite\.config\.[^/]+)/
const ROLLDOWN_UNSAFE_FILES = [
  'postcss.config.js', 'postcss.config.cjs', 'postcss.config.mjs', 'postcss.config.ts', 'postcss.config.cts', 'postcss.config.mts',
  '.postcssrc', '.postcssrc.json', '.postcssrc.js', '.postcssrc.cjs', '.postcssrc.mjs', '.postcssrc.yaml', '.postcssrc.yml',
  'tailwind.config.js', 'tailwind.config.cjs', 'tailwind.config.mjs', 'tailwind.config.ts', 'tailwind.config.cts', 'tailwind.config.mts',
  '.env', '.env.local', '.env.production', '.env.production.local', '.env.development', '.env.development.local',
]
const JS_FILE_EXT = /\.(?:[cm]?js|jsx|ts|tsx)$/i
const NON_JS_ASSET_EXT = /\.(?:css|scss|sass|less|styl|stylus|pcss|postcss|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|otf|wasm|json|txt|md|html|vue|svelte)$/i
const STATIC_ASSET_EXT = /\.(?:svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|otf|mp4|webm|ogg|mp3|wav|flac|aac)$/i
const UNSUPPORTED_EXT = /\.(?:scss|sass|less|styl|stylus|pcss|postcss|wasm|svelte|mdx)$/i
const ASSET_MIME: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eot': 'application/vnd.ms-fontobject',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
}
const JS_RESERVED = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import',
  'in', 'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true',
  'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'implements',
  'interface', 'package', 'private', 'protected', 'public', 'await', 'arguments', 'eval', '__esModule',
])
const VALID_IDENT = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u
const MAX_CACHED_VENDORS = 48

class RolldownBailoutError extends Error {
  readonly [ROLLDOWN_BAILOUT] = true
  constructor(reason: string) {
    super(reason)
  }
}

function isRolldownBailout(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  if ((err as any)[ROLLDOWN_BAILOUT]) return true
  const errors = (err as any).errors
  if (Array.isArray(errors) && errors.some(isRolldownBailout)) return true
  const cause = (err as any).cause
  if (cause && isRolldownBailout(cause)) return true
  const msg = (err as any).message
  if (typeof msg === 'string' && msg.includes('__DESIGN_HST_ROLLDOWN_BAILOUT__')) return true
  return false
}

function bailoutRolldown(reason: string): never {
  throw new RolldownBailoutError('__DESIGN_HST_ROLLDOWN_BAILOUT__:' + reason)
}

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
const VARIANT_TEST_SESSION_STUB_ID = '\0design-hst-variant-test-session'
const FLOATING_VUE_STUB_ID = '\0design-hst-floating-vue'
const PINIA_STUB_ID = '\0design-hst-pinia'
const VUE_USE_STUB_ID = '\0design-hst-vue-use'
const EMPTY_HST_CSS_ID = '\0design-empty-hst-css'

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

// Slim static-preview replacement for `histoire/dist/browser/variant-test-session/index.js` (~54 KB).
// Static `__sandbox.html` renders stories and applies controls overrides without executing
// Vitest browser test sessions; story loading and reactive state mapping remain identical.
const VARIANT_TEST_SESSION_STUB_CODE = `import { markRaw, reactive } from '@histoire/vendors/vue'
const copiedFromExistingVariant = ['state', 'slots', 'source', 'responsiveDisabled', 'autoPropsDisabled', 'setupApp', 'configReady', 'previewReady']
function createEmptySlots() { return { default: null, controls: null, source: null } }
function mapStoryVariant(variant, existingVariant) {
  if (existingVariant) {
    for (const key in variant) if (!copiedFromExistingVariant.includes(key)) existingVariant[key] = variant[key]
    return existingVariant
  }
  return { ...variant, state: reactive({ _hPropState: {}, _hPropDefs: [] }), setupApp: null, slots: createEmptySlots, previewReady: false }
}
function mapStoryFile(file) {
  const result = {
    ...file,
    path: file.path ?? [],
    component: markRaw(file.component),
    story: {
      ...file.story,
      title: file.story.title,
      file: null,
      variants: file.story.variants.map(v => mapStoryVariant(v)),
      slots: createEmptySlots,
    },
  }
  result.story.file = result
  return result
}
export function hasVanillaSetupHooks(generatedSetup, configuredSetup) {
  return generatedSetup?.hasSetupVanilla !== false || typeof configuredSetup?.setupVanilla === 'function'
}
export function createVariantTestSession(options) {
  const cache = new Map()
  async function loadStoryFile(storyId) {
    await options.ensureEnvironment?.()
    let imported = cache.get(storyId)
    if (!imported) {
      await options.loadStoryEntry?.(storyId)
      const file = options.files.find(item => item.id === storyId)
      if (!file) throw new Error('Unknown histoire story "' + storyId + '"')
      const loadModule = options.moduleLoaders[storyId]
      if (!loadModule) throw new Error('Missing histoire story module loader for "' + storyId + '"')
      const runImport = typeof options.runWithDynamicImport === 'function' ? options.runWithDynamicImport : fn => fn()
      const component = (await runImport(() => loadModule(undefined))).default
      imported = { component, file }
      cache.set(storyId, imported)
    }
    return mapStoryFile({ ...imported.file, component: imported.component, source: async () => ({ default: '' }) })
  }
  const emptySummary = { status: 'passed', duration: 0, total: 0, passed: 0, failed: 0, skipped: 0, results: [] }
  return {
    loadStoryFile,
    getStoryModuleVersion: () => undefined,
    invalidateStory(storyId) { cache.delete(storyId) },
    collectVariantTests: async () => [],
    prepareVariantTestRun: async () => null,
    runCollectedTest: async () => emptySummary,
    runPreviewTestCase: async () => emptySummary,
    runVariantTests: async () => emptySummary,
  }
}
export function getMatchingDefinition() { return undefined }
export function getVitestBrowserMountCleanups() { return [] }
export function releaseFinishedSpecs() {}
`

const FLOATING_VUE_STUB_CODE = `const install = () => {}
export { install }
export default { install }
`

const PINIA_STUB_CODE = `export function createPinia() { return { install() {}, _s: new Map() } }
export function defineStore(_id, setup) { let s; return () => (s ??= typeof setup === 'function' ? setup() : {}) }
export function setActivePinia() {}
export function getActivePinia() { return null }
export const PiniaVuePlugin = { install() {} }
`

const VUE_USE_STUB_CODE = `import { ref, watch } from '@histoire/vendors/vue'
export function useDark(options = {}) {
  const {
    selector = 'html',
    attribute = 'class',
    valueDark = 'dark',
    valueLight = '',
    initialValue = 'auto',
    storageKey = 'vueuse-color-scheme',
    storage = typeof window !== 'undefined' ? window.localStorage : undefined,
    onChanged,
  } = options
  const mql = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null
  let stored = null
  if (storageKey && storage) {
    try { stored = storage.getItem(storageKey) } catch {}
  }
  const initMode = stored === 'dark' || stored === 'light' || stored === 'auto' ? stored : initialValue
  const state = ref(initMode === 'dark' || (initMode === 'auto' && Boolean(mql?.matches)))
  const defaultHandler = (mode) => {
    if (typeof document === 'undefined') return
    const el = document.querySelector(selector)
    if (!el) return
    const dark = mode === 'dark'
    if (attribute === 'class') {
      if (valueDark) el.classList.toggle(valueDark, dark)
      if (valueLight) el.classList.toggle(valueLight, !dark)
    } else {
      el.setAttribute(attribute, dark ? valueDark : valueLight)
    }
  }
  const apply = (val, persist) => {
    const mode = val ? 'dark' : 'light'
    if (persist && storageKey && storage) {
      try { storage.setItem(storageKey, mode) } catch {}
    }
    if (onChanged) onChanged(val, defaultHandler, mode)
    else defaultHandler(mode)
  }
  apply(state.value, false)
  watch(state, val => apply(val, true))
  return state
}
export function useToggle(initialValue) {
  const r = initialValue && typeof initialValue === 'object' && 'value' in initialValue
    ? initialValue
    : ref(Boolean(initialValue))
  return (value) => {
    r.value = typeof value === 'boolean' ? value : !r.value
    return r.value
  }
}
`

const SLIM_FRAME_PLUGINS_CODE = `function createFrameActorSlot() { return null }
function disposeFrameActorSlot() {}
function attachFrameActors() {}
function detachFrameActors() {}
function receiveFramePluginMessage() {}`

const SLIM_ELEMENT_INSPECTION_CODE = `function handleElementInspection() {}`

const SLIM_RUNTIME_SERVICE_CODE = `    const runtimeStates = new Map()
    const runtimePresets = new Map()
    function getRuntimeInspectionCapabilities() { return {} }
    function getRuntimePresets(targetVariant) {
      let presets = runtimePresets.get(targetVariant)
      if (!presets) {
        const persistence = new URLSearchParams(window.location.search).get('standalone') === 'true' && !initialSelection.controls
          ? createStandalonePresetStorage(() => window.localStorage, { storyId: story.value.id, variantId: targetVariant.id })
          : undefined
        presets = createRuntimeStatePresets(() => targetVariant.state, value => toRawDeep(value, true), persistence,
          () => getRuntimeState(targetVariant).reset())
        runtimePresets.set(targetVariant, presets)
      }
      return presets
    }
    function getRuntimeState(targetVariant) {
      let state = runtimeStates.get(targetVariant)
      if (!state) {
        state = createRuntimeState(() => targetVariant.state, value => toRawDeep(value, true))
        runtimeStates.set(targetVariant, state)
      }
      return state
    }
    const runtimeLayout = { refresh() {}, schedule() {}, close() {} }
    async function handleRuntimeRequest() {}`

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

function createLeanDefaultConfigBuilder(
  vanillaSupport: () => any,
  defaultColors: any,
  defaultThemeFonts: Record<string, any>,
  matrixNumericValues: any[],
  defaultCollectTimeout: number,
  defaultStoryCollectTimeout: number,
) {
  return function getDefaultConfig() {
    return {
      plugins: [
        vanillaSupport(),
        // Lightweight placeholder for `builtin:tailwind-tokens`: its `onDev`/`onBuild`
        // hooks are never invoked for static sandbox previews, avoiding ~260ms CPU
        // spent importing `postcss` + Tailwind v4 token parsers on every cold start.
        {
          name: 'builtin:tailwind-tokens',
          metadata: {
            displayName: 'Tailwind CSS tokens',
            description: 'Tailwind CSS design tokens',
            icon: 'logo-tailwind',
          },
        },
      ],
      outDir: '.histoire/dist',
      mcp: true,
      browser: { source: 'auto' },
      embed: { enabled: false, allowedOrigins: [], channels: [], allowOpenInEditor: false, allowServerTests: false },
      storyMatch: ['**/*.story.vue', '**/*.story.svelte'],
      storyIgnored: ['**/node_modules/**', '**/dist/**'],
      supportMatch: [],
      tree: { file: 'title', order: 'asc' },
      theme: {
        title: 'Histoire',
        fonts: { ...defaultThemeFonts },
        colors: {
          primary: defaultColors.emerald,
          gray: defaultColors.zinc,
        },
        defaultColorScheme: 'auto',
        storeColorScheme: true,
        darkClass: 'dark',
      },
      ui: {
        defaultArrange: 'grid',
        frameBudget: 6,
        matrix: { numericValues: [...matrixNumericValues] },
      },
      agents: { enabled: false, presets: [], permissions: { fileEdits: 'ask', terminal: 'ask' } },
      comments: { enabled: true },
      responsivePresets: [
        { label: 'Mobile (Small)', width: 320, height: 560 },
        { label: 'Mobile (Medium)', width: 360, height: 640 },
        { label: 'Mobile (Large)', width: 414, height: 896 },
        { label: 'Tablet', width: 768, height: 1024 },
        { label: 'Laptop (Small)', width: 1024, height: null },
        { label: 'Laptop (Large)', width: 1366, height: null },
        { label: 'Desktop', width: 1920, height: null },
        { label: '4K', width: 3840, height: null },
      ],
      backgroundPresets: [
        { label: 'Transparent', color: 'transparent', contrastColor: '#333' },
        { label: 'White', color: '#fff', contrastColor: '#333' },
        { label: 'Light gray', color: '#aaa', contrastColor: '#000' },
        { label: 'Dark gray', color: '#333', contrastColor: '#fff' },
        { label: 'Black', color: '#000', contrastColor: '#eee' },
      ],
      routerMode: 'history',
      build: {
        target: 'static',
        node: { includeSource: true },
        excludeFromVendorsChunk: [],
      },
      test: {
        buildCollection: 'hybrid',
        collectTimeout: defaultCollectTimeout,
        storyCollectTimeout: defaultStoryCollectTimeout,
      },
      vite: (config: any) => {
        const index = config.plugins?.findIndex((plugin: any) =>
          Array.isArray(plugin) &&
          typeof plugin[0] === 'object' &&
          !Array.isArray(plugin[0]) &&
          plugin[0].name?.startsWith('vite:legacy'),
        )
        if (index !== undefined && index !== -1) {
          config.plugins?.splice(index, 1)
        }
        return { build: { lib: false } }
      },
      viteIgnorePlugins: [],
    }
  }
}

function createLeanProcessConfig(
  hnode: string,
  normalizeBrowserConfig: any,
  resolveEmbedConfig: any,
  resolveMatrixNumericValues: any,
  getTestMaxWorkers: any,
  defaultRunStallTimeout: number,
) {
  return async function processConfig(ctx: any) {
    const { config, root } = ctx
    // Lazily load `visual/config.js` (which imports `zod/v4`, ~220ms CPU) ONLY
    // when visual testing is explicitly enabled in the project's Histoire config.
    if (config.visual !== undefined && config.visual.enabled !== false) {
      const { resolveVisualConfig } = await import(pathToFileURL(join(hnode, 'visual/config.js')).href)
      resolveVisualConfig(config.visual)
    }
    config.browser = normalizeBrowserConfig(config.browser, root)
    config.embed = resolveEmbedConfig(config.embed)
    config.ui = {
      ...config.ui,
      matrix: {
        ...config.ui?.matrix,
        numericValues: resolveMatrixNumericValues(config.ui?.matrix?.numericValues),
      },
    }
    getTestMaxWorkers(ctx)
    config.test = {
      ...config.test,
      runStallTimeout: config.test?.runStallTimeout ?? config.test?.runTimeout ?? defaultRunStallTimeout,
    }
    const resolveFsPath = (file: string, force = false) =>
      force || file.startsWith('./') || file.startsWith('../') ? resolvePath(root, file) : file
    config.outDir = resolveFsPath(config.outDir, true)
    if (config.theme?.logo?.square) config.theme.logo.square = resolveFsPath(config.theme.logo.square)
    if (config.theme?.logo?.light) config.theme.logo.light = resolveFsPath(config.theme.logo.light)
    if (config.theme?.logo?.dark) config.theme.logo.dark = resolveFsPath(config.theme.logo.dark)
    if (config.theme?.favicon) {
      let file: string = config.theme.favicon
      if (file.startsWith('/')) file = file.slice(1)
      if (!file.startsWith('http')) {
        const publicDir = resolvePath(ctx.resolvedViteConfig.root, ctx.resolvedViteConfig.publicDir)
        if (file.startsWith('./') || file.startsWith('../')) {
          const resolvedFile = resolveFsPath(file, true)
          const relativeFile = relative(publicDir, resolvedFile).replaceAll('\\', '/')
          if (relativeFile.startsWith('..') || !existsSync(resolvedFile)) {
            throw new Error(`Invalid Histoire theme.favicon: ${file}`)
          }
          config.theme.favicon = relativeFile
        } else {
          const resolvedFile = resolvePath(publicDir, file)
          if (!existsSync(resolvedFile)) {
            throw new Error(`Missing Histoire theme.favicon: ${file}`)
          }
        }
      }
    }
  }
}

// Loads only the lean Histoire submodules required for sandbox builds — avoiding
// `context.js` (jiti + Babel), `markdown.js` (markdown-it + shiki), `collect/index.js`,
// `config/defaults.js` (`postcss`/Tailwind), `config/process.js` (`zod/v4`),
// `vite/core-plugin.js`, and `build/vite-config.js` unless actually needed.
async function loadLeanHistoireModules(hnode: string, pkgPath: string): Promise<LeanHistoireModules | undefined> {
  const cached = leanHistoireModCache.get(hnode)
  if (cached) return cached
  try {
    const load = (p: string) => import(pathToFileURL(join(hnode, p)).href)
    const ultraLeanFiles = [
      'builtin-plugins/vanilla-support/plugin.js',
      'colors.js',
      'util/test-timeouts.js',
      'config/browser.js',
      'config/embed.js',
      'config/matrix.js',
    ]
    const useUltraLeanConfig = ultraLeanFiles.every(f => existsSync(join(hnode, f)))
    const leanVirtualFiles = [
      'virtual/preview-runtime/index.js',
      'virtual/resolved-theme.js',
      'virtual/resolved-support-plugins-client.js',
      'virtual/util.js',
    ]
    const useLeanVirtual = leanVirtualFiles.every(f => existsSync(join(hnode, f)))

    const corePromise = Promise.all([
      load('stories.js'),
      load('build/html.js'),
      load('build-serialize.js'),
      load('alias.js'),
      load('config/merge.js'),
      load('runtime/registry.js'),
      load('collect/finalize.js'),
      load('vite/merge-config.js'),
      load('vite/extra-plugins.js'),
      load('util/has-vitest.js'),
      load('vite/resolve-paths.js'),
    ])

    // Avoiding `virtual/vite-plugin.js` -> `virtual/index.js` -> `virtual/resolved-config.js`
    // -> `marketplace/inventory/package-resolve.js` skips importing `zod/v4` (~176ms CPU)
    // completely on cold sandbox builds. Any exotic virtual ID falls back lazily.
    type VirtualLoadResult = { createVirtualFilesPlugin?: any; leanVirtual?: LeanVirtualSubmodules }
    const loadFullVirtual = (): Promise<VirtualLoadResult> =>
      load('virtual/vite-plugin.js').then(({ createVirtualFilesPlugin }) => ({ createVirtualFilesPlugin }))
    const virtualPromise: Promise<VirtualLoadResult> = useLeanVirtual
      ? (async (): Promise<VirtualLoadResult> => {
          try {
            const [prMod, themeMod, supportMod, utilMod] = await Promise.all([
              load('virtual/preview-runtime/index.js'),
              load('virtual/resolved-theme.js'),
              load('virtual/resolved-support-plugins-client.js'),
              load('virtual/util.js'),
            ])
            if (
              typeof prMod.previewRuntime === 'function' &&
              typeof themeMod.resolvedTheme === 'function' &&
              typeof supportMod.resolvedSupportPluginsClient === 'function' &&
              typeof utilMod.ID_SEPARATOR === 'string'
            ) {
              return {
                leanVirtual: {
                  previewRuntime: prMod.previewRuntime,
                  previewStoryEntry: typeof prMod.previewStoryEntry === 'function' ? prMod.previewStoryEntry : undefined,
                  resolvedTheme: themeMod.resolvedTheme,
                  resolvedSupportPluginsClient: supportMod.resolvedSupportPluginsClient,
                  idSeparator: utilMod.ID_SEPARATOR,
                  previewStoryEntryPrefix: prMod.PREVIEW_STORY_ENTRY_ID_PREFIX,
                  resolvedPreviewStoryEntryPrefix: prMod.RESOLVED_PREVIEW_STORY_ENTRY_ID_PREFIX,
                },
              }
            }
          } catch {}
          return loadFullVirtual()
        })()
      : loadFullVirtual()

    let configBuildersPromise: Promise<{ getDefaultConfig: any; processConfig: any }>
    if (useUltraLeanConfig) {
      configBuildersPromise = (async () => {
        const req = createRequire(pkgPath)
        const protocolUrl = pathToFileURL(req.resolve('@histoire/protocol')).href
        const sharedUrl = pathToFileURL(req.resolve('@histoire/shared')).href
        const [
          { vanillaSupport },
          { defaultColors },
          timeoutsMod,
          { normalizeBrowserConfig },
          { resolveEmbedConfig },
          { resolveMatrixNumericValues },
          protocolMod,
          sharedMod,
        ] = await Promise.all([
          load('builtin-plugins/vanilla-support/plugin.js'),
          load('colors.js'),
          load('util/test-timeouts.js'),
          load('config/browser.js'),
          load('config/embed.js'),
          load('config/matrix.js'),
          import(protocolUrl),
          import(sharedUrl),
        ])
        if (
          typeof vanillaSupport !== 'function' ||
          !defaultColors?.emerald ||
          !defaultColors?.zinc ||
          typeof normalizeBrowserConfig !== 'function' ||
          typeof resolveEmbedConfig !== 'function' ||
          typeof resolveMatrixNumericValues !== 'function' ||
          typeof timeoutsMod.getTestMaxWorkers !== 'function' ||
          !Array.isArray(protocolMod.HISTOIRE_MATRIX_NUMERIC_VALUES) ||
          !sharedMod.DEFAULT_THEME_FONTS
        ) {
          throw new Error('Incompatible ultra-lean config submodules')
        }
        return {
          getDefaultConfig: createLeanDefaultConfigBuilder(
            vanillaSupport,
            defaultColors,
            sharedMod.DEFAULT_THEME_FONTS,
            protocolMod.HISTOIRE_MATRIX_NUMERIC_VALUES,
            timeoutsMod.DEFAULT_COLLECT_TIMEOUT,
            timeoutsMod.DEFAULT_STORY_COLLECT_TIMEOUT,
          ),
          processConfig: createLeanProcessConfig(
            hnode,
            normalizeBrowserConfig,
            resolveEmbedConfig,
            resolveMatrixNumericValues,
            timeoutsMod.getTestMaxWorkers,
            timeoutsMod.DEFAULT_RUN_STALL_TIMEOUT,
          ),
        }
      })().catch(async () => {
        const [{ getDefaultConfig }, { processConfig }] = await Promise.all([
          load('config/defaults.js'),
          load('config/process.js'),
        ])
        return { getDefaultConfig, processConfig }
      })
    } else {
      configBuildersPromise = Promise.all([
        load('config/defaults.js'),
        load('config/process.js'),
      ]).then(([{ getDefaultConfig }, { processConfig }]) => ({ getDefaultConfig, processConfig }))
    }

    const [
      [
        { findAllStories },
        { generateEntryHtml },
        { getSerializedStoryData },
        { APP_PATH, getHistoireStyleFiles },
        { mergeConfig },
        { getContextRegistry, closeContext },
        { finalizeCollectedStoryFile },
        { mergeHistoireViteConfig },
        { createFileNamePlugin },
        { hasProjectVitest },
        { histoireSharedPath, resolveBrowserRuntimePaths },
      ],
      { createVirtualFilesPlugin, leanVirtual },
      { getDefaultConfig, processConfig },
    ] = await Promise.all([corePromise, virtualPromise, configBuildersPromise])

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
      (!leanVirtual && typeof createVirtualFilesPlugin !== 'function') ||
      typeof createFileNamePlugin !== 'function' ||
      typeof hasProjectVitest !== 'function' ||
      typeof resolveBrowserRuntimePaths !== 'function' ||
      !APP_PATH
    ) {
      return undefined
    }

    // Grab verbatim section strings from preview-runtime submodules already in
    // the ESM module graph (0ms extra load cost) for safe dead-code trimming.
    let previewRuntimeTrim: PreviewRuntimeTrimSections | undefined
    try {
      const prFiles = [
        'virtual/preview-runtime/frame-plugins.js',
        'virtual/preview-runtime/element-inspection.js',
        'virtual/preview-runtime/runtime-service.js',
      ]
      if (prFiles.every(f => existsSync(join(hnode, f)))) {
        const [fpMod, eiMod, rsMod] = await Promise.all(prFiles.map(load))
        if (
          typeof fpMod.previewFramePlugins === 'function' &&
          typeof eiMod.previewElementInspection === 'function' &&
          typeof rsMod.previewRuntimeService === 'function'
        ) {
          const framePlugins = fpMod.previewFramePlugins()
          const elementInspection = eiMod.previewElementInspection()
          const runtimeService = rsMod.previewRuntimeService()
          if (
            typeof framePlugins === 'string' && framePlugins.length > 500 &&
            typeof elementInspection === 'string' && elementInspection.length > 500 &&
            typeof runtimeService === 'string' && runtimeService.length > 500
          ) {
            previewRuntimeTrim = { framePlugins, elementInspection, runtimeService }
          }
        }
      }
    } catch {}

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
      leanVirtual,
      createFileNamePlugin,
      hasProjectVitest,
      histoireSharedPath,
      resolveBrowserRuntimePaths,
      previewRuntimeTrim,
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

const VITE_CONFIG_FILENAMES = [
  'vite.config.js',
  'vite.config.mjs',
  'vite.config.ts',
  'vite.config.cjs',
  'vite.config.mts',
  'vite.config.cts',
]

function isEsmPackage(dir: string): boolean {
  try {
    const pkgPath = join(dir, 'package.json')
    if (!existsSync(pkgPath)) return false
    return JSON.parse(readFileSync(pkgPath, 'utf8'))?.type === 'module'
  } catch {
    return false
  }
}

// Fast native ESM loader for standard `vite.config.js` / `vite.config.mjs` files.
// Runs at t = 0 in parallel with `import(vite)` and skips Rolldown temp-file
// bundling (~111ms CPU). Falls back cleanly to `viteMod.loadConfigFromFile` for
// TypeScript/CJS configs or any import error.
async function loadViteConfigFast(
  rootAbs: string,
  vitePromise: Promise<any>,
): Promise<{ path?: string; config?: Record<string, any> } | null | undefined> {
  const foundName = VITE_CONFIG_FILENAMES.find(name => existsSync(join(rootAbs, name)))
  if (!foundName) return null
  const cfgPath = join(rootAbs, foundName)
  if (foundName === 'vite.config.mjs' || (foundName === 'vite.config.js' && isEsmPackage(rootAbs))) {
    try {
      const mtimeMs = statSync(cfgPath).mtimeMs
      const mod = await import(`${pathToFileURL(cfgPath).href}?design=${mtimeMs}-${++configLoadSeq}`)
      let raw = mod?.default ?? mod
      if (typeof raw === 'function') {
        raw = await raw({ command: 'build', mode: 'build', isSsrBuild: false, isPreview: false })
      }
      if (raw && typeof raw === 'object') {
        return { path: cfgPath, config: raw }
      }
    } catch {
      // Fall through to Vite's built-in config loader.
    }
  }
  try {
    const vm = await vitePromise
    return await vm.loadConfigFromFile({ command: 'build', mode: 'build' }, undefined, rootAbs)
  } catch {
    return undefined
  }
}

function normalizeViteBase(raw: unknown): string {
  if (typeof raw !== 'string' || !raw || raw === '/') return '/'
  if (raw === './' || raw === '.') return './'
  let out = raw
  if (!out.startsWith('/') && !/^https?:\/\//.test(out)) out = '/' + out
  if (!out.endsWith('/')) out += '/'
  return out
}

function cloneShallowViteConfig(raw: Record<string, any> | undefined, root: string): Record<string, any> {
  const cfg = raw ?? {}
  return {
    ...cfg,
    root: cfg.root ? resolvePath(root, cfg.root) : root,
    base: normalizeViteBase(cfg.base),
    publicDir: cfg.publicDir === false
      ? false
      : resolvePath(root, typeof cfg.publicDir === 'string' ? cfg.publicDir : 'public'),
    ...(cfg.plugins
      ? { plugins: Array.isArray(cfg.plugins) ? [...cfg.plugins] : [cfg.plugins] }
      : {}),
  }
}

function flattenSyncPlugins(plugins: any, out: any[] = []): any[] {
  if (!plugins) return out
  if (Array.isArray(plugins)) {
    for (const item of plugins) flattenSyncPlugins(item, out)
  } else if (typeof plugins === 'object') {
    out.push(plugins)
  }
  return out
}

function canSkipPreResolveViteConfig(userViteCfg: Record<string, any> | undefined, userHistoireCfg: any): boolean {
  if (userHistoireCfg?.theme?.favicon) return false
  if (typeof userHistoireCfg?.vite === 'function') return false
  if (userViteCfg?.plugins) {
    for (const p of flattenSyncPlugins(userViteCfg.plugins)) {
      if (typeof p?.name === 'string' && /histoire/i.test(p.name)) return false
    }
  }
  return true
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
  loadedViteConfigFile?: { path?: string; config?: Record<string, any> } | null,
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
      const rawUserViteCfg = loadedViteConfigFile !== undefined
        ? loadedViteConfigFile?.config
        : undefined
      const viteConfig = loadedViteConfigFile !== undefined && canSkipPreResolveViteConfig(rawUserViteCfg, userConfig)
        ? cloneShallowViteConfig(rawUserViteCfg, root)
        : await viteMod.resolveConfig({ root }, 'build')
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

function realpathOrSelf(p: string): string {
  try { return realpathSync(p) }
  catch { return p }
}

// Inspects pre-compiled `@histoire/app/dist/style.css` and `bundled/app.css` to
// verify they contain zero `@import` rules and only local relative `url(...)`
// assets that exist on disk. When valid, both CSS files and their fonts are
// hardlinked directly into `output/__vendor/_hst/css-<hash>/`, bypassing
// LightningCSS on cold build #1 AND eliminating the 2nd CSS Vite build in `hstVendorPending`.
function inspectDirectStaticCss(appPath: string): DirectStaticCssPlan | null {
  const realApp = realpathOrSelf(appPath)
  const cached = directStaticCssCache.get(realApp)
  if (cached !== undefined) return cached

  const candidates = [
    { abs: join(appPath, 'style.css'), rel: 'style.css' },
    { abs: join(appPath, 'bundled', 'app.css'), rel: 'bundled/app.css' },
  ].filter(item => existsSync(item.abs))

  if (!candidates.length) {
    directStaticCssCache.set(realApp, null)
    return null
  }

  try {
    const hash = createHash('sha256')
    const fileMap = new Map<string, string>() // destRel -> srcReal
    const cssLinks: string[] = []
    const sourcePaths: string[] = []

    for (const item of candidates) {
      const realCss = realpathOrSelf(item.abs)
      const raw = readFileSync(realCss, 'utf8')
      const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '')
      if (/@import\b/i.test(stripped)) {
        directStaticCssCache.set(realApp, null)
        return null
      }
      hash.update(item.rel + '\0')
      hash.update(raw)
      hash.update('\0')
      cssLinks.push(item.rel)
      sourcePaths.push(item.abs)
      if (realCss !== item.abs) sourcePaths.push(realCss)
      fileMap.set(item.rel, realCss)

      const cssDir = dirname(realCss)
      const urlRe = /url\(\s*(['"]?)([^)'"\s]+)\1\s*\)/gi
      let m: RegExpExecArray | null
      while ((m = urlRe.exec(stripped)) !== null) {
        const ref = m[2].trim()
        if (!ref || /^(?:data:|https?:|#|\/\/)/i.test(ref)) continue
        const cleanRef = ref.split(/[?#]/)[0]
        if (!cleanRef || cleanRef.startsWith('/')) {
          directStaticCssCache.set(realApp, null)
          return null
        }
        const resolvedAsset = resolvePath(cssDir, cleanRef)
        const relToApp = relative(realApp, resolvedAsset).replaceAll('\\', '/')
        if (!relToApp || relToApp.startsWith('..') || !existsSync(resolvedAsset)) {
          directStaticCssCache.set(realApp, null)
          return null
        }
        const realAsset = realpathOrSelf(resolvedAsset)
        if (!fileMap.has(relToApp)) {
          const st = statSync(realAsset)
          hash.update(relToApp + '\0' + st.size + '\0')
          fileMap.set(relToApp, realAsset)
        }
      }
    }

    const shortHash = hash.digest('hex').slice(0, 8)
    const plan: DirectStaticCssPlan = {
      hash: shortHash,
      urlBase: `/__vendor/_hst/css-${shortHash}/`,
      cssLinks,
      files: [...fileMap.entries()].map(([rel, src]) => ({ src, rel })),
      sourcePaths,
    }
    directStaticCssCache.set(realApp, plan)
    return plan
  } catch {
    directStaticCssCache.set(realApp, null)
    return null
  }
}

// Confirms `@histoire/app`'s `sandbox-shared-*.js` only imports `{ useDark, useToggle }`
// from `@histoire/vendors/vue-use` before shimming out the 279 KB VueUse vendor bundle.
function isSandboxVueUseMinimal(appPath: string): boolean {
  const realApp = realpathOrSelf(appPath)
  const cached = sandboxVueUseSafeCache.get(realApp)
  if (cached !== undefined) return cached
  let ok = false
  try {
    const chunksDir = join(realApp, 'bundled', 'chunks')
    const sharedFile = readdirSync(chunksDir).find(f => /^sandbox-shared-[^/\\]+\.js$/.test(f))
    if (sharedFile) {
      const head = readFileSync(join(chunksDir, sharedFile), 'utf8').slice(0, 2048)
      const m = /import\s*\{([^}]+)\}\s*from\s*["']@histoire\/vendors\/vue-use["']/.exec(head)
      if (m) {
        const names = m[1]
          .split(',')
          .map(part => part.trim().split(/\s+as\s+/)[0].trim())
          .filter(Boolean)
        ok = names.length > 0 && names.every(n => n === 'useDark' || n === 'useToggle')
      }
    }
  } catch {}
  sandboxVueUseSafeCache.set(realApp, ok)
  return ok
}

function hasCustomVueAlias(alias: any): boolean {
  if (!alias) return false
  if (Array.isArray(alias)) {
    return alias.some(entry => {
      const find = entry?.find
      if (typeof find === 'string') return find === 'vue' || find === 'vue/'
      if (find instanceof RegExp) return find.test('vue')
      return false
    })
  }
  if (typeof alias === 'object') {
    return Object.prototype.hasOwnProperty.call(alias, 'vue')
  }
  return false
}

// Checks whether the project has Vue 3.5+ installed (same minor series as Histoire's
// bundled Vue 3.5.26) without a custom `vue` alias, allowing `@histoire/vendors/vue`
// to share the project's single Vue 3 runtime instead of bundling two copies of Vue.
function hasCompatibleVue35(base: string, root: string, viteResolveAlias: any): boolean {
  if (hasCustomVueAlias(viteResolveAlias)) return false
  for (const dir of new Set([base, root])) {
    try {
      const req = createRequire(join(dir, 'package.json'))
      const pkgFile = req.resolve('vue/package.json')
      const st = statSync(pkgFile)
      const cached = vue35CompatCache.get(pkgFile)
      if (cached && cached.mtimeMs === st.mtimeMs) return cached.compatible
      const parsed = JSON.parse(readFileSync(pkgFile, 'utf8'))
      const ver = String(parsed?.version ?? '')
      const m = /^(\d+)\.(\d+)\./.exec(ver)
      const compatible = Boolean(m && Number(m[1]) === 3 && Number(m[2]) >= 5)
      if (vue35CompatCache.size > 128) vue35CompatCache.clear()
      vue35CompatCache.set(pkgFile, { mtimeMs: st.mtimeMs, compatible })
      return compatible
    } catch {}
  }
  return false
}

async function linkOrCopyFile(src: string, dst: string): Promise<void> {
  try { await link(src, dst) }
  catch (err: any) {
    if (err?.code === 'EEXIST') return
    await copyFile(src, dst)
  }
}

// Hardlinks pre-compiled Histoire CSS & fonts into `output/__vendor/_hst/`
// (shares immutable inode cache in `src/server.rs`).
async function linkDirectAssets(
  output: string,
  directCss: DirectStaticCssPlan | null,
): Promise<void> {
  if (!directCss) return
  const cssDir = join(output, '__vendor', '_hst', `css-${directCss.hash}`)
  const dirs = new Set<string>([cssDir])
  const tasks: Array<{ src: string; dst: string }> = []
  for (const f of directCss.files) {
    const dst = join(cssDir, f.rel)
    dirs.add(dirname(dst))
    tasks.push({ src: f.src, dst })
  }
  await Promise.all([...dirs].map(dir => mkdir(dir, { recursive: true })))
  await Promise.all(tasks.map(t => linkOrCopyFile(t.src, t.dst)))
}

// Redirects `@histoire/vendors/vue` -> project `vue` inside `prebundleGraphVendor`
// whenever `dedupeVue` is enabled, guaranteeing a single Vue 3 runtime across both
// the main sandbox bundle and `__vendor/` chunks.
function createVendorVueDedupePlugin(base: string, isRolldown: boolean): any {
  const basePkgAnchor = join(base, 'package.json')
  const resolveHandler = function (this: any, source: string, _importer?: string, options?: any) {
    if (
      source === '@histoire/vendors/vue' ||
      /(?:^|[\\/])@histoire[\\/]vendors[\\/]dist[\\/]client[\\/]b-vue\.js$/.test(source)
    ) {
      return this.resolve('vue', basePkgAnchor, { ...options, skipSelf: true })
    }
    return null
  }
  return {
    name: 'design-hst-vendor-vue-dedupe',
    enforce: 'pre' as const,
    resolveId: isRolldown
      ? { filter: { id: /(?:^@histoire\/vendors\/vue$|@histoire[/\\]vendors[/\\]dist[/\\]client[/\\]b-vue\.js$)/ }, handler: resolveHandler }
      : resolveHandler,
  }
}

function computeSandboxOptimizationPlan(
  session: FastWarmHistoire,
  _found: HistoireFound,
  root: string,
  base: string,
  controlsPruned: boolean,
  jsonEditorPruned: boolean,
): SandboxOptimizationPlan {
  const plugins = session.ctx?.config?.plugins ?? []
  const safePluginsOnly = plugins.every((p: any) => p?.name && SAFE_STATIC_PLUGINS.has(p.name))
  const isVueProject = plugins.some((p: any) => p?.name === '@histoire/plugin-vue')
  const appPath = session.mods?.APP_PATH
  const directCss = appPath ? inspectDirectStaticCss(appPath) : null
  const sandboxVendorPruned = Boolean(
    controlsPruned && safePluginsOnly && appPath && isSandboxVueUseMinimal(appPath),
  )
  const userViteAlias = session.loadedViteConfigFile?.config?.resolve?.alias ?? session.buildCfg?.cfg?.resolve?.alias
  const dedupeVue = Boolean(isVueProject && sandboxVendorPruned && hasCompatibleVue35(base, root, userViteAlias))
  return {
    controlsPruned,
    jsonEditorPruned,
    sandboxVendorPruned,
    dedupeVue,
    directCss,
  }
}

function computeNodeModulesKey(p: string, root: string, base: string): string | undefined {
  const norm = p.replaceAll('\\', '/')
  const baseNorm = base.replaceAll('\\', '/')
  const rootNorm = root.replaceAll('\\', '/')
  const basePrefix = baseNorm + '/node_modules/'
  const rootPrefix = rootNorm + '/node_modules/'
  if (baseNorm !== rootNorm && norm.startsWith(basePrefix)) {
    const sub = norm.slice(basePrefix.length)
    return sub ? 'B:' + sub : undefined
  }
  if (norm.startsWith(rootPrefix)) {
    const sub = norm.slice(rootPrefix.length)
    return sub ? 'R:' + sub : undefined
  }
  const cacheTreeMatch = /\/deps\/[a-f0-9]+\/tree\/(.+)$/.exec(norm)
  if (cacheTreeMatch) {
    const treeRel = cacheTreeMatch[1]
    if (baseNorm !== rootNorm) {
      const baseRel = relative(rootNorm, baseNorm).replaceAll('\\', '/')
      if (baseRel && !baseRel.startsWith('..')) {
        const cacheBasePrefix = baseRel + '/node_modules/'
        if (treeRel.startsWith(cacheBasePrefix)) {
          const sub = treeRel.slice(cacheBasePrefix.length)
          return sub ? 'B:' + sub : undefined
        }
      }
    }
    if (treeRel.startsWith('node_modules/')) {
      const sub = treeRel.slice('node_modules/'.length)
      return sub ? 'R:' + sub : undefined
    }
  }
  const idx = norm.lastIndexOf('/node_modules/')
  if (idx === -1) return undefined
  const sub = norm.slice(idx + '/node_modules/'.length)
  return sub ? 'N:' + sub : undefined
}

function canPrebundleSandboxRuntime(ctx: any, plan: SandboxOptimizationPlan): boolean {
  if (!plan.sandboxVendorPruned) return false
  if (!ctx?.config) return false
  if (ctx.config.setupFile) return false
  if (Array.isArray(ctx.config.setupCode) && ctx.config.setupCode.length > 0) return false
  if (Array.isArray(ctx.workbenchPlugins) && ctx.workbenchPlugins.length > 0) return false
  return true
}

function computeHistoireVendorKey(
  root: string,
  base: string,
  configRel: string,
  hstPkgPath: string,
  viteVersion: string,
  plan: SandboxOptimizationPlan,
  prebundleSandbox: boolean,
): string {
  const extraFiles: Array<{ path: string; label: string }> = [
    { path: join(base, configRel), label: 'HST:config' },
    { path: hstPkgPath, label: 'HST:package.json' },
  ]
  const extraTag = [
    configRel,
    `c${plan.controlsPruned ? 0 : 1}`,
    `j${plan.jsonEditorPruned ? 0 : 1}`,
    `sv${plan.sandboxVendorPruned ? 1 : 0}`,
    `dv${plan.dedupeVue ? 1 : 0}`,
    `sb${prebundleSandbox ? 1 : 0}`,
    `dc${plan.directCss ? plan.directCss.hash : '0'}`,
  ].join(':')
  return computeVendorKey('hst-vendor-v7', root, base, viteVersion, extraFiles, extraTag)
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

// Single consolidated pre-resolve plugin that prunes dead sandbox runtime bloat:
// 1. `@histoire/controls` (~819 KB) & `HstJsonEditor` (~426 KB) when stories declare no controls
// 2. `variant-test-session/index.js` (~54 KB) Vitest browser test runner in static sandbox
// 3. `@histoire/vendors/{floating-vue,pinia,vue-use}` (~355 KB) when controls are pruned
// 4. Deduplicates `@histoire/vendors/vue` -> project `vue` (~150-240 KB) on Vue 3.5+ projects
// 5. Externalizes pre-compiled Histoire CSS (~275 KB) when hardlinked directly
function createHistoireSandboxOptimizePlugin(
  plan: SandboxOptimizationPlan,
  base: string,
  extraStaticCssPaths: string[],
  isRolldown: boolean,
  vendorVueFile?: string,
): any {
  const basePkgAnchor = join(base, 'package.json')
  const staticCssSet = new Set<string>()
  const stubStaticCss = Boolean(plan.directCss) || extraStaticCssPaths.length > 0
  if (plan.directCss) {
    for (const p of plan.directCss.sourcePaths) staticCssSet.add(p.replaceAll('\\', '/'))
  }
  for (const p of extraStaticCssPaths) staticCssSet.add(p.replaceAll('\\', '/'))

  // Cache resolved `vue` target within a single build so repeated `@histoire/vendors/vue`
  // imports do not pay async N-API `this.resolve()` round-trips.
  let cachedVueResolve: Promise<any> | any | undefined
  if (vendorVueFile) {
    cachedVueResolve = { id: '/__vendor/' + vendorVueFile, external: true }
  }

  const resolveHandler = function (this: any, source: string, importer?: string, options?: any) {
    if (!importer) return null

    if (stubStaticCss) {
      if (
        source === 'histoire-style' ||
        source === 'histoire-bundled-style' ||
        (source.endsWith('.css') && staticCssSet.has(source.replaceAll('\\', '/')))
      ) {
        return EMPTY_HST_CSS_ID
      }
    }

    if (/(?:^|[\\/])histoire[\\/]dist[\\/]browser[\\/]variant-test-session[\\/]index\.js$/.test(source)) {
      return VARIANT_TEST_SESSION_STUB_ID
    }

    if (plan.sandboxVendorPruned) {
      if (
        source === '@histoire/vendors/floating-vue' ||
        /(?:^|[\\/])@histoire[\\/]vendors[\\/]dist[\\/]client[\\/]b-floating-vue\.js$/.test(source)
      ) {
        return FLOATING_VUE_STUB_ID
      }
      if (
        source === '@histoire/vendors/pinia' ||
        /(?:^|[\\/])@histoire[\\/]vendors[\\/]dist[\\/]client[\\/]b-pinia\.js$/.test(source)
      ) {
        return PINIA_STUB_ID
      }
      if (
        source === '@histoire/vendors/vue-use' ||
        /(?:^|[\\/])@histoire[\\/]vendors[\\/]dist[\\/]client[\\/]b-vue-use\.js$/.test(source)
      ) {
        return VUE_USE_STUB_ID
      }
    }

    if (
      plan.dedupeVue &&
      (
        source === '@histoire/vendors/vue' ||
        /(?:^|[\\/])@histoire[\\/]vendors[\\/]dist[\\/]client[\\/]b-vue\.js$/.test(source)
      )
    ) {
      if (cachedVueResolve !== undefined) return cachedVueResolve
      cachedVueResolve = this.resolve('vue', basePkgAnchor, { ...options, skipSelf: true })
        .then((res: any) => {
          cachedVueResolve = res
          return res
        })
      return cachedVueResolve
    }

    if (plan.controlsPruned) {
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

    if (plan.jsonEditorPruned && /(?:^|\/)HstJsonEditor(?:-[^/?#]+)?\.js$/.test(source)) {
      return JSON_EDITOR_STUB_ID
    }
    return null
  }

  const loadHandler = (id: string) => {
    if (id === EMPTY_HST_CSS_ID) return ''
    if (id === VARIANT_TEST_SESSION_STUB_ID) return VARIANT_TEST_SESSION_STUB_CODE
    if (id === FLOATING_VUE_STUB_ID) return FLOATING_VUE_STUB_CODE
    if (id === PINIA_STUB_ID) return PINIA_STUB_CODE
    if (id === VUE_USE_STUB_ID) return VUE_USE_STUB_CODE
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

  const resolveFilterRe = /(?:^histoire-(?:bundled-)?style$|(?:style|app)\.css$|^@histoire\/(?:controls|vendors\/(?:floating-vue|pinia|vue-use|vue))$|@histoire[/\\]vendors[/\\]dist[/\\]client[/\\]b-(?:floating-vue|pinia|vue-use|vue)\.js$|histoire[/\\]dist[/\\]browser[/\\]variant-test-session[/\\]index\.js$|controls-[^/?#]+\.js$|HstJsonEditor(?:-[^/?#]+)?\.js$)/
  const loadFilterRe = /^\0design-(?:empty-hst-css|hst-(?:variant-test-session|floating-vue|pinia|vue-use|controls-pkg|json-editor|builtin-icon:))/

  return {
    name: 'design-hst-sandbox-optimize',
    enforce: 'pre' as const,
    resolveId: isRolldown ? { filter: { id: resolveFilterRe }, handler: resolveHandler } : resolveHandler,
    load: isRolldown ? { filter: { id: loadFilterRe }, handler: loadHandler } : loadHandler,
  }
}

function createHistoireControlsPrunePlugin(
  controlsPruned: boolean,
  jsonEditorPruned: boolean,
  isRolldown: boolean,
): any | undefined {
  if (!controlsPruned && !jsonEditorPruned) return undefined
  const resolveHandler = (source: string, importer?: string) => {
    if (!importer) return null
    if (controlsPruned && source === '@histoire/controls') return CONTROLS_PKG_STUB_ID
    if (jsonEditorPruned && /(?:^|\/)HstJsonEditor(?:-[^/?#]+)?\.js$/.test(source)) return JSON_EDITOR_STUB_ID
    return null
  }
  const loadHandler = (id: string) => {
    if (id === CONTROLS_PKG_STUB_ID) return CONTROLS_PKG_STUB_CODE
    if (id === JSON_EDITOR_STUB_ID) return JSON_EDITOR_STUB_CODE
    return null
  }
  return {
    name: 'design-hst-controls-prune',
    enforce: 'pre' as const,
    resolveId: isRolldown
      ? { filter: { id: /(?:^@histoire\/controls$|HstJsonEditor(?:-[^/?#]+)?\.js$)/ }, handler: resolveHandler }
      : resolveHandler,
    load: isRolldown
      ? { filter: { id: /^\0design-hst-(?:controls-pkg|json-editor)$/ }, handler: loadHandler }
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

function trimPreviewRuntimeCode(code: string, ctx: any, trim?: PreviewRuntimeTrimSections): string {
  if (!trim) return code
  if (ctx.config?.inspection?.enabled === true) return code
  if (Array.isArray(ctx.workbenchPlugins) && ctx.workbenchPlugins.length > 0) return code
  let out = code
  if (out.includes(trim.framePlugins)) {
    out = out.replace(trim.framePlugins, SLIM_FRAME_PLUGINS_CODE)
  }
  if (out.includes(trim.elementInspection)) {
    out = out.replace(trim.elementInspection, SLIM_ELEMENT_INSPECTION_CODE)
  }
  if (out.includes(trim.runtimeService)) {
    out = out.replace(trim.runtimeService, SLIM_RUNTIME_SERVICE_CODE)
  }
  if (!ctx.config?.setupFile && !(Array.isArray(ctx.config?.setupCode) && ctx.config.setupCode.length > 0)) {
    out = out
      .replace("import('virtual:$histoire-generated-global-setup')", 'Promise.resolve({ hasSetupVanilla: false })')
      .replace("import('virtual:$histoire-setup')", 'Promise.resolve({ default: () => {} })')
  }
  return out
}

function resolvedSandboxConfigCode(ctx: any): string {
  // Strip `outDir` (unused in browser sandbox) and `logos` (workbench-only sidebar
  // assets) so `virtual:$histoire-config` stays pure JS and independent of output path.
  const {
    agents: _agents,
    browser: _browser,
    comments: _comments,
    plugins: _plugins,
    vite: _vite,
    outDir: _outDir,
    ...publicConfig
  } = ctx.config
  let js = `export const config = ${JSON.stringify(publicConfig)}\n`
  js += `export const installedPlugins = ${JSON.stringify(ctx.pluginInventory ?? [])}\n`
  js += `export const logos = {}\n`
  return js
}

function resolvedSandboxGlobalSetupCode(ctx: any, idSeparator: string): string {
  if (ctx.config.setupCode) {
    return [
      ctx.config.setupCode.map((_: any, index: number) => `import * as setup_${index} from 'virtual:$histoire-generated-setup-code${idSeparator}${index}'`).join('\n'),
      `const setupList = [${ctx.config.setupCode.map((_: any, index: number) => `setup_${index}`).join(', ')}]`,
      `export const hasSetupVanilla = setupList.some(setup => typeof setup?.setupVanilla === 'function')`,
      ...ctx.supportPlugins.map((p: any) => p.setupFn).flat().map((fnName: string) =>
        `export async function ${fnName} (payload) {\n  for (const setup of setupList) {\n    if (setup?.${fnName}) {\n      await setup.${fnName}(payload)\n    }\n  }\n}`),
    ].join('\n')
  }
  return 'export const hasSetupVanilla = false'
}

function previewRuntimeCacheKey(ctx: any): string {
  const stories = (ctx.storyFiles ?? [])
    .filter((f: any) => Boolean(f?.story))
    .map((f: any) => [f.id, f.moduleId, f.relativePath, f.supportPluginId, f.story?.id, f.story?.title, (f.story?.variants ?? []).map((v: any) => [v.id, v.title])])
  return JSON.stringify([stories, ctx.config?.inspection?.enabled === true, (ctx.workbenchPlugins ?? []).length])
}

// Lean virtual files plugin for `__sandbox.html` that handles every sandbox
// virtual ID without loading `virtual/resolved-config.js` (`zod/v4`, ~176ms CPU).
// Any non-sandbox virtual ID falls back lazily to Histoire's full virtual plugin.
function createLeanSandboxVirtualPlugin(
  ctx: any,
  hnode: string,
  leanVirtual: LeanVirtualSubmodules,
  trim: PreviewRuntimeTrimSections | undefined,
  isRolldown: boolean,
  runtimeCache?: { key: string; code: string },
): any {
  const sep = leanVirtual.idSeparator
  let cachedRuntime = runtimeCache
  let fallbackPluginPromise: Promise<any> | undefined
  const getFallback = () => {
    if (!fallbackPluginPromise) {
      fallbackPluginPromise = import(pathToFileURL(join(hnode, 'virtual/vite-plugin.js')).href)
        .then(({ createVirtualFilesPlugin }) => createVirtualFilesPlugin(ctx, false))
    }
    return fallbackPluginPromise
  }

  const resolveHandler = async function (this: any, id: string, importer?: string) {
    if (id.startsWith('virtual:$histoire-preview-runtime')) return '/__resolved__virtual:$histoire-preview-runtime'
    if (leanVirtual.previewStoryEntryPrefix && id.startsWith(leanVirtual.previewStoryEntryPrefix)) {
      return `${leanVirtual.resolvedPreviewStoryEntryPrefix}${id.slice(leanVirtual.previewStoryEntryPrefix.length)}`
    }
    if (id.startsWith('virtual:$histoire-config')) return '\0virtual:$histoire-config'
    if (id.startsWith('virtual:$histoire-theme')) return '\0virtual:$histoire-theme.css'
    if (id.startsWith('virtual:$histoire-support-plugins-client')) return '\0virtual:$histoire-support-plugins-client'
    if (id.startsWith('virtual:$histoire-setup')) {
      const setupFileConfig = ctx.config.setupFile
      if (setupFileConfig) {
        const file = typeof setupFileConfig === 'string'
          ? setupFileConfig
          : ('browser' in setupFileConfig ? setupFileConfig.browser : undefined)
        if (file) {
          return this.resolve(resolvePath(ctx.root, file), importer, { skipSelf: true })
        }
      }
      return 'virtual:$histoire-noop'
    }
    if (id === 'virtual:$histoire-noop') return 'virtual:$histoire-noop'
    if (id.startsWith('virtual:$histoire-generated-global-setup')) return '\0virtual:$histoire-generated-global-setup'
    if (id.startsWith('virtual:$histoire-generated-setup-code')) {
      const [, index] = id.split(sep)
      return `\0virtual:$histoire-generated-setup-code${sep}${index}`
    }
    if (id.startsWith('virtual:story:')) return `\0${id}`
    const fb = await getFallback()
    return fb.resolveId.call(this, id, importer)
  }

  const loadHandler = async function (this: any, id: string) {
    if (id === '/__resolved__virtual:$histoire-preview-runtime') {
      const key = previewRuntimeCacheKey(ctx)
      if (cachedRuntime && cachedRuntime.key === key) {
        return { code: cachedRuntime.code, map: { mappings: '' } }
      }
      const code = trimPreviewRuntimeCode(leanVirtual.previewRuntime(ctx), ctx, trim)
      cachedRuntime = { key, code }
      return { code, map: { mappings: '' } }
    }
    if (leanVirtual.resolvedPreviewStoryEntryPrefix && leanVirtual.previewStoryEntry && id.startsWith(leanVirtual.resolvedPreviewStoryEntryPrefix)) {
      return { code: leanVirtual.previewStoryEntry(ctx, id), map: { mappings: '' } }
    }
    if (id === '\0virtual:$histoire-config') return resolvedSandboxConfigCode(ctx)
    if (id === '\0virtual:$histoire-theme.css') return leanVirtual.resolvedTheme(ctx)
    if (id === '\0virtual:$histoire-support-plugins-client') return leanVirtual.resolvedSupportPluginsClient(ctx)
    if (id === 'virtual:$histoire-noop') return 'export default () => {}'
    if (id === '\0virtual:$histoire-generated-global-setup') return resolvedSandboxGlobalSetupCode(ctx, sep)
    if (id.startsWith('\0virtual:$histoire-generated-setup-code')) {
      const [, index] = id.split(sep)
      return ctx.config.setupCode?.[index] ?? ''
    }
    const fb = await getFallback()
    return fb.load.call(this, id)
  }

  return {
    name: 'histoire-virtual-files',
    resolveId: isRolldown ? { filter: { id: /^virtual:/ }, handler: resolveHandler } : resolveHandler,
    load: isRolldown
      ? { filter: { id: /^(?:\/__resolved__virtual:|\0virtual:|virtual:\$histoire-noop$)/ }, handler: loadHandler }
      : loadHandler,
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
  loadedViteConfigFile?: { path?: string; config?: Record<string, any> } | null,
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

      const userViteConfigFile = loadedViteConfigFile !== undefined
        ? loadedViteConfigFile
        : await viteMod.loadConfigFromFile(
            { command: 'build', mode: 'build' },
            undefined,
            ctx.root,
          )
      const clonedUserViteCfg = userViteConfigFile?.config
        ? {
            ...userViteConfigFile.config,
            ...(userViteConfigFile.config.plugins
              ? {
                  plugins: Array.isArray(userViteConfigFile.config.plugins)
                    ? [...userViteConfigFile.config.plugins]
                    : [userViteConfigFile.config.plugins],
                }
              : {}),
          }
        : {}
      const userViteConfig = viteMod.mergeConfig(clonedUserViteCfg, {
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

      // Histoire virtual files plugin with Rolldown hook filters + verbatim
      // dead workbench runtime trimming (`frame-plugins`, `element-inspection`, `runtime-service`).
      if (leanMods.leanVirtual) {
        plugins.push(createLeanSandboxVirtualPlugin(ctx, hnode, leanMods.leanVirtual, leanMods.previewRuntimeTrim, isRolldown))
      } else {
        const rawVirtualPlugin = leanMods.createVirtualFilesPlugin(ctx, false)
        const rawLoad = rawVirtualPlugin.load
        const wrappedVirtualLoad = typeof rawLoad === 'function'
          ? async function (this: any, id: string) {
              const loaded = await rawLoad.call(this, id)
              if (id === '/__resolved__virtual:$histoire-preview-runtime') {
                if (typeof loaded === 'string') {
                  return trimPreviewRuntimeCode(loaded, ctx, leanMods.previewRuntimeTrim)
                }
                if (loaded && typeof loaded === 'object' && typeof loaded.code === 'string') {
                  return { ...loaded, code: trimPreviewRuntimeCode(loaded.code, ctx, leanMods.previewRuntimeTrim) }
                }
              }
              return loaded
            }
          : rawLoad
        if (isRolldown && typeof rawVirtualPlugin.resolveId === 'function' && typeof wrappedVirtualLoad === 'function') {
          plugins.push({
            ...rawVirtualPlugin,
            resolveId: { filter: { id: /^virtual:/ }, handler: rawVirtualPlugin.resolveId },
            load: { filter: { id: /^(?:\/__resolved__virtual:|\0virtual:|virtual:\$histoire-noop$)/ }, handler: wrappedVirtualLoad },
          })
        } else {
          plugins.push({ ...rawVirtualPlugin, load: wrappedVirtualLoad })
        }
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
  ctx: any,
  output: string,
  sandboxEntry: string,
  root: string,
  base: string,
  hstStaticCss: string[],
  vendorEntry: VendorCacheEntry | undefined,
  observeState: GraphObserveState | undefined,
  plan: SandboxOptimizationPlan,
): Record<string, any> {
  const { bundlerKey } = cached
  const isRolldown = bundlerKey === 'rolldownOptions'
  const plugins = cached.basePlugins.filter(p => {
    if (!p) return false
    if (p.name === 'histoire-test-eligibility-transforms') return false
    // Collect-only plugins (`if (!this.meta.histoire?.isCollecting) return`) with
    // unfiltered `transform` hooks — dropping them avoids hundreds of N-API calls.
    if (p.name === 'histoire-plugin-vue' || p.name === 'histoire-plugin-vue:collect-vapor') return false
    if (p.name === 'histoire-vue-plugin-override' && cached.vueConfigured) return false
    return true
  })

  if (vendorEntry) {
    plugins.unshift(createVendorExternalPlugin(vendorEntry, '/__vendor/', root, base, {
      allowVirtualImporters: true,
      injectModulePreload: false,
    }))
  } else if (observeState) {
    plugins.unshift(createGraphVendorObservePlugin(root, base, observeState, isRolldown))
  }

  // Always install sandbox optimization BEFORE vendor externalization / observation
  // so dead controls, test session, unused vendor shells, duplicate Vue, and
  // pre-compiled Histoire CSS are handled synchronously on cold AND warm builds.
  const vendorCachedCssPaths = !plan.directCss && vendorEntry?.cssFile ? hstStaticCss : []
  const vendorVueFile = plan.dedupeVue ? vendorEntry?.specToFile?.['vue'] : undefined
  plugins.unshift(createHistoireSandboxOptimizePlugin(plan, base, vendorCachedCssPaths, isRolldown, vendorVueFile))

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
      if (typeof c.base === 'string' && ctx?.resolvedViteConfig) {
        ctx.resolvedViteConfig.base = c.base
      }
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
      ? loadLeanHistoireModules(found.hnode, found.pkgPath)
      : Promise.resolve(undefined)

    // Overlap Histoire config ESM import and single `loadConfigFromFile` (including
    // `@vitejs/plugin-vue` / `@vitejs/plugin-react` import) with lean Histoire imports.
    // Reusing the loaded Vite config file avoids both a redundant `resolveConfig`
    // (~155ms CPU) AND a duplicate `loadConfigFromFile` (~97ms CPU).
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

    const viteConfigFilePromise = found.leanSupported
      ? loadViteConfigFast(rootAbs, vitePromise)
      : Promise.resolve(undefined)

    const [leanMods, viteMod, preloadedUserConfig, loadedViteConfigFile] = await Promise.all([
      leanPromise,
      vitePromise,
      userConfigPromise,
      viteConfigFilePromise,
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
      loadedViteConfigFile,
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
      loadedViteConfigFile,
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
      ? createCachedBuildConfig(ctx, undefined, found.hnode, viteMod, leanMods, false, placeholderOutDir, loadedViteConfigFile)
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
        : await createCachedBuildConfig(ctx, undefined, found.hnode, viteMod, leanMods, needsMarkdownPlugins, placeholderOutDir, loadedViteConfigFile)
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
      loadedViteConfigFile,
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

// ---------------------------------------------------------------------------
// Direct Rolldown Histoire Sandbox Builder
// Bypasses `viteMod.build` (~43 plugins) and avoids importing `vite`,
// `stories.js`, `config/merge.js`, and project config modules for standard
// static Vue/React Histoire projects. Any unsupported feature bails out cleanly
// via `RolldownBailoutError` to the full Vite Histoire pipeline.
// ---------------------------------------------------------------------------

function hasUnsupportedCssFeatures(css: string): boolean {
  return /(?:^|[\s;{}])@import\b/i.test(css) || /\burl\(\s*['"]?(?!data:|https?:|#|\/\/)/i.test(css)
}

function hasProjectVitestFast(base: string): boolean {
  try {
    const req = createRequire(join(base, 'package.json'))
    for (const id of ['vitest/node', 'vitest']) {
      try {
        req.resolve(id)
        return true
      } catch {}
    }
  } catch {}
  return false
}

function parseStandardHistoireConfig(configPath: string): { framework: 'vue' | 'react'; stripped: string } | undefined {
  if (!existsSync(configPath)) return undefined
  if (configPath.endsWith('.cjs') || configPath.endsWith('.cts')) return undefined
  let src: string
  try {
    const info = statSync(configPath)
    if (info.size > 4096) return undefined
    src = readFileSync(configPath, 'utf8')
  } catch {
    return undefined
  }
  const stripped = stripJsComments(src).trim()
  const exportIdx = stripped.indexOf('export default')
  if (exportIdx < 0) return undefined

  const head = stripped.slice(0, exportIdx).trim()
  const tail = stripped.slice(exportIdx + 'export default'.length).trim().replace(/;+\s*$/, '').trim()

  let defineConfigIdent: string | undefined
  let hstVueIdent: string | undefined
  let hstReactIdent: string | undefined

  if (head) {
    const importRe = /^import\s+\{\s*(defineConfig|HstVue|HstReact)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*\}\s+from\s+['"](histoire|@histoire\/plugin-(?:vue|react))['"]\s*;?\s*/
    let rem = head
    while (rem.length > 0) {
      const m = importRe.exec(rem)
      if (!m) return undefined
      const imported = m[1]
      const local = m[2] ?? imported
      const mod = m[3]
      if (imported === 'defineConfig' && mod === 'histoire') defineConfigIdent = local
      else if (imported === 'HstVue' && mod === '@histoire/plugin-vue') hstVueIdent = local
      else if (imported === 'HstReact' && mod === '@histoire/plugin-react') hstReactIdent = local
      else return undefined
      rem = rem.slice(m[0].length)
    }
  }

  let body = tail
  if (defineConfigIdent && body.startsWith(defineConfigIdent)) {
    const wrapped = new RegExp(`^${defineConfigIdent}\\s*\\(([\\s\\S]*)\\)$`).exec(body)
    if (!wrapped) return undefined
    body = wrapped[1].trim()
  }
  if (!body.startsWith('{') || !body.endsWith('}')) return undefined
  const inner = body.slice(1, -1).trim().replace(/,\s*$/, '').trim()
  const pluginsMatch = /^plugins\s*:\s*\[([\s\S]*)\]$/.exec(inner)
  if (!pluginsMatch) return undefined
  const pluginList = pluginsMatch[1].trim().replace(/,\s*$/, '').trim()
  const callMatch = /^([A-Za-z_$][\w$]*)\s*\(\s*\)$/.exec(pluginList)
  if (!callMatch) return undefined
  const callee = callMatch[1]
  if (callee === hstVueIdent) return { framework: 'vue', stripped }
  if (callee === hstReactIdent) return { framework: 'react', stripped }
  return undefined
}

function parseStandardViteConfigForHistoire(
  base: string,
  framework: 'vue' | 'react',
): { key: string } | undefined {
  const foundName = VITE_CONFIG_FILENAMES.find(name => existsSync(join(base, name)))
  if (!foundName) {
    return framework === 'react' ? { key: 'none' } : undefined
  }
  const cfgPath = join(base, foundName)
  if (cfgPath.endsWith('.cjs') || cfgPath.endsWith('.cts')) return undefined

  let src: string
  try {
    const info = statSync(cfgPath)
    if (info.size > 4096) return undefined
    src = readFileSync(cfgPath, 'utf8')
  } catch {
    return undefined
  }
  const stripped = stripJsComments(src).trim()
  const exportIdx = stripped.indexOf('export default')
  if (exportIdx < 0) return undefined

  const head = stripped.slice(0, exportIdx).trim()
  const tail = stripped.slice(exportIdx + 'export default'.length).trim().replace(/;+\s*$/, '').trim()

  let defineConfigIdent: string | undefined
  let reactIdent: string | undefined
  let vueIdent: string | undefined

  if (head) {
    const importRe = /^import\s+(?:(\{\s*defineConfig(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*\})\s+from\s+['"]vite['"]|([A-Za-z_$][\w$]*)\s+from\s+['"](@vitejs\/plugin-(?:react|react-swc|vue))['"])\s*;?\s*/
    let rem = head
    while (rem.length > 0) {
      const m = importRe.exec(rem)
      if (!m) return undefined
      if (m[1]) {
        defineConfigIdent = m[2] ?? 'defineConfig'
      } else if (m[3] && m[4]) {
        if (m[4] === '@vitejs/plugin-vue') vueIdent = m[3]
        else reactIdent = m[3]
      }
      rem = rem.slice(m[0].length)
    }
  }

  let body = tail
  if (defineConfigIdent && body.startsWith(defineConfigIdent)) {
    const wrapped = new RegExp(`^${defineConfigIdent}\\s*\\(([\\s\\S]*)\\)$`).exec(body)
    if (!wrapped) return undefined
    body = wrapped[1].trim()
  }
  if (!body.startsWith('{') || !body.endsWith('}')) return undefined
  const inner = body.slice(1, -1).trim().replace(/,\s*$/, '').trim()
  if (!inner) return framework === 'react' ? { key: stripped } : undefined

  const pluginsMatch = /^plugins\s*:\s*\[([\s\S]*)\]$/.exec(inner)
  if (!pluginsMatch) return undefined
  const pluginList = pluginsMatch[1].trim().replace(/,\s*$/, '').trim()
  if (!pluginList) return framework === 'react' ? { key: stripped } : undefined

  const callMatch = /^([A-Za-z_$][\w$]*)\s*\(\s*\)$/.exec(pluginList)
  if (!callMatch) return undefined
  const callee = callMatch[1]
  if (framework === 'vue' && callee === vueIdent) return { key: stripped }
  if (framework === 'react' && callee === reactIdent) return { key: stripped }
  return undefined
}

function inspectRolldownHistoire(root: string, base: string, configRel: string): RolldownHistoirePlan | undefined {
  if (process.env.HISTOIRE_DEV) return undefined
  const dirs = root === base ? [base] : [base, root]
  for (const dir of dirs) {
    for (const file of ROLLDOWN_UNSAFE_FILES) {
      if (existsSync(join(dir, file))) return undefined
    }
    const pkgPath = join(dir, 'package.json')
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
        if (pkg?.postcss) return undefined
      } catch {
        return undefined
      }
    }
  }
  const publicDir = join(base, 'public')
  if (existsSync(publicDir)) {
    try {
      if (readdirSync(publicDir).length > 0) return undefined
    } catch {
      return undefined
    }
  }
  const tsPath = join(base, 'tsconfig.json')
  if (existsSync(tsPath)) {
    try {
      const rawTs = stripJsComments(readFileSync(tsPath, 'utf8')).replace(/,\s*([}\]])/g, '$1')
      const tsCfg = JSON.parse(rawTs)
      if (tsCfg?.extends) return undefined
      const co = tsCfg?.compilerOptions
      if (co && (
        co.paths || co.baseUrl || co.jsxImportSource || co.jsxFactory ||
        co.jsxFragmentFactory || co.experimentalDecorators || co.emitDecoratorMetadata ||
        (co.jsx && co.jsx !== 'react-jsx' && co.jsx !== 'preserve')
      )) {
        return undefined
      }
    } catch {
      return undefined
    }
  }
  if (hasProjectVitestFast(base)) return undefined

  const hstCfg = parseStandardHistoireConfig(join(base, configRel))
  if (!hstCfg) return undefined
  const viteCfg = parseStandardViteConfigForHistoire(base, hstCfg.framework)
  if (!viteCfg) return undefined

  return {
    base,
    framework: hstCfg.framework,
    configRel,
    configKey: `${hstCfg.framework}:${hstCfg.stripped}\0${viteCfg.key}`,
  }
}

const DIRECT_STORY_SKIP_DIRS = new Set([
  'node_modules', '.git', '.histoire', 'dist', 'build', 'coverage',
  'histoire-dist', 'storybook-static', 'out', 'cache', 'vendor', '__snapshots__',
])

function scanDirectHistoireStories(base: string, framework: 'vue' | 'react'): string[] | undefined {
  const rootAbs = resolvePath(base)
  const found: string[] = []
  const stack = [rootAbs]
  while (stack.length) {
    const dir = stack.pop()!
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) }
    catch { return undefined }
    for (const e of entries) {
      const name = e.name
      if (e.isDirectory()) {
        if (name.startsWith('.') || DIRECT_STORY_SKIP_DIRS.has(name)) continue
        stack.push(join(dir, name))
      } else if (e.isFile()) {
        if (name.endsWith('.story.md') || name.endsWith('.story.svelte')) return undefined
        if (name.endsWith('.story.vue')) {
          if (framework !== 'vue') return undefined
          found.push(join(dir, name))
        } else if (name.endsWith('.story.jsx') || name.endsWith('.story.tsx')) {
          if (framework === 'react') found.push(join(dir, name))
        }
      }
    }
  }
  if (!found.length) return undefined
  found.sort((a, b) => a.localeCompare(b))
  return found
}

function buildDirectHistoireStories(
  rootAbs: string,
  storyPaths: string[],
  framework: 'vue' | 'react',
): { storyFiles: any[]; inspection: ReturnType<typeof inspectStoryList> } | undefined {
  const inspection = inspectStoryList(storyPaths)
  if (!inspection.allStatic || !inspection.controlsPruned || inspection.hasInlineDocs) return undefined

  const supportPluginId = framework === 'vue' ? 'vue3' : 'react'
  const storyFiles: any[] = []
  for (const absPath of storyPaths) {
    const spec = inspection.byPath.get(absPath)?.staticStory
    if (!spec) return undefined
    const relPath = relative(rootAbs, absPath).replaceAll('\\', '/')
    if (!spec.id && /[^\x20-\x7e]/.test(relPath)) return undefined
    const fileId = relPath.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    let fileName = basename(relPath)
    if (fileName.includes('.')) fileName = fileName.substring(0, fileName.indexOf('.'))

    const storyId = spec.id ?? fileId
    const variants = spec.variants.length > 0
      ? spec.variants.map((v, idx) => ({
          id: v.id ?? `${storyId}-${idx}`,
          title: v.title ?? 'untitled',
          ...(v.icon !== undefined ? { icon: v.icon } : {}),
          ...(v.iconColor !== undefined ? { iconColor: v.iconColor } : {}),
        }))
      : [{ id: '_default', title: 'default' }]
    const rawTitle = spec.title ?? fileName
    const treePath = rawTitle.split('/')
    const storyData: Record<string, any> = {
      id: storyId,
      title: treePath[treePath.length - 1],
      ...(spec.group !== undefined ? { group: spec.group } : {}),
      ...(spec.icon !== undefined ? { icon: spec.icon } : {}),
      ...(spec.iconColor !== undefined ? { iconColor: spec.iconColor } : {}),
      ...(framework === 'react'
        ? (spec.docsOnly !== undefined ? { docsOnly: spec.docsOnly } : {})
        : { docsOnly: Boolean(spec.docsOnly), hasCustomControls: false }),
      variants,
      layoutExplicit: false,
      layout: { type: 'single' },
    }
    storyFiles.push({
      id: storyId,
      path: absPath,
      relativePath: relPath,
      fileOrigin: 'project',
      fileName,
      moduleId: absPath,
      supportPluginId,
      virtual: false,
      moduleCode: undefined,
      story: storyData,
      treeFile: { title: rawTitle, path: relPath },
      treePath,
    })
  }
  return { storyFiles, inspection }
}

function createDirectHistoireContext(
  rootAbs: string,
  configRel: string,
  framework: 'vue' | 'react',
  rdMods: RolldownHistoireModules,
  storyFiles: any[],
): any {
  const supportPlugin = framework === 'vue'
    ? { id: 'vue3', moduleName: '@histoire/plugin-vue', setupFn: 'setupVue3' }
    : { id: 'react', moduleName: '@histoire/plugin-react', setupFn: 'setupReact' }
  const primaryColor = framework === 'react'
    ? (rdMods.defaultColors.sky ?? rdMods.defaultColors.emerald)
    : rdMods.defaultColors.emerald
  const storyMatch = framework === 'react'
    ? ['**/*.story.vue', '**/*.story.svelte', '**/*.story.tsx', '**/*.story.jsx']
    : ['**/*.story.vue', '**/*.story.svelte']
  const supportMatch = framework === 'vue'
    ? [{ id: 'vue', patterns: ['**/*.vue'], pluginIds: ['vue3'] }]
    : [{ id: 'react', patterns: ['**/*.story.tsx', '**/*.story.jsx'], pluginIds: ['react'] }]

  return {
    root: rootAbs,
    configFile: resolvePath(rootAbs, configRel),
    mode: 'build',
    storyFiles,
    supportPlugins: [supportPlugin],
    markdownFiles: [],
    registeredCommands: [],
    workbenchPlugins: [],
    commandClientSetupFiles: new Map(),
    pluginMetadata: [],
    pluginInventory: [],
    resolvedViteConfig: {
      root: rootAbs,
      base: '/',
      publicDir: resolvePath(rootAbs, 'public'),
    },
    config: {
      plugins: [
        { name: 'builtin:vanilla-support' },
        { name: 'builtin:tailwind-tokens' },
        { name: framework === 'vue' ? '@histoire/plugin-vue' : '@histoire/plugin-react', supportPlugin },
      ],
      outDir: resolvePath(rootAbs, '.histoire/dist'),
      mcp: true,
      browser: { source: 'auto' },
      embed: { enabled: false, allowedOrigins: [], channels: [], allowOpenInEditor: false, allowServerTests: false },
      storyMatch,
      storyIgnored: ['**/node_modules/**', '**/dist/**'],
      supportMatch,
      tree: { file: 'title', order: 'asc' },
      theme: {
        title: 'Histoire',
        fonts: { ...rdMods.defaultThemeFonts },
        colors: {
          primary: primaryColor,
          gray: rdMods.defaultColors.zinc,
        },
        defaultColorScheme: 'auto',
        storeColorScheme: true,
        darkClass: 'dark',
      },
      ui: {
        defaultArrange: 'grid',
        frameBudget: 6,
        matrix: { numericValues: [...rdMods.matrixNumericValues] },
      },
      agents: { enabled: false, presets: [], permissions: { fileEdits: 'ask', terminal: 'ask' } },
      comments: { enabled: true },
      responsivePresets: [
        { label: 'Mobile (Small)', width: 320, height: 560 },
        { label: 'Mobile (Medium)', width: 360, height: 640 },
        { label: 'Mobile (Large)', width: 414, height: 896 },
        { label: 'Tablet', width: 768, height: 1024 },
        { label: 'Laptop (Small)', width: 1024, height: null },
        { label: 'Laptop (Large)', width: 1366, height: null },
        { label: 'Desktop', width: 1920, height: null },
        { label: '4K', width: 3840, height: null },
      ],
      backgroundPresets: [
        { label: 'Transparent', color: 'transparent', contrastColor: '#333' },
        { label: 'White', color: '#fff', contrastColor: '#333' },
        { label: 'Light gray', color: '#aaa', contrastColor: '#000' },
        { label: 'Dark gray', color: '#333', contrastColor: '#fff' },
        { label: 'Black', color: '#000', contrastColor: '#eee' },
      ],
      routerMode: 'history',
      build: {
        target: 'static',
        node: { includeSource: true },
        excludeFromVendorsChunk: [],
      },
      test: {
        buildCollection: 'hybrid',
        collectTimeout: rdMods.defaultCollectTimeout,
        storyCollectTimeout: rdMods.defaultStoryCollectTimeout,
        runStallTimeout: rdMods.defaultRunStallTimeout,
      },
      viteIgnorePlugins: [],
    },
  }
}

function serializeDirectStories(ctx: any) {
  return {
    stories: (ctx.storyFiles ?? [])
      .filter((sf: any) => Boolean(sf?.story))
      .map((sf: any) => ({
        ...sf.story,
        relativePath: sf.relativePath,
        fileOrigin: sf.fileOrigin ?? 'project',
        supportPluginId: sf.supportPluginId,
        treePath: sf.treePath,
        virtual: Boolean(sf.virtual),
        markdownFile: null,
      })),
    markdownFiles: [],
  }
}

function resolveVueSfcEntry(base: string, root: string): string | undefined {
  const direct = findInModules([base, root], 'vue/compiler-sfc/index.mjs')
  if (direct) return direct
  for (const dir of new Set([base, root])) {
    try {
      const req = createRequire(join(dir, 'package.json'))
      return req.resolve('vue/compiler-sfc')
    } catch {}
  }
  return undefined
}

// Loads ONLY the zero-Vite Histoire virtual modules + Rolldown (+ `vue/compiler-sfc` for Vue).
async function loadRolldownHistoireDeps(
  found: HistoireFound,
  root: string,
  base: string,
  framework: 'vue' | 'react',
): Promise<{
  rdMods: RolldownHistoireModules
  rolldownMod: any
  rolldownEntry: string
  vueSfcMod?: any
  vueSfcEntry?: string
} | undefined> {
  const rolldownEntry = findInModules([base, root], 'rolldown/dist/index.mjs')
  if (!rolldownEntry) return undefined

  const vueSfcEntry = framework === 'vue' ? resolveVueSfcEntry(base, root) : undefined
  if (framework === 'vue' && !vueSfcEntry) return undefined

  const hnode = found.hnode
  const required = [
    'alias.js',
    'build/html.js',
    'colors.js',
    'util/test-timeouts.js',
    'virtual/preview-runtime/index.js',
    'virtual/resolved-theme.js',
    'virtual/resolved-support-plugins-client.js',
    'virtual/util.js',
  ]
  if (!required.every(f => existsSync(join(hnode, f)))) return undefined

  const loadRd = rolldownModCache.has(rolldownEntry)
    ? Promise.resolve(rolldownModCache.get(rolldownEntry))
    : import(pathToFileURL(rolldownEntry).href).then(mod => {
        if (typeof mod?.rolldown !== 'function') return undefined
        rolldownModCache.set(rolldownEntry, mod)
        return mod
      }).catch(() => undefined)

  const loadVueSfc = vueSfcEntry
    ? (vueSfcModCache.has(vueSfcEntry)
        ? Promise.resolve(vueSfcModCache.get(vueSfcEntry))
        : import(pathToFileURL(vueSfcEntry).href).then(mod => {
            const sfc = typeof mod?.parse === 'function' ? mod : mod?.default
            if (typeof sfc?.parse !== 'function' || typeof sfc?.compileScript !== 'function' || typeof sfc?.compileTemplate !== 'function' || typeof sfc?.compileStyle !== 'function' || typeof sfc?.rewriteDefault !== 'function') {
              return undefined
            }
            vueSfcModCache.set(vueSfcEntry, sfc)
            return sfc
          }).catch(() => undefined))
    : Promise.resolve(undefined)

  const loadHstMods = rolldownHstModCache.has(hnode)
    ? Promise.resolve(rolldownHstModCache.get(hnode))
    : (async (): Promise<RolldownHistoireModules | undefined> => {
        try {
          const load = (p: string) => import(pathToFileURL(join(hnode, p)).href)
          const req = createRequire(found.pkgPath)
          const histoireSharedPath = req.resolve('@histoire/shared')
          const protocolPath = req.resolve('@histoire/protocol')
          let vendorsVuePath: string | undefined
          try { vendorsVuePath = req.resolve('@histoire/vendors/vue') } catch {}

          const prTrimFiles = [
            'virtual/preview-runtime/frame-plugins.js',
            'virtual/preview-runtime/element-inspection.js',
            'virtual/preview-runtime/runtime-service.js',
          ]
          const hasTrimFiles = prTrimFiles.every(f => existsSync(join(hnode, f)))

          const [
            aliasMod,
            htmlMod,
            colorsMod,
            timeoutsMod,
            prMod,
            themeMod,
            supportMod,
            utilMod,
            sharedMod,
            protocolMod,
            trimMods,
          ] = await Promise.all([
            load('alias.js'),
            load('build/html.js'),
            load('colors.js'),
            load('util/test-timeouts.js'),
            load('virtual/preview-runtime/index.js'),
            load('virtual/resolved-theme.js'),
            load('virtual/resolved-support-plugins-client.js'),
            load('virtual/util.js'),
            import(pathToFileURL(histoireSharedPath).href),
            import(pathToFileURL(protocolPath).href),
            hasTrimFiles ? Promise.all(prTrimFiles.map(load)) : Promise.resolve(undefined),
          ])

          if (
            !aliasMod?.APP_PATH ||
            typeof htmlMod?.generateEntryHtml !== 'function' ||
            !colorsMod?.defaultColors?.emerald ||
            !colorsMod?.defaultColors?.zinc ||
            typeof prMod?.previewRuntime !== 'function' ||
            typeof themeMod?.resolvedTheme !== 'function' ||
            typeof supportMod?.resolvedSupportPluginsClient !== 'function' ||
            typeof utilMod?.ID_SEPARATOR !== 'string' ||
            !sharedMod?.DEFAULT_THEME_FONTS ||
            !Array.isArray(protocolMod?.HISTOIRE_MATRIX_NUMERIC_VALUES)
          ) {
            return undefined
          }

          let previewRuntimeTrim: PreviewRuntimeTrimSections | undefined
          if (trimMods) {
            const [fpMod, eiMod, rsMod] = trimMods
            if (
              typeof fpMod?.previewFramePlugins === 'function' &&
              typeof eiMod?.previewElementInspection === 'function' &&
              typeof rsMod?.previewRuntimeService === 'function'
            ) {
              const framePlugins = fpMod.previewFramePlugins()
              const elementInspection = eiMod.previewElementInspection()
              const runtimeService = rsMod.previewRuntimeService()
              if (
                typeof framePlugins === 'string' && framePlugins.length > 500 &&
                typeof elementInspection === 'string' && elementInspection.length > 500 &&
                typeof runtimeService === 'string' && runtimeService.length > 500
              ) {
                previewRuntimeTrim = { framePlugins, elementInspection, runtimeService }
              }
            }
          }

          const mods: RolldownHistoireModules = {
            hnode,
            APP_PATH: aliasMod.APP_PATH,
            histoireSharedPath,
            vendorsVuePath,
            generateEntryHtml: htmlMod.generateEntryHtml,
            defaultColors: colorsMod.defaultColors,
            defaultThemeFonts: sharedMod.DEFAULT_THEME_FONTS,
            matrixNumericValues: protocolMod.HISTOIRE_MATRIX_NUMERIC_VALUES,
            defaultCollectTimeout: timeoutsMod.DEFAULT_COLLECT_TIMEOUT,
            defaultStoryCollectTimeout: timeoutsMod.DEFAULT_STORY_COLLECT_TIMEOUT,
            defaultRunStallTimeout: timeoutsMod.DEFAULT_RUN_STALL_TIMEOUT,
            leanVirtual: {
              previewRuntime: prMod.previewRuntime,
              previewStoryEntry: typeof prMod.previewStoryEntry === 'function' ? prMod.previewStoryEntry : undefined,
              resolvedTheme: themeMod.resolvedTheme,
              resolvedSupportPluginsClient: supportMod.resolvedSupportPluginsClient,
              idSeparator: utilMod.ID_SEPARATOR,
              previewStoryEntryPrefix: prMod.PREVIEW_STORY_ENTRY_ID_PREFIX,
              resolvedPreviewStoryEntryPrefix: prMod.RESOLVED_PREVIEW_STORY_ENTRY_ID_PREFIX,
            },
            previewRuntimeTrim,
          }
          rolldownHstModCache.set(hnode, mods)
          return mods
        } catch {
          return undefined
        }
      })()

  const [rolldownMod, vueSfcMod, rdMods] = await Promise.all([loadRd, loadVueSfc, loadHstMods])
  if (!rolldownMod || !rdMods || (framework === 'vue' && !vueSfcMod)) return undefined
  return { rdMods, rolldownMod, rolldownEntry, vueSfcMod, vueSfcEntry }
}

const VUE_STATIC_TEMPLATE_ASSET_RE = /(?:^|[\s<])(?:src|poster|xlink:href|href)\s*=\s*["'](?:\.|\/)/i
const VUE_NAMED_TYPE_MACRO_RE = /\bdefine(?:Props|Emits|Slots|Model)\s*<\s*[A-Za-z_$]/

// Compiles standard Vue 3 SFCs directly with `vue/compiler-sfc` (no `vite` or
// `@vitejs/plugin-vue` import). Bails out cleanly via `RolldownBailoutError` on
// any custom block, CSS preprocessor/module, `v-bind()` CSS, static template asset
// URL, external type-based macro, or syntax/compiler error.
function compileDirectVueSfc(
  sfc: any,
  id: string,
  rootAbs: string,
  cache: Map<string, CompiledVueSfcEntry>,
): CompiledVueSfcEntry {
  let st: ReturnType<typeof statSync>
  try {
    st = statSync(id)
  } catch {
    bailoutRolldown('vue-stat:' + id)
  }
  const hit = cache.get(id)
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return hit
  }

  const raw = readFileSync(id, 'utf8')
  const parsed = sfc.parse(raw, { filename: id })
  if (parsed.errors?.length) bailoutRolldown('vue-parse-error:' + id)
  const { descriptor } = parsed
  if (descriptor.customBlocks?.length) bailoutRolldown('vue-custom-block:' + id)
  if (descriptor.script?.src || descriptor.scriptSetup?.src || descriptor.template?.src) {
    bailoutRolldown('vue-src-attr:' + id)
  }
  if (descriptor.template?.lang) bailoutRolldown('vue-template-lang:' + id)
  if (descriptor.script?.lang && descriptor.script.lang !== 'js' && descriptor.script.lang !== 'ts') {
    bailoutRolldown('vue-script-lang:' + id)
  }
  if (descriptor.scriptSetup?.lang && descriptor.scriptSetup.lang !== 'js' && descriptor.scriptSetup.lang !== 'ts') {
    bailoutRolldown('vue-script-setup-lang:' + id)
  }
  if (descriptor.scriptSetup?.attrs?.generic || descriptor.scriptSetup?.attrs?.vapor) {
    bailoutRolldown('vue-script-setup-attr:' + id)
  }
  if (descriptor.cssVars?.length) bailoutRolldown('vue-css-vars:' + id)
  if (descriptor.styles?.some((s: any) => s.src || s.lang || s.module)) {
    bailoutRolldown('vue-style-feature:' + id)
  }
  if (descriptor.template?.content && VUE_STATIC_TEMPLATE_ASSET_RE.test(descriptor.template.content)) {
    bailoutRolldown('vue-template-asset:' + id)
  }
  if (descriptor.scriptSetup?.content && VUE_NAMED_TYPE_MACRO_RE.test(descriptor.scriptSetup.content)) {
    bailoutRolldown('vue-named-type-macro:' + id)
  }

  const relFile = relative(rootAbs, id).replaceAll('\\', '/')
  const scopeId = createHash('sha256').update(relFile).digest('hex').slice(0, 8)
  const hasScoped = Boolean(descriptor.styles?.some((s: any) => s.scoped))
  const isTs = descriptor.scriptSetup?.lang === 'ts' || descriptor.script?.lang === 'ts'
  const styles: string[] = []
  for (const styleBlock of descriptor.styles ?? []) {
    if (hasUnsupportedCssFeatures(styleBlock.content)) {
      bailoutRolldown('vue-css-feature:' + id)
    }
    if (styleBlock.scoped) {
      const styled = sfc.compileStyle({
        source: styleBlock.content,
        filename: id,
        id: 'data-v-' + scopeId,
        scoped: true,
        isProd: true,
      })
      if (styled.errors?.length) bailoutRolldown('vue-style-compile:' + id)
      styles.push(styled.code)
    } else {
      styles.push(styleBlock.content)
    }
  }

  let code: string
  try {
    const parserPlugins = isTs ? ['typescript'] : undefined
    if (descriptor.scriptSetup) {
      const compiled = sfc.compileScript(descriptor, {
        id: scopeId,
        isProd: true,
        inlineTemplate: true,
        templateOptions: {
          id: scopeId,
          scoped: hasScoped,
          isProd: true,
          compilerOptions: { mode: 'module' },
        },
      })
      const rewritten = sfc.rewriteDefault(compiled.content, '__sfc_main__', parserPlugins)
      code = `${rewritten}\n__sfc_main__.__file = ${JSON.stringify(relFile)};\n${hasScoped ? `__sfc_main__.__scopeId = ${JSON.stringify('data-v-' + scopeId)};\n` : ''}export default __sfc_main__;\n`
    } else {
      let scriptCode = 'const __sfc_main__ = {};\n'
      let bindings: any
      if (descriptor.script) {
        const compiled = sfc.compileScript(descriptor, { id: scopeId, isProd: true })
        bindings = compiled.bindings
        scriptCode = sfc.rewriteDefault(compiled.content, '__sfc_main__', parserPlugins) + '\n'
      }
      let tplCode = ''
      if (descriptor.template) {
        const tpl = sfc.compileTemplate({
          source: descriptor.template.content,
          filename: id,
          id: scopeId,
          scoped: hasScoped,
          isProd: true,
          compilerOptions: { mode: 'module', ...(bindings ? { bindingMetadata: bindings } : {}) },
        })
        if (tpl.errors?.length) bailoutRolldown('vue-template-compile:' + id)
        if (!tpl.code.includes('export function render(')) {
          bailoutRolldown('vue-template-shape:' + id)
        }
        tplCode = tpl.code.replace('export function render(', 'function __sfc_render(') + '\n__sfc_main__.render = __sfc_render;\n'
      }
      code = `${scriptCode}${tplCode}__sfc_main__.__file = ${JSON.stringify(relFile)};\n${hasScoped ? `__sfc_main__.__scopeId = ${JSON.stringify('data-v-' + scopeId)};\n` : ''}export default __sfc_main__;\n`
    }
  } catch (err) {
    if (isRolldownBailout(err)) throw err
    bailoutRolldown('vue-compile-throw:' + id)
  }

  if (code.includes('__HISTOIRE_DEV__')) {
    code = code.replaceAll('_ctx.__HISTOIRE_DEV__', 'false').replaceAll('__HISTOIRE_DEV__', 'false')
  }
  if (code.includes('import.meta.')) {
    if (
      /\bimport\.meta\.(?:glob|hot|url)\b/.test(code) ||
      /\bimport\.meta\.env(?!\.(?:MODE|BASE_URL|PROD|DEV|SSR)\b)/.test(code)
    ) {
      bailoutRolldown('vue-import-meta:' + id)
    }
  }

  const entry: CompiledVueSfcEntry = {
    mtimeMs: st.mtimeMs,
    size: st.size,
    code,
    moduleType: isTs ? 'ts' : 'js',
    styles,
  }
  if (cache.size > 512) cache.clear()
  cache.set(id, entry)
  return entry
}

function createHistoireDirectGraphObservePlugin(
  root: string,
  base: string,
  out: GraphObserveState,
  prebundleSandbox: boolean,
) {
  const sourceToResolved = new Map<string, Set<string>>()
  const nmRealCache = new Map<string, boolean>()
  const isRealNmJs = (id: string): boolean => {
    const cached = nmRealCache.get(id)
    if (cached !== undefined) return cached
    let ok = false
    if (
      !id.startsWith('\0') &&
      !id.includes('?') &&
      JS_FILE_EXT.test(id) &&
      (id.includes('/node_modules/') || id.includes('\\node_modules\\'))
    ) {
      try {
        const real = realpathSync(id)
        ok = real.includes('/node_modules/') || real.includes('\\node_modules\\')
      } catch {}
    }
    nmRealCache.set(id, ok)
    return ok
  }
  const isHistoireSandboxInternalModule = (id: string): boolean =>
    /[\\/]node_modules[\\/]@histoire[\\/](?:app[\\/]|plugin-vue[\\/]dist[\\/](?:bundled[\\/])?client[\\/])/.test(id)
  const isNodeModuleImporterToSkip = (importer: string): boolean => {
    if (!importer.includes('/node_modules/') && !importer.includes('\\node_modules\\')) return false
    if (/[\\/]node_modules[\\/](?:@histoire|histoire)[\\/]/.test(importer)) return false
    return true
  }

  const resolveHandler = async function (this: any, source: string, importer?: string, options?: any) {
    if (!importer || source.startsWith('\0') || source.includes('?') || NON_JS_ASSET_EXT.test(source)) return null
    if (isNodeModuleImporterToSkip(importer)) return null
    if (source.startsWith('./') || source.startsWith('../')) return null
    if (/^(?:virtual:|data:|https?:|node:|#)/.test(source)) return null
    const isAbs = source.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(source)
    if (isAbs && !source.includes('/node_modules/') && !source.includes('\\node_modules\\')) return null
    const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
    if (!resolved || resolved.external || !resolved.id || resolved.id.startsWith('\0') || resolved.id.includes('?')) return null
    if (!JS_FILE_EXT.test(resolved.id)) return null
    let set = sourceToResolved.get(resolved.id)
    if (!set) {
      set = new Set()
      sourceToResolved.set(resolved.id, set)
    }
    set.add(source)
    return null
  }

  return {
    name: 'design-hst-direct-vendor-observe',
    resolveId: {
      filter: { id: /^(?:[^./#\0]|.*[/\\]node_modules[/\\])/ },
      handler: resolveHandler,
    },
    buildEnd(this: any) {
      if (typeof this.getModuleIds !== 'function') return
      const allIds: string[] = [...this.getModuleIds()]
      const infoMap = new Map<string, any>()
      const pure = new Set<string>()
      for (const id of allIds) {
        const info = this.getModuleInfo(id)
        if (!info) continue
        infoMap.set(id, info)
        if (!info.isEntry && isRealNmJs(id)) pure.add(id)
      }
      let changed = true
      while (changed) {
        changed = false
        for (const id of [...pure]) {
          const info = infoMap.get(id)
          const deps: string[] = [...(info?.importedIds ?? []), ...(info?.dynamicallyImportedIds ?? [])]
          if (deps.some(d => !pure.has(d) && !d.startsWith('\0rolldown/') && d !== '\0vite/preload-helper.js' && d !== '\0commonjsHelpers.js')) {
            pure.delete(id)
            changed = true
          }
        }
      }
      const frontierImporters = new Map<string, Set<string>>()
      for (const id of allIds) {
        if (pure.has(id)) continue
        const info = infoMap.get(id)
        if (!info) continue
        for (const dep of [...(info.importedIds ?? []), ...(info.dynamicallyImportedIds ?? [])]) {
          if (!pure.has(dep)) continue
          let imps = frontierImporters.get(dep)
          if (!imps) {
            imps = new Set()
            frontierImporters.set(dep, imps)
          }
          imps.add(id)
        }
      }

      const entries: any[] = []
      for (const id of [...frontierImporters.keys()].sort()) {
        // When `@histoire/app/sandbox` is prebundled into `__vendor/`, dependencies
        // imported ONLY by `@histoire/app/*` or support-plugin client bundles (e.g.,
        // `@histoire/protocol`'s 136 KB schemas, `@histoire/shared/inspection`,
        // `MountStory.js`) stay internal to `__vendor/` so Rolldown treeshakes them
        // instead of keeping full entry signatures.
        if (prebundleSandbox) {
          const imps = frontierImporters.get(id)!
          if ([...imps].every(isHistoireSandboxInternalModule)) continue
        }
        const info = infoMap.get(id)
        const isEsm = Boolean(info && Array.isArray(info.exports) && info.exports.length > 0)
        const bareSpecs: string[] = []
        const nmKeySet = new Set<string>()
        const idKey = computeNodeModulesKey(id, root, base)
        if (idKey) nmKeySet.add(idKey)
        const sources = sourceToResolved.get(id)
        if (sources) {
          for (const src of sources) {
            if (src.includes('/node_modules/') || src.includes('\\node_modules\\')) {
              const k = computeNodeModulesKey(src, root, base)
              if (k) nmKeySet.add(k)
            } else if (!src.startsWith('/') && !src.startsWith('.') && !/^[a-zA-Z]:[\\/]/.test(src)) {
              bareSpecs.push(src)
            }
          }
        }
        entries.push({ id, isEsm, bareSpecs: bareSpecs.sort(), nmKeys: [...nmKeySet].sort() })
      }
      out.frontier = entries
    },
  }
}

async function evictHstVendorCache(vendorRoot: string, keep: string) {
  try {
    const names = await readdir(vendorRoot)
    const now = Date.now()
    const ready: Array<{ name: string; path: string; mtimeMs: number }> = []
    for (const name of names) {
      const p = join(vendorRoot, name)
      if (name.startsWith('.evicted-')) {
        await rm(p, { recursive: true, force: true }).catch(() => {})
        continue
      }
      if (name.startsWith('.tmp-')) {
        try {
          const info = await stat(p)
          if (now - info.mtimeMs > 300_000) await rm(p, { recursive: true, force: true }).catch(() => {})
        } catch {}
        continue
      }
      if (existsSync(join(p, '.ready'))) {
        try {
          const info = await stat(p)
          ready.push({ name, path: p, mtimeMs: info.mtimeMs })
        } catch {}
      }
    }
    const extra = ready.length - MAX_CACHED_VENDORS
    if (extra <= 0) return
    ready.sort((a, b) => a.mtimeMs - b.mtimeMs)
    let removed = 0
    for (const item of ready) {
      if (removed >= extra) break
      if (item.name === keep || item.name.startsWith(keep + '-')) continue
      const target = join(vendorRoot, '.evicted-' + randomBytes(6).toString('hex'))
      try {
        await rename(item.path, target)
        await rm(target, { recursive: true, force: true }).catch(() => {})
        removed++
      } catch {}
    }
  } catch {}
}

function extractHstVendorStaticGraph(
  outputs: any[],
  files: string[],
): { preloadFiles: string[]; staticDeps: Record<string, string[]> } {
  const fileSet = new Set(files)
  const chunkByFile = new Map<string, { isEntry: boolean; imports: string[]; facadeModuleId?: string | null; moduleIds?: string[] }>()
  let sandboxEntryFile: string | undefined
  const supportClientChunks: string[] = []

  for (const r of outputs) {
    for (const o of (r?.output ?? [])) {
      if (!o || o.type !== 'chunk' || typeof o.fileName !== 'string') continue
      const fileName = o.fileName.replace(/^\.\//, '')
      if (!fileSet.has(fileName)) continue
      const imports: string[] = []
      if (Array.isArray(o.imports)) {
        for (const imp of o.imports) {
          if (typeof imp !== 'string') continue
          const norm = imp.replace(/^\.\//, '')
          if (norm !== fileName && fileSet.has(norm) && !imports.includes(norm)) {
            imports.push(norm)
          }
        }
      }
      imports.sort()
      const facade = typeof o.facadeModuleId === 'string' ? o.facadeModuleId : undefined
      const modIds = Array.isArray(o.moduleIds) ? o.moduleIds : undefined
      if (o.isEntry && facade && /[\\/]@histoire[\\/]app[\\/]dist[\\/]bundled[\\/]sandbox\.js$/.test(facade)) {
        sandboxEntryFile = fileName
      }
      if (
        !o.isEntry &&
        ((facade && /@histoire[\\/]plugin-(?:vue|react)[\\/].*client/.test(facade)) ||
          (modIds && modIds.some((m: any) => typeof m === 'string' && /@histoire[\\/]plugin-(?:vue|react)[\\/].*client/.test(m))))
      ) {
        supportClientChunks.push(fileName)
      }
      chunkByFile.set(fileName, { isEntry: Boolean(o.isEntry), imports, facadeModuleId: facade, moduleIds: modIds })
    }
  }

  const staticDeps: Record<string, string[]> = {}
  const stack: string[] = []
  for (const [fileName, info] of chunkByFile) {
    const deps = [...info.imports]
    if (fileName === sandboxEntryFile && supportClientChunks.length) {
      for (const sc of supportClientChunks) {
        if (!deps.includes(sc)) deps.push(sc)
      }
      deps.sort()
    }
    if (deps.length) staticDeps[fileName] = deps
    if (info.isEntry) stack.push(fileName)
  }

  const visited = new Set<string>()
  while (stack.length) {
    const f = stack.pop()!
    if (visited.has(f)) continue
    visited.add(f)
    const deps = staticDeps[f]
    if (deps) {
      for (const d of deps) {
        if (!visited.has(d)) stack.push(d)
      }
    }
  }
  const preloadFiles = visited.size > 0 ? [...visited].sort() : [...files]
  return { preloadFiles, staticDeps }
}

// Pre-bundles observed Histoire vendor frontier directly with Rolldown (`minify: true`
// strictly preserved!), bypassing `viteMod.build` so cold vendor prebundling finishes
// in ~25-45ms during Chromium capture with zero `vite` import.
async function prebundleHistoireVendorWithRolldown(
  rolldownMod: any,
  base: string,
  opts: {
    define: Record<string, string>
    extraPlugins: any[]
    vendorRoot: string
    key: string
    frontier: any[]
    onReady: (entry: VendorCacheEntry) => void
    onDisable: (key: string) => void
  },
): Promise<void> {
  const existing = loadVendorFromDisk(opts.vendorRoot, opts.key)
  if (existing) {
    opts.onReady(existing)
    return
  }

  const prevNodeEnv = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  let tmpDir: string | undefined
  let bundle: any
  try {
    const req = createRequire(join(base, 'package.json'))
    const inputMap: Record<string, string> = {}
    const virtualEntries = new Map<string, string>()
    const specToFile: Record<string, string> = {}
    const nmPathToFile: Record<string, string> = {}
    let idx = 0

    for (const entry of opts.frontier) {
      const chunkName = 'v' + idx++
      const fileName = chunkName + '.js'
      if (entry.isEsm) {
        inputMap[chunkName] = entry.id
      } else {
        let keys: string[] = []
        try {
          const mod = req(entry.id)
          if (mod && (typeof mod === 'object' || typeof mod === 'function')) {
            keys = Object.keys(mod).filter(k => VALID_IDENT.test(k) && !JS_RESERVED.has(k))
          }
        } catch {
          continue
        }
        const vid = '\0design-vendor:' + chunkName
        const lines = [
          'import _mod from ' + JSON.stringify(entry.id) + ';',
          'export default _mod;',
          ...keys.map(k => 'export const ' + k + ' = _mod[' + JSON.stringify(k) + '];'),
        ]
        virtualEntries.set(vid, lines.join('\n'))
        inputMap[chunkName] = vid
      }
      for (const spec of entry.bareSpecs) specToFile[spec] = fileName
      for (const nmKey of entry.nmKeys) nmPathToFile[nmKey] = fileName
    }

    if (!Object.keys(inputMap).length) {
      opts.onDisable(opts.key)
      return
    }

    await mkdir(opts.vendorRoot, { recursive: true, mode: 0o700 })
    tmpDir = join(opts.vendorRoot, '.tmp-' + randomBytes(6).toString('hex'))
    const finalDir = join(opts.vendorRoot, opts.key)
    const virtualPlugin = {
      name: 'design-vendor-virtual',
      resolveId: {
        filter: { id: /^\0design-vendor:/ },
        handler(id: string) { return virtualEntries.has(id) ? id : null },
      },
      load: {
        filter: { id: /^\0design-vendor:/ },
        handler(id: string) { return virtualEntries.get(id) ?? null },
      },
    }
    const plugins = [
      ...(virtualEntries.size ? [virtualPlugin] : []),
      ...opts.extraPlugins,
    ]

    bundle = await rolldownMod.rolldown({
      input: inputMap,
      cwd: base,
      platform: 'browser',
      onwarn() {},
      preserveEntrySignatures: 'allow-extension',
      treeshake: true,
      transform: { define: opts.define },
      plugins,
    })
    const res = await bundle.write({
      dir: tmpDir,
      format: 'es',
      minify: true,
      entryFileNames: '[name].js',
      chunkFileNames: 'chunk-[name]-[hash].js',
      assetFileNames: 'asset-[name]-[hash][extname]',
    })
    const outputs = [res]
    const allChunks = outputs.every((r: any) => Array.isArray(r?.output) && r.output.every((o: any) => o.type === 'chunk'))
    if (!allChunks) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      opts.onDisable(opts.key)
      return
    }
    const files = (await readdir(tmpDir)).filter(f => f.endsWith('.js')).sort()
    if (!files.length) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      opts.onDisable(opts.key)
      return
    }
    const { preloadFiles, staticDeps } = extractHstVendorStaticGraph(outputs, files)
    await writeFile(join(tmpDir, 'manifest.json'), JSON.stringify({
      specToFile,
      nmPathToFile,
      files,
      preloadFiles,
      staticDeps,
    }))
    await writeFile(join(tmpDir, '.ready'), 'ok')
    try {
      await rename(tmpDir, finalDir)
    } catch {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
    const loaded = loadVendorFromDisk(opts.vendorRoot, opts.key)
    if (loaded) opts.onReady(loaded)
    void evictHstVendorCache(opts.vendorRoot, opts.key)
  } catch {
    if (tmpDir) await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    opts.onDisable(opts.key)
  } finally {
    await bundle?.close?.().catch(() => {})
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = prevNodeEnv
  }
}

async function emptyOutputDir(dir: string): Promise<void> {
  try {
    const names = await readdir(dir)
    await Promise.all(names.map(name => rm(join(dir, name), { recursive: true, force: true })))
  } catch {}
}

function buildDirectHistoireDefines(framework: 'vue' | 'react'): Record<string, string> {
  return {
    'process.env.NODE_ENV': '"production"',
    'process.env.HST_COLLECT': '"false"',
    __HST_COLLECT__: 'false',
    'import.meta.env.MODE': '"production"',
    'import.meta.env.BASE_URL': '"/"',
    'import.meta.env.PROD': 'true',
    'import.meta.env.DEV': 'false',
    'import.meta.env.SSR': 'false',
    'import.meta.hot': 'undefined',
    __VUE_OPTIONS_API__: 'true',
    __VUE_PROD_DEVTOOLS__: 'false',
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
    ...(framework === 'vue' ? {} : {}),
  }
}

async function createOrRefreshRolldownHistoireSession(
  root: string,
  base: string,
  pkg: Package,
  found: HistoireFound,
  configOrDepsChanged: boolean,
  storyTopologyChanged: boolean,
  existing: FastWarmHistoire | undefined,
): Promise<FastWarmHistoire | undefined> {
  const rootAbs = resolvePath(base)
  let plan: RolldownHistoirePlan | undefined
  if (!configOrDepsChanged && existing?.rolldown && existing.rolldown.plan.base === base && existing.rolldown.plan.configRel === pkg.config) {
    plan = existing.rolldown.plan
  } else {
    plan = inspectRolldownHistoire(root, base, pkg.config!)
  }
  if (!plan) return undefined

  let rdSession = !configOrDepsChanged && existing?.rolldown && existing.rolldown.plan.configKey === plan.configKey
    ? existing.rolldown
    : undefined

  let ctx = existing?.rolldown && rdSession ? existing.ctx : undefined
  if (!rdSession) {
    const storyPaths = scanDirectHistoireStories(base, plan.framework)
    if (!storyPaths) return undefined
    const builtStories = buildDirectHistoireStories(rootAbs, storyPaths, plan.framework)
    if (!builtStories) return undefined

    const deps = await loadRolldownHistoireDeps(found, root, base, plan.framework)
    if (!deps) return undefined

    const directCss = inspectDirectStaticCss(deps.rdMods.APP_PATH)
    if (!directCss) return undefined
    const sandboxVendorPruned = isSandboxVueUseMinimal(deps.rdMods.APP_PATH)
    if (!sandboxVendorPruned) return undefined
    const dedupeVue = Boolean(plan.framework === 'vue' && hasCompatibleVue35(base, root, undefined))

    const optPlan: SandboxOptimizationPlan = {
      controlsPruned: true,
      jsonEditorPruned: true,
      sandboxVendorPruned,
      dedupeVue,
      directCss,
    }
    ctx = createDirectHistoireContext(rootAbs, plan.configRel, plan.framework, deps.rdMods, builtStories.storyFiles)
    const prebundleSandbox = canPrebundleSandboxRuntime(ctx, optPlan)
    rdSession = {
      plan,
      rdMods: deps.rdMods,
      rolldownMod: deps.rolldownMod,
      rolldownEntry: deps.rolldownEntry,
      vueSfcMod: deps.vueSfcMod,
      vueSfcEntry: deps.vueSfcEntry,
      optPlan,
      prebundleSandbox,
      sfcCache: new Map(),
    }
    return {
      base,
      hnode: found.hnode,
      ctx,
      watcher: new EventEmitter(),
      collected: true,
      hasMarkdownDocs: false,
      mods: {
        APP_PATH: deps.rdMods.APP_PATH,
        generateEntryHtml: deps.rdMods.generateEntryHtml,
      },
      rolldown: rdSession,
      rolldownOnly: true,
    }
  }

  // Warm reuse: re-scan stories only if story files or markdown docs changed.
  if (storyTopologyChanged || !ctx?.storyFiles?.length) {
    const storyPaths = scanDirectHistoireStories(base, plan.framework)
    if (!storyPaths) return undefined
    const builtStories = buildDirectHistoireStories(rootAbs, storyPaths, plan.framework)
    if (!builtStories) return undefined
    ctx.storyFiles = builtStories.storyFiles
  }
  return existing
}

function prewarmVueSfcCacheForPreload(
  rootAbs: string,
  storyFiles: any[],
  sfc: any,
  cache: Map<string, CompiledVueSfcEntry>,
): void {
  const seen = new Set<string>()
  const queue: string[] = storyFiles.map(sf => sf.path).filter((p: any) => typeof p === 'string' && p.endsWith('.vue'))
  const importRe = /from\s+['"](\.[^'"]+\.vue)['"]/g
  while (queue.length && seen.size < 32) {
    const file = queue.pop()!
    if (seen.has(file)) continue
    seen.add(file)
    try {
      const entry = compileDirectVueSfc(sfc, file, rootAbs, cache)
      const dir = dirname(file)
      let m: RegExpExecArray | null
      importRe.lastIndex = 0
      while ((m = importRe.exec(entry.code)) !== null) {
        const dep = resolvePath(dir, m[1])
        if (!seen.has(dep) && existsSync(dep)) queue.push(dep)
      }
    } catch {
      // Bailout or read error during speculative preload is ignored; actual build will handle it.
    }
  }
}

function buildDirectHistoireRolldownConfig(
  root: string,
  base: string,
  session: FastWarmHistoire,
  rd: RolldownHistoireSession,
  vendorEntry: VendorCacheEntry | undefined,
  observeState: GraphObserveState | undefined,
  previewRuntimeCode: string,
): { rolldownConfig: Record<string, any>; define: Record<string, string> } {
  const ctx = session.ctx
  const rootAbs = resolvePath(base)
  const cssChunks: string[] = []
  const cssSeen = new Set<string>()
  const cssIdToPath = new Map<string, string>()
  const assetIdToPath = new Map<string, string>()
  const vendorVueFile = rd.optPlan.dedupeVue ? vendorEntry?.specToFile?.['vue'] : undefined
  const plugins: any[] = []

  // 1. Sandbox dead-code pruning & Vue deduplication (before vendor externalization).
  plugins.push(createHistoireSandboxOptimizePlugin(rd.optPlan, base, [], true, vendorVueFile))

  // 2. Vendor externalization (warm) or graph frontier observation (cold).
  if (vendorEntry) {
    plugins.push(createVendorExternalPlugin(vendorEntry, '/__vendor/', root, base, {
      allowVirtualImporters: true,
      injectModulePreload: false,
    }))
  } else if (observeState) {
    plugins.push(createHistoireDirectGraphObservePlugin(root, base, observeState, rd.prebundleSandbox))
  }

  // 3. Direct Histoire virtual files & `@histoire/shared` / `@histoire/vendors/vue` resolution.
  const themeCssId = '\0virtual:$histoire-theme.js'
  plugins.push({
    name: 'design-hst-direct-virtual',
    resolveId: {
      filter: { id: /^(?:virtual:|@histoire\/(?:shared$|vendors\/vue$))/ },
      handler(source: string) {
        if (source === '@histoire/shared') return rd.rdMods.histoireSharedPath
        if (source === '@histoire/vendors/vue' && !rd.optPlan.dedupeVue && rd.rdMods.vendorsVuePath) {
          return rd.rdMods.vendorsVuePath
        }
        if (source.startsWith('virtual:$histoire-preview-runtime')) return '/__resolved__virtual:$histoire-preview-runtime'
        if (source.startsWith('virtual:$histoire-config')) return '\0virtual:$histoire-config'
        if (source.startsWith('virtual:$histoire-theme')) return themeCssId
        if (source.startsWith('virtual:$histoire-support-plugins-client')) return '\0virtual:$histoire-support-plugins-client'
        if (source.startsWith('virtual:$histoire-setup') || source === 'virtual:$histoire-noop') return '\0virtual:$histoire-noop'
        if (source.startsWith('virtual:$histoire-generated-global-setup')) return '\0virtual:$histoire-generated-global-setup'
        if (source.startsWith('virtual:')) bailoutRolldown('unknown-virtual:' + source)
        return null
      },
    },
    load: {
      filter: { id: /^(?:\/__resolved__virtual:|\0virtual:)/ },
      handler(id: string) {
        if (id === '/__resolved__virtual:$histoire-preview-runtime') {
          return { code: previewRuntimeCode, moduleType: 'js' }
        }
        if (id === '\0virtual:$histoire-config') {
          return { code: resolvedSandboxConfigCode(ctx), moduleType: 'js' }
        }
        if (id === themeCssId) {
          if (!cssSeen.has(themeCssId)) {
            cssSeen.add(themeCssId)
            cssChunks.push(rd.rdMods.leanVirtual.resolvedTheme(ctx))
          }
          return { code: '', moduleType: 'js' }
        }
        if (id === '\0virtual:$histoire-support-plugins-client') {
          return { code: rd.rdMods.leanVirtual.resolvedSupportPluginsClient(ctx), moduleType: 'js' }
        }
        if (id === '\0virtual:$histoire-noop') {
          return { code: 'export default () => {}\n', moduleType: 'js' }
        }
        if (id === '\0virtual:$histoire-generated-global-setup') {
          return { code: 'export const hasSetupVanilla = false\n', moduleType: 'js' }
        }
        return null
      },
    },
  })

  // 4. Direct Vue SFC compiler (for Vue projects) with per-file mtime+size cache.
  if (rd.plan.framework === 'vue' && rd.vueSfcMod) {
    const vueSfc = rd.vueSfcMod
    plugins.push({
      name: 'design-hst-direct-vue-sfc',
      load: {
        filter: { id: /\.vue$/ },
        handler(id: string) {
          if (id.startsWith('\0')) return null
          const compiled = compileDirectVueSfc(vueSfc, id, rootAbs, rd.sfcCache)
          if (compiled.styles.length && !cssSeen.has('vue:' + id)) {
            cssSeen.add('vue:' + id)
            for (const s of compiled.styles) cssChunks.push(s)
          }
          return { code: compiled.code, moduleType: compiled.moduleType }
        },
      },
    })
  }

  // 5. CSS, static assets, `__HISTOIRE_DEV__`, `import.meta.*` guard, and style emission.
  plugins.push({
    name: 'design-hst-direct-assets',
    resolveId: {
      filter: {
        id: /\?|\.(?:css|scss|sass|less|styl|stylus|pcss|postcss|wasm|svelte|mdx|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|otf|mp4|webm|ogg|mp3|wav|flac|aac)$/i,
      },
      handler(this: any, source: string, importer?: string) {
        if (source.startsWith('\0')) return null
        if (source.includes('?')) bailoutRolldown('query:' + source)
        if (UNSUPPORTED_EXT.test(source) || /\.module\.css$/i.test(source)) {
          bailoutRolldown('ext:' + source)
        }
        const isCss = /\.css$/i.test(source)
        const isAsset = !isCss && STATIC_ASSET_EXT.test(source)
        if (!isCss && !isAsset) return null

        const finish = (resolvedPath: string | undefined) => {
          if (!resolvedPath || !existsSync(resolvedPath)) return null
          if (isCss) {
            const vid = '\0design-hst-css:' + resolvedPath.replace(/\.css$/i, '.js')
            cssIdToPath.set(vid, resolvedPath)
            return { id: vid, moduleSideEffects: true }
          }
          const vid = '\0design-hst-asset:' + resolvedPath + '.js'
          assetIdToPath.set(vid, resolvedPath)
          return { id: vid, moduleSideEffects: false }
        }

        if (source.startsWith('.')) {
          if (!importer || importer.startsWith('\0')) bailoutRolldown('rel-no-importer:' + source)
          return finish(resolvePath(dirname(importer), source))
        }
        if (source.startsWith('/')) {
          return finish(existsSync(source) ? source : join(base, source.slice(1)))
        }
        return this.resolve(source, importer, { skipSelf: true }).then((res: any) => {
          if (!res || res.external || !res.id || res.id.startsWith('\0')) return null
          return finish(res.id)
        })
      },
    },
    load: {
      filter: { id: /^\0design-hst-(?:css|asset):/ },
      handler(this: any, id: string) {
        const cssPath = cssIdToPath.get(id)
        if (cssPath) {
          const cssText = readFileSync(cssPath, 'utf8')
          if (hasUnsupportedCssFeatures(cssText)) bailoutRolldown('css-feature:' + cssPath)
          if (!cssSeen.has(cssPath)) {
            cssSeen.add(cssPath)
            cssChunks.push(cssText)
          }
          return { code: '', moduleType: 'js' }
        }
        const assetPath = assetIdToPath.get(id)
        if (assetPath) {
          const buf = readFileSync(assetPath)
          const ext = extname(assetPath).toLowerCase()
          if (buf.length < 4096) {
            const mime = ASSET_MIME[ext] ?? 'application/octet-stream'
            return {
              code: `export default ${JSON.stringify(`data:${mime};base64,${buf.toString('base64')}`)};\n`,
              moduleType: 'js',
            }
          }
          const hash = createHash('sha256').update(buf).digest('base64url').slice(0, 8)
          const stem = basename(assetPath, extname(assetPath))
          const fileName = `assets/${stem}-${hash}${ext}`
          this.emitFile({ type: 'asset', fileName, source: buf })
          return {
            code: `export default ${JSON.stringify('/' + fileName)};\n`,
            moduleType: 'js',
          }
        }
        return null
      },
    },
    transform: {
      filter: { id: { exclude: [/^\0/, /^\/__resolved__virtual:/, /[\\/]node_modules[\\/]/] }, code: /(?:import\.meta\.|__HISTOIRE_DEV__)/ },
      handler(code: string, id: string) {
        if (code.includes('import.meta.')) {
          if (
            /\bimport\.meta\.(?:glob|hot|url)\b/.test(code) ||
            /\bimport\.meta\.env(?!\.(?:MODE|BASE_URL|PROD|DEV|SSR)\b)/.test(code)
          ) {
            bailoutRolldown('import-meta:' + id)
          }
        }
        if (code.includes('__HISTOIRE_DEV__') && /\.(?:vue|[cm]?[jt]sx?)(?:$|\?)/.test(id)) {
          return code.replaceAll('_ctx.__HISTOIRE_DEV__', 'false').replaceAll('__HISTOIRE_DEV__', 'false')
        }
        return null
      },
    },
    generateBundle(this: any) {
      if (cssChunks.length > 0) {
        const combinedCss = cssChunks.join('\n')
        const cssHash = createHash('sha256').update(combinedCss).digest('base64url').slice(0, 8)
        this.emitFile({
          type: 'asset',
          fileName: `assets/style-${cssHash}.css`,
          name: 'style.css',
          source: combinedCss,
        })
      }
    },
  })

  const sandboxEntry = join(rd.rdMods.APP_PATH, 'bundle-sandbox.js')
  const define = buildDirectHistoireDefines(rd.plan.framework)
  return {
    define,
    rolldownConfig: {
      input: { 'bundle-sandbox': sandboxEntry },
      cwd: base,
      platform: 'browser',
      onwarn() {},
      preserveEntrySignatures: 'allow-extension',
      treeshake: !vendorEntry,
      transform: {
        define,
        ...(rd.plan.framework === 'react'
          ? { jsx: { runtime: 'automatic', importSource: 'react' } }
          : {}),
      },
      plugins,
    },
  }
}

async function tryPreloadRolldownHistoire(
  root: string,
  base: string,
  pkg: Package,
  found: HistoireFound,
  state: WarmState,
  cacheDir?: string,
): Promise<boolean | undefined> {
  if (!pkg.config) return undefined
  const existing = state.histoire && state.histoire.base === base
    ? (state.histoire as FastWarmHistoire)
    : undefined
  if (existing && !existing.rolldownOnly) return undefined

  const session = await createOrRefreshRolldownHistoireSession(root, base, pkg, found, false, false, existing)
  if (!session?.rolldown) return undefined

  if (state.histoire && state.histoire !== session) {
    await destroyWarmHistoire(state.histoire)
  }
  state.histoire = session

  const rd = session.rolldown
  const viteVersion = viteVersionFromEntry(found.viteEntry, state.viteMod)
  const vendorKey = rd.cachedVendorKey ?? (rd.cachedVendorKey = computeHistoireVendorKey(
    root,
    base,
    pkg.config,
    found.pkgPath,
    viteVersion,
    rd.optPlan,
    rd.prebundleSandbox,
  ))
  if (rolldownDisabledKeyByState.get(state) === vendorKey) return undefined

  const vendorRoot = sharedWorkspaceVendorDir(root, cacheDir)
  if (!state.hstVendor || state.hstVendor.key !== vendorKey) {
    const loaded = loadVendorFromDisk(vendorRoot, vendorKey)
    if (loaded) state.hstVendor = loaded
  }

  // Warm `previewRuntime` string cache too so parallel builds hit in 0ms.
  const prKey = previewRuntimeCacheKey(session.ctx)
  let previewRuntimeCode: string
  if (session.previewRuntimeCache && session.previewRuntimeCache.key === prKey) {
    previewRuntimeCode = session.previewRuntimeCache.code
  } else {
    previewRuntimeCode = trimPreviewRuntimeCode(
      rd.rdMods.leanVirtual.previewRuntime(session.ctx),
      session.ctx,
      rd.rdMods.previewRuntimeTrim,
    )
    session.previewRuntimeCache = { key: prKey, code: previewRuntimeCode }
  }

  const vendorEntry = state.hstVendor && state.hstVendor.key === vendorKey ? state.hstVendor : undefined
  if (vendorEntry) {
    // Run a zero-disk-write in-memory `bundle.generate()` dry run while the peer
    // slot warms up in the background. This initializes Rolldown's Tokio pool,
    // warms V8 JIT across every JS plugin + `vue/compiler-sfc`, and populates
    // `sfcCache` across the real dependency graph so the first parallel-4 build
    // completes in ~12-18ms instead of ~50ms.
    let warmupBundle: any
    try {
      const { rolldownConfig } = buildDirectHistoireRolldownConfig(
        root,
        base,
        session,
        rd,
        vendorEntry,
        undefined,
        previewRuntimeCode,
      )
      warmupBundle = await rd.rolldownMod.rolldown(rolldownConfig)
      await warmupBundle.generate({
        format: 'es',
        minify: false,
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      })
    } catch (err) {
      if (isRolldownBailout(err)) {
        rolldownDisabledKeyByState.set(state, vendorKey)
        return undefined
      }
      // Non-bailout error (e.g. transiently invalid file) — still keep session ready.
    } finally {
      await warmupBundle?.close?.().catch(() => {})
    }
  } else if (rd.plan.framework === 'vue' && rd.vueSfcMod) {
    prewarmVueSfcCacheForPreload(resolvePath(base), session.ctx.storyFiles, rd.vueSfcMod, rd.sfcCache)
  }

  return Boolean(vendorEntry)
}

// Runs a direct Rolldown build of Histoire's `__sandbox.html` without importing
// `vite` or invoking `viteMod.build`. Returns serialized story data on success,
// or `undefined` to fall back cleanly to the existing Vite Histoire build path.
async function tryRunRolldownHistoireBuild(
  root: string,
  base: string,
  pkg: Package,
  output: string,
  options: Options,
  found: HistoireFound,
  state: WarmState | undefined,
  changes: FileChanges | undefined,
  cacheDir: string | undefined,
  configOrDepsChanged: boolean,
): Promise<any | undefined> {
  const existing = state?.histoire && state.histoire.base === base
    ? (state.histoire as FastWarmHistoire)
    : undefined
  // If an existing full-Vite session is already warm for a non-Rolldown project, keep using it
  // unless config/deps changed.
  if (existing && !existing.rolldownOnly && !configOrDepsChanged) return undefined

  const changedList = changes && !changes.all ? [...changes.changed, ...changes.deleted] : []
  const rolldownInvalidated = configOrDepsChanged || changedList.some(f => ROLLDOWN_INVALIDATING.test(f.replaceAll('\\', '/')))
  if (rolldownInvalidated && state) {
    rolldownDisabledKeyByState.delete(state)
  }
  const storyTopologyChanged = Boolean(
    !changes || changes.all || changedList.some(f => /\.(?:story|stories)\.|(\.md$)/.test(f)),
  )

  const session = await createOrRefreshRolldownHistoireSession(
    root,
    base,
    pkg,
    found,
    rolldownInvalidated,
    storyTopologyChanged,
    existing,
  )
  if (!session?.rolldown) return undefined

  const rd = session.rolldown
  const ctx = session.ctx
  ctx.config.outDir = output
  const allowVendor = Boolean(state)
  const vendorRoot = allowVendor ? sharedWorkspaceVendorDir(root, cacheDir) : undefined
  if (rolldownInvalidated) rd.cachedVendorKey = undefined
  const vendorKey = rd.cachedVendorKey ?? (rd.cachedVendorKey = computeHistoireVendorKey(
    root,
    base,
    pkg.config!,
    found.pkgPath,
    viteVersionFromEntry(found.viteEntry, state?.viteMod),
    rd.optPlan,
    rd.prebundleSandbox,
  ))
  if (state && rolldownDisabledKeyByState.get(state) === vendorKey) return undefined

  // Invalidate cached SFC compilations for any edited files (or all on TS/JSON/full edits).
  if (!changes || changes.all || rolldownInvalidated) {
    rd.sfcCache.clear()
  } else {
    const edited = editedFiles(base, changes)
    if (edited.some(f => /\.(?:[cm]?tsx?|json)$/.test(f))) {
      rd.sfcCache.clear()
      forgetVueTypes([base], edited)
    } else {
      for (const f of edited) {
        rd.sfcCache.delete(f)
        try { rd.sfcCache.delete(realpathSync(f)) } catch {}
      }
    }
  }

  let vendorEntry: VendorCacheEntry | undefined
  if (allowVendor && vendorRoot && state!.hstVendorDisabledKey !== vendorKey) {
    vendorEntry = state!.hstVendor?.key === vendorKey ? state!.hstVendor : loadVendorFromDisk(vendorRoot, vendorKey)
    if (vendorEntry) state!.hstVendor = vendorEntry
  }

  const shouldObserve = Boolean(
    allowVendor && !vendorEntry && vendorRoot && state!.hstVendorDisabledKey !== vendorKey,
  )
  const observeState: GraphObserveState | undefined = shouldObserve ? { frontier: [] } : undefined

  const prKey = previewRuntimeCacheKey(ctx)
  let previewRuntimeCode: string
  if (session.previewRuntimeCache && session.previewRuntimeCache.key === prKey) {
    previewRuntimeCode = session.previewRuntimeCache.code
  } else {
    previewRuntimeCode = trimPreviewRuntimeCode(
      rd.rdMods.leanVirtual.previewRuntime(ctx),
      ctx,
      rd.rdMods.previewRuntimeTrim,
    )
    session.previewRuntimeCache = { key: prKey, code: previewRuntimeCode }
  }

  const { rolldownConfig, define } = buildDirectHistoireRolldownConfig(
    root,
    base,
    session,
    rd,
    vendorEntry,
    observeState,
    previewRuntimeCode,
  )

  const hasArgs = Boolean(options.args && Object.keys(options.args).length)
  const serializedStories = serializeDirectStories(ctx)

  await mkdir(output, { recursive: true })
  const ioTask = Promise.all([
    vendorEntry ? copyVendorFiles(vendorEntry, output) : Promise.resolve(),
    linkDirectAssets(output, rd.optPlan.directCss),
    writeFile(join(output, 'histoire.json'), JSON.stringify(serializedStories), 'utf8'),
    copyFile(HISTOIRE_CONTROLS_URL, join(output, hasArgs ? '__sandbox.html' : '__design-controls.html')),
  ])

  let bundle: any
  let result: any
  try {
    bundle = await rd.rolldownMod.rolldown(rolldownConfig)
    ;[result] = await Promise.all([
      bundle.write({
        dir: output,
        format: 'es',
        minify: false,
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      }),
      ioTask,
    ])
  } catch (err) {
    await ioTask.catch(() => {})
    if (isRolldownBailout(err)) {
      if (state) rolldownDisabledKeyByState.set(state, vendorKey)
      await emptyOutputDir(output)
      return undefined
    }
    throw err
  } finally {
    await bundle?.close?.().catch(() => {})
  }

  const styleOutput = result.output.find((o: any) => o.name === 'style.css' && o.type === 'asset')
  const sandboxOutput = result.output.find((o: any) => o.name === 'bundle-sandbox' && o.type === 'chunk')
  if (!sandboxOutput) {
    if (state) rolldownDisabledKeyByState.set(state, vendorKey)
    await emptyOutputDir(output)
    return undefined
  }

  let sandboxHtml: string = rd.rdMods.generateEntryHtml(sandboxOutput.fileName, styleOutput?.fileName ?? '', {}, ctx)
  const htmlBase = '/'
  if (!styleOutput) {
    sandboxHtml = sandboxHtml.replace(`<link rel="stylesheet" href="${htmlBase}">`, '')
  }

  const extraCssTags: string[] = []
  if (rd.optPlan.directCss) {
    for (const rel of rd.optPlan.directCss.cssLinks) {
      extraCssTags.push(`  <link rel="stylesheet" href="${rd.optPlan.directCss.urlBase}${rel}">`)
    }
  }
  if (extraCssTags.length) {
    const cssBlock = extraCssTags.join('\n')
    if (sandboxHtml.includes('<link rel="stylesheet"')) {
      sandboxHtml = sandboxHtml.replace('<link rel="stylesheet"', cssBlock.trimStart() + '\n  <link rel="stylesheet"')
    } else if (sandboxHtml.includes('</head>')) {
      sandboxHtml = sandboxHtml.replace('</head>', cssBlock + '\n</head>')
    } else {
      sandboxHtml = cssBlock + '\n' + sandboxHtml
    }
  }

  const preloadHrefs = new Set<string>()
  const localStoryChunks = result.output.filter((o: any) =>
    o &&
    o.type === 'chunk' &&
    typeof o.fileName === 'string' &&
    o.fileName !== sandboxOutput.fileName &&
    !/(?:^|\/)(?:events|HstJsonEditor)(?:-|.)/.test(o.fileName),
  )
  const shouldPreloadLocal = localStoryChunks.length > 0 && localStoryChunks.length <= 12
  if (vendorEntry) {
    for (const vf of collectVendorPreloadsForEntry(result.output, sandboxOutput, '/__vendor/', vendorEntry)) {
      preloadHrefs.add(`/__vendor/${vf}`)
    }
    if (shouldPreloadLocal) {
      for (const chunk of localStoryChunks) {
        for (const vf of collectVendorPreloadsForEntry(result.output, chunk, '/__vendor/', vendorEntry)) {
          preloadHrefs.add(`/__vendor/${vf}`)
        }
      }
    }
  }
  if (shouldPreloadLocal) {
    for (const chunk of localStoryChunks) {
      preloadHrefs.add(`${htmlBase}${chunk.fileName}`)
    }
  }
  if (preloadHrefs.size) {
    const preloads = [...preloadHrefs]
      .sort()
      .map(href => `  <link rel="modulepreload" href="${href}">`)
      .join('\n')
    sandboxHtml = sandboxHtml.includes('</head>')
      ? sandboxHtml.replace('</head>', preloads + '\n</head>')
      : preloads + '\n' + sandboxHtml
  }

  await writeFile(join(output, hasArgs ? '__design-story.html' : '__sandbox.html'), sandboxHtml, 'utf8')

  if (state) {
    if (state.histoire && state.histoire !== session) {
      await destroyWarmHistoire(state.histoire)
    }
    state.histoire = session
  }

  if (shouldObserve && observeState && observeState.frontier.length > 0 && state && vendorRoot) {
    const vendorExtraPlugins: any[] = []
    const vendorFrontier = [...observeState.frontier]

    if (rd.prebundleSandbox) {
      const sandboxReal = realpathOrSelf(join(rd.rdMods.APP_PATH, 'bundled', 'sandbox.js'))
      const sandboxOrig = join(rd.rdMods.APP_PATH, 'bundled', 'sandbox.js')
      if (existsSync(sandboxReal)) {
        const nmKeys = new Set<string>()
        const kReal = computeNodeModulesKey(sandboxReal, root, base)
        const kOrig = computeNodeModulesKey(sandboxOrig, root, base)
        if (kReal) nmKeys.add(kReal)
        if (kOrig) nmKeys.add(kOrig)
        if (nmKeys.size) {
          vendorFrontier.push({
            id: sandboxReal,
            isEsm: true,
            bareSpecs: ['@histoire/app/sandbox'],
            nmKeys: [...nmKeys].sort(),
          })
          vendorExtraPlugins.push(
            createHistoireSandboxOptimizePlugin(rd.optPlan, base, [], true),
            {
              name: 'design-hst-vendor-shared-alias',
              resolveId: {
                filter: { id: /^@histoire\/(?:shared$|vendors\/vue$)/ },
                handler(source: string) {
                  if (source === '@histoire/shared') return rd.rdMods.histoireSharedPath
                  if (source === '@histoire/vendors/vue' && !rd.optPlan.dedupeVue && rd.rdMods.vendorsVuePath) {
                    return rd.rdMods.vendorsVuePath
                  }
                  return null
                },
              },
            },
            createLeanSandboxVirtualPlugin(
              ctx,
              found.hnode,
              rd.rdMods.leanVirtual,
              rd.rdMods.previewRuntimeTrim,
              true,
            ),
          )
        }
      }
    } else if (rd.optPlan.dedupeVue) {
      vendorExtraPlugins.push(createVendorVueDedupePlugin(base, true))
    }

    const pending = prebundleHistoireVendorWithRolldown(rd.rolldownMod, base, {
      define,
      extraPlugins: vendorExtraPlugins,
      vendorRoot,
      key: vendorKey,
      frontier: vendorFrontier,
      onReady: entry => { state.hstVendor = entry },
      onDisable: key => { state.hstVendorDisabledKey = key },
    }).catch(() => {}).finally(() => {
      if (state.hstVendorPending === pending) state.hstVendorPending = undefined
    })
    state.hstVendorPending = pending
  }

  return serializedStories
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
        // Fast path: pre-warm Direct Rolldown Histoire session without importing Vite.
        const rdWarm = await tryPreloadRolldownHistoire(root, base, pkg, found, state, cacheDir)
        if (rdWarm !== undefined) return rdWarm

        let session = state.histoire && state.histoire.base === base
          ? (state.histoire as FastWarmHistoire)
          : undefined
        if (session?.rolldownOnly) {
          await destroyWarmHistoire(session)
          state.histoire = undefined
          session = undefined
        }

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
        const optPlan = computeSandboxOptimizationPlan(
          session,
          found,
          root,
          base,
          inspection.controlsPruned,
          inspection.jsonEditorPruned,
        )
        const prebundleSandbox = Boolean(session.leanMods?.leanVirtual && canPrebundleSandboxRuntime(session.ctx, optPlan))
        const viteVersion = viteVersionFromEntry(found.viteEntry, session.mods?.viteMod ?? state.viteMod)
        const vendorKey = computeHistoireVendorKey(
          root,
          base,
          pkg.config!,
          found.pkgPath,
          viteVersion,
          optPlan,
          prebundleSandbox,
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
    rolldownDisabledKeyByState.delete(state)
    if (state.histoire) {
      const warm = state.histoire as FastWarmHistoire
      warm.buildCfg = undefined
      warm.loadedViteConfigFile = undefined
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
        // Fast path: Direct Rolldown Histoire sandbox build (no `vite` import,
        // no `viteMod.build`). Bails out cleanly via `undefined` on any dynamic
        // story, controls, docs, custom Vite/Histoire config, or unsupported CSS/asset.
        const directSerialized = await tryRunRolldownHistoireBuild(
          root,
          base,
          pkg,
          output,
          options,
          found,
          state,
          changes,
          cacheDir,
          configOrDepsChanged,
        )
        if (directSerialized !== undefined) {
          serializedStories = directSerialized
          return
        }

        let session = state?.histoire && state.histoire.base === base
          ? (state.histoire as FastWarmHistoire)
          : undefined
        if (session?.rolldownOnly) {
          await destroyWarmHistoire(session)
          if (state?.histoire === session) state.histoire = undefined
          session = undefined
        }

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
          if (session.loadedViteConfigFile === undefined) {
            session.loadedViteConfigFile = await loadViteConfigFast(resolvePath(base), Promise.resolve(mods.viteMod))
          }
          session.buildCfg = await createCachedBuildConfig(
            ctx,
            server,
            session.hnode,
            mods.viteMod,
            session.leanMods,
            needsMarkdownPlugins,
            output,
            session.loadedViteConfigFile,
          )
        }
        const sandboxEntry = join(mods.APP_PATH, 'bundle-sandbox.js')
        const optPlan = computeSandboxOptimizationPlan(
          session,
          found,
          root,
          base,
          controlsPruned,
          jsonEditorPruned,
        )

        const prebundleSandbox = Boolean(session.leanMods?.leanVirtual && canPrebundleSandboxRuntime(ctx, optPlan))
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
              optPlan,
              prebundleSandbox,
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
        const hstStaticCss = optPlan.directCss
          ? []
          : [join(mods.APP_PATH, 'style.css'), join(mods.APP_PATH, 'bundled', 'app.css')].filter(f => existsSync(f))

        const cfg = prepareBuildConfig(
          session.buildCfg,
          ctx,
          output,
          sandboxEntry,
          root,
          base,
          hstStaticCss,
          vendorEntry,
          observeState,
          optPlan,
        )

        const hasArgs = Boolean(options.args && Object.keys(options.args).length)
        serializedStories = mods.getSerializedStoryData(ctx)

        // Overlap static/vendor/direct-asset I/O with Vite bundling; `emptyOutDir: false` keeps
        // Vite's `assets/*` output disjoint from `__vendor/*`, `histoire.json`, and controls HTML.
        await mkdir(output, { recursive: true })
        const ioTask = Promise.all([
          vendorEntry ? copyVendorFiles(vendorEntry, output) : Promise.resolve(),
          linkDirectAssets(output, optPlan.directCss),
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
        const htmlBase = typeof ctx.resolvedViteConfig?.base === 'string' ? ctx.resolvedViteConfig.base : '/'
        if (!styleOutput) {
          // `generateEntryHtml` emits `<link rel="stylesheet" href="/">` when cssEntryFile is empty.
          sandboxHtml = sandboxHtml.replace(`<link rel="stylesheet" href="${htmlBase}">`, '')
        }

        const extraCssTags: string[] = []
        if (optPlan.directCss) {
          for (const rel of optPlan.directCss.cssLinks) {
            extraCssTags.push(`  <link rel="stylesheet" href="${optPlan.directCss.urlBase}${rel}">`)
          }
        } else if (vendorEntry?.cssFile) {
          extraCssTags.push(`  <link rel="stylesheet" href="/__vendor/${vendorEntry.cssFile}">`)
        }
        if (extraCssTags.length) {
          const cssBlock = extraCssTags.join('\n')
          if (sandboxHtml.includes('<link rel="stylesheet"')) {
            sandboxHtml = sandboxHtml.replace('<link rel="stylesheet"', cssBlock.trimStart() + '\n  <link rel="stylesheet"')
          } else if (sandboxHtml.includes('</head>')) {
            sandboxHtml = sandboxHtml.replace('</head>', cssBlock + '\n</head>')
          } else {
            sandboxHtml = cssBlock + '\n' + sandboxHtml
          }
        }

        // Collect `<link rel="modulepreload">` hints so Chromium fetches vendor
        // chunks and small local story chunks in one parallel round-trip instead
        // of discovering dynamic story imports sequentially after Vue mounts.
        const preloadHrefs = new Set<string>()
        const localStoryChunks = result.output.filter((o: any) =>
          o &&
          o.type === 'chunk' &&
          typeof o.fileName === 'string' &&
          o.fileName !== sandboxOutput.fileName &&
          !/(?:^|\/)(?:events|HstJsonEditor)(?:-|.)/.test(o.fileName),
        )
        const shouldPreloadLocal = localStoryChunks.length > 0 && localStoryChunks.length <= 12
        if (vendorEntry) {
          for (const vf of collectVendorPreloadsForEntry(result.output, sandboxOutput, '/__vendor/', vendorEntry)) {
            preloadHrefs.add(`/__vendor/${vf}`)
          }
          if (shouldPreloadLocal) {
            for (const chunk of localStoryChunks) {
              for (const vf of collectVendorPreloadsForEntry(result.output, chunk, '/__vendor/', vendorEntry)) {
                preloadHrefs.add(`/__vendor/${vf}`)
              }
            }
          }
        }
        if (shouldPreloadLocal) {
          for (const chunk of localStoryChunks) {
            preloadHrefs.add(`${htmlBase}${chunk.fileName}`)
          }
        }
        if (preloadHrefs.size) {
          const preloads = [...preloadHrefs]
            .sort()
            .map(href => `  <link rel="modulepreload" href="${href}">`)
            .join('\n')
          sandboxHtml = sandboxHtml.includes('</head>')
            ? sandboxHtml.replace('</head>', preloads + '\n</head>')
            : preloads + '\n' + sandboxHtml
        }

        // When controls args are present, histoire-controls.html is already at __sandbox.html
        // and hosts the native sandbox at __design-story.html.
        await writeFile(join(output, hasArgs ? '__design-story.html' : '__sandbox.html'), sandboxHtml, 'utf8')

        if (shouldObserve && observeState && observeState.frontier.length > 0 && state && vendorRoot && vendorKey) {
          const isRolldown = session.buildCfg.bundlerKey === 'rolldownOptions'
          const vendorExtraPlugins: any[] = []
          const vendorFrontier = [...observeState.frontier]

          // Also pre-bundle `@histoire/app/dist/bundled/sandbox.js` (`sandbox-shared` ~42 KB
          // + support plugin client ~33 KB) into `__vendor/` when no user setupFile/setupCode
          // is configured, shrinking warm build JS from ~112 KB down to ~43 KB!
          if (prebundleSandbox && session.leanMods?.leanVirtual) {
            const sandboxReal = realpathOrSelf(join(mods.APP_PATH, 'bundled', 'sandbox.js'))
            const sandboxOrig = join(mods.APP_PATH, 'bundled', 'sandbox.js')
            if (existsSync(sandboxReal)) {
              const nmKeys = new Set<string>()
              const kReal = computeNodeModulesKey(sandboxReal, root, base)
              const kOrig = computeNodeModulesKey(sandboxOrig, root, base)
              if (kReal) nmKeys.add(kReal)
              if (kOrig) nmKeys.add(kOrig)
              if (nmKeys.size) {
                vendorFrontier.push({
                  id: sandboxReal,
                  isEsm: true,
                  bareSpecs: ['@histoire/app/sandbox'],
                  nmKeys: [...nmKeys].sort(),
                })
                vendorExtraPlugins.push(
                  createHistoireSandboxOptimizePlugin(optPlan, base, [], isRolldown),
                  {
                    name: 'design-hst-vendor-shared-alias',
                    enforce: 'pre' as const,
                    resolveId: isRolldown
                      ? { filter: { id: /^@histoire\/shared$/ }, handler: () => session.leanMods!.histoireSharedPath }
                      : (source: string) => (source === '@histoire/shared' ? session.leanMods!.histoireSharedPath : null),
                  },
                  createLeanSandboxVirtualPlugin(
                    ctx,
                    session.hnode,
                    session.leanMods.leanVirtual,
                    session.leanMods.previewRuntimeTrim,
                    isRolldown,
                  ),
                )
              }
            }
          } else if (optPlan.dedupeVue) {
            vendorExtraPlugins.push(createVendorVueDedupePlugin(base, isRolldown))
          }

          const vendorPrunePlugin = !controlsPruned && jsonEditorPruned
            ? createHistoireControlsPrunePlugin(false, true, isRolldown)
            : undefined
          if (vendorPrunePlugin) vendorExtraPlugins.push(vendorPrunePlugin)
          const pending = prebundleGraphVendor(mods.viteMod, base, {
            mode: observeState.capturedMode || 'production',
            define: observeState.capturedDefine,
            resolve: session.buildCfg.cfg.resolve,
            ...(vendorExtraPlugins.length ? { extraPlugins: vendorExtraPlugins } : {}),
            ...(hstStaticCss.length ? { staticCssFiles: hstStaticCss } : {}),
            vendorRoot,
            key: vendorKey,
            frontier: vendorFrontier,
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
