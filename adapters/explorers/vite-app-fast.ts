// Lean, self-contained Vite application builder and shared warm-worker primitives.
// Kept free of Storybook/Histoire dependencies so worker boot and AppBuildWorker
// thread startup pay minimal V8 strip-types and parse overhead.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { copyFile, link, mkdir, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, extname, join, relative, resolve as resolvePath } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { recordBuildTiming, runBuildCommandAsync } from './commands.ts'

export type FileChanges = {
  all?: boolean
  changed: string[]
  deleted: string[]
}

export type DiscoveryCache = {
  root: string
  packages: any[]
  knownFiles: Set<string>
}

export type CachedViteConfig = {
  base: string
  viteEntry: string
  config: Record<string, any>
}

export type VendorCacheEntry = {
  key: string
  dir: string
  specToFile: Record<string, string>
  nmPathToFile?: Record<string, string>
  files: string[]
  preloadFiles?: string[]
  staticDeps?: Record<string, string[]>
  cssFile?: string
  assetFiles?: string[]
}

export type RolldownAppPlan = {
  base: string
  framework: 'none' | 'react' | 'vue'
  configKey: string
}

export type ParsedSimpleHtml = {
  raw: string
  entryFile: string
  scriptTagMatch: string
}

export type WarmState = {
  prepared?: boolean
  discovery?: DiscoveryCache
  appWorker?: any
  sbCore?: any
  sbPkg?: any
  sbWarm?: any
  sbVendor?: VendorCacheEntry
  sbVendorDisabledKey?: string
  sbVendorPending?: Promise<void>
  viteMod?: any
  viteEntry?: string
  viteConfig?: CachedViteConfig
  rolldownMod?: any
  rolldownEntry?: string
  pluginVueMod?: any
  pluginVueEntry?: string
  rolldownPlan?: RolldownAppPlan
  rolldownHtml?: { base: string; html: ParsedSimpleHtml }
  rolldownPreppedBase?: string
  rolldownDisabledKey?: string
  vendor?: VendorCacheEntry
  vendorKey?: string
  vendorDisabledKey?: string
  vendorPending?: Promise<void>
  histoire?: any
  hstModules?: any
  hstVendor?: VendorCacheEntry
  hstVendorDisabledKey?: string
  hstVendorPending?: Promise<void>
  tempHarnessDir?: string
  tempSbCore?: any
  tempSbPkg?: any
  tempConfigDir?: string
  tempComponentKey?: string
}

// Changes are relative to `dir`, which can be a package inside the workspace.
export function editedFiles(dir: string, changes?: FileChanges) {
  return changes ? [...changes.changed, ...changes.deleted].map(file => join(dir, file)) : []
}

export function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.NODE_ENV
  delete env.DESIGN_HOME
  delete env.DESIGN_BUILD_TIMINGS
  delete env.DESIGN_PREVIEW_CACHE
  env.CI = '1'
  env.STORYBOOK_DISABLE_TELEMETRY = '1'
  env.HST_DISABLE_TELEMETRY = '1'
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  return env
}

// Redirect process.stdout to process.stderr while in-process bundlers run so
// progress logs never corrupt structured JSON protocol output on stdout.
let stdoutRedirectDepth = 0
let savedStdoutWrite: typeof process.stdout.write | undefined

export function installStdoutGuard(): (data: string) => void {
  const orig = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: any, encoding?: any, cb?: any) =>
    process.stderr.write(chunk, encoding, cb)) as typeof process.stdout.write
  return (data: string) => { orig(data) }
}

export async function withStdoutToStderr<T>(fn: () => Promise<T>): Promise<T> {
  if (stdoutRedirectDepth === 0) {
    savedStdoutWrite = process.stdout.write.bind(process.stdout)
    process.stdout.write = ((chunk: any, encoding?: any, cb?: any) =>
      process.stderr.write(chunk, encoding, cb)) as typeof process.stdout.write
  }
  stdoutRedirectDepth++
  try {
    return await fn()
  } finally {
    stdoutRedirectDepth--
    if (stdoutRedirectDepth === 0 && savedStdoutWrite) {
      process.stdout.write = savedStdoutWrite
      savedStdoutWrite = undefined
    }
  }
}

export function findInModules(dirs: string[], subpath: string): string | undefined {
  for (const dir of dirs) {
    const candidate = join(dir, 'node_modules', subpath)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

export function executable(root: string, base: string, name: string) {
  const found = [base, root].map(dir => join(dir, 'node_modules', '.bin', name)).find(path => existsSync(path))
  if (!found) throw new Error('Install ' + name + ' in the selected workspace')
  return found
}

let baseRequireCache: ReturnType<typeof createRequire>['cache'] | undefined
const vueCompilerSfcByDir = new Map<string, { parseCache?: Map<string, unknown>; invalidateTypeCache?: (file: string) => void }>()

// Vue compiles `defineProps<Props>()` from the imported type, then keeps both
// the parsed component and that type for the life of the process. A one-shot
// build never notices. A reused process must drop them for every edited file.
export function forgetVueTypes(dirs: string[], files: string[]) {
  if (!files.length) return
  baseRequireCache ??= createRequire(import.meta.url).cache
  let hasCompilerSfc = vueCompilerSfcByDir.size > 0
  if (!hasCompilerSfc) {
    for (const key in baseRequireCache) {
      if (key.includes('compiler-sfc')) {
        hasCompilerSfc = true
        break
      }
    }
  }
  if (!hasCompilerSfc) return
  for (const dir of new Set(dirs)) {
    let compiler = vueCompilerSfcByDir.get(dir)
    if (!compiler) {
      try {
        const load = createRequire(join(dir, 'package.json'))
        compiler = load.cache[load.resolve('vue/compiler-sfc')]?.exports
        if (compiler) vueCompilerSfcByDir.set(dir, compiler)
      } catch {} // Not a Vue project.
    }
    compiler?.parseCache?.clear()
    for (const file of files) compiler?.invalidateTypeCache?.(file)
  }
}

// Isolated V8 worker thread for concurrent Vite app builds.
export class AppBuildWorker {
  private worker: Worker
  private nextId = 1
  private pending = new Map<number, { resolve: () => void; reject: (err: Error) => void }>()
  private closed = false

  constructor() {
    const ext = import.meta.url.endsWith('.js') ? '.js' : '.ts'
    this.worker = new Worker(new URL('./app-worker' + ext, import.meta.url))
    this.worker.unref()
    this.worker.on('message', (msg: { id: number; ok: boolean; error?: string }) => {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      if (this.pending.size === 0) this.worker.unref()
      if (msg.ok) entry.resolve()
      else entry.reject(new Error(msg.error || 'Vite app build failed'))
    })
    this.worker.on('error', err => {
      this.closed = true
      for (const entry of this.pending.values()) entry.reject(err)
      this.pending.clear()
    })
    this.worker.on('exit', code => {
      this.closed = true
      for (const entry of this.pending.values()) {
        entry.reject(new Error(`App build worker exited (${code})`))
      }
      this.pending.clear()
    })
  }

  isAlive() { return !this.closed }

  warmHostRolldown() {
    if (this.closed) return
    this.worker.postMessage({ id: 0, type: 'warm-rolldown' })
  }

  preload(viteEntry: string, workspaceRoot: string, root: string, cacheDir?: string): Promise<void> {
    if (this.closed) return Promise.resolve()
    const id = this.nextId++
    this.worker.ref()
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({ id, type: 'preload', viteEntry, workspaceRoot, root, cacheDir })
    })
  }

  build(
    viteEntry: string,
    workspaceRoot: string,
    root: string,
    outDir: string,
    base: string,
    edited: string[],
    cacheDir?: string,
    changes?: FileChanges,
    skipPrebundle?: boolean,
    destEmpty?: boolean,
  ): Promise<void> {
    if (this.closed) return Promise.reject(new Error('App build worker is closed'))
    const id = this.nextId++
    this.worker.ref()
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({
        id,
        type: 'build',
        viteEntry,
        workspaceRoot,
        root,
        outDir,
        base,
        edited,
        cacheDir,
        changes,
        skipPrebundle,
        destEmpty,
      })
    })
  }

  async close() {
    if (this.closed) return
    this.closed = true
    await this.worker.terminate().catch(() => {})
  }
}

type ObservedBareDep = { id: string; real: string; isEsm: boolean }

const JS_RESERVED = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import',
  'in', 'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true',
  'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'implements',
  'interface', 'package', 'private', 'protected', 'public', 'await', 'arguments', 'eval', '__esModule',
])
const VALID_IDENT = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u
const NON_JS_ASSET_EXT = /\.(?:css|scss|sass|less|styl|stylus|pcss|postcss|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|otf|wasm|json|txt|md|html|vue|svelte)$/i
const JS_FILE_EXT = /\.(?:[cm]?js|jsx|ts|tsx)$/i
const STATIC_ASSET_EXT = /\.(?:svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|otf|mp4|webm|ogg|mp3|wav|flac|aac)$/i
const UNSUPPORTED_EXT = /\.(?:scss|sass|less|styl|stylus|pcss|postcss|wasm|svelte|mdx)$/i
const VENDOR_INVALIDATING = /(?:^|\/)(?:package\.json|package-lock\.json|bun\.lockb?|pnpm-lock\.yaml|yarn\.lock|vite\.config\.[^/]+|tsconfig[^/]*\.json|jsconfig\.json)$/
const ROLLDOWN_INVALIDATING = /(?:^|\/)(?:postcss\.config\.[^/]+|\.postcssrc(?:\.[^/]+)?|tailwind\.config\.[^/]+|\.env(?:\.[^/]+)?|public\/)/
const VITE_CONFIG_FILES = [
  'vite.config.js', 'vite.config.mjs', 'vite.config.ts',
  'vite.config.mts', 'vite.config.cjs', 'vite.config.cts',
]
const UNSAFE_PROJECT_FILES = [
  'postcss.config.js', 'postcss.config.cjs', 'postcss.config.mjs', 'postcss.config.ts', 'postcss.config.cts', 'postcss.config.mts',
  '.postcssrc', '.postcssrc.json', '.postcssrc.js', '.postcssrc.cjs', '.postcssrc.mjs', '.postcssrc.yaml', '.postcssrc.yml',
  'tailwind.config.js', 'tailwind.config.cjs', 'tailwind.config.mjs', 'tailwind.config.ts', 'tailwind.config.cts', 'tailwind.config.mts',
  '.env', '.env.local', '.env.production', '.env.production.local',
]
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
const MAX_CACHED_VENDORS = 48
const VENDOR_KEY_NAMESPACE = 'vendor-v5'
const ROLLDOWN_BAILOUT = Symbol('rolldown-bailout')
const viteVersionCache = new Map<string, string>()
const loadedConfigContent = new Map<string, { src: string; seq: number }>()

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
  if (typeof msg === 'string' && msg.includes('__DESIGN_ROLLDOWN_BAILOUT__')) return true
  return false
}

function bailoutRolldown(reason: string): never {
  throw new RolldownBailoutError('__DESIGN_ROLLDOWN_BAILOUT__:' + reason)
}

function getViteVersion(viteEntry: string): string {
  const cached = viteVersionCache.get(viteEntry)
  if (cached !== undefined) return cached
  try {
    // viteEntry is <dir>/node_modules/vite/dist/node/index.js
    const pkgPath = join(dirname(dirname(dirname(viteEntry))), 'package.json')
    const version = String(JSON.parse(readFileSync(pkgPath, 'utf8'))?.version ?? '')
    viteVersionCache.set(viteEntry, version)
    return version
  } catch {
    return ''
  }
}

function findViteConfigFile(base: string): string | undefined {
  for (const name of VITE_CONFIG_FILES) {
    const p = join(base, name)
    if (existsSync(p)) return p
  }
  return undefined
}

function stripJsComments(src: string): string {
  return src.replace(
    /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    m => (m.startsWith('//') || m.startsWith('/*') ? ' ' : m),
  )
}

// Fast native ESM config loader: avoids Vite's slow rolldown config bundling
// (40-60ms cold + defeats NODE_COMPILE_CACHE) for self-contained ESM configs.
async function loadViteConfigFast(
  viteMod: any,
  base: string,
): Promise<Record<string, any>> {
  const cfgFile = findViteConfigFile(base)
  if (!cfgFile) return {}
  const isMjs = cfgFile.endsWith('.mjs') || cfgFile.endsWith('.mts')
  const isJsOrTs = cfgFile.endsWith('.js') || cfgFile.endsWith('.ts')
  if (isMjs || isJsOrTs) {
    try {
      let isEsm = isMjs
      if (!isEsm) {
        const pkgPath = join(base, 'package.json')
        if (existsSync(pkgPath)) {
          isEsm = JSON.parse(readFileSync(pkgPath, 'utf8'))?.type === 'module'
        }
      }
      if (isEsm) {
        const info = statSync(cfgFile)
        if (info.size < 16384) {
          const src = readFileSync(cfgFile, 'utf8')
          if (
            !/(?:from|import)\s*['"]\.\.?\//.test(src) &&
            !/\b(?:require|__dirname|__filename|module\.exports|exports\.)\b/.test(src)
          ) {
            const prev = loadedConfigContent.get(cfgFile)
            let seq = prev?.seq ?? 0
            if (prev && prev.src !== src) seq++
            const baseUrl = pathToFileURL(cfgFile).href
            const url = seq === 0 ? baseUrl : `${baseUrl}?v=${seq}`
            const mod = await import(url)
            loadedConfigContent.set(cfgFile, { src, seq })
            const raw = mod?.default ?? mod
            const cfg = typeof raw === 'function'
              ? await raw({ command: 'build', mode: 'production', isSsrBuild: false, isPreview: false })
              : raw
            if (cfg && typeof cfg === 'object') return cfg
          }
        }
      }
    } catch {
      // Fall through to Vite's loader (handles non-erasable TS, CJS interop, etc.)
    }
  }
  if (typeof viteMod.loadConfigFromFile === 'function') {
    const loaded = await viteMod.loadConfigFromFile({ command: 'build', mode: 'production' }, undefined, base)
    return loaded?.config ?? {}
  }
  return {}
}

// Strictly recognizes standard zero-option React/Vue/vanilla Vite configs
// eligible for direct Rolldown bundling without importing Vite.
function inspectRolldownApp(root: string, base: string): RolldownAppPlan | undefined {
  const dirs = root === base ? [base] : [base, root]
  for (const dir of dirs) {
    for (const file of UNSAFE_PROJECT_FILES) {
      if (existsSync(join(dir, file))) return undefined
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
  const pkgPath = join(base, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      if (pkg?.postcss) return undefined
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

  const cfgFile = findViteConfigFile(base)
  if (!cfgFile) return { base, framework: 'none', configKey: 'none' }
  if (cfgFile.endsWith('.cjs') || cfgFile.endsWith('.cts')) return undefined

  let src: string
  try {
    const info = statSync(cfgFile)
    if (info.size > 4096) return undefined
    src = readFileSync(cfgFile, 'utf8')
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
  if (!inner) return { base, framework: 'none', configKey: stripped }

  const pluginsMatch = /^plugins\s*:\s*\[([\s\S]*)\]$/.exec(inner)
  if (!pluginsMatch) return undefined
  const pluginList = pluginsMatch[1].trim().replace(/,\s*$/, '').trim()
  if (!pluginList) return { base, framework: 'none', configKey: stripped }

  const callMatch = /^([A-Za-z_$][\w$]*)\s*\(\s*\)$/.exec(pluginList)
  if (!callMatch) return undefined
  const callee = callMatch[1]
  if (callee === reactIdent) return { base, framework: 'react', configKey: stripped }
  if (callee === vueIdent) return { base, framework: 'vue', configKey: stripped }
  return undefined
}

function parseSimpleIndexHtml(base: string): ParsedSimpleHtml | undefined {
  const htmlPath = join(base, 'index.html')
  if (!existsSync(htmlPath)) return undefined
  let raw: string
  try {
    raw = readFileSync(htmlPath, 'utf8')
  } catch {
    return undefined
  }
  // Env placeholders or inline <style> blocks need Vite's HTML/CSS pipeline.
  if (/%[A-Z0-9_]+%/.test(raw) || /<style\b/i.test(raw)) return undefined

  // Any local <link href=...> or <img/source src=...> needs Vite's HTML asset rewriting.
  const isExternalRef = (ref: string) => /^(?:https?:|\/\/|data:|#|mailto:|tel:)/i.test(ref.trim())
  for (const m of raw.matchAll(/<link\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const ref = m[1] ?? m[2] ?? m[3] ?? ''
    if (ref && !isExternalRef(ref)) return undefined
  }
  for (const m of raw.matchAll(/<(?:img|source|video|audio)\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const ref = m[1] ?? m[2] ?? m[3] ?? ''
    if (ref && !isExternalRef(ref)) return undefined
  }

  let entryMatch: { tag: string; src: string } | undefined
  for (const m of raw.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = m[1] ?? ''
    const content = m[2] ?? ''
    const isModule = /\btype\s*=\s*(?:"module"|'module'|module(?:\s|$))/i.test(attrs)
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs)
    const srcVal = srcMatch ? (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '') : undefined
    if (isModule) {
      if (!srcVal || content.trim().length > 0 || isExternalRef(srcVal) || srcVal.includes('?') || entryMatch) {
        return undefined
      }
      entryMatch = { tag: m[0], src: srcVal }
    } else if (srcVal && !isExternalRef(srcVal)) {
      return undefined
    }
  }
  if (!entryMatch) return undefined

  const relEntry = entryMatch.src.replace(/^\/+/, '')
  const entryFile = resolvePath(base, relEntry)
  if (!entryFile.startsWith(base) || !JS_FILE_EXT.test(entryFile) || !existsSync(entryFile)) {
    return undefined
  }
  return { raw, entryFile, scriptTagMatch: entryMatch.tag }
}

function hasUnsupportedCssFeatures(css: string): boolean {
  return /(?:^|[\s;{}])@import\b/i.test(css) || /\burl\(\s*['"]?(?!data:|https?:|#|\/\/)/i.test(css)
}

function rewriteSimpleHtml(
  raw: string,
  scriptTagMatch: string,
  normPrefix: string,
  entryFileName: string,
  cssFileName: string | undefined,
  vendorEntry: VendorCacheEntry | undefined,
  vendorPrefix: string,
): string {
  const replacementScript = `<script type="module" crossorigin src="${normPrefix}${entryFileName}"></script>`
  let html = raw.replace(scriptTagMatch, replacementScript)

  if (vendorEntry) {
    const preloadFiles = vendorEntry.preloadFiles ?? vendorEntry.files
    if (preloadFiles.length) {
      const preloadTags = preloadFiles
        .map(file => `<link rel="modulepreload" href="${vendorPrefix}${file}">`)
        .join('\n')
      if (/<head\b[^>]*>/i.test(html)) {
        html = html.replace(/<head\b[^>]*>/i, m => `${m}\n${preloadTags}`)
      } else if (/^<!doctype\b[^>]*>/i.test(html)) {
        html = html.replace(/^<!doctype\b[^>]*>/i, m => `${m}\n${preloadTags}`)
      } else {
        html = preloadTags + '\n' + html
      }
    }
  }

  if (cssFileName) {
    const cssTag = `<link rel="stylesheet" crossorigin href="${normPrefix}${cssFileName}">`
    if (/<\/head>/i.test(html)) {
      html = html.replace(/<\/head>/i, `${cssTag}\n</head>`)
    } else {
      html = html.replace(replacementScript, `${cssTag}\n${replacementScript}`)
    }
  }
  return html
}

const vueCompilerByBase = new Map<string, any>()

function createWrappedVuePlugin(pluginVueMod: any, base: string, prefix: string) {
  const factory = pluginVueMod?.default ?? pluginVueMod
  const cachedCompiler = vueCompilerByBase.get(base)
  const vuePlugin = cachedCompiler ? factory({ compiler: cachedCompiler }) : factory()
  const fakeConfig = {
    root: base,
    isProduction: true,
    command: 'build',
    base: prefix,
    css: { devSourcemap: false },
    build: { sourcemap: false, ssr: false },
    server: { fs: { strict: false } },
    define: {
      __VUE_OPTIONS_API__: true,
      __VUE_PROD_DEVTOOLS__: false,
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: false,
    },
    logger: { warn() {}, error() {}, info() {} },
  }
  vuePlugin.configResolved?.(fakeConfig)
  if (!cachedCompiler && vuePlugin.api?.options?.compiler) {
    vueCompilerByBase.set(base, vuePlugin.api.options.compiler)
  }
  const fakeEnv = { config: fakeConfig, name: 'client' }
  for (const hook of ['resolveId', 'load', 'transform'] as const) {
    const h = vuePlugin[hook]
    if (!h) continue
    const wrap = (fn: any) => function (this: any, ...args: any[]) {
      if (!this.environment) this.environment = fakeEnv
      return fn.apply(this, args)
    }
    if (typeof h === 'function') vuePlugin[hook] = wrap(h)
    else if (typeof h?.handler === 'function') h.handler = wrap(h.handler)
  }
  return vuePlugin
}

function normalizeRolldownDefines(
  capturedDefine: Record<string, any> | undefined,
  extraDefine: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {
    'process.env.NODE_ENV': '"production"',
    ...extraDefine,
  }
  if (capturedDefine) {
    for (const [k, v] of Object.entries(capturedDefine)) {
      if (typeof v === 'string') out[k] = v
      else if (typeof v === 'boolean' || typeof v === 'number') out[k] = String(v)
    }
  }
  return out
}

export function sharedWorkspaceVendorDir(root: string, cacheDir?: string): string {
  if (cacheDir) return join(cacheDir, 'vendor')
  if (basename(root) === 'src' && /^slot-\d+$/.test(basename(dirname(root)))) {
    const wsDir = dirname(dirname(root))
    const wsParent = dirname(wsDir)
    if (basename(wsParent) === 'workspaces') {
      return join(dirname(wsParent), 'vendor')
    }
    return join(wsDir, '.vendor-cache')
  }
  return join(dirname(root), '.vendor-cache')
}

export function computeVendorKey(
  namespace: string,
  root: string,
  base: string,
  viteVersion: string,
  extraFiles: Array<{ path: string; label: string }> = [],
  extraTag = '',
): string {
  const hash = createHash('sha256')
  hash.update(namespace + '\0')
  hash.update(process.versions.node + '\0' + viteVersion + '\0' + relative(root, base) + '\0' + extraTag + '\0')
  const addFile = (p: string, label: string) => {
    try {
      if (existsSync(p)) {
        hash.update(label + '\0')
        hash.update(readFileSync(p))
        hash.update('\0')
      }
    } catch {}
  }
  for (const dir of new Set([root, base])) {
    const tag = dir === root ? 'R:' : 'B:'
    addFile(join(dir, 'package.json'), tag + 'package.json')
    addFile(join(dir, 'tsconfig.json'), tag + 'tsconfig.json')
    for (const name of [
      'package-lock.json', 'bun.lock', 'bun.lockb', 'pnpm-lock.yaml', 'yarn.lock',
      'vite.config.js', 'vite.config.ts', 'vite.config.mjs', 'vite.config.mts', 'vite.config.cjs', 'vite.config.cts',
    ]) {
      addFile(join(dir, name), tag + name)
    }
    addFile(join(dir, 'node_modules', '.package-lock.json'), tag + '.package-lock.json')
  }
  for (const item of extraFiles) {
    addFile(item.path, item.label)
  }
  return hash.digest('hex').slice(0, 24)
}

export function loadVendorFromDisk(vendorRoot: string, key: string): VendorCacheEntry | undefined {
  const dir = join(vendorRoot, key)
  const ready = join(dir, '.ready')
  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(ready) || !existsSync(manifestPath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!parsed || typeof parsed.specToFile !== 'object' || !Array.isArray(parsed.files) || !parsed.files.length) {
      return undefined
    }
    const fileSet = new Set<string>()
    for (const f of parsed.files) {
      if (typeof f !== 'string' || !existsSync(join(dir, f))) return undefined
      fileSet.add(f)
    }
    let preloadFiles: string[] | undefined
    if (Array.isArray(parsed.preloadFiles)) {
      const valid = parsed.preloadFiles.filter((f: unknown): f is string => typeof f === 'string' && fileSet.has(f))
      if (valid.length === parsed.preloadFiles.length) preloadFiles = valid
    }
    let staticDeps: Record<string, string[]> | undefined
    if (parsed.staticDeps && typeof parsed.staticDeps === 'object' && !Array.isArray(parsed.staticDeps)) {
      const cleaned: Record<string, string[]> = {}
      let ok = true
      for (const [k, v] of Object.entries(parsed.staticDeps)) {
        if (!fileSet.has(k) || !Array.isArray(v) || !v.every(d => typeof d === 'string' && fileSet.has(d))) {
          ok = false
          break
        }
        cleaned[k] = v as string[]
      }
      if (ok) staticDeps = cleaned
    }
    let cssFile: string | undefined
    if (typeof parsed.cssFile === 'string') {
      if (!existsSync(join(dir, parsed.cssFile))) return undefined
      cssFile = parsed.cssFile
    }
    let assetFiles: string[] | undefined
    if (Array.isArray(parsed.assetFiles)) {
      for (const f of parsed.assetFiles) {
        if (typeof f !== 'string' || !existsSync(join(dir, f))) return undefined
      }
      assetFiles = parsed.assetFiles
    }
    const now = new Date()
    void utimes(dir, now, now).catch(() => {})
    return {
      key,
      dir,
      specToFile: parsed.specToFile,
      ...(parsed.nmPathToFile && typeof parsed.nmPathToFile === 'object' ? { nmPathToFile: parsed.nmPathToFile } : {}),
      files: parsed.files,
      ...(preloadFiles ? { preloadFiles } : {}),
      ...(staticDeps ? { staticDeps } : {}),
      ...(cssFile ? { cssFile } : {}),
      ...(assetFiles?.length ? { assetFiles } : {}),
    }
  } catch {
    return undefined
  }
}

export async function copyVendorFiles(vendorEntry: VendorCacheEntry, destination: string): Promise<void> {
  const dstVendor = join(destination, '__vendor')
  await mkdir(dstVendor, { recursive: true })
  const allFiles = [
    ...vendorEntry.files,
    ...(vendorEntry.cssFile ? [vendorEntry.cssFile] : []),
    ...(vendorEntry.assetFiles ?? []),
  ]
  await Promise.all(allFiles.map(async file => {
    const src = join(vendorEntry.dir, file)
    const dst = join(dstVendor, file)
    try { await link(src, dst) }
    catch (err: any) {
      if (err?.code === 'EEXIST') return
      await copyFile(src, dst)
    }
  }))
}

function extractVendorStaticGraph(
  outputs: any[],
  files: string[],
): { preloadFiles: string[]; staticDeps: Record<string, string[]> } {
  const fileSet = new Set(files)
  const chunkByFile = new Map<string, { isEntry: boolean; imports: string[] }>()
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
      chunkByFile.set(fileName, { isEntry: Boolean(o.isEntry), imports })
    }
  }

  const staticDeps: Record<string, string[]> = {}
  const stack: string[] = []
  for (const [fileName, info] of chunkByFile) {
    if (info.imports.length) staticDeps[fileName] = info.imports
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

function createAppVendorExternalPlugin(
  vendorEntry: VendorCacheEntry,
  vendorPrefix: string,
  useHookFilter: boolean,
) {
  const resolveHandler = (source: string, importer?: string) => {
    if (!importer || importer.startsWith('\0')) return null
    if (source.includes('?') || NON_JS_ASSET_EXT.test(source)) return null
    const bySpec = vendorEntry.specToFile[source]
    return bySpec ? { id: vendorPrefix + bySpec, external: true } : null
  }
  return {
    name: 'design-vendor-external',
    enforce: 'pre' as const,
    resolveId: useHookFilter
      ? { filter: { id: /^[^./\0]/ }, handler: resolveHandler }
      : resolveHandler,
    transformIndexHtml() {
      const preloadFiles = vendorEntry.preloadFiles ?? vendorEntry.files
      return preloadFiles.map(file => ({
        tag: 'link',
        attrs: { rel: 'modulepreload', href: vendorPrefix + file },
        injectTo: 'head-prepend' as const,
      }))
    },
  }
}

async function evictVendorCache(vendorRoot: string, keep: string) {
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

function extractCjsExportsStatic(entryPath: string): string[] | undefined {
  try {
    let filePath = entryPath
    let code = readFileSync(filePath, 'utf8')
    if (code.length < 4096) {
      const prodMatch = /if\s*\(\s*process\.env\.NODE_ENV\s*===\s*['"]production['"]\s*\)\s*\{[^}]*module\.exports\s*=\s*require\(\s*['"](\.[^'"]+)['"]\s*\)/s.exec(code)
      if (prodMatch) {
        const nextPath = resolvePath(dirname(filePath), prodMatch[1])
        if (!existsSync(nextPath)) return undefined
        filePath = nextPath
        code = readFileSync(filePath, 'utf8')
      }
    }
    if (/\bmodule\.exports\b|\bObject\.(?:defineProperty|defineProperties|assign)\s*\(\s*exports\b|\bexports\s*\[|\bdelete\s+exports\./.test(code)) {
      return undefined
    }
    const keys = new Set<string>()
    for (const m of code.matchAll(/(?:^|[;,\n\r{}()!])exports\.([A-Za-z_$][\w$]*)\s*=/g)) {
      const k = m[1]
      if (VALID_IDENT.test(k) && !JS_RESERVED.has(k)) keys.add(k)
    }
    return keys.size > 0 ? [...keys] : undefined
  } catch {
    return undefined
  }
}

function buildVendorInputs(
  base: string,
  observed: Map<string, ObservedBareDep>,
): { inputMap: Record<string, string>; virtualEntries: Map<string, string>; specToFile: Record<string, string> } {
  let req: NodeJS.Require | undefined
  const inputMap: Record<string, string> = {}
  const virtualEntries = new Map<string, string>()
  const specToFile: Record<string, string> = {}
  let idx = 0
  const prevNodeEnv = process.env.NODE_ENV
  let changedNodeEnv = false
  try {
    for (const [spec, entry] of [...observed.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const chunkName = 'v' + idx++
      if (entry.isEsm) {
        inputMap[chunkName] = entry.id
        specToFile[spec] = chunkName + '.js'
      } else {
        let keys = extractCjsExportsStatic(entry.id)
        if (!keys) {
          keys = []
          try {
            if (!changedNodeEnv) {
              process.env.NODE_ENV = 'production'
              changedNodeEnv = true
            }
            req ??= createRequire(join(base, 'package.json'))
            const mod = req(entry.id)
            if (mod && (typeof mod === 'object' || typeof mod === 'function')) {
              keys = Object.keys(mod).filter(k => VALID_IDENT.test(k) && !JS_RESERVED.has(k))
            }
          } catch {
            continue
          }
        }
        const vid = '\0design-vendor:' + chunkName
        const lines = [
          'import _mod from ' + JSON.stringify(entry.id) + ';',
          'export default _mod;',
          ...keys.map(k => 'export const ' + k + ' = _mod[' + JSON.stringify(k) + '];'),
        ]
        virtualEntries.set(vid, lines.join('\n'))
        inputMap[chunkName] = vid
        specToFile[spec] = chunkName + '.js'
      }
    }
  } finally {
    if (changedNodeEnv) {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
    }
  }
  return { inputMap, virtualEntries, specToFile }
}

async function finalizeVendorBundle(
  outputs: any[],
  tmpDir: string,
  finalDir: string,
  vendorRoot: string,
  key: string,
  specToFile: Record<string, string>,
  state: WarmState,
): Promise<void> {
  const allChunks = outputs.every((r: any) => Array.isArray(r?.output) && r.output.every((o: any) => o.type === 'chunk'))
  if (!allChunks) {
    // A dependency emitted CSS/WASM/assets; skip vendor externalization to preserve asset ordering.
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    state.vendorDisabledKey = key
    return
  }
  const fileSet = new Set<string>()
  for (const r of outputs) {
    for (const o of (r?.output ?? [])) {
      if (o?.type === 'chunk' && typeof o.fileName === 'string') {
        const f = o.fileName.replace(/^\.\//, '')
        if (f.endsWith('.js')) fileSet.add(f)
      }
    }
  }
  const files = [...fileSet].sort()
  if (!files.length) {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    state.vendorDisabledKey = key
    return
  }
  const { preloadFiles, staticDeps } = extractVendorStaticGraph(outputs, files)
  await Promise.all([
    writeFile(join(tmpDir, 'manifest.json'), JSON.stringify({ specToFile, files, preloadFiles, staticDeps })),
    writeFile(join(tmpDir, '.ready'), 'ok'),
  ])
  let publishedSelf = false
  try {
    await rename(tmpDir, finalDir)
    publishedSelf = true
  } catch {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
  if (publishedSelf) {
    state.vendor = { key, dir: finalDir, specToFile, files, preloadFiles, staticDeps }
  } else {
    const loaded = loadVendorFromDisk(vendorRoot, key)
    if (loaded) state.vendor = loaded
  }
  void evictVendorCache(vendorRoot, key)
}

async function prebundleVendorWithRolldown(
  rolldownMod: any,
  base: string,
  define: Record<string, string>,
  vendorRoot: string,
  key: string,
  observed: Map<string, ObservedBareDep>,
  state: WarmState,
): Promise<void> {
  const existing = loadVendorFromDisk(vendorRoot, key)
  if (existing) {
    state.vendor = existing
    return
  }
  const { inputMap, virtualEntries, specToFile } = buildVendorInputs(base, observed)
  if (!Object.keys(inputMap).length) {
    state.vendorDisabledKey = key
    return
  }
  await mkdir(vendorRoot, { recursive: true, mode: 0o700 })
  const tmpDir = join(vendorRoot, '.tmp-' + randomBytes(6).toString('hex'))
  const finalDir = join(vendorRoot, key)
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
  const supportsCodeSplitting = typeof rolldownMod.VERSION === 'string' &&
    /^(?:[1-9]\d*\.[1-9]|[2-9]\d*\.)/.test(rolldownMod.VERSION)
  let bundle: any
  try {
    bundle = await rolldownMod.rolldown({
      input: inputMap,
      cwd: base,
      platform: 'browser',
      onwarn() {},
      preserveEntrySignatures: 'allow-extension',
      treeshake: true,
      transform: { define },
      plugins: virtualEntries.size ? [virtualPlugin] : [],
    })
    const res = await bundle.write({
      dir: tmpDir,
      format: 'es',
      minify: true,
      entryFileNames: '[name].js',
      chunkFileNames: 'chunk-[name]-[hash].js',
      assetFileNames: 'asset-[name]-[hash][extname]',
      ...(supportsCodeSplitting ? { codeSplitting: { groups: [{ name: 'shared', minShareCount: 2 }] } } : {}),
    })
    await finalizeVendorBundle([res], tmpDir, finalDir, vendorRoot, key, specToFile, state)
  } catch {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    state.vendorDisabledKey = key
  } finally {
    await bundle?.close?.().catch(() => {})
  }
}

async function prebundleVendor(
  viteMod: any,
  base: string,
  baseCfg: Record<string, any>,
  capturedDefine: Record<string, any> | undefined,
  vendorRoot: string,
  key: string,
  observed: Map<string, ObservedBareDep>,
  state: WarmState,
): Promise<void> {
  const existing = loadVendorFromDisk(vendorRoot, key)
  if (existing) {
    state.vendor = existing
    return
  }

  const { inputMap, virtualEntries, specToFile } = buildVendorInputs(base, observed)
  if (!Object.keys(inputMap).length) {
    state.vendorDisabledKey = key
    return
  }

  // Prefer direct Rolldown when available and no custom resolve aliases exist;
  // skips Vite's 40+ plugin setup while preserving `minify: true`.
  if (viteMod.rolldownVersion && !baseCfg?.resolve) {
    const rolldownEntry = findInModules([base], 'rolldown/dist/index.mjs')
    if (rolldownEntry) {
      try {
        const rolldownMod = state.rolldownEntry === rolldownEntry && state.rolldownMod
          ? state.rolldownMod
          : await import(pathToFileURL(rolldownEntry).href).then(mod => {
              state.rolldownMod = mod
              state.rolldownEntry = rolldownEntry
              return mod
            })
        const define = normalizeRolldownDefines(capturedDefine ?? baseCfg?.define)
        await prebundleVendorWithRolldown(rolldownMod, base, define, vendorRoot, key, observed, state)
        return
      } catch {
        // Fall back to viteMod.build below.
      }
    }
  }

  await mkdir(vendorRoot, { recursive: true, mode: 0o700 })
  const tmpDir = join(vendorRoot, '.tmp-' + randomBytes(6).toString('hex'))
  const finalDir = join(vendorRoot, key)
  const isRolldownPre = Boolean(viteMod.rolldownVersion)
  const bundlerKey = isRolldownPre ? 'rolldownOptions' : 'rollupOptions'
  const resolveVirtual = (id: string) => (virtualEntries.has(id) ? id : null)
  const loadVirtual = (id: string) => virtualEntries.get(id) ?? null
  const virtualPlugin = {
    name: 'design-vendor-virtual',
    resolveId: isRolldownPre ? { filter: { id: /^\0design-vendor:/ }, handler: resolveVirtual } : resolveVirtual,
    load: isRolldownPre ? { filter: { id: /^\0design-vendor:/ }, handler: loadVirtual } : loadVirtual,
  }

  const prevNodeEnv = process.env.NODE_ENV
  try {
    const res = await viteMod.build({
      configFile: false,
      root: base,
      base: './',
      mode: 'production',
      logLevel: 'silent',
      publicDir: false,
      ...(capturedDefine ? { define: capturedDefine } : baseCfg.define ? { define: baseCfg.define } : {}),
      ...(baseCfg.resolve ? { resolve: baseCfg.resolve } : {}),
      plugins: virtualEntries.size ? [virtualPlugin] : [],
      build: {
        outDir: tmpDir,
        emptyOutDir: true,
        minify: true,
        cssMinify: false,
        sourcemap: false,
        reportCompressedSize: false,
        modulePreload: false,
        cssCodeSplit: false,
        [bundlerKey]: {
          input: inputMap,
          preserveEntrySignatures: 'allow-extension',
          treeshake: true,
          output: {
            format: 'es',
            entryFileNames: '[name].js',
            chunkFileNames: 'chunk-[name]-[hash].js',
            assetFileNames: 'asset-[name]-[hash][extname]',
          },
        },
      },
    })
    const outputs = Array.isArray(res) ? res : [res]
    await finalizeVendorBundle(outputs, tmpDir, finalDir, vendorRoot, key, specToFile, state)
  } catch {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    state.vendorDisabledKey = key
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = prevNodeEnv
  }
}

let hostRolldownChecked = false
let hostRolldownInfo: { entry: string; version: string } | undefined
let hostRolldownPromise: Promise<any> | undefined
const rolldownVersionCache = new Map<string, string>()

function getRolldownVersion(rolldownEntry: string): string {
  const cached = rolldownVersionCache.get(rolldownEntry)
  if (cached !== undefined) return cached
  try {
    const pkgPath = join(dirname(dirname(rolldownEntry)), 'package.json')
    const version = String(JSON.parse(readFileSync(pkgPath, 'utf8'))?.version ?? '')
    rolldownVersionCache.set(rolldownEntry, version)
    return version
  } catch {
    return ''
  }
}

function getHostRolldownInfo(): { entry: string; version: string } | undefined {
  if (!hostRolldownChecked) {
    hostRolldownChecked = true
    try {
      const entry = fileURLToPath(new URL('../../node_modules/rolldown/dist/index.mjs', import.meta.url))
      if (existsSync(entry)) {
        const version = getRolldownVersion(entry)
        if (version) hostRolldownInfo = { entry, version }
      }
    } catch {}
  }
  return hostRolldownInfo
}

export function preloadHostRolldown(): Promise<any> {
  if (hostRolldownPromise) return hostRolldownPromise
  const info = getHostRolldownInfo()
  if (!info) return Promise.resolve(undefined)
  hostRolldownPromise = import(pathToFileURL(info.entry).href)
    .then(mod => (typeof mod?.rolldown === 'function' ? mod : undefined))
    .catch(() => undefined)
  return hostRolldownPromise
}

export function prepareRolldownAppPlan(
  root: string,
  base: string,
  state: WarmState,
  changes?: FileChanges,
): RolldownAppPlan | undefined {
  const changedFiles = changes ? [...changes.changed, ...changes.deleted].map(f => f.replaceAll('\\', '/')) : []
  const rolldownEnvChanged = !changes || changes.all ||
    changedFiles.some(f => VENDOR_INVALIDATING.test(f) || ROLLDOWN_INVALIDATING.test(f))
  if (!rolldownEnvChanged && state.rolldownPlan && state.rolldownPlan.base === base) {
    if (!state.rolldownHtml || state.rolldownHtml.base !== base || changedFiles.some(f => f === 'index.html' || f.endsWith('/index.html'))) {
      const html = parseSimpleIndexHtml(base)
      state.rolldownHtml = html ? { base, html } : undefined
    }
    state.rolldownPreppedBase = base
    return state.rolldownPlan
  }
  const plan = inspectRolldownApp(root, base)
  state.rolldownPlan = plan
  if (plan) {
    const html = parseSimpleIndexHtml(base)
    state.rolldownHtml = html ? { base, html } : undefined
  } else {
    state.rolldownHtml = undefined
  }
  state.rolldownPreppedBase = base
  return plan
}

async function ensureRolldownModules(
  root: string,
  base: string,
  framework: 'none' | 'react' | 'vue',
  state?: WarmState,
): Promise<{ rolldownMod: any; pluginVueMod?: any } | undefined> {
  const rolldownEntry = state?.rolldownEntry && existsSync(state.rolldownEntry)
    ? state.rolldownEntry
    : findInModules([base, root], 'rolldown/dist/index.mjs')
  if (!rolldownEntry) return undefined

  const pluginVueEntry = framework === 'vue'
    ? (state?.pluginVueEntry && existsSync(state.pluginVueEntry)
        ? state.pluginVueEntry
        : findInModules([base, root], '@vitejs/plugin-vue/dist/index.mjs'))
    : undefined
  if (framework === 'vue' && !pluginVueEntry) return undefined

  const loadProjectRd = () =>
    import(pathToFileURL(rolldownEntry).href).then(mod => {
      if (typeof mod?.rolldown !== 'function') return undefined
      if (state) {
        state.rolldownMod = mod
        state.rolldownEntry = rolldownEntry
      }
      return mod
    })

  let loadRd: Promise<any>
  if (state?.rolldownEntry === rolldownEntry && state.rolldownMod) {
    loadRd = Promise.resolve(state.rolldownMod)
  } else {
    const hostInfo = getHostRolldownInfo()
    if (hostInfo && getRolldownVersion(rolldownEntry) === hostInfo.version) {
      loadRd = preloadHostRolldown().then(hostMod => {
        if (hostMod) {
          if (state) {
            state.rolldownMod = hostMod
            state.rolldownEntry = rolldownEntry
          }
          return hostMod
        }
        return loadProjectRd()
      })
    } else {
      loadRd = loadProjectRd()
    }
  }

  const loadVue = pluginVueEntry
    ? (state?.pluginVueEntry === pluginVueEntry && state.pluginVueMod
        ? Promise.resolve(state.pluginVueMod)
        : import(pathToFileURL(pluginVueEntry).href).then(mod => {
            if (state) {
              state.pluginVueMod = mod
              state.pluginVueEntry = pluginVueEntry
            }
            return mod
          }))
    : Promise.resolve(undefined)

  const [rolldownMod, pluginVueMod] = await Promise.all([loadRd, loadVue])
  if (!rolldownMod || (framework === 'vue' && !pluginVueMod)) return undefined
  return { rolldownMod, pluginVueMod }
}

async function tryRunRolldownAppBuild(
  viteEntry: string,
  root: string,
  base: string,
  destination: string,
  prefix: string,
  configOrDepsChanged: boolean,
  opts: { state?: WarmState; cacheDir?: string; skipPrebundle?: boolean; htmlChanged?: boolean; destEmpty?: boolean },
): Promise<boolean> {
  const { state, cacheDir, skipPrebundle, htmlChanged, destEmpty } = opts
  const prepped = Boolean(state && state.rolldownPreppedBase === base)
  if (state) state.rolldownPreppedBase = undefined
  let plan: RolldownAppPlan | undefined
  if (prepped) {
    plan = state!.rolldownPlan
  } else if (!configOrDepsChanged && state?.rolldownPlan && state.rolldownPlan.base === base) {
    plan = state.rolldownPlan
  } else {
    plan = inspectRolldownApp(root, base)
    if (state) state.rolldownPlan = plan
  }
  if (!plan) return false

  let html: ParsedSimpleHtml | undefined
  if (prepped) {
    html = state!.rolldownHtml?.base === base ? state!.rolldownHtml.html : undefined
  } else if (!configOrDepsChanged && !htmlChanged && state?.rolldownHtml && state.rolldownHtml.base === base) {
    html = state.rolldownHtml.html
  } else {
    html = parseSimpleIndexHtml(base)
    if (state) state.rolldownHtml = html ? { base, html } : undefined
  }
  if (!html) return false

  const allowVendor = Boolean(state)
  const vendorRoot = allowVendor ? sharedWorkspaceVendorDir(root, cacheDir) : undefined
  const viteVersion = getViteVersion(viteEntry)
  const vendorKey = allowVendor
    ? (!configOrDepsChanged && (state!.vendor?.key ?? state!.vendorKey)
        ? (state!.vendor?.key ?? state!.vendorKey)
        : (state!.vendorKey = computeVendorKey(VENDOR_KEY_NAMESPACE, root, base, viteVersion)))
    : undefined

  if (state && vendorKey && state.rolldownDisabledKey === vendorKey) return false

  const mods = await ensureRolldownModules(root, base, plan.framework, state)
  if (!mods) return false

  let vendorEntry: VendorCacheEntry | undefined
  if (allowVendor && vendorRoot && vendorKey && state!.vendorDisabledKey !== vendorKey) {
    vendorEntry = state!.vendor?.key === vendorKey ? state!.vendor : loadVendorFromDisk(vendorRoot, vendorKey)
    if (vendorEntry) state!.vendor = vendorEntry
  }

  const normPrefix = prefix.endsWith('/') ? prefix : prefix + '/'
  const vendorPrefix = normPrefix + '__vendor/'
  const shouldObserve = Boolean(!vendorEntry && allowVendor && !skipPrebundle && vendorRoot && vendorKey && state!.vendorDisabledKey !== vendorKey)
  const observed = new Map<string, ObservedBareDep>()
  const cssIdToPath = new Map<string, string>()
  const assetIdToPath = new Map<string, string>()
  const cssSeen = new Set<string>()
  const cssChunks: string[] = []
  const plugins: any[] = []
  let vendorPrebundleStarted = false

  const startVendorPrebundle = () => {
    if (vendorPrebundleStarted || !shouldObserve || observed.size === 0 || !state || !vendorRoot || !vendorKey) return
    vendorPrebundleStarted = true
    const snapshot = new Map(observed)
    const vendorDefine = normalizeRolldownDefines(
      undefined,
      plan!.framework === 'vue'
        ? {
            __VUE_OPTIONS_API__: 'true',
            __VUE_PROD_DEVTOOLS__: 'false',
            __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
          }
        : {},
    )
    const pending = prebundleVendorWithRolldown(
      mods.rolldownMod, base, vendorDefine, vendorRoot, vendorKey, snapshot, state,
    ).catch(() => {}).finally(() => {
      if (state.vendorPending === pending) state.vendorPending = undefined
    })
    state.vendorPending = pending
  }

  if (vendorEntry) {
    plugins.push({
      name: 'design-vendor-external',
      resolveId: {
        filter: { id: /^[^./\0]/ },
        handler(source: string, importer?: string) {
          if (!importer || importer.startsWith('\0')) return null
          if (source.includes('?') || NON_JS_ASSET_EXT.test(source)) return null
          const bySpec = vendorEntry!.specToFile[source]
          return bySpec ? { id: vendorPrefix + bySpec, external: true } : null
        },
      },
    })
  } else if (shouldObserve) {
    plugins.push({
      name: 'design-vendor-observe',
      resolveId: {
        filter: { id: /^[^./#\0]/ },
        handler(this: any, source: string, importer?: string, options?: any) {
          if (!importer || importer.startsWith('\0') || importer.includes('/node_modules/') || importer.includes('\\node_modules\\')) return null
          if (observed.has(source)) return null
          if (/^[./#\0]|^[a-zA-Z]:[\\/]|^(?:virtual:|data:|https?:|node:)/.test(source)) return null
          if (source.includes('?') || NON_JS_ASSET_EXT.test(source)) return null
          return this.resolve(source, importer, { ...options, skipSelf: true }).then((resolved: any) => {
            if (!resolved || resolved.external || !resolved.id || resolved.id.includes('?') || resolved.id.startsWith('\0')) {
              return resolved ?? null
            }
            if (JS_FILE_EXT.test(resolved.id)) {
              try {
                const real = realpathSync(resolved.id)
                if (real.includes('/node_modules/') || real.includes('\\node_modules\\')) {
                  observed.set(source, { id: resolved.id, real, isEsm: false })
                }
              } catch {}
            }
            return resolved
          })
        },
      },
      buildEnd(this: any, err?: unknown) {
        if (err) return
        for (const [, entry] of observed) {
          const info = this.getModuleInfo(entry.id)
          if (info && Array.isArray(info.exports) && info.exports.length > 0) {
            entry.isEsm = true
          }
        }
        // Start vendor prebundling immediately after module graph resolution so it
        // overlaps cold chunk linking/rendering/writing and finishes before warm #1 arrives.
        startVendorPrebundle()
      },
    })
  }

  plugins.push({
    name: 'design-rolldown-assets',
    resolveId: {
      filter: {
        id: /\?|\.(?:css|scss|sass|less|styl|stylus|pcss|postcss|wasm|svelte|mdx|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|otf|mp4|webm|ogg|mp3|wav|flac|aac)$/i,
      },
      handler(this: any, source: string, importer?: string) {
        if (source.startsWith('\0')) return null
        if (source.includes('?')) {
          if (plan!.framework === 'vue' && /[?&]vue\b/.test(source)) {
            if (
              /[?&](?:module|src=|type=custom)\b/.test(source) ||
              /[?&]lang\.(?!css\b|js\b|ts\b|jsx\b|tsx\b|html\b)/.test(source)
            ) {
              bailoutRolldown('vue-query:' + source)
            }
            return null
          }
          bailoutRolldown('query:' + source)
        }
        if (UNSUPPORTED_EXT.test(source) || /\.module\.css$/i.test(source)) {
          bailoutRolldown('ext:' + source)
        }
        const isCss = /\.css$/i.test(source)
        const isAsset = !isCss && STATIC_ASSET_EXT.test(source)
        if (!isCss && !isAsset) return null

        const finish = (resolvedPath: string | undefined) => {
          if (!resolvedPath || !existsSync(resolvedPath)) return null
          if (isCss) {
            const vid = '\0design-css:' + resolvedPath.replace(/\.css$/i, '.js')
            cssIdToPath.set(vid, resolvedPath)
            return { id: vid, moduleSideEffects: true }
          }
          const vid = '\0design-asset:' + resolvedPath + '.js'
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
      filter: { id: /^\0design-(?:css|asset):/ },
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
            code: `export default ${JSON.stringify(normPrefix + fileName)};\n`,
            moduleType: 'js',
          }
        }
        return null
      },
    },
    transform: {
      filter: { id: { exclude: [/^\0/, /[\\/]node_modules[\\/]/] }, code: 'import.meta.' },
      handler(code: string, id: string) {
        if (
          /\bimport\.meta\.(?:glob|hot|url)\b/.test(code) ||
          /\bimport\.meta\.env(?!\.(?:MODE|BASE_URL|PROD|DEV|SSR)\b)/.test(code)
        ) {
          bailoutRolldown('import-meta:' + id)
        }
        return null
      },
    },
    generateBundle(this: any, _options: any, bundleObj: Record<string, any>) {
      let entryFileName: string | undefined
      for (const item of Object.values(bundleObj)) {
        if (item && item.type === 'chunk' && item.isEntry) {
          entryFileName = item.fileName
          break
        }
      }
      if (!entryFileName) bailoutRolldown('missing-entry-chunk')
      let cssFileName: string | undefined
      if (cssChunks.length > 0) {
        const combinedCss = cssChunks.join('\n')
        const cssHash = createHash('sha256').update(combinedCss).digest('base64url').slice(0, 8)
        cssFileName = `assets/style-${cssHash}.css`
        this.emitFile({ type: 'asset', fileName: cssFileName, source: combinedCss })
      }
      const finalHtml = rewriteSimpleHtml(
        html.raw,
        html.scriptTagMatch,
        normPrefix,
        entryFileName,
        cssFileName,
        vendorEntry,
        vendorPrefix,
      )
      this.emitFile({ type: 'asset', fileName: 'index.html', source: finalHtml })
    },
  })

  if (plan.framework === 'vue') {
    plugins.push(createWrappedVuePlugin(mods.pluginVueMod, base, normPrefix))
    plugins.push({
      name: 'design-vue-style-collect',
      transform: {
        filter: { id: /[?&]type=style\b.*lang\.css|lang\.css.*[?&]type=style\b/ },
        handler(code: string, id: string) {
          if (hasUnsupportedCssFeatures(code)) bailoutRolldown('vue-css-feature:' + id)
          cssChunks.push(code)
          return { code: '', moduleType: 'js' }
        },
      },
    })
  }

  const extraDefine: Record<string, string> = {
    'import.meta.env.MODE': '"production"',
    'import.meta.env.BASE_URL': JSON.stringify(normPrefix),
    'import.meta.env.PROD': 'true',
    'import.meta.env.DEV': 'false',
    'import.meta.env.SSR': 'false',
    ...(plan.framework === 'vue' ? {
      __VUE_OPTIONS_API__: 'true',
      __VUE_PROD_DEVTOOLS__: 'false',
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
    } : {}),
  }
  const define = normalizeRolldownDefines(undefined, extraDefine)

  if (!destEmpty) {
    const existingEntries = existsSync(destination) ? readdirSync(destination) : []
    if (existingEntries.length > 0) {
      await Promise.all(existingEntries.map(name => rm(join(destination, name), { recursive: true, force: true })))
    }
  }

  const vendorTask = vendorEntry ? copyVendorFiles(vendorEntry, destination) : undefined
  let bundle: any
  try {
    bundle = await mods.rolldownMod.rolldown({
      input: html.entryFile,
      cwd: base,
      platform: 'browser',
      onwarn() {},
      treeshake: true,
      transform: {
        define,
        ...(plan.framework === 'react'
          ? { jsx: { runtime: 'automatic' } }
          : plan.framework === 'none'
            ? { jsx: { runtime: 'classic' } }
            : {}),
      },
      plugins,
    })
    const writeTask = bundle.write({
      dir: destination,
      format: 'es',
      minify: false,
      entryFileNames: 'assets/index-[hash].js',
      chunkFileNames: 'assets/[name]-[hash].js',
      assetFileNames: 'assets/[name]-[hash][extname]',
    })
    if (vendorTask) await Promise.all([writeTask, vendorTask])
    else await writeTask
  } catch (err: any) {
    if (vendorTask) await vendorTask.catch(() => {})
    const vuePluginInternalErr =
      plan.framework === 'vue' &&
      err instanceof Error &&
      typeof err.stack === 'string' &&
      err.stack.includes('@vitejs/plugin-vue') &&
      (err.name === 'TypeError' || err.message.includes('Cannot read properties'))
    if (isRolldownBailout(err) || vuePluginInternalErr) {
      if (state && vendorKey) state.rolldownDisabledKey = vendorKey
      return false
    }
    throw err
  } finally {
    await bundle?.close?.().catch(() => {})
  }

  startVendorPrebundle()

  return true
}

export async function preloadViteAppState(
  viteMod: any,
  viteEntry: string,
  root: string,
  base: string,
  state: WarmState,
  cacheDir?: string,
): Promise<void> {
  try {
    if (typeof viteMod.loadConfigFromFile === 'function') {
      if (!state.viteConfig || state.viteConfig.base !== base || state.viteConfig.viteEntry !== viteEntry) {
        const cfg = await loadViteConfigFast(viteMod, base)
        state.viteConfig = { base, viteEntry, config: cfg }
      }
      if (!state.viteConfig.config?.build?.lib) {
        const vendorRoot = sharedWorkspaceVendorDir(root, cacheDir)
        const vendorKey = computeVendorKey(VENDOR_KEY_NAMESPACE, root, base, String(viteMod.version ?? ''))
        const loaded = loadVendorFromDisk(vendorRoot, vendorKey)
        if (loaded) state.vendor = loaded
      }
    }
  } catch {}
}

let rolldownWarmedMod: any

async function warmRolldownEngine(rolldownMod: any, base: string, framework: 'none' | 'react' | 'vue') {
  if (rolldownWarmedMod === rolldownMod) return
  rolldownWarmedMod = rolldownMod
  let bundle: any
  try {
    const isReact = framework === 'react'
    const code = isReact ? 'export const W = () => <div/>;\n' : 'export const W = 1;\n'
    bundle = await rolldownMod.rolldown({
      input: '\0design-warmup',
      cwd: base,
      platform: 'browser',
      onwarn() {},
      treeshake: true,
      transform: isReact ? { jsx: { runtime: 'automatic' } } : undefined,
      plugins: [{
        name: 'design-warmup',
        resolveId: {
          filter: { id: /^\0design-warmup$/ },
          handler(id: string) { return id },
        },
        load: {
          filter: { id: /^\0design-warmup$/ },
          handler() { return { code, moduleType: isReact ? 'jsx' : 'js' } },
        },
      }],
    })
    await bundle.generate({ format: 'es', minify: false })
  } catch {
    rolldownWarmedMod = undefined
  } finally {
    await bundle?.close?.().catch(() => {})
  }
}

export async function preloadViteAppEntry(
  viteEntry: string,
  root: string,
  base: string,
  state: WarmState,
  cacheDir?: string,
): Promise<boolean> {
  try {
    const plan = inspectRolldownApp(root, base)
    const html = plan ? parseSimpleIndexHtml(base) : undefined
    if (plan && html) {
      const mods = await ensureRolldownModules(root, base, plan.framework, state)
      if (mods) {
        state.rolldownPlan = plan
        state.rolldownHtml = { base, html }
        const vendorRoot = sharedWorkspaceVendorDir(root, cacheDir)
        const vendorKey = computeVendorKey(VENDOR_KEY_NAMESPACE, root, base, getViteVersion(viteEntry))
        state.vendorKey = vendorKey
        const loaded = loadVendorFromDisk(vendorRoot, vendorKey)
        if (loaded) state.vendor = loaded
        // Warm Rolldown's native threadpool & JSX pipeline in the background so peer
        // slots hit ~5ms builds immediately when a parallel 4-slot wave arrives.
        await warmRolldownEngine(mods.rolldownMod, base, plan.framework)
        return Boolean(state.vendor)
      }
    }
    const viteMod = state.viteEntry === viteEntry && state.viteMod
      ? state.viteMod
      : await import(pathToFileURL(viteEntry).href).then(mod => {
          state.viteMod = mod
          state.viteEntry = viteEntry
          return mod
        }).catch(() => undefined)
    if (!viteMod) return false
    await preloadViteAppState(viteMod, viteEntry, root, base, state, cacheDir)
    return Boolean(state.viteConfig && state.vendor)
  } catch {
    return false
  }
}

export async function runViteAppBuild(
  viteMod: any,
  viteEntry: string,
  root: string,
  base: string,
  destination: string,
  prefix: string,
  edited: string[],
  opts: { state?: WarmState; cacheDir?: string; changes?: FileChanges; skipPrebundle?: boolean } = {},
): Promise<void> {
  const { state, cacheDir, changes, skipPrebundle } = opts
  if (state?.vendorPending) await state.vendorPending
  forgetVueTypes([base], edited)

  const configOrDepsChanged = !changes || changes.all ||
    [...changes.changed, ...changes.deleted].some(f => VENDOR_INVALIDATING.test(f.replaceAll('\\', '/')))
  if (configOrDepsChanged && state) {
    state.vendor = undefined
    state.vendorDisabledKey = undefined
  }

  let baseCfg: Record<string, any> | undefined
  const canLoadConfig = typeof viteMod.loadConfigFromFile === 'function'
  if (canLoadConfig) {
    if (!configOrDepsChanged && state?.viteConfig && state.viteConfig.base === base && state.viteConfig.viteEntry === viteEntry) {
      baseCfg = state.viteConfig.config
    } else {
      const cfg = await loadViteConfigFast(viteMod, base)
      baseCfg = cfg
      if (state) state.viteConfig = { base, viteEntry, config: cfg }
    }
  }

  const isRolldown = Boolean(viteMod.rolldownVersion)
  const bundlerKey = isRolldown ? 'rolldownOptions' : 'rollupOptions'
  const baseBuild = baseCfg?.build ?? {}
  const basePlugins = baseCfg?.plugins
    ? (Array.isArray(baseCfg.plugins) ? baseCfg.plugins : [baseCfg.plugins])
    : []

  const allowVendor = Boolean(state && canLoadConfig && !baseBuild.lib)
  const vendorRoot = allowVendor ? sharedWorkspaceVendorDir(root, cacheDir) : undefined
  const vendorKey = allowVendor
    ? (!configOrDepsChanged && state!.vendor ? state!.vendor.key : computeVendorKey(VENDOR_KEY_NAMESPACE, root, base, String(viteMod.version ?? '')))
    : undefined

  let vendorEntry: VendorCacheEntry | undefined
  if (allowVendor && vendorRoot && vendorKey && state!.vendorDisabledKey !== vendorKey) {
    vendorEntry = state!.vendor?.key === vendorKey ? state!.vendor : loadVendorFromDisk(vendorRoot, vendorKey)
    if (vendorEntry) state!.vendor = vendorEntry
  }

  const buildOverrides = {
    ...baseBuild,
    outDir: destination,
    emptyOutDir: true,
    minify: false,
    cssMinify: false,
    sourcemap: false,
    reportCompressedSize: false,
    modulePreload: false,
    cssCodeSplit: false,
    [bundlerKey]: {
      ...(baseBuild[bundlerKey] ?? {}),
      treeshake: isRolldown,
    },
  }

  if (vendorEntry) {
    const vendorPrefix = (prefix.endsWith('/') ? prefix : prefix + '/') + '__vendor/'
    const externalPlugin = createAppVendorExternalPlugin(vendorEntry, vendorPrefix, isRolldown)
    const isEmptyDest = !existsSync(destination) || readdirSync(destination).length === 0
    if (isEmptyDest) {
      // Overlap vendor hardlinking (`destination/__vendor/*`) with Vite bundling
      // (`destination/index.html` + `destination/assets/*`); paths are disjoint.
      const vendorTask = copyVendorFiles(vendorEntry, destination)
      try {
        await Promise.all([
          viteMod.build({
            ...(baseCfg ?? {}),
            configFile: false,
            root: base,
            base: prefix,
            mode: 'production',
            logLevel: 'silent',
            plugins: [externalPlugin, ...basePlugins],
            build: { ...buildOverrides, emptyOutDir: false },
          }),
          vendorTask,
        ])
      } catch (err) {
        await vendorTask.catch(() => {})
        throw err
      }
      return
    }
    await viteMod.build({
      ...(baseCfg ?? {}),
      configFile: false,
      root: base,
      base: prefix,
      mode: 'production',
      logLevel: 'silent',
      plugins: [externalPlugin, ...basePlugins],
      build: buildOverrides,
    })
    await copyVendorFiles(vendorEntry, destination)
    return
  }

  const shouldObserve = Boolean(allowVendor && !skipPrebundle && vendorRoot && vendorKey && state!.vendorDisabledKey !== vendorKey)
  const observed = new Map<string, ObservedBareDep>()
  let capturedDefine: Record<string, any> | undefined
  const extraPlugins: any[] = []
  if (shouldObserve) {
    const observeResolveId = async function (this: any, source: string, importer?: string, options?: any) {
      if (!importer || importer.startsWith('\0') || importer.includes('/node_modules/') || importer.includes('\\node_modules\\')) return null
      if (observed.has(source)) return null
      if (/^[./#\0]|^[a-zA-Z]:[\\/]|^(?:virtual:|data:|https?:|node:)/.test(source)) return null
      if (source.includes('?') || NON_JS_ASSET_EXT.test(source)) return null
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
      if (!resolved || resolved.external || !resolved.id || resolved.id.includes('?') || resolved.id.startsWith('\0')) return null
      if (!JS_FILE_EXT.test(resolved.id)) return null
      try {
        const real = realpathSync(resolved.id)
        if (!real.includes('/node_modules/') && !real.includes('\\node_modules\\')) return null
        observed.set(source, { id: resolved.id, real, isEsm: false })
      } catch {}
      return null
    }
    extraPlugins.push({
      name: 'design-vendor-observe',
      enforce: 'pre',
      configResolved(resolved: any) {
        if (resolved?.define && typeof resolved.define === 'object') {
          capturedDefine = { ...resolved.define }
        }
      },
      resolveId: isRolldown
        ? { filter: { id: /^[^./#\0]/ }, handler: observeResolveId }
        : observeResolveId,
      buildEnd(this: any) {
        for (const [, entry] of observed) {
          const info = this.getModuleInfo(entry.id)
          if (info && Array.isArray(info.exports) && info.exports.length > 0) {
            entry.isEsm = true
          }
        }
      },
    })
  }

  await viteMod.build({
    ...(baseCfg ?? {}),
    ...(canLoadConfig ? { configFile: false } : {}),
    root: base,
    base: prefix,
    mode: 'production',
    logLevel: 'silent',
    ...(canLoadConfig ? { plugins: [...extraPlugins, ...basePlugins] } : {}),
    build: buildOverrides,
  })

  if (shouldObserve && observed.size > 0 && state && vendorRoot && vendorKey) {
    // Pre-bundle observed vendor packages asynchronously while preview capture runs
    // so build #1 incurs zero extra latency and subsequent builds (and peer slots) drop to ~30ms.
    const pending = prebundleVendor(
      viteMod, base, baseCfg!, capturedDefine, vendorRoot, vendorKey, observed, state,
    ).catch(() => {}).finally(() => {
      if (state.vendorPending === pending) state.vendorPending = undefined
    })
    state.vendorPending = pending
  }
}

export async function runViteAppEntry(
  viteEntry: string,
  root: string,
  base: string,
  destination: string,
  prefix: string,
  edited: string[],
  opts: { state?: WarmState; cacheDir?: string; changes?: FileChanges; skipPrebundle?: boolean; chdirInFallback?: boolean; destEmpty?: boolean } = {},
): Promise<void> {
  const { state, cacheDir, changes, skipPrebundle, destEmpty } = opts
  if (state?.vendorPending) await state.vendorPending
  forgetVueTypes([base], edited)

  const changedFiles = changes ? [...changes.changed, ...changes.deleted].map(f => f.replaceAll('\\', '/')) : []
  const configOrDepsChanged = !changes || changes.all ||
    changedFiles.some(f => VENDOR_INVALIDATING.test(f))
  const rolldownEnvChanged = configOrDepsChanged || changedFiles.some(f => ROLLDOWN_INVALIDATING.test(f))
  const htmlChanged = rolldownEnvChanged || changedFiles.some(f => f === 'index.html' || f.endsWith('/index.html'))
  if (configOrDepsChanged) {
    vueCompilerSfcByDir.delete(base)
    vueCompilerByBase.delete(base)
    if (state) {
      state.vendor = undefined
      state.vendorKey = undefined
      state.vendorDisabledKey = undefined
    }
  }
  const prepped = state?.rolldownPreppedBase === base
  if (rolldownEnvChanged && state) {
    if (!prepped) state.rolldownPlan = undefined
    state.rolldownDisabledKey = undefined
  }
  if (htmlChanged && state && !prepped) {
    state.rolldownHtml = undefined
  }

  const builtDirect = await tryRunRolldownAppBuild(viteEntry, root, base, destination, prefix, rolldownEnvChanged, {
    state,
    cacheDir,
    skipPrebundle,
    htmlChanged,
    destEmpty,
  })
  if (builtDirect) return

  let viteMod = state?.viteEntry === viteEntry ? state.viteMod : undefined
  if (!viteMod) {
    viteMod = await import(pathToFileURL(viteEntry).href)
    if (typeof viteMod.build !== 'function') throw new Error('Vite module missing build()')
    if (state) {
      state.viteMod = viteMod
      state.viteEntry = viteEntry
    }
  }
  const shouldChdir = opts.chdirInFallback
  const prevCwd = shouldChdir ? process.cwd() : undefined
  if (shouldChdir && prevCwd !== base) process.chdir(base)
  try {
    await runViteAppBuild(viteMod, viteEntry, root, base, destination, prefix, edited, opts)
  } finally {
    if (shouldChdir && prevCwd && prevCwd !== base && existsSync(prevCwd)) process.chdir(prevCwd)
  }
}

export async function buildViteAppFast(
  root: string,
  base: string,
  destination: string,
  prefix: string,
  options: { state?: WarmState; isolateThread?: boolean; appWorker?: AppBuildWorker; changes?: FileChanges; cacheDir?: string; destEmpty?: boolean } = {},
): Promise<void> {
  const edited = editedFiles(root, options.changes)
  const viteEntry = findInModules([base, root], 'vite/dist/node/index.js')
  if (!viteEntry) {
    // Custom or stub vite binary (e.g. non-standard layout or test fixture).
    await runBuildCommandAsync(
      executable(root, base, 'vite'),
      ['build', '--outDir', destination, '--base', prefix, '--emptyOutDir'],
      { cwd: base, env: cleanEnv() },
    )
    return
  }

  const start = performance.now()
  let exitCode: number | null = 0
  try {
    if (options.isolateThread) {
      let worker: AppBuildWorker | undefined = options.appWorker ?? options.state?.appWorker
      let ownedEphemeral = false
      const skipPrebundle = !options.state
      if (!worker || !worker.isAlive()) {
        worker = new AppBuildWorker()
        if (options.state) options.state.appWorker = worker
        else ownedEphemeral = true
      }
      try {
        await worker.build(viteEntry, root, base, destination, prefix, edited, options.cacheDir, options.changes, skipPrebundle, options.destEmpty)
      } finally {
        if (ownedEphemeral) await worker.close()
      }
    } else {
      await withStdoutToStderr(async () => {
        await runViteAppEntry(viteEntry, root, base, destination, prefix, edited, {
          state: options.state,
          cacheDir: options.cacheDir,
          changes: options.changes,
          chdirInFallback: true,
          destEmpty: options.destEmpty,
        })
      })
    }
  } catch (error) {
    exitCode = 1
    throw error
  } finally {
    recordBuildTiming('vite', 'build', 6, [], start, exitCode)
  }
}

export async function cleanupWarmState(state: WarmState) {
  if (state.appWorker) await state.appWorker.close?.()
  if (state.histoire) {
    await state.histoire.collector?.destroy?.().catch(() => {})
    await state.histoire.server?.close?.().catch(() => {})
  }
  if (state.tempConfigDir) await rm(state.tempConfigDir, { recursive: true, force: true }).catch(() => {})
}
