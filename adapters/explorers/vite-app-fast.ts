// Lean, self-contained Vite application builder and shared warm-worker primitives.
// Kept free of Storybook/Histoire dependencies so worker boot and AppBuildWorker
// thread startup pay minimal V8 strip-types and parse overhead.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { copyFile, link, mkdir, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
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
  vendor?: VendorCacheEntry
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

// Vue compiles `defineProps<Props>()` from the imported type, then keeps both
// the parsed component and that type for the life of the process. A one-shot
// build never notices. A reused process must drop them for every edited file.
export function forgetVueTypes(dirs: string[], files: string[]) {
  if (!files.length) return
  baseRequireCache ??= createRequire(import.meta.url).cache
  let hasCompilerSfc = false
  for (const key in baseRequireCache) {
    if (key.includes('compiler-sfc')) {
      hasCompilerSfc = true
      break
    }
  }
  if (!hasCompilerSfc) return
  for (const dir of new Set(dirs)) {
    let compiler: { parseCache?: Map<string, unknown>; invalidateTypeCache?: (file: string) => void } | undefined
    try {
      const load = createRequire(join(dir, 'package.json'))
      compiler = load.cache[load.resolve('vue/compiler-sfc')]?.exports
    } catch {} // Not a Vue project.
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
const VENDOR_INVALIDATING = /(?:^|\/)(?:package\.json|package-lock\.json|bun\.lockb?|pnpm-lock\.yaml|yarn\.lock|vite\.config\.[^/]+|tsconfig[^/]*\.json|jsconfig\.json)$/
const MAX_CACHED_VENDORS = 48
const VENDOR_KEY_NAMESPACE = 'vendor-v5'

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

  const req = createRequire(join(base, 'package.json'))
  const inputMap: Record<string, string> = {}
  const virtualEntries = new Map<string, string>()
  const specToFile: Record<string, string> = {}
  let idx = 0
  for (const [spec, entry] of [...observed.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const chunkName = 'v' + idx++
    if (entry.isEsm) {
      inputMap[chunkName] = entry.id
      specToFile[spec] = chunkName + '.js'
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
      specToFile[spec] = chunkName + '.js'
    }
  }

  if (!Object.keys(inputMap).length) {
    state.vendorDisabledKey = key
    return
  }

  await mkdir(vendorRoot, { recursive: true, mode: 0o700 })
  const tmpDir = join(vendorRoot, '.tmp-' + randomBytes(6).toString('hex'))
  const finalDir = join(vendorRoot, key)
  const bundlerKey = viteMod.rolldownVersion ? 'rolldownOptions' : 'rollupOptions'
  const virtualPlugin = {
    name: 'design-vendor-virtual',
    resolveId(id: string) { return virtualEntries.has(id) ? id : null },
    load(id: string) { return virtualEntries.get(id) ?? null },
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
    const allChunks = outputs.every((r: any) => Array.isArray(r?.output) && r.output.every((o: any) => o.type === 'chunk'))
    if (!allChunks) {
      // A dependency emitted CSS/WASM/assets; skip vendor externalization to preserve asset ordering.
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      state.vendorDisabledKey = key
      return
    }
    const files = (await readdir(tmpDir)).filter(f => f.endsWith('.js')).sort()
    if (!files.length) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      state.vendorDisabledKey = key
      return
    }
    const { preloadFiles, staticDeps } = extractVendorStaticGraph(outputs, files)
    await writeFile(join(tmpDir, 'manifest.json'), JSON.stringify({ specToFile, files, preloadFiles, staticDeps }))
    await writeFile(join(tmpDir, '.ready'), 'ok')
    try {
      await rename(tmpDir, finalDir)
    } catch {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
    const loaded = loadVendorFromDisk(vendorRoot, key)
    if (loaded) state.vendor = loaded
    void evictVendorCache(vendorRoot, key)
  } catch {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    state.vendorDisabledKey = key
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = prevNodeEnv
  }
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
        const loaded = await viteMod.loadConfigFromFile({ command: 'build', mode: 'production' }, undefined, base)
        state.viteConfig = { base, viteEntry, config: loaded?.config ?? {} }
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
      const loaded = await viteMod.loadConfigFromFile({ command: 'build', mode: 'production' }, undefined, base)
      const cfg: Record<string, any> = loaded?.config ?? {}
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

export async function buildViteAppFast(
  root: string,
  base: string,
  destination: string,
  prefix: string,
  options: { state?: WarmState; isolateThread?: boolean; changes?: FileChanges; cacheDir?: string } = {},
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
      let worker: AppBuildWorker | undefined = options.state?.appWorker
      let ephemeral = false
      if (!worker || !worker.isAlive()) {
        worker = new AppBuildWorker()
        if (options.state) options.state.appWorker = worker
        else ephemeral = true
      }
      try {
        await worker.build(viteEntry, root, base, destination, prefix, edited, options.cacheDir, options.changes, ephemeral)
      } finally {
        if (ephemeral) await worker.close()
      }
    } else {
      await withStdoutToStderr(async () => {
        let viteMod = options.state?.viteEntry === viteEntry ? options.state.viteMod : undefined
        if (!viteMod) {
          viteMod = await import(pathToFileURL(viteEntry).href)
          if (options.state) {
            options.state.viteMod = viteMod
            options.state.viteEntry = viteEntry
          }
        }
        const prevCwd = process.cwd()
        if (prevCwd !== base) process.chdir(base)
        try {
          await runViteAppBuild(viteMod, viteEntry, root, base, destination, prefix, edited, {
            state: options.state,
            cacheDir: options.cacheDir,
            changes: options.changes,
          })
        } finally {
          if (prevCwd !== base && existsSync(prevCwd)) process.chdir(prevCwd)
        }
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
