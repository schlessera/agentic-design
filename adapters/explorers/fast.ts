// Fast in-process preview builders shared by both one-shot adapter runs
// (including containers) and persistent native build workers.
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { copyFile, cp, link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { recordBuildTiming, runBuildCommandAsync } from './commands.ts'
import type { Options } from './catalog.ts'
import { firstStory, storybookMain, storybookPackages, versions } from './storybook.ts'
import type { Framework, Package } from './discover.ts'

export type FileChanges = {
  all?: boolean
  changed: string[]
  deleted: string[]
}

export type DiscoveryCache = {
  root: string
  packages: Package[]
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

export type WarmStorybook = {
  base: string
  configDir: string
  storiesKey: string
  viteConfig: Record<string, any>
  viteEntry: string
  staticSourceDir: string
  staticFiles: string[]
}

export type HistoireModules = {
  hnode: string
  createContext: any
  findAllStories: any
  scanMarkdownFiles: any
  getViteConfigWithPlugins: any
  acquireViteServer: any
  useCollectStories: any
  createBuildViteConfig: any
  generateEntryHtml: any
  getSerializedStoryData: any
  APP_PATH: string
}

export type WarmHistoire = {
  base: string
  ctx: any
  server?: any
  collector?: any
  watcher: EventEmitter
  mods: any
  collected?: boolean
}

export type StorybookDirectState = {
  pkgDir: string
  common: any
  csfTools?: any
  storyIndexGeneratorCtor?: any
  builderCache: Map<string, any>
  frameworkPresetCache: Map<string, any>
}

export type WarmState = {
  prepared?: boolean
  discovery?: DiscoveryCache
  appWorker?: AppBuildWorker
  sbCore?: any
  sbPkg?: any
  sbDirect?: StorybookDirectState
  sbIndexGen?: { key: string; generator: any }
  sbWarm?: WarmStorybook
  sbVendor?: VendorCacheEntry
  sbVendorDisabledKey?: string
  sbVendorPending?: Promise<void>
  viteMod?: any
  viteEntry?: string
  viteConfig?: CachedViteConfig
  vendor?: VendorCacheEntry
  vendorDisabledKey?: string
  vendorPending?: Promise<void>
  histoire?: WarmHistoire
  hstModules?: HistoireModules
  hstVendor?: VendorCacheEntry
  hstVendorDisabledKey?: string
  hstVendorPending?: Promise<void>
  tempHarnessDir?: string
  tempSbCore?: any
  tempSbPkg?: any
  tempSbDirect?: StorybookDirectState
  tempSbIndexGen?: { key: string; generator: any }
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

const baseRequireCache = createRequire(import.meta.url).cache

// Vue compiles `defineProps<Props>()` from the imported type, then keeps both
// the parsed component and that type for the life of the process. A one-shot
// build never notices. A reused process must drop them for every edited file.
export function forgetVueTypes(dirs: string[], files: string[]) {
  if (!files.length) return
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

type ObservedGraphEntry = {
  id: string
  isEsm: boolean
  bareSpecs: string[]
  nmKeys: string[]
}

type GraphObserveState = {
  capturedDefine?: Record<string, any>
  capturedMode?: string
  frontier: ObservedGraphEntry[]
}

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
export const VENDOR_INVALIDATING = /(?:^|\/)(?:package\.json|package-lock\.json|bun\.lockb?|pnpm-lock\.yaml|yarn\.lock|vite\.config\.[^/]+|tsconfig[^/]*\.json|jsconfig\.json)$/
const SB_BYPASS_BLOCKING = /(?:^|\/)(?:\.storybook|public|static)(?:\/|$)|\.(?:stories|story)\.(?:[mc]?[jt]sx?|vue|mdx)$|\.mdx$/i
const SB_INTERNAL_DROP_PLUGINS = new Set([
  'storybook:enforce-build-options',
  'storybook:rollup-plugin-webpack-stats',
  'storybook:allow-storybook-dir',
  'storybook:optimize-deps-plugin',
  'design-vendor-observe',
  'design-vendor-external',
  'design-sb-outdir',
  'design-sb-preload',
])
const MAX_CACHED_VENDORS = 48
const SB_STATIC_SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'coverage', 'storybook-static',
  'histoire-dist', 'out', 'cache', 'vendor', '__snapshots__',
])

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

function nodeModulesKey(p: string, root: string, base: string): string | undefined {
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
  // BuildPool restores cached node_modules via top-level package symlinks into
  // `<cache>/deps/<fp>/tree[/<rel>]/node_modules/...`. Map canonical realpaths
  // inside that immutable tree identically to slot-local `B:` / `R:` keys so
  // every slot shares one vendor manifest regardless of install vs cache restore.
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

function filterPlugins(plugins: any, dropNames: Set<string>): any[] {
  if (!plugins) return []
  const list = Array.isArray(plugins) ? plugins : [plugins]
  const out: any[] = []
  for (const item of list) {
    if (!item) continue
    if (Array.isArray(item)) {
      const nested = filterPlugins(item, dropNames)
      if (nested.length) out.push(nested)
    } else if (typeof item === 'object' && typeof item.name === 'string' && dropNames.has(item.name)) {
      continue
    } else {
      out.push(item)
    }
  }
  return out
}

function pickNamedPlugins(plugins: any, keepNames: Set<string>): any[] {
  if (!plugins) return []
  const list = Array.isArray(plugins) ? plugins : [plugins]
  const out: any[] = []
  for (const item of list) {
    if (!item) continue
    if (Array.isArray(item)) out.push(...pickNamedPlugins(item, keepNames))
    else if (typeof item === 'object' && typeof item.name === 'string' && keepNames.has(item.name)) out.push(item)
  }
  return out
}

function listConfigFiles(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter(f => /\.(?:[cm]?[jt]sx?|json)$/i.test(f) && !/\.(?:stories|story)\./i.test(f))
      .sort()
      .map(f => join(dir, f))
  } catch {
    return []
  }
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

function readPackageVersion(pkgJsonPath: string): string {
  try {
    return String(JSON.parse(readFileSync(pkgJsonPath, 'utf8')).version ?? '')
  } catch {
    return ''
  }
}

export function viteVersionFromEntry(viteEntry: string | undefined, viteMod?: any): string {
  if (viteMod?.version) return String(viteMod.version)
  if (!viteEntry) return ''
  return readPackageVersion(join(dirname(dirname(dirname(viteEntry))), 'package.json'))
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

async function listStaticFiles(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = []
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (!prefix && (entry.name === 'assets' || entry.name === '__vendor' || entry.name === 'iframe.html')) {
      continue
    }
    const rel = prefix ? prefix + '/' + entry.name : entry.name
    if (entry.isDirectory()) {
      out.push(...await listStaticFiles(join(dir, entry.name), rel))
    } else if (entry.isFile()) {
      out.push(rel)
    }
  }
  return out
}

async function linkOrCopyFiles(srcDir: string, dstDir: string, relFiles: string[]): Promise<void> {
  const dirs = new Set<string>([dstDir])
  for (const rel of relFiles) dirs.add(dirname(join(dstDir, rel)))
  await Promise.all([...dirs].map(dir => mkdir(dir, { recursive: true })))
  await Promise.all(relFiles.map(async rel => {
    const src = join(srcDir, rel)
    const dst = join(dstDir, rel)
    try { await link(src, dst) }
    catch (err: any) {
      if (err?.code === 'EEXIST') return
      await copyFile(src, dst)
    }
  }))
}

function computeStorybookStaticHash(base: string, configDir: string, storiesKey: string): string {
  const hash = createHash('sha256')
  hash.update('sbstatic-v1\0' + storiesKey + '\0')
  const files: Array<{ rel: string; full: string; isStatic: boolean }> = []
  const configRel = relative(base, configDir).replaceAll('\\', '/')

  const walk = (dir: string, relPrefix: string, inStaticDir: boolean) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) }
    catch { return }
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    for (const e of entries) {
      const name = e.name
      const rel = relPrefix ? relPrefix + '/' + name : name
      const full = join(dir, name)
      if (e.isDirectory()) {
        if (SB_STATIC_SKIP_DIRS.has(name)) continue
        if (name.startsWith('.') && rel !== configRel && !inStaticDir && !rel.startsWith(configRel + '/')) continue
        const nextStatic = inStaticDir || name === 'public' || name === 'static'
        walk(full, rel, nextStatic)
      } else if (e.isFile()) {
        const isStory = /\.(?:stories|story)\.(?:[mc]?[jt]sx?|vue|mdx)$|\.mdx$/i.test(name)
        if (isStory || inStaticDir) {
          files.push({ rel, full, isStatic: inStaticDir && !isStory })
        }
      }
    }
  }
  walk(base, '', false)
  if (configRel.startsWith('..')) {
    walk(configDir, '__cfg__', false)
  }
  for (const f of files) {
    hash.update(f.rel + '\0')
    try {
      const st = statSync(f.full)
      if (!f.isStatic || st.size <= 262_144) {
        hash.update(readFileSync(f.full))
      } else {
        hash.update(`${st.size}:${st.mtimeMs}`)
      }
    } catch {}
    hash.update('\0')
  }
  return hash.digest('hex').slice(0, 20)
}

function canShareStorybookStatic(output: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(join(output, 'index.json'), 'utf8'))
    if (!parsed || typeof parsed.entries !== 'object' || !parsed.entries) return false
    for (const entry of Object.values(parsed.entries) as any[]) {
      const imp = entry?.importPath
      if (typeof imp === 'string' && (imp.startsWith('../') || imp.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(imp))) {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}

function loadStorybookStaticFromDisk(
  vendorRoot: string,
  staticKey: string,
): { dir: string; staticFiles: string[] } | undefined {
  const dir = join(vendorRoot, staticKey)
  const ready = join(dir, '.ready')
  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(ready) || !existsSync(manifestPath) || !existsSync(join(dir, 'index.json'))) {
    return undefined
  }
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!parsed || !Array.isArray(parsed.staticFiles) || !parsed.staticFiles.length) return undefined
    for (const f of parsed.staticFiles) {
      if (typeof f !== 'string' || !existsSync(join(dir, f))) return undefined
    }
    const now = new Date()
    void utimes(dir, now, now).catch(() => {})
    return { dir, staticFiles: parsed.staticFiles }
  } catch {
    return undefined
  }
}

async function saveStorybookStaticToDisk(
  vendorRoot: string,
  staticKey: string,
  sourceDir: string,
  staticFiles: string[],
): Promise<string | undefined> {
  const finalDir = join(vendorRoot, staticKey)
  if (existsSync(join(finalDir, '.ready')) && existsSync(join(finalDir, 'manifest.json'))) {
    const now = new Date()
    void utimes(finalDir, now, now).catch(() => {})
    return finalDir
  }
  await mkdir(vendorRoot, { recursive: true, mode: 0o700 })
  const tmpDir = join(vendorRoot, '.tmp-sbstatic-' + randomBytes(6).toString('hex'))
  try {
    await linkOrCopyFiles(sourceDir, tmpDir, staticFiles)
    await writeFile(join(tmpDir, 'manifest.json'), JSON.stringify({ staticFiles }))
    await writeFile(join(tmpDir, '.ready'), 'ok')
    try {
      await rename(tmpDir, finalDir)
    } catch {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
    return existsSync(join(finalDir, '.ready')) ? finalDir : undefined
  } catch {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    return undefined
  }
}

async function emptyDir(dir: string): Promise<void> {
  try {
    const names = await readdir(dir)
    await Promise.all(names.map(name => rm(join(dir, name), { recursive: true, force: true })))
  } catch {}
}

function extractVendorStaticGraph(
  outputs: any[],
  files: string[],
): { preloadFiles: string[]; staticDeps: Record<string, string[]> } {
  const fileSet = new Set(files)
  const chunkByFile = new Map<string, { isEntry: boolean; imports: string[]; dynamicImports: string[] }>()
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
      const dynamicImports: string[] = []
      if (Array.isArray(o.dynamicImports)) {
        for (const imp of o.dynamicImports) {
          if (typeof imp !== 'string') continue
          const norm = imp.replace(/^\.\//, '')
          if (norm !== fileName && fileSet.has(norm) && !dynamicImports.includes(norm)) {
            dynamicImports.push(norm)
          }
        }
      }
      imports.sort()
      dynamicImports.sort()
      chunkByFile.set(fileName, { isEntry: Boolean(o.isEntry), imports, dynamicImports })
    }
  }

  const staticDeps: Record<string, string[]> = {}
  const stack: string[] = []
  for (const [fileName, info] of chunkByFile) {
    if (info.imports.length) staticDeps[fileName] = info.imports
    if (info.isEntry) stack.push(fileName)
  }

  // Only include chunks reachable via static imports from entry chunks;
  // dynamic-import-only chunks (e.g. Histoire's 333 KB HstJsonEditor) stay lazy.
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

export function collectVendorPreloadsForEntry(
  chunks: any[],
  entryChunk: any,
  vendorPrefix: string,
  vendorEntry: VendorCacheEntry,
): string[] {
  const staticDeps = vendorEntry.staticDeps
  if (!staticDeps) return vendorEntry.preloadFiles ?? vendorEntry.files
  const fileSet = new Set(vendorEntry.files)
  const chunkByFile = new Map<string, any>()
  for (const o of chunks) {
    if (o && o.type === 'chunk' && typeof o.fileName === 'string') {
      chunkByFile.set(o.fileName.replace(/^\.\//, ''), o)
    }
  }

  const vendorRoots: string[] = []
  const seenChunks = new Set<string>()
  const chunkQueue: any[] = entryChunk ? [entryChunk] : []
  while (chunkQueue.length) {
    const chunk = chunkQueue.pop()
    if (!chunk || chunk.type !== 'chunk' || typeof chunk.fileName !== 'string') continue
    const key = chunk.fileName.replace(/^\.\//, '')
    if (seenChunks.has(key)) continue
    seenChunks.add(key)
    if (!Array.isArray(chunk.imports)) continue
    for (const imp of chunk.imports) {
      if (typeof imp !== 'string') continue
      if (imp.startsWith(vendorPrefix)) {
        const vf = imp.slice(vendorPrefix.length)
        if (fileSet.has(vf)) vendorRoots.push(vf)
      } else {
        const next = chunkByFile.get(imp.replace(/^\.\//, ''))
        if (next && !seenChunks.has(next.fileName.replace(/^\.\//, ''))) {
          chunkQueue.push(next)
        }
      }
    }
  }

  if (!vendorRoots.length) return vendorEntry.preloadFiles ?? vendorEntry.files

  const seenVendor = new Set<string>()
  const vendorQueue = [...vendorRoots]
  while (vendorQueue.length) {
    const vf = vendorQueue.pop()!
    if (seenVendor.has(vf)) continue
    seenVendor.add(vf)
    const deps = staticDeps[vf]
    if (deps) {
      for (const d of deps) {
        if (fileSet.has(d) && !seenVendor.has(d)) vendorQueue.push(d)
      }
    }
  }
  return [...seenVendor].sort()
}

export function createVendorExternalPlugin(
  vendorEntry: VendorCacheEntry,
  vendorPrefix: string,
  root: string,
  base: string,
  opts: { allowVirtualImporters?: boolean; injectModulePreload?: boolean; useHookFilter?: boolean } = {},
) {
  const nmMap = vendorEntry.nmPathToFile
  const lookupNm = (filePath: string): string | undefined => {
    if (!nmMap) return undefined
    const key = nodeModulesKey(filePath, root, base)
    if (!key) return undefined
    const direct = nmMap[key]
    if (direct) return direct
    if (root === base) {
      if (key.startsWith('N:')) return nmMap['R:' + key.slice(2)]
      if (key.startsWith('R:')) return nmMap['N:' + key.slice(2)]
    }
    return undefined
  }
  const resolveHandler = (source: string, importer?: string) => {
    if (!importer) return null
    if (!opts.allowVirtualImporters && importer.startsWith('\0')) return null
    if (source.includes('?') || NON_JS_ASSET_EXT.test(source)) return null
    const bySpec = vendorEntry.specToFile[source]
    if (bySpec) return { id: vendorPrefix + bySpec, external: true }
    if (nmMap) {
      if (source.includes('/node_modules/') || source.includes('\\node_modules\\')) {
        const mapped = lookupNm(source)
        if (mapped) return { id: vendorPrefix + mapped, external: true }
      } else if (
        (source.startsWith('./') || source.startsWith('../')) &&
        (importer.includes('/node_modules/') || importer.includes('\\node_modules\\'))
      ) {
        const abs = resolvePath(dirname(importer), source)
        let mapped = lookupNm(abs)
        if (!mapped && !JS_FILE_EXT.test(abs)) {
          mapped = lookupNm(abs + '.js') ?? lookupNm(abs + '.mjs') ?? lookupNm(abs + '/index.js')
        }
        if (mapped) return { id: vendorPrefix + mapped, external: true }
      }
    }
    return null
  }
  return {
    name: 'design-vendor-external',
    enforce: 'pre' as const,
    resolveId: opts.useHookFilter && !nmMap
      ? { filter: { id: /^[^./\0]/ }, handler: resolveHandler }
      : resolveHandler,
    ...(opts.injectModulePreload
      ? {
          transformIndexHtml() {
            const preloadFiles = vendorEntry.preloadFiles ?? vendorEntry.files
            return preloadFiles.map(file => ({
              tag: 'link',
              attrs: { rel: 'modulepreload', href: vendorPrefix + file },
              injectTo: 'head-prepend' as const,
            }))
          },
        }
      : {}),
  }
}

export function createGraphVendorObservePlugin(
  root: string,
  base: string,
  out: GraphObserveState,
  useHookFilter = false,
) {
  const sourceToResolved = new Map<string, Set<string>>()
  const nmRealCache = new Map<string, boolean>()
  const isRealNmJs = (id: string): boolean => {
    const cached = nmRealCache.get(id)
    if (cached !== undefined) return cached
    let ok = false
    if (!id.startsWith('\0') && !id.includes('?') && JS_FILE_EXT.test(id) &&
      (id.includes('/node_modules/') || id.includes('\\node_modules\\'))) {
      try {
        const real = realpathSync(id)
        ok = real.includes('/node_modules/') || real.includes('\\node_modules\\')
      } catch {}
    }
    nmRealCache.set(id, ok)
    return ok
  }
  const isBuiltinViteHelper = (id: string) =>
    id === '\0vite/preload-helper.js' || id === '\0commonjsHelpers.js'

  const resolveHandler = async function (this: any, source: string, importer?: string, options?: any) {
    if (!importer || source.startsWith('\0') || source.includes('?') || NON_JS_ASSET_EXT.test(source)) return null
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
    name: 'design-vendor-observe',
    enforce: 'pre' as const,
    configResolved(resolved: any) {
      if (resolved?.define && typeof resolved.define === 'object') {
        out.capturedDefine = { ...resolved.define }
      }
      if (typeof resolved?.mode === 'string') {
        out.capturedMode = resolved.mode
      }
    },
    resolveId: useHookFilter
      ? { filter: { id: /^(?:[^./#\0]|.*[/\\]node_modules[/\\])/ }, handler: resolveHandler }
      : resolveHandler,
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
          if (deps.some(d => !pure.has(d) && !isBuiltinViteHelper(d))) {
            pure.delete(id)
            changed = true
          }
        }
      }
      const frontier = new Set<string>()
      for (const id of allIds) {
        if (pure.has(id)) continue
        const info = infoMap.get(id)
        if (!info) continue
        for (const dep of [...(info.importedIds ?? []), ...(info.dynamicallyImportedIds ?? [])]) {
          if (pure.has(dep)) frontier.add(dep)
        }
      }
      const entries: ObservedGraphEntry[] = []
      for (const id of [...frontier].sort()) {
        const info = infoMap.get(id)
        const isEsm = Boolean(info && Array.isArray(info.exports) && info.exports.length > 0)
        const bareSpecs: string[] = []
        const nmKeySet = new Set<string>()
        const idKey = nodeModulesKey(id, root, base)
        if (idKey) nmKeySet.add(idKey)
        const sources = sourceToResolved.get(id)
        if (sources) {
          for (const src of sources) {
            if (src.includes('/node_modules/') || src.includes('\\node_modules\\')) {
              const k = nodeModulesKey(src, root, base)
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

export async function prebundleGraphVendor(
  viteMod: any,
  base: string,
  opts: {
    mode?: string
    define?: Record<string, any>
    resolve?: Record<string, any>
    extraPlugins?: any[]
    staticCssFiles?: string[]
    vendorRoot: string
    key: string
    frontier: ObservedGraphEntry[]
    onReady: (entry: VendorCacheEntry) => void
    onDisable: (key: string) => void
  },
): Promise<void> {
  const existing = loadVendorFromDisk(opts.vendorRoot, opts.key)
  if (existing) {
    opts.onReady(existing)
    return
  }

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
  const tmpDir = join(opts.vendorRoot, '.tmp-' + randomBytes(6).toString('hex'))
  const finalDir = join(opts.vendorRoot, opts.key)
  const bundlerKey = viteMod.rolldownVersion ? 'rolldownOptions' : 'rollupOptions'
  const virtualPlugin = {
    name: 'design-vendor-virtual',
    resolveId(id: string) { return virtualEntries.has(id) ? id : null },
    load(id: string) { return virtualEntries.get(id) ?? null },
  }
  const plugins = [
    ...(virtualEntries.size ? [virtualPlugin] : []),
    ...(opts.extraPlugins ?? []),
  ]

  const prevNodeEnv = process.env.NODE_ENV
  try {
    const res = await viteMod.build({
      configFile: false,
      root: base,
      base: './',
      mode: opts.mode || 'production',
      logLevel: 'silent',
      publicDir: false,
      ...(opts.define ? { define: opts.define } : {}),
      ...(opts.resolve ? { resolve: opts.resolve } : {}),
      plugins,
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
    const { preloadFiles, staticDeps } = extractVendorStaticGraph(outputs, files)
    let cssFile: string | undefined
    let assetFiles: string[] | undefined
    if (opts.staticCssFiles?.length && opts.staticCssFiles.every(f => existsSync(f))) {
      try {
        const cssEntryId = '\0design-vendor-static-css'
        const cssEntryCode = opts.staticCssFiles.map(f => 'import ' + JSON.stringify(f) + ';').join('\n')
        const cssRes = await viteMod.build({
          configFile: false,
          root: base,
          base: './',
          mode: opts.mode || 'production',
          logLevel: 'silent',
          publicDir: false,
          plugins: [{
            name: 'design-vendor-css-entry',
            resolveId(id: string) { return id === cssEntryId ? id : null },
            load(id: string) { return id === cssEntryId ? cssEntryCode : null },
          }],
          build: {
            outDir: tmpDir,
            emptyOutDir: false,
            minify: false,
            cssMinify: false,
            sourcemap: false,
            reportCompressedSize: false,
            modulePreload: false,
            cssCodeSplit: false,
            assetsDir: '',
            [bundlerKey]: {
              input: { '__design-css-noop': cssEntryId },
              output: {
                format: 'es',
                entryFileNames: '[name].js',
                assetFileNames: 'hst-[name]-[hash][extname]',
              },
            },
          },
        })
        await rm(join(tmpDir, '__design-css-noop.js'), { force: true }).catch(() => {})
        const cssOutputs = (Array.isArray(cssRes) ? cssRes : [cssRes]).flatMap((r: any) => r?.output ?? [])
        const emittedCss = cssOutputs.find((o: any) => o.type === 'asset' && typeof o.fileName === 'string' && o.fileName.endsWith('.css'))
        if (emittedCss) {
          cssFile = emittedCss.fileName
          assetFiles = cssOutputs
            .filter((o: any) => o.type === 'asset' && typeof o.fileName === 'string' && o.fileName !== cssFile)
            .map((o: any) => o.fileName)
            .sort()
        }
      } catch {
        cssFile = undefined
        assetFiles = undefined
      }
    }
    await writeFile(join(tmpDir, 'manifest.json'), JSON.stringify({
      specToFile,
      nmPathToFile,
      files,
      preloadFiles,
      staticDeps,
      ...(cssFile ? { cssFile } : {}),
      ...(assetFiles?.length ? { assetFiles } : {}),
    }))
    await writeFile(join(tmpDir, '.ready'), 'ok')
    try {
      await rename(tmpDir, finalDir)
    } catch {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
    const loaded = loadVendorFromDisk(opts.vendorRoot, opts.key)
    if (loaded) opts.onReady(loaded)
    void evictVendorCache(opts.vendorRoot, opts.key)
  } catch {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    opts.onDisable(opts.key)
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
        const vendorKey = computeVendorKey('vendor-v5', root, base, String(viteMod.version ?? ''))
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
    ? (!configOrDepsChanged && state!.vendor ? state!.vendor.key : computeVendorKey('vendor-v5', root, base, String(viteMod.version ?? '')))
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
    const externalPlugin = createVendorExternalPlugin(vendorEntry, vendorPrefix, root, base, {
      allowVirtualImporters: false,
      injectModulePreload: true,
      useHookFilter: isRolldown,
    })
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
      let worker = options.state?.appWorker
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

type StorybookCoreLoc = {
  pkgDir: string
  entry: string
  common: string
  csfTools: string
  pkgPath: string
  override: string
  commonPreset: string
  assetsBrowser: string
}

function findStorybookCore(dirs: string[]): StorybookCoreLoc | undefined {
  for (const dir of dirs) {
    const pkg = join(dir, 'node_modules/storybook')
    const found: StorybookCoreLoc = {
      pkgDir: pkg,
      entry: join(pkg, 'dist/core-server/index.js'),
      common: join(pkg, 'dist/common/index.js'),
      csfTools: join(pkg, 'dist/csf-tools/index.js'),
      pkgPath: join(pkg, 'package.json'),
      override: join(pkg, 'dist/core-server/presets/common-override-preset.js'),
      commonPreset: join(pkg, 'dist/core-server/presets/common-preset.js'),
      assetsBrowser: join(pkg, 'assets/browser'),
    }
    if (existsSync(found.entry) && existsSync(found.pkgPath) && existsSync(found.override)) return found
  }
  return undefined
}

const SILENT_VITE_LOGGER = {
  info() {},
  warn() {},
  warnOnce() {},
  error(msg: string) {
    process.stderr.write(msg + '\n')
  },
  clearScreen() {},
  hasErrorLogged() { return false },
  hasWarned: false,
}

function createStorybookPreloadPlugin() {
  return {
    name: 'design-sb-preload',
    enforce: 'post' as const,
    transformIndexHtml(_html: string, ctx?: { bundle?: Record<string, any> }) {
      const bundle = ctx?.bundle
      if (!bundle) return []
      const chunks: Array<{ fileName: string; isEntry: boolean; imports: string[]; size: number }> = []
      const chunkMap = new Map<string, { fileName: string; isEntry: boolean; imports: string[]; size: number }>()
      for (const item of Object.values(bundle)) {
        if (!item || item.type !== 'chunk' || typeof item.fileName !== 'string') continue
        const entry = {
          fileName: item.fileName.replace(/^\.\//, ''),
          isEntry: Boolean(item.isEntry),
          imports: Array.isArray(item.imports) ? item.imports : [],
          size: typeof item.code === 'string' ? item.code.length : 0,
        }
        chunks.push(entry)
        chunkMap.set(entry.fileName, entry)
      }
      const preload = new Set<string>()
      for (const c of chunks) {
        if (!c.isEntry) continue
        for (const imp of c.imports) {
          const norm = typeof imp === 'string' ? imp.replace(/^\.\//, '') : ''
          if (norm && chunkMap.has(norm)) preload.add(norm)
        }
      }
      const nonEntry = chunks.filter(c => !c.isEntry && !preload.has(c.fileName))
      const totalNonEntryBytes = nonEntry.reduce((sum, c) => sum + c.size, 0)
      if (nonEntry.length <= 12 && totalNonEntryBytes <= 256 * 1024) {
        for (const c of nonEntry) preload.add(c.fileName)
      }
      return [...preload].sort().map(fileName => ({
        tag: 'link',
        attrs: { rel: 'modulepreload', crossorigin: '', href: './' + fileName },
        injectTo: 'head' as const,
      }))
    },
  }
}

type PreviewPresetRun = {
  root: string
  base: string
  changes?: FileChanges
  stories?: string[]
  argTypes?: string
  webpack: boolean
  captureOnly?: boolean
  vendorEntry?: VendorCacheEntry
  observeState?: GraphObserveState
  capturedConfig?: Record<string, any>
}

class CaptureConfigSentinel extends Error {
  constructor() {
    super('agentic-design-capture-config')
  }
}

// Applied after the project's own configuration, so its stories, addons and
// preview annotations keep resolving from the real config directory.
function previewPreset(run: PreviewPresetRun) {
  let changes = run.changes
  return {
    type: 'virtual',
    name: 'agentic-design-preview',
    ...(run.stories ? { stories: () => run.stories } : {}),
    ...(run.captureOnly ? { staticDirs: () => [] } : {}),
    previewAnnotations: (files: any[] = []) => {
      // `reactDocgen` is disabled below and explicit `options.args` supply their own argTypes,
      // so Storybook's 398 KB `entry-preview-argtypes` docgen extractor is dead weight.
      const filtered = files.filter(f => {
        const p = typeof f === 'string' ? f : (f && typeof f === 'object' ? (f.absolute ?? f.bare ?? '') : '')
        return !String(p).includes('entry-preview-argtypes')
      })
      return run.argTypes ? [...filtered, run.argTypes] : filtered
    },
    framework(value: any) {
      const framework = typeof value === 'string' ? { name: value } : value
      return framework?.name?.includes('vue')
        ? { ...framework, options: { ...framework.options, docgen: false } }
        : value
    },
    core: (value: any) => ({ ...value, disableTelemetry: true, disableProjectJson: true }),
    features: (value: any) => ({
      ...value,
      componentsManifest: false,
      docgenServer: false,
      experimentalLiveServerSnippets: false,
      menuOnboardingChecklist: false,
      sidebarOnboardingChecklist: false,
    }),
    typescript: (value: any) => ({ ...value, reactDocgen: false }),
    viteFinal(config: any, options?: any) {
      config.logLevel = 'silent'
      config.customLogger = SILENT_VITE_LOGGER
      config.build = {
        ...config.build,
        minify: false,
        cssMinify: false,
        sourcemap: false,
        reportCompressedSize: false,
        modulePreload: false,
        cssCodeSplit: false,
      }
      const isRolldown = Boolean(config.build.rolldownOptions)
      const bundlerKey = isRolldown ? 'rolldownOptions' : 'rollupOptions'
      config.build[bundlerKey] = {
        ...config.build[bundlerKey],
        treeshake: isRolldown,
      }
      if (
        config.mode !== 'development' &&
        !options?.features?.developmentModeForBuild &&
        config.define?.['process.env.NODE_ENV'] === undefined
      ) {
        config.define = {
          ...config.define,
          'process.env.NODE_ENV': JSON.stringify('production'),
        }
      }
      // Snapshot the clean Storybook Vite config before our per-build vendor plugins
      // or Storybook's post-viteFinal `enforce-build-options` plugin are attached.
      const cleanPlugins = filterPlugins(config.plugins, SB_INTERNAL_DROP_PLUGINS)
      run.capturedConfig = {
        ...config,
        build: {
          ...config.build,
          [bundlerKey]: { ...config.build[bundlerKey] },
        },
        plugins: cleanPlugins,
      }
      if (run.captureOnly) {
        throw new CaptureConfigSentinel()
      }
      const preloadPlugin = createStorybookPreloadPlugin()
      if (run.vendorEntry) {
        const externalPlugin = createVendorExternalPlugin(run.vendorEntry, '/__vendor/', run.root, run.base, {
          allowVirtualImporters: true,
          injectModulePreload: true,
        })
        config.plugins = [externalPlugin, ...cleanPlugins, preloadPlugin]
      } else if (run.observeState) {
        const observePlugin = createGraphVendorObservePlugin(run.root, run.base, run.observeState, isRolldown)
        config.plugins = [observePlugin, ...cleanPlugins, preloadPlugin]
      } else {
        config.plugins = [...cleanPlugins, preloadPlugin]
      }
      return config
    },
    // This list replaces the webpack builder's own presets. Use its CLI instead.
    webpack() {
      run.webpack = true
      throw new Error('Storybook uses webpack')
    },
    async storyIndexGenerator(pending: any) {
      const generator = await pending
      // The generator outlives one build. Apply each set of edits to it once.
      const edits = changes
      changes = undefined
      if (edits?.all) generator?.invalidateAll?.()
      else if (edits) {
        const path = (file: string) => file.startsWith('../') ? file : './' + file
        for (const file of edits.changed) generator?.invalidate?.(path(file), false)
        for (const file of edits.deleted) generator?.invalidate?.(path(file), true)
      }
      return generator
    },
  }
}

function createNoopChannel() {
  const emitter = new EventEmitter()
  return {
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    off: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
    addListener: emitter.addListener.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter),
    removeAllListeners: emitter.removeAllListeners.bind(emitter),
    last: () => undefined,
  }
}

function normalizeFileOrPath(spec: string): string {
  if (spec.startsWith('file://')) {
    try { return fileURLToPath(spec) } catch {}
  }
  return spec
}

function isViteBuilderRef(ref: string | undefined): boolean {
  if (!ref) return false
  const norm = normalizeFileOrPath(ref)
  return /(?:^|[/\\])@storybook[/\\]builder-vite(?:$|[/\\])/.test(norm)
}

function resolveFrameworkPresetPath(frameworkName: string, searchDirs: string[]): string | undefined {
  const candidate = normalizeFileOrPath(frameworkName)
  if (isAbsolute(candidate)) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
    for (const rel of ['dist/preset.js', 'preset.js', 'preset.mjs', 'preset.cjs']) {
      const p = join(candidate, rel)
      if (existsSync(p)) return p
    }
    const pkgJson = join(candidate, 'package.json')
    if (existsSync(pkgJson)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgJson, 'utf8'))
        if (pkg?.name) return createRequire(pkgJson).resolve(pkg.name + '/preset')
      } catch {}
    }
    return undefined
  }
  for (const dir of searchDirs) {
    const pkgAnchor = join(dir, 'package.json')
    if (!existsSync(pkgAnchor)) continue
    try {
      const req = createRequire(pkgAnchor)
      try { return req.resolve(candidate + '/preset') } catch {}
      const pkgJson = req.resolve(candidate + '/package.json')
      const pkgDir = dirname(pkgJson)
      for (const rel of ['dist/preset.js', 'preset.js', 'preset.mjs', 'preset.cjs']) {
        const p = join(pkgDir, rel)
        if (existsSync(p)) return p
      }
    } catch {}
  }
  return undefined
}

function resolveViteBuilderEntry(builderRef: string, searchDirs: string[]): string | undefined {
  const candidate = normalizeFileOrPath(builderRef)
  if (isAbsolute(candidate)) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
    for (const rel of ['dist/index.js', 'index.js', 'dist/index.mjs']) {
      const p = join(candidate, rel)
      if (existsSync(p)) return p
    }
    const pkgJson = join(candidate, 'package.json')
    if (existsSync(pkgJson)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgJson, 'utf8'))
        if (pkg?.name) return createRequire(pkgJson).resolve(pkg.name)
      } catch {}
    }
  }
  for (const dir of searchDirs) {
    const direct = join(dir, 'node_modules', '@storybook/builder-vite/dist/index.js')
    if (existsSync(direct)) return direct
    const pkgAnchor = join(dir, 'package.json')
    if (!existsSync(pkgAnchor)) continue
    try {
      return createRequire(pkgAnchor).resolve(candidate)
    } catch {}
  }
  return undefined
}

async function loadStoryIndexGeneratorCtor(coreLoc: StorybookCoreLoc): Promise<any> {
  try {
    // Storybook bundles `StoryIndexGenerator` into a dedicated `_node-chunks/chunk-*.js`
    // re-exported from `dist/core-server/index.js`. Importing that chunk directly avoids
    // evaluating the full core-server barrel (polka, chokidar, open-service, telemetry).
    const head = (await readFile(coreLoc.entry, 'utf8')).slice(0, 8192)
    const match = /import\s*\{[^}]*\bStoryIndexGenerator\b[^}]*\}\s*from\s*["'](\.\.\/_node-chunks\/[^"']+)["']/.exec(head)
    if (match) {
      const chunkPath = resolvePath(dirname(coreLoc.entry), match[1])
      if (existsSync(chunkPath)) {
        const mod = await import(pathToFileURL(chunkPath).href)
        if (typeof mod?.StoryIndexGenerator === 'function') return mod.StoryIndexGenerator
      }
    }
  } catch {}
  return undefined
}

async function ensureStorybookDirectState(
  coreLoc: StorybookCoreLoc,
  base: string,
  root: string,
  state: WarmState | undefined,
  useTempCore: boolean,
  needIndexer: boolean,
): Promise<StorybookDirectState | undefined> {
  if (!existsSync(coreLoc.common)) return undefined
  let direct = useTempCore ? state?.tempSbDirect : state?.sbDirect
  if (direct && direct.pkgDir !== coreLoc.pkgDir) direct = undefined

  const viteBuilderHint = findInModules([base, root], '@storybook/builder-vite/dist/index.js')
  const needCommon = !direct?.common
  const needCsf = needIndexer && !direct?.csfTools && existsSync(coreLoc.csfTools)
  const needIdx = needIndexer && !direct?.storyIndexGeneratorCtor
  const needBuilder = Boolean(viteBuilderHint && !direct?.builderCache.has(viteBuilderHint))

  if (needCommon || needCsf || needIdx || needBuilder) {
    const [commonMod, csfMod, idxCtor, builderMod] = await Promise.all([
      needCommon ? import(pathToFileURL(coreLoc.common).href).catch(() => undefined) : Promise.resolve(direct!.common),
      needCsf ? import(pathToFileURL(coreLoc.csfTools).href).catch(() => undefined) : Promise.resolve(direct?.csfTools),
      needIdx ? loadStoryIndexGeneratorCtor(coreLoc) : Promise.resolve(direct?.storyIndexGeneratorCtor),
      needBuilder ? import(pathToFileURL(viteBuilderHint!).href).catch(() => undefined) : Promise.resolve(undefined),
    ])
    if (!commonMod || typeof commonMod.loadMainConfig !== 'function' || typeof commonMod.loadAllPresets !== 'function') {
      return undefined
    }
    if (!direct) {
      direct = {
        pkgDir: coreLoc.pkgDir,
        common: commonMod,
        builderCache: new Map(),
        frameworkPresetCache: new Map(),
      }
      if (state) {
        if (useTempCore) state.tempSbDirect = direct
        else state.sbDirect = direct
      }
    }
    if (csfMod) direct.csfTools = csfMod
    if (idxCtor) direct.storyIndexGeneratorCtor = idxCtor
    if (viteBuilderHint && builderMod) direct.builderCache.set(viteBuilderHint, builderMod)
  }

  return direct
}

async function copyStaticDirsDirect(
  staticDirs: any[],
  output: string,
  configDir: string,
  assetsBrowserDir: string,
  common: any,
): Promise<void> {
  if (!staticDirs.length) return
  const skipPaths = new Set(['index.html', 'iframe.html', 'index.json', 'project.json'].map(f => resolvePath(output, f)))
  const normAssetsBrowser = resolvePath(assetsBrowserDir)
  for (const dir of staticDirs) {
    const specifier = typeof dir === 'string' ? dir : `${dir.from}:${dir.to}`
    const normalizedDir = isAbsolute(specifier)
      ? specifier
      : common.getDirectoryFromWorkingDir({ configDir, workingDir: process.cwd(), directory: specifier })
    const lastColon = normalizedDir.lastIndexOf(':')
    const isWinDriveOnly = process.platform === 'win32' && /^[a-zA-Z]:[\\/]/.test(normalizedDir) && lastColon === 1
    const splitIdx = lastColon !== -1 && !isWinDriveOnly ? lastColon : normalizedDir.length
    const rawFrom = normalizedDir.slice(0, splitIdx)
    const rawTo = normalizedDir.slice(splitIdx + 1)
    const staticPath = resolvePath(isAbsolute(rawFrom) ? rawFrom : './' + rawFrom)
    if (!existsSync(staticPath)) {
      throw new Error(`Failed to load static files, no such directory: ${staticPath}`)
    }
    const st = statSync(staticPath)
    const to = rawTo || (st.isFile() ? basename(staticPath) : '/')
    const targetDir = to.replaceAll('\\', '/').replace(/^\/?/, './')
    const targetEndpoint = targetDir.slice(1)
    const targetPath = join(output, targetEndpoint)
    if (staticPath === normAssetsBrowser && st.isDirectory()) {
      const files = (await readdir(staticPath, { withFileTypes: true }))
        .filter(e => e.isFile())
        .map(e => e.name)
      await linkOrCopyFiles(staticPath, targetPath, files)
      continue
    }
    await cp(staticPath, targetPath, {
      dereference: true,
      preserveTimestamps: true,
      filter: (_src, dest) => !skipPaths.has(resolvePath(dest)),
      recursive: true,
      force: true,
    })
  }
}

// Fast direct Vite preview-only build that bypasses `buildStaticStandalone`:
// - Never loads `@storybook/builder-manager` (saves ~98 ms!)
// - Never loads the full `core-server/index.js` barrel or `common-preset.js`
// - Avoids double `loadAllPresets`, open services, and duplicate root font copies
// - Runs `previewBuilder.build`, `writeIndexJson`, `staticDirs`, and vendor hardlinks in parallel
// Returns `'ok'` when handled, `'fallback'` when an incompatible/non-Vite config should use `buildStaticStandalone`.
async function buildStorybookPreviewDirect(opts: {
  coreLoc: StorybookCoreLoc
  root: string
  base: string
  configDir: string
  output: string
  storiesKey: string
  preset: PreviewPresetRun
  sbPkg: any
  state?: WarmState
  useTempCore: boolean
  configOrDepsChanged: boolean
  vendorEntry?: VendorCacheEntry
  cachedIndex?: any
}): Promise<'ok' | 'fallback'> {
  const {
    coreLoc, root, base, configDir, output, storiesKey, preset, sbPkg,
    state, useTempCore, configOrDepsChanged, vendorEntry, cachedIndex,
  } = opts
  const needIndexer = !preset.captureOnly || !cachedIndex
  const direct = await ensureStorybookDirectState(coreLoc, base, root, state, useTempCore, needIndexer)
  if (!direct) return 'fallback'
  const { common } = direct
  if (needIndexer && (!direct.storyIndexGeneratorCtor || typeof direct.csfTools?.loadCsf !== 'function')) {
    return 'fallback'
  }
  if (
    typeof common.normalizeStories !== 'function' ||
    typeof common.loadEnvs !== 'function' ||
    typeof common.getPreviewHeadTemplate !== 'function' ||
    typeof common.getPreviewBodyTemplate !== 'function' ||
    typeof common.getDirectoryFromWorkingDir !== 'function'
  ) {
    return 'fallback'
  }

  let mainConfig: any
  try {
    mainConfig = await common.loadMainConfig({ configDir, skipCache: configOrDepsChanged })
  } catch {
    return 'fallback'
  }
  if (!mainConfig || typeof mainConfig !== 'object' || typeof mainConfig.build === 'function') {
    return 'fallback'
  }

  const rawFramework = mainConfig.framework
  const frameworkName = typeof rawFramework === 'string' ? rawFramework : rawFramework?.name
  const rawBuilder = mainConfig.core?.builder
  const mainBuilderName = typeof rawBuilder === 'string' ? rawBuilder : rawBuilder?.name
  if (mainBuilderName && !isViteBuilderRef(mainBuilderName)) {
    return 'fallback'
  }

  const searchDirs = [...new Set([base, configDir, root])]
  let frameworkPresetPath: string | undefined
  let fwBuilder: string | undefined
  let fwRenderer: string | undefined
  if (frameworkName) {
    frameworkPresetPath = resolveFrameworkPresetPath(frameworkName, searchDirs)
    if (!frameworkPresetPath) return 'fallback'
    let fwPresetMod = direct.frameworkPresetCache.get(frameworkPresetPath)
    if (!fwPresetMod) {
      try {
        fwPresetMod = await import(pathToFileURL(frameworkPresetPath).href)
        direct.frameworkPresetCache.set(frameworkPresetPath, fwPresetMod)
      } catch {
        return 'fallback'
      }
    }
    if (typeof fwPresetMod.core === 'function') return 'fallback'
    fwBuilder = typeof fwPresetMod.core?.builder === 'string' ? fwPresetMod.core.builder : fwPresetMod.core?.builder?.name
    fwRenderer = typeof fwPresetMod.core?.renderer === 'string' ? fwPresetMod.core.renderer : undefined
  }

  const builderRef = mainBuilderName ?? fwBuilder
  if (!isViteBuilderRef(builderRef)) return 'fallback'

  const builderEntry = resolveViteBuilderEntry(builderRef!, searchDirs)
  if (!builderEntry) return 'fallback'
  let previewBuilder = direct.builderCache.get(builderEntry)
  if (!previewBuilder) {
    try {
      previewBuilder = await import(pathToFileURL(builderEntry).href)
      direct.builderCache.set(builderEntry, previewBuilder)
    } catch {
      return 'fallback'
    }
  }
  if (typeof previewBuilder?.build !== 'function') return 'fallback'

  const rendererRef = (typeof mainConfig.core?.renderer === 'string' ? mainConfig.core.renderer : undefined) ?? fwRenderer
  let resolvedRenderer: string | undefined
  if (rendererRef) {
    if (rendererRef.startsWith('file://')) {
      resolvedRenderer = normalizeFileOrPath(rendererRef)
    } else if (typeof common.resolveAddonName === 'function') {
      resolvedRenderer = common.resolveAddonName(configDir, rendererRef, { configDir, packageJson: sbPkg })
    } else {
      return 'fallback'
    }
  }

  const indexGenKey = `${base}\0${configDir}\0${storiesKey}`
  const StoryIndexGenerator = direct.storyIndexGeneratorCtor
  let existingIndexGen: any
  if (!preset.captureOnly) {
    const cachedGen = useTempCore ? state?.tempSbIndexGen : state?.sbIndexGen
    if (!configOrDepsChanged && cachedGen && cachedGen.key === indexGenKey) {
      existingIndexGen = cachedGen.generator
    } else {
      StoryIndexGenerator.clearFindMatchingFilesCache?.()
      if (state) {
        if (useTempCore) state.tempSbIndexGen = undefined
        else state.sbIndexGen = undefined
      }
    }
  }

  const csfIndexer = direct.csfTools?.loadCsf
    ? {
        test: common.STORY_FILE_TEST_REGEXP,
        createIndex: async (fileName: string, options: any) => {
          const code = await readFile(fileName, 'utf-8')
          if (code.trim().length === 0) return []
          return direct.csfTools.loadCsf(code, { ...options, fileName }).parse().indexInputs
        },
      }
    : undefined

  let indexGenPromise: Promise<any> | undefined
  const previewCommonPreset = {
    type: 'virtual',
    name: 'agentic-design-sb-common',
    core: async (existing: any) => ({
      ...existing,
      channelOptions: { ...(existing?.channelOptions ?? {}) },
      disableTelemetry: true,
      disableProjectJson: true,
      enableCrashReports: false,
    }),
    env: async () => {
      const { raw } = await common.loadEnvs({ production: true })
      return raw
    },
    features: async (existing: any) => ({
      ...existing,
      actions: true,
      babelRemoveBugfixes: false,
      backgrounds: true,
      componentsManifest: false,
      experimentalChunkedPreviewRuntime: false,
      experimentalLiveServerSnippets: false,
      controls: true,
      docgenServer: false,
      highlight: true,
      interactions: true,
      measure: true,
      outline: true,
      menuOnboardingChecklist: false,
      sidebarOnboardingChecklist: false,
      viewport: true,
    }),
    frameworkOptions: async (_: any, options: any) => {
      const cfg = await options.presets.apply('framework')
      return typeof cfg === 'string' ? {} : cfg === undefined ? null : cfg.options
    },
    logLevel: (previous: any, options: any) => previous || options.loglevel || 'error',
    previewHead: async (_base: any, { configDir: cfgDir, presets }: any) => {
      const interpolations = await presets.apply('env')
      return common.getPreviewHeadTemplate(cfgDir, interpolations)
    },
    previewBody: async (_base: any, { configDir: cfgDir, presets }: any) => {
      const interpolations = await presets.apply('env')
      return common.getPreviewBodyTemplate(cfgDir, interpolations)
    },
    resolvedReact: async (existing: any) => {
      try {
        return {
          ...existing,
          react: common.resolvePackageDir('react'),
          reactDom: common.resolvePackageDir('react-dom'),
        }
      } catch {
        return existing
      }
    },
    staticDirs: async (values: any[] = []) => [
      ...(existsSync(coreLoc.assetsBrowser)
        ? [{ from: coreLoc.assetsBrowser, to: '/sb-common-assets' }]
        : []),
      ...values,
    ],
    typescript: () => ({
      check: false,
      reactDocgen: false,
      reactDocgenTypescriptOptions: {
        shouldExtractLiteralValuesFromEnum: true,
        shouldRemoveUndefinedFromOptional: true,
        propFilter: (prop: any) => (prop.parent ? !/node_modules/.test(prop.parent.fileName) : true),
        savePropValueAsString: true,
      },
    }),
    ...(csfIndexer ? { csfIndexer, experimental_indexers: (existing: any[] = []) => [csfIndexer, ...(existing || [])] } : {}),
    storyIndexGenerator: async (_: any, options: any) => {
      if (preset.captureOnly && cachedIndex) {
        return {
          getIndex: async () => cachedIndex,
          invalidate() {},
          invalidateAll() {},
          onInvalidated() { return () => {} },
        }
      }
      if (existingIndexGen) return existingIndexGen
      if (!indexGenPromise) {
        indexGenPromise = (async () => {
          const workingDir = process.cwd()
          const cfgDir = options.configDir
          const stories = await options.presets.apply('stories')
          const normalizedStories = common.normalizeStories(stories, { configDir: cfgDir, workingDir })
          const [indexers, docs, features, storySorts] = await Promise.all([
            options.presets.apply('experimental_indexers', []),
            options.presets.apply('docs'),
            options.presets.apply('features'),
            options.presets.apply('storySorts', []),
          ])
          const generator = new StoryIndexGenerator(normalizedStories, {
            workingDir,
            configDir: cfgDir,
            indexers,
            docs,
            features,
            storySorts,
          })
          await generator.initialize()
          if (state && !preset.captureOnly) {
            if (useTempCore) state.tempSbIndexGen = { key: indexGenKey, generator }
            else state.sbIndexGen = { key: indexGenKey, generator }
          }
          return generator
        })()
      }
      return indexGenPromise
    },
  }

  const initialBuild = {
    ...(mainConfig.build ?? {}),
    test: {
      disableBlocks: true,
      disabledAddons: ['@storybook/addon-docs', '@storybook/addon-essentials/docs'],
      disableMDXEntries: true,
      disableAutoDocs: true,
      disableDocgen: true,
      disableSourcemaps: true,
      disableTreeShaking: true,
      esbuildMinify: true,
      ...(mainConfig.build?.test ?? {}),
    },
  }

  const resolvedConfigDir = resolvePath(configDir)
  const resolvedOutputDir = resolvePath(output)
  const channel = createNoopChannel()
  const baseOptions = {
    configDir: resolvedConfigDir,
    outputDir: resolvedOutputDir,
    configType: 'PRODUCTION' as const,
    basePath: '/',
    previewOnly: true,
    quiet: true,
    test: true,
    disableTelemetry: true,
    loglevel: 'error',
    packageJson: sbPkg,
    build: initialBuild,
    channel,
  }

  let presets: any
  let features: any
  let buildCfg: any
  try {
    presets = await common.loadAllPresets({
      corePresets: [
        previewCommonPreset,
        ...(previewBuilder.corePresets || []),
        ...(resolvedRenderer ? [resolvedRenderer] : []),
        ...(frameworkPresetPath ? [frameworkPresetPath] : []),
      ],
      overridePresets: [
        ...(previewBuilder.overridePresets || []),
        coreLoc.override,
        previewPreset(preset),
      ],
      ...baseOptions,
    })
    const [coreCfg, appliedFeatures, appliedBuild] = await Promise.all([
      presets.apply('core', {}),
      presets.apply('features'),
      presets.apply('build'),
    ])
    const effectiveBuilder = typeof coreCfg?.builder === 'string' ? coreCfg.builder : coreCfg?.builder?.name
    if (effectiveBuilder && !isViteBuilderRef(effectiveBuilder)) {
      return 'fallback'
    }
    features = appliedFeatures
    buildCfg = appliedBuild
  } catch (err) {
    if (err instanceof CaptureConfigSentinel) throw err
    return 'fallback'
  }

  process.env.STORYBOOK_CLI = 'true'
  ;(globalThis as any).FEATURES = features
  const fullOptions = {
    ...baseOptions,
    presets,
    features,
    build: buildCfg,
  }

  if (preset.captureOnly) {
    await previewBuilder.build({
      startTime: process.hrtime(),
      options: fullOptions,
    })
    return 'ok'
  }

  await mkdir(resolvedOutputDir, { recursive: true })
  const storyIndexGeneratorPromise = presets.apply('storyIndexGenerator')
  const writeIndexTask = (async () => {
    const gen = await storyIndexGeneratorPromise
    const storyIndex = await gen.getIndex()
    await writeFile(join(resolvedOutputDir, 'index.json'), JSON.stringify(storyIndex))
  })()
  const staticTask = (async () => {
    const appliedStaticDirs = await presets.apply('staticDirs')
    if (appliedStaticDirs?.length) {
      await copyStaticDirsDirect(appliedStaticDirs, resolvedOutputDir, resolvedConfigDir, coreLoc.assetsBrowser, common)
    }
  })()
  const vendorTask = vendorEntry ? copyVendorFiles(vendorEntry, resolvedOutputDir) : Promise.resolve()
  const previewTask = previewBuilder.build({
    startTime: process.hrtime(),
    options: fullOptions,
  })
  await Promise.all([previewTask, writeIndexTask, staticTask, vendorTask])
  return 'ok'
}

async function captureStorybookViteConfig(
  root: string,
  base: string,
  configDir: string,
  coreLoc: StorybookCoreLoc,
  sbPkg: any,
  vendorRoot: string,
  state?: WarmState,
  cachedIndex?: any,
): Promise<Record<string, any> | undefined> {
  const preset: PreviewPresetRun = {
    root,
    base,
    webpack: false,
    captureOnly: true,
  }
  const prevCwd = process.cwd()
  const prevRoot = process.env.STORYBOOK_PROJECT_ROOT
  const prevExitCode = process.exitCode
  const origStderrWrite = process.stderr.write.bind(process.stderr)
  process.stderr.write = ((_chunk: any, encoding?: any, cb?: any) => {
    if (typeof encoding === 'function') encoding()
    else if (typeof cb === 'function') cb()
    return true
  }) as typeof process.stderr.write
  process.env.STORYBOOK_PROJECT_ROOT = root
  process.env.STORYBOOK_DISABLE_TELEMETRY = '1'
  if (prevCwd !== base) process.chdir(base)
  let tmpOut: string | undefined
  try {
    // Fast direct capture: avoids core-server, builder-manager, tmpOut I/O, and StoryIndexGenerator.
    let status: 'ok' | 'fallback' = 'fallback'
    try {
      status = await buildStorybookPreviewDirect({
        coreLoc,
        root,
        base,
        configDir,
        output: base,
        storiesKey: '',
        preset,
        sbPkg,
        state,
        useTempCore: false,
        configOrDepsChanged: false,
        cachedIndex,
      })
    } catch (err) {
      if (err instanceof CaptureConfigSentinel) return preset.capturedConfig
      status = 'fallback'
    }
    if (status === 'ok') return preset.capturedConfig

    let sbCore = state?.sbCore
    if (!sbCore) {
      sbCore = await import(pathToFileURL(coreLoc.entry).href)
      if (state) state.sbCore = sbCore
    }
    if (typeof sbCore.buildStaticStandalone !== 'function') return undefined
    await mkdir(vendorRoot, { recursive: true, mode: 0o700 })
    tmpOut = join(vendorRoot, '.tmp-sbcfg-' + randomBytes(6).toString('hex'))
    await sbCore.buildStaticStandalone({
      configDir,
      overridePresets: [coreLoc.override, previewPreset(preset)],
      outputDir: tmpOut,
      previewOnly: true,
      quiet: true,
      test: true,
      disableTelemetry: true,
      loglevel: 'error',
      packageJson: sbPkg,
    })
  } catch (err) {
    if (!(err instanceof CaptureConfigSentinel)) return undefined
  } finally {
    process.stderr.write = origStderrWrite
    process.exitCode = prevExitCode
    if (prevRoot === undefined) delete process.env.STORYBOOK_PROJECT_ROOT
    else process.env.STORYBOOK_PROJECT_ROOT = prevRoot
    if (prevCwd !== base && existsSync(prevCwd)) process.chdir(prevCwd)
    if (tmpOut) await rm(tmpOut, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }).catch(() => {})
  }
  return preset.capturedConfig
}

// Storybook drops an argument from the URL when it does not know its type. A
// story names only the arguments that it sets, and this build leaves out the
// component's documentation. The option's own values have the right types.
async function writeArgTypes(dir: string, args: Options['args']) {
  if (!args || !Object.keys(args).length) return undefined
  const types = Object.entries(args).map(([name, value]) => [name, { type: { name: typeof value } }])
  const file = join(dir, '.design-args-' + randomBytes(6).toString('hex') + '.mjs')
  await writeFile(file, `export const argTypes = ${JSON.stringify(Object.fromEntries(types))}\n`, { flag: 'wx' })
  return file
}

function computeStorybookVendorKey(
  root: string,
  base: string,
  configDir: string,
  sbPkgPath: string,
  viteVersion: string,
  useTempCore: boolean,
): string {
  const extraFiles: Array<{ path: string; label: string }> = [
    { path: sbPkgPath, label: 'SB:package.json' },
    ...listConfigFiles(configDir).map(p => ({ path: p, label: 'CFG:' + basename(p) })),
  ]
  const extraTag = useTempCore ? 'temp' : relative(base, configDir).replaceAll('\\', '/')
  return computeVendorKey('sb-vendor-v5', root, base, viteVersion, extraFiles, extraTag)
}

export async function buildStorybookFast(
  root: string,
  base: string,
  output: string,
  opts: {
    configDir?: string
    stories?: string[]
    args?: Options['args']
    state?: WarmState
    changes?: FileChanges
    useTempCore?: boolean
    cacheDir?: string
  } = {},
): Promise<void> {
  const coreLoc = findStorybookCore([base, root])
  const prevRoot = process.env.STORYBOOK_PROJECT_ROOT
  const cli = () => runBuildCommandAsync(
    executable(root, base, 'storybook'),
    [
      'build', '--preview-only', '--quiet', '--output-dir', output,
      ...(opts.configDir ? ['--config-dir', relative(base, opts.configDir)] : []),
    ],
    { cwd: base, env: cleanEnv({ STORYBOOK_PROJECT_ROOT: root }) },
  )
  if (!coreLoc) return void await cli()

  const state = opts.state
  if (state?.sbVendorPending) await state.sbVendorPending

  const resolvedConfigDir = opts.configDir ?? join(base, '.storybook')
  const hasArgs = Boolean(opts.args && Object.keys(opts.args).length)
  const storiesKey = opts.stories ? JSON.stringify([...opts.stories].sort()) : ''
  const viteEntry = findInModules([base, root], 'vite/dist/node/index.js')

  const configOrDepsChanged = !opts.changes || opts.changes.all ||
    [...opts.changes.changed, ...opts.changes.deleted].some(f => {
      const norm = f.replaceAll('\\', '/')
      return VENDOR_INVALIDATING.test(norm) || /(?:^|\/)\.storybook(?:\/|$)/.test(norm)
    })
  if (configOrDepsChanged && state) {
    state.sbVendor = undefined
    state.sbVendorDisabledKey = undefined
  }

  const allowVendor = Boolean(state && viteEntry)
  const vendorRoot = allowVendor ? sharedWorkspaceVendorDir(root, opts.cacheDir) : undefined
  const viteVersion = allowVendor ? viteVersionFromEntry(viteEntry, state && state.viteEntry === viteEntry ? state.viteMod : undefined) : ''
  const vendorKey = allowVendor
    ? (!configOrDepsChanged && state!.sbVendor
        ? state!.sbVendor.key
        : computeStorybookVendorKey(root, base, resolvedConfigDir, coreLoc.pkgPath, viteVersion, Boolean(opts.useTempCore)))
    : undefined

  let vendorEntry: VendorCacheEntry | undefined
  if (allowVendor && vendorRoot && vendorKey && state!.sbVendorDisabledKey !== vendorKey) {
    vendorEntry = state!.sbVendor?.key === vendorKey ? state!.sbVendor : loadVendorFromDisk(vendorRoot, vendorKey)
    if (vendorEntry) state!.sbVendor = vendorEntry
  }

  const canWarmBypass = Boolean(
    !opts.useTempCore &&
    !hasArgs &&
    state?.sbWarm &&
    state.sbWarm.base === base &&
    state.sbWarm.configDir === resolvedConfigDir &&
    state.sbWarm.storiesKey === storiesKey &&
    opts.changes && !opts.changes.all &&
    opts.changes.deleted.length === 0 &&
    !opts.changes.changed.some(f => {
      const norm = f.replaceAll('\\', '/')
      return VENDOR_INVALIDATING.test(norm) || SB_BYPASS_BLOCKING.test(norm)
    }) &&
    existsSync(join(state.sbWarm.staticSourceDir, 'index.json')),
  )

  const start = performance.now()
  let exitCode: number | null = 0

  // Fast path: component/CSS/util edit on warm Storybook — bypass buildStaticStandalone
  // and run Vite directly with the captured Storybook config + persistent __vendor/.
  if (canWarmBypass && state?.sbWarm) {
    const sbWarm = state.sbWarm
    let bypassed = false
    try {
      forgetVueTypes([base], editedFiles(base, opts.changes))
      await withStdoutToStderr(async () => {
        let viteMod = state.viteEntry === sbWarm.viteEntry ? state.viteMod : undefined
        if (!viteMod) {
          viteMod = await import(pathToFileURL(sbWarm.viteEntry).href)
          state.viteMod = viteMod
          state.viteEntry = sbWarm.viteEntry
        }
        const cleanPlugins = filterPlugins(sbWarm.viteConfig.plugins, SB_INTERNAL_DROP_PLUGINS)
        const outDirPlugin = {
          name: 'design-sb-outdir',
          enforce: 'post' as const,
          config: () => ({ build: { outDir: output, emptyOutDir: false } }),
          configEnvironment: (name: string) => name === 'client' ? { build: { outDir: output, emptyOutDir: false } } : null,
        }
        const warmPlugins: any[] = []
        if (vendorEntry) {
          warmPlugins.push(createVendorExternalPlugin(vendorEntry, '/__vendor/', root, base, {
            allowVirtualImporters: true,
            injectModulePreload: true,
          }))
        }
        warmPlugins.push(...cleanPlugins, outDirPlugin, createStorybookPreloadPlugin())

        const prevCwd = process.cwd()
        process.env.STORYBOOK_PROJECT_ROOT = root
        process.env.STORYBOOK_DISABLE_TELEMETRY = '1'
        if (prevCwd !== base) process.chdir(base)
        // Overlap static/vendor hard-linking with Vite bundling; `emptyOutDir: false`
        // and `publicDir: false` keep their output paths disjoint (`iframe.html` + `assets/*`
        // vs static assets + `__vendor/*`).
        const ioTask = Promise.all([
          linkOrCopyFiles(sbWarm.staticSourceDir, output, sbWarm.staticFiles),
          vendorEntry ? copyVendorFiles(vendorEntry, output) : Promise.resolve(),
        ])
        try {
          await Promise.all([
            viteMod.build({
              ...sbWarm.viteConfig,
              publicDir: false,
              logLevel: 'silent',
              build: {
                ...sbWarm.viteConfig.build,
                outDir: output,
                emptyOutDir: false,
              },
              plugins: warmPlugins,
            }),
            ioTask,
          ])
        } catch (err) {
          await ioTask.catch(() => {})
          throw err
        } finally {
          if (prevRoot === undefined) delete process.env.STORYBOOK_PROJECT_ROOT
          else process.env.STORYBOOK_PROJECT_ROOT = prevRoot
          if (prevCwd !== base && existsSync(prevCwd)) process.chdir(prevCwd)
        }
        if (!existsSync(join(output, 'iframe.html')) || !existsSync(join(output, 'index.json'))) {
          throw new Error('Warm Storybook bypass produced incomplete output')
        }
        bypassed = true
      })
    } catch {
      state.sbWarm = undefined
      await emptyDir(output)
    }
    if (bypassed) {
      recordBuildTiming('storybook', 'build', 5, ['--preview-only', '--quiet'], start, 0)
      return
    }
  }

  const argTypes = await writeArgTypes(dirname(output), opts.args)
  const shouldObserve = Boolean(allowVendor && !vendorEntry && vendorRoot && vendorKey && state!.sbVendorDisabledKey !== vendorKey)
  const observeState: GraphObserveState | undefined = shouldObserve ? { frontier: [] } : undefined
  const preset: PreviewPresetRun = {
    root,
    base,
    changes: opts.changes,
    stories: opts.stories,
    argTypes,
    webpack: false,
    vendorEntry,
    observeState,
  }
  try {
    if (state) state.sbWarm = undefined
    forgetVueTypes([base], editedFiles(base, opts.changes))
    await withStdoutToStderr(async () => {
      let sbPkg = opts.useTempCore ? state?.tempSbPkg : state?.sbPkg
      if (!sbPkg) {
        sbPkg = JSON.parse(await readFile(coreLoc.pkgPath, 'utf8'))
        if (state) {
          if (opts.useTempCore) state.tempSbPkg = sbPkg
          else state.sbPkg = sbPkg
        }
      }
      const prevCwd = process.cwd()
      const prevExitCode = process.exitCode
      process.env.STORYBOOK_PROJECT_ROOT = root
      process.env.STORYBOOK_DISABLE_TELEMETRY = '1'
      if (prevCwd !== base) process.chdir(base)
      let vendorCopied = false
      try {
        const directStatus = await buildStorybookPreviewDirect({
          coreLoc,
          root,
          base,
          configDir: resolvedConfigDir,
          output,
          storiesKey,
          preset,
          sbPkg,
          state,
          useTempCore: Boolean(opts.useTempCore),
          configOrDepsChanged,
          vendorEntry,
        })
        if (directStatus === 'ok') {
          vendorCopied = Boolean(vendorEntry)
        } else {
          let sbCore = opts.useTempCore ? state?.tempSbCore : state?.sbCore
          if (!sbCore) {
            sbCore = await import(pathToFileURL(coreLoc.entry).href)
            if (state) {
              if (opts.useTempCore) state.tempSbCore = sbCore
              else state.sbCore = sbCore
            }
          }
          if (typeof sbCore.buildStaticStandalone !== 'function') {
            throw Object.assign(new Error('Storybook core-server missing buildStaticStandalone'), { fallbackCli: true })
          }
          await sbCore.buildStaticStandalone({
            configDir: resolvedConfigDir,
            overridePresets: [coreLoc.override, previewPreset(preset)],
            outputDir: output,
            previewOnly: true,
            quiet: true,
            test: true,
            disableTelemetry: true,
            loglevel: 'error',
            packageJson: sbPkg,
          })
        }
      } finally {
        process.exitCode = prevExitCode
        if (prevRoot === undefined) delete process.env.STORYBOOK_PROJECT_ROOT
        else process.env.STORYBOOK_PROJECT_ROOT = prevRoot
        if (prevCwd !== base && existsSync(prevCwd)) process.chdir(prevCwd)
      }
      const canCaptureWarm = Boolean(
        state && !opts.useTempCore && !hasArgs && preset.capturedConfig && viteEntry && existsSync(join(output, 'index.json')),
      )
      const [, staticFiles] = await Promise.all([
        vendorEntry && !vendorCopied ? copyVendorFiles(vendorEntry, output) : Promise.resolve(),
        canCaptureWarm ? listStaticFiles(output) : Promise.resolve(undefined),
      ])
      if (canCaptureWarm && staticFiles && state && preset.capturedConfig && viteEntry) {
        let staticSourceDir = output
        if (vendorRoot && vendorKey && !opts.stories && canShareStorybookStatic(output)) {
          const staticHash = computeStorybookStaticHash(base, resolvedConfigDir, storiesKey)
          const staticKey = vendorKey + '-sbstatic-' + staticHash
          const snapDir = await saveStorybookStaticToDisk(vendorRoot, staticKey, output, staticFiles).catch(() => undefined)
          if (snapDir) staticSourceDir = snapDir
        }
        state.sbWarm = {
          base,
          configDir: resolvedConfigDir,
          storiesKey,
          viteConfig: preset.capturedConfig,
          viteEntry,
          staticSourceDir,
          staticFiles,
        }
      }
      if (shouldObserve && observeState && observeState.frontier.length > 0 && state && vendorRoot && vendorKey && viteEntry) {
        const extraPlugins = pickNamedPlugins(
          preset.capturedConfig?.plugins,
          new Set(['storybook:external-globals-plugin', 'storybook:react-dedupe']),
        )
        const pending = (async () => {
          let viteMod = state.viteEntry === viteEntry ? state.viteMod : undefined
          if (!viteMod) {
            viteMod = await import(pathToFileURL(viteEntry).href)
            state.viteMod = viteMod
            state.viteEntry = viteEntry
          }
          await prebundleGraphVendor(viteMod, base, {
            mode: observeState.capturedMode || 'production',
            define: observeState.capturedDefine,
            resolve: preset.capturedConfig?.resolve,
            extraPlugins,
            vendorRoot,
            key: vendorKey,
            frontier: observeState.frontier,
            onReady: entry => { state.sbVendor = entry },
            onDisable: key => { state.sbVendorDisabledKey = key },
          })
        })().catch(() => {}).finally(() => {
          if (state.sbVendorPending === pending) state.sbVendorPending = undefined
        })
        state.sbVendorPending = pending
      }
    })
  } catch (error) {
    if (preset.webpack || (error as { fallbackCli?: boolean })?.fallbackCli) {
      exitCode = null
      await cli()
      return
    }
    exitCode = 1
    throw error
  } finally {
    if (argTypes) await rm(argTypes, { force: true })
    if (exitCode !== null) {
      recordBuildTiming('storybook', 'build', 5, ['--preview-only', '--quiet'], start, exitCode)
    }
  }
}

export async function destroyWarmHistoire(h?: WarmHistoire) {
  if (!h) return
  await h.collector?.destroy?.().catch(() => {})
  await h.server?.close?.().catch(() => {})
}

// Acquire a cross-process lock file inside cacheDir to prevent parallel
// cold installs of the same shared temporary Storybook harness.
async function withFileLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 300_000
  while (true) {
    try {
      mkdirSync(lockPath)
      break
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err
      // A build ends before this (scripts/limits.json), so the owner is gone.
      try {
        const info = await stat(lockPath)
        if (Date.now() - info.mtimeMs > 600_000) {
          await rm(lockPath, { recursive: true, force: true })
          continue
        }
      } catch {}
      if (Date.now() > deadline) throw new Error('Timed out waiting for temporary Storybook cache lock')
      await new Promise(r => setTimeout(r, 40))
    }
  }
  try {
    return await fn()
  } finally {
    await rm(lockPath, { recursive: true, force: true }).catch(() => {})
  }
}

export async function prepareTemporaryHarness(
  cacheDir: string | undefined,
  parentFallback: string,
  framework: Framework,
  frameworkDeps: Record<string, string>,
  installFn: (dir: string) => void,
): Promise<{ dir: string; cleanup: boolean }> {
  const dependencies: Record<string, string> = {
    ...storybookPackages(framework),
    vite: versions.vite,
    ...frameworkDeps,
  }
  if (framework === 'vue') dependencies['@vitejs/plugin-vue'] = versions.vue

  if (!cacheDir) {
    const dir = await mkdtemp(join(parentFallback, '.design-storybook-'))
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'design-temporary', private: true, type: 'module', dependencies }))
    installFn(dir)
    return { dir, cleanup: true }
  }

  const key = createHash('sha256')
    .update(JSON.stringify({ v: 1, node: process.versions.node, dependencies }))
    .digest('hex')
    .slice(0, 24)
  const root = join(cacheDir, 'temp-storybook')
  await mkdir(root, { recursive: true, mode: 0o700 })
  const dir = join(root, key)
  const ready = join(dir, '.ready')
  if (existsSync(ready) && existsSync(join(dir, 'node_modules'))) {
    return { dir, cleanup: false }
  }
  await withFileLock(join(root, key + '.lock'), async () => {
    if (existsSync(ready) && existsSync(join(dir, 'node_modules'))) return
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'design-temporary', private: true, type: 'module', dependencies }))
    installFn(dir)
    await writeFile(ready, 'ok')
  })
  return { dir, cleanup: false }
}

export async function buildTemporaryStorybookFast(
  root: string,
  base: string,
  pkg: Package,
  output: string,
  component: string,
  componentName: string,
  installFn: (dir: string) => void,
  opts: { cacheDir?: string; state?: WarmState; changes?: FileChanges; args?: Options['args'] } = {},
): Promise<void> {
  const framework = pkg.framework === 'vue' ? ['vue'] : ['react', 'react-dom']
  const frameworkDeps: Record<string, string> = {}
  for (const name of framework) {
    const file = [base, root].map(cwd => join(cwd, 'node_modules', name, 'package.json')).find(path => existsSync(path))
    if (!file) throw new Error('Missing framework ' + name)
    frameworkDeps[name] = JSON.parse(await readFile(file, 'utf8')).version
  }

  const harness = await prepareTemporaryHarness(opts.cacheDir, dirname(root), pkg.framework, frameworkDeps, installFn)
  const reuseConfig = Boolean(opts.state && !harness.cleanup)
  const compKey = `${base}\0${component}\0${componentName}`
  let configDir = opts.state?.tempConfigDir
  let cleanupConfig = !reuseConfig
  try {
    if (!configDir || opts.state?.tempHarnessDir !== harness.dir || opts.state?.tempComponentKey !== compKey || !existsSync(configDir)) {
      if (configDir && existsSync(configDir)) await rm(configDir, { recursive: true, force: true })
      configDir = join(harness.dir, '.sb-' + randomBytes(6).toString('hex'))
      await mkdir(configDir, { recursive: true })
      await writeFile(join(configDir, 'main.mjs'), storybookMain(pkg.framework, './Example.stories.js', { base, packages: framework }))
      await writeFile(join(configDir, 'Example.stories.js'), firstStory(componentName, join(base, component)))
      if (reuseConfig && opts.state) {
        opts.state.tempHarnessDir = harness.dir
        opts.state.tempConfigDir = configDir
        opts.state.tempComponentKey = compKey
      }
    }
    // The project's components compile here with the harness's own Vue.
    forgetVueTypes([base, harness.dir], editedFiles(root, opts.changes))
    await buildStorybookFast(harness.dir, harness.dir, output, {
      configDir,
      state: harness.cleanup ? undefined : opts.state,
      // The only story is the generated one, so every edit can affect it.
      changes: opts.changes && { all: true, changed: [], deleted: [] },
      args: opts.args,
      useTempCore: true,
      cacheDir: opts.cacheDir,
    })
  } finally {
    if (cleanupConfig && configDir) await rm(configDir, { recursive: true, force: true }).catch(() => {})
    if (harness.cleanup) await rm(harness.dir, { recursive: true, force: true }).catch(() => {})
  }
}

// Best-effort proactive pre-warming for persistent build workers.
// Pre-imports Vite, Storybook/Histoire modules, vite.config, and ready on-disk
// __vendor/ manifests before the first preview.build request arrives.
// Returns true when this worker is already hot-ready (sub-50ms first build),
// false when the explorer still requires a first real build to warm up.
export async function preloadExplorer(
  root: string,
  base: string,
  pkg: Package,
  options: Options,
  state: WarmState,
  cacheDir?: string,
): Promise<boolean> {
  try {
    let warmReady = false
    await withStdoutToStderr(async () => {
      const explorer = options.explorer ?? pkg.explorers[0]
      const vendorRoot = sharedWorkspaceVendorDir(root, cacheDir)
      const viteEntry = findInModules([base, root], 'vite/dist/node/index.js')
      const tasks: Promise<void>[] = []

      const viteReady: Promise<any> = viteEntry
        ? (state.viteEntry === viteEntry && state.viteMod
            ? Promise.resolve(state.viteMod)
            : import(pathToFileURL(viteEntry).href).then(mod => {
                state.viteMod = mod
                state.viteEntry = viteEntry
                return mod
              }).catch(() => undefined))
        : Promise.resolve(undefined)

      if (viteEntry) {
        if (explorer === 'app' || !explorer) {
          tasks.push((async () => {
            const viteMod = await viteReady
            if (!viteMod) return
            await preloadViteAppState(viteMod, viteEntry, root, base, state, cacheDir)
            if (explorer === 'app' && state.viteConfig && state.vendor) {
              warmReady = true
            }
          })().catch(() => {}))
        }

        // When a Storybook/Histoire package also has a Vite app view, pre-warm
        // the isolated app worker thread in parallel.
        if (pkg.application && explorer && explorer !== 'app' && options.useApp !== false && !options.screen) {
          tasks.push((async () => {
            if (!state.appWorker || !state.appWorker.isAlive()) {
              state.appWorker = new AppBuildWorker()
            }
            await state.appWorker.preload(viteEntry, root, base, cacheDir)
          })().catch(() => {}))
        }
      }

      if (explorer === 'storybook' || (!options.explorer && pkg.explorers.includes('storybook'))) {
        tasks.push((async () => {
          const coreLoc = findStorybookCore([base, root])
          if (!coreLoc) return
          if (!state.sbPkg) {
            state.sbPkg = JSON.parse(await readFile(coreLoc.pkgPath, 'utf8'))
          }
          const viteVersion = viteVersionFromEntry(viteEntry, state.viteEntry === viteEntry ? state.viteMod : undefined)
          const configDir = join(base, '.storybook')
          const key = computeStorybookVendorKey(root, base, configDir, coreLoc.pkgPath, viteVersion, false)
          const loaded = loadVendorFromDisk(vendorRoot, key)
          if (loaded) state.sbVendor = loaded

          const hasArgs = Boolean(options.args && Object.keys(options.args).length)
          const requestedOnly = (options.previewSettings as { stories?: string } | undefined)?.stories === 'requested'
          if (viteEntry && !hasArgs && !requestedOnly) {
            const staticHash = computeStorybookStaticHash(base, configDir, '')
            const staticSnap = loadStorybookStaticFromDisk(vendorRoot, key + '-sbstatic-' + staticHash)
            if (staticSnap) {
              if (
                !state.sbWarm ||
                state.sbWarm.base !== base ||
                state.sbWarm.configDir !== configDir ||
                state.sbWarm.staticSourceDir !== staticSnap.dir
              ) {
                let cachedIndex: any
                try {
                  cachedIndex = JSON.parse(await readFile(join(staticSnap.dir, 'index.json'), 'utf8'))
                } catch {}
                const capturedConfig = await captureStorybookViteConfig(
                  root,
                  base,
                  configDir,
                  coreLoc,
                  state.sbPkg,
                  vendorRoot,
                  state,
                  cachedIndex,
                )
                if (capturedConfig) {
                  state.sbWarm = {
                    base,
                    configDir,
                    storiesKey: '',
                    viteConfig: capturedConfig,
                    viteEntry,
                    staticSourceDir: staticSnap.dir,
                    staticFiles: staticSnap.staticFiles,
                  }
                }
              }
              await viteReady
              if (!state.sbVendor) {
                const refreshed = loadVendorFromDisk(vendorRoot, key)
                if (refreshed) state.sbVendor = refreshed
              }
              if (explorer === 'storybook' && state.sbWarm && state.sbVendor) {
                warmReady = true
              }
              return
            }
          }
          // Cold preload (no staticSnap yet): warm direct Storybook modules & Vite in parallel
          // without importing core-server or builder-manager.
          await Promise.all([
            ensureStorybookDirectState(coreLoc, base, root, state, false, true),
            viteReady,
          ])
        })().catch(() => {}))
      }

      await Promise.all(tasks)
    })
    return warmReady
  } catch {
    return false
  }
}

export async function cleanupWarmState(state: WarmState) {
  if (state.appWorker) await state.appWorker.close()
  if (state.histoire) await destroyWarmHistoire(state.histoire)
  if (state.tempConfigDir) await rm(state.tempConfigDir, { recursive: true, force: true }).catch(() => {})
}
