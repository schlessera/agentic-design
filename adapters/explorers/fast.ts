// Fast in-process preview builders shared by both one-shot adapter runs
// (including containers) and persistent native build workers.
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { copyFile, cp, link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, extname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { AppBuildWorker } from './vite-app-fast.ts'
export { AppBuildWorker }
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
  builderPresetSkippable?: Map<string, boolean>
}

export type RolldownStorybookStaticDir = {
  fromAbs: string
  toRel: string
}

export type RolldownStorybookStorySpec = {
  directory: string
  files: string
  titlePrefix: string
}

export type RolldownStorybookPlan = {
  root: string
  base: string
  configDir: string
  framework: 'react' | 'vue'
  mainFile: string
  previewFile?: string
  rendererEntryPreview: string
  vueEsmBundlerPath?: string
  storySpecs: RolldownStorybookStorySpec[]
  staticDirs: RolldownStorybookStaticDir[]
  frameworkOptions: Record<string, unknown>
  channelOptions: Record<string, unknown>
  docsOptions: Record<string, unknown>
  tagsOptions: Record<string, unknown>
  features: Record<string, unknown>
}

export type RolldownStorybookStaticIndex = {
  base: string
  configDir: string
  storiesKey: string
  indexJson: string
  storyFiles: Array<{ abs: string; importPath: string; exportOrder: string[] }>
  storiesMeta: Array<{ titlePrefix: string; files: string; directory: string; importPathMatcher: string }>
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
  sbRolldownPlan?: RolldownStorybookPlan
  sbRolldownDisabledKey?: string
  sbRolldownStatic?: RolldownStorybookStaticIndex
  viteMod?: any
  viteEntry?: string
  viteConfig?: CachedViteConfig
  rolldownMod?: any
  rolldownEntry?: string
  rolldownExpMod?: any
  pluginVueMod?: any
  pluginVueEntry?: string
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
const vueCompilerByBase = new Map<string, any>()

// Vue compiles `defineProps<Props>()` from the imported type, then keeps both
// the parsed component and that type for the life of the process. A one-shot
// build never notices. A reused process must drop them for every edited file.
export function forgetVueTypes(dirs: string[], files: string[]) {
  if (!files.length) return
  for (const dir of new Set(dirs)) {
    const cached = vueCompilerByBase.get(dir)
    if (cached) {
      cached.parseCache?.clear()
      for (const file of files) cached.invalidateTypeCache?.(file)
    }
  }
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
  'design-sb-prebuilt-runtime',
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
  preloadDynamicMatch?: RegExp,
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
    if (info.isEntry || (preloadDynamicMatch && preloadDynamicMatch.test(fileName))) stack.push(fileName)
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
        const cleanSource = source.replace(/[/\\]+$/, '')
        let mapped = lookupNm(cleanSource)
        if (!mapped && !JS_FILE_EXT.test(cleanSource)) {
          mapped = lookupNm(cleanSource + '.js') ?? lookupNm(cleanSource + '.mjs') ?? lookupNm(cleanSource + '/index.js')
        }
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
    id === '\0vite/preload-helper.js' || id === '\0commonjsHelpers.js' || id.startsWith(SB_RUNTIME_PREFIX)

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
    preloadDynamicMatch?: RegExp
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
    const { preloadFiles, staticDeps } = extractVendorStaticGraph(outputs, files, opts.preloadDynamicMatch)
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

const SB_RUNTIME_PREFIX = '/__vendor/sb-runtime/'
const SB_RUNTIME_CACHE_VERSION = 'sb-runtime-v4-'

type PrebuiltStorybookRuntimeInfo = {
  previewDir: string
  runtimeAbs: string
  runtimeAbsNorm: string
  runtimeReal: string
  runtimeRealNorm: string
  relFiles: string[]
  fingerprint: string
  lazyTestChunks?: Map<string, string>
}

type ActiveStorybookRuntime = {
  info: PrebuiltStorybookRuntimeInfo
  mode: 'optimized' | 'prebuilt'
  srcDir: string
  relFiles: string[]
}

const prebuiltStorybookRuntimeCache = new Map<string, PrebuiltStorybookRuntimeInfo | false>()
const optimizedStorybookRuntimeCache = new Map<string, { dir: string; files: string[] }>()
const sbRuntimePrebundleInflight = new Map<string, Promise<void>>()

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete',
  'else', 'do', 'yield', 'await', 'new', 'instanceof', 'export', 'default',
])

function isIdentStartCode(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36
}

function isIdentPartCode(c: number): boolean {
  return isIdentStartCode(c) || (c >= 48 && c <= 57)
}

function readQuotedString(code: string, start: number): { value: string; end: number } | undefined {
  const quote = code.charCodeAt(start)
  if (quote !== 34 && quote !== 39) return undefined
  let i = start + 1
  const len = code.length
  let hasEscape = false
  while (i < len) {
    const c = code.charCodeAt(i)
    if (c === 92) {
      if (i + 1 >= len) return undefined
      hasEscape = true
      i += 2
      continue
    }
    if (c === quote) {
      if (!hasEscape) return { value: code.slice(start + 1, i), end: i + 1 }
      let out = ''
      let j = start + 1
      while (j < i) {
        if (code.charCodeAt(j) === 92) { out += code[j + 1]; j += 2 }
        else { out += code[j]; j++ }
      }
      return { value: out, end: i + 1 }
    }
    if (c === 10 || c === 13) return undefined
    i++
  }
  return undefined
}

function skipWsAndComments(code: string, i: number): number {
  const len = code.length
  while (i < len) {
    const c = code.charCodeAt(i)
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 0xfeff) {
      i++
      continue
    }
    if (c === 47) {
      const next = code.charCodeAt(i + 1)
      if (next === 47) {
        const nl = code.indexOf('\n', i + 2)
        i = nl === -1 ? len : nl + 1
        continue
      }
      if (next === 42) {
        const end = code.indexOf('*/', i + 2)
        i = end === -1 ? len : end + 2
        continue
      }
    }
    break
  }
  return i
}

function scanModuleSpecifiers(code: string): { staticSpecs: string[]; dynamicSpecs: string[] } | undefined {
  const staticSpecs: string[] = []
  const dynamicSpecs: string[] = []
  const templateBraceDepths: number[] = []
  let braceDepth = 0
  let prevCanStartRegex = true
  let prevWasDot = false
  let i = 0
  const len = code.length

  while (i < len) {
    const c = code.charCodeAt(i)
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 0xfeff) {
      i++
      continue
    }
    if (c === 47) {
      const next = code.charCodeAt(i + 1)
      if (next === 47) {
        const nl = code.indexOf('\n', i + 2)
        i = nl === -1 ? len : nl + 1
        continue
      }
      if (next === 42) {
        const end = code.indexOf('*/', i + 2)
        i = end === -1 ? len : end + 2
        continue
      }
      if (prevCanStartRegex) {
        i++
        let inClass = false
        while (i < len) {
          const rc = code.charCodeAt(i)
          if (rc === 92) { i += 2; continue }
          if (rc === 91) { inClass = true; i++; continue }
          if (rc === 93) { inClass = false; i++; continue }
          if (rc === 47 && !inClass) { i++; break }
          if (rc === 10 || rc === 13) break
          i++
        }
        while (i < len && isIdentPartCode(code.charCodeAt(i))) i++
        prevCanStartRegex = false
        prevWasDot = false
        continue
      }
      prevCanStartRegex = true
      prevWasDot = false
      i++
      continue
    }
    if (c === 34 || c === 39) {
      const str = readQuotedString(code, i)
      if (!str) return undefined
      i = str.end
      prevCanStartRegex = false
      prevWasDot = false
      continue
    }
    if (c === 96) {
      i++
      let enteredExpr = false
      while (i < len) {
        const tc = code.charCodeAt(i)
        if (tc === 92) { i += 2; continue }
        if (tc === 96) { i++; break }
        if (tc === 36 && code.charCodeAt(i + 1) === 123) {
          templateBraceDepths.push(braceDepth)
          braceDepth++
          i += 2
          enteredExpr = true
          break
        }
        i++
      }
      prevCanStartRegex = enteredExpr
      prevWasDot = false
      continue
    }
    if (c === 123) {
      braceDepth++
      prevCanStartRegex = true
      prevWasDot = false
      i++
      continue
    }
    if (c === 125) {
      braceDepth = Math.max(0, braceDepth - 1)
      i++
      if (templateBraceDepths.length && templateBraceDepths[templateBraceDepths.length - 1] === braceDepth) {
        templateBraceDepths.pop()
        let enteredExpr = false
        while (i < len) {
          const tc = code.charCodeAt(i)
          if (tc === 92) { i += 2; continue }
          if (tc === 96) { i++; break }
          if (tc === 36 && code.charCodeAt(i + 1) === 123) {
            templateBraceDepths.push(braceDepth)
            braceDepth++
            i += 2
            enteredExpr = true
            break
          }
          i++
        }
        prevCanStartRegex = enteredExpr
        prevWasDot = false
        continue
      }
      prevCanStartRegex = false
      prevWasDot = false
      continue
    }
    if (isIdentStartCode(c)) {
      const start = i
      i++
      while (i < len && isIdentPartCode(code.charCodeAt(i))) i++
      const wordLen = i - start
      // Fast filter: only slice when length/first-char can match import, export, or a regex-prefix keyword.
      if (!prevWasDot && wordLen === 6 && c === 105 && code.startsWith('import', start)) {
        const next = skipWsAndComments(code, i)
        const nc = code.charCodeAt(next)
        if (nc === 40) {
          const argPos = skipWsAndComments(code, next + 1)
          const dynStr = readQuotedString(code, argPos)
          if (dynStr) dynamicSpecs.push(dynStr.value)
        } else if (braceDepth === 0 && nc !== 46) {
          const directStr = readQuotedString(code, next)
          if (directStr) {
            staticSpecs.push(directStr.value)
            i = directStr.end
            prevCanStartRegex = false
            prevWasDot = false
            continue
          }
          let j = next
          let clauseDepth = 0
          let found = false
          while (j < len) {
            j = skipWsAndComments(code, j)
            if (j >= len) break
            const jc = code.charCodeAt(j)
            if (jc === 59) break
            if (jc === 123) { clauseDepth++; j++; continue }
            if (jc === 125) { clauseDepth = Math.max(0, clauseDepth - 1); j++; continue }
            if (clauseDepth === 0 && isIdentStartCode(jc)) {
              const ws = j
              j++
              while (j < len && isIdentPartCode(code.charCodeAt(j))) j++
              if (j - ws === 4 && jc === 102 && code.startsWith('from', ws)) {
                const sp = skipWsAndComments(code, j)
                const spec = readQuotedString(code, sp)
                if (spec) {
                  staticSpecs.push(spec.value)
                  i = spec.end
                  found = true
                }
                break
              }
              continue
            }
            j++
          }
          if (found) {
            prevCanStartRegex = false
            prevWasDot = false
            continue
          }
        }
        prevCanStartRegex = false
        prevWasDot = false
        continue
      }
      if (!prevWasDot && braceDepth === 0 && wordLen === 6 && c === 101 && code.startsWith('export', start)) {
        const next = skipWsAndComments(code, i)
        const nc = code.charCodeAt(next)
        if (nc === 42 || nc === 123) {
          let j = next
          if (nc === 123) {
            j++
            while (j < len) {
              j = skipWsAndComments(code, j)
              if (j >= len) break
              const jc = code.charCodeAt(j)
              if (jc === 34 || jc === 39) {
                const s = readQuotedString(code, j)
                if (!s) break
                j = s.end
                continue
              }
              if (jc === 125) { j++; break }
              j++
            }
          } else {
            j++
            const afterStar = skipWsAndComments(code, j)
            if (code.startsWith('as', afterStar) && !isIdentPartCode(code.charCodeAt(afterStar + 2))) {
              j = skipWsAndComments(code, afterStar + 2)
              const jc = code.charCodeAt(j)
              if (jc === 34 || jc === 39) {
                const s = readQuotedString(code, j)
                if (s) j = s.end
              } else {
                while (j < len && isIdentPartCode(code.charCodeAt(j))) j++
              }
            }
          }
          j = skipWsAndComments(code, j)
          if (code.startsWith('from', j) && !isIdentPartCode(code.charCodeAt(j + 4))) {
            const sp = skipWsAndComments(code, j + 4)
            const spec = readQuotedString(code, sp)
            if (spec) {
              staticSpecs.push(spec.value)
              i = spec.end
              prevCanStartRegex = false
              prevWasDot = false
              continue
            }
          }
        }
        prevCanStartRegex = true
        prevWasDot = false
        continue
      }
      prevCanStartRegex = wordLen >= 2 && wordLen <= 10 && REGEX_PREV_KEYWORDS.has(code.slice(start, i))
      prevWasDot = false
      continue
    }
    prevWasDot = c === 46
    // Punctuators after which `/` begins a regex literal: ( [ { : ; , = ! ? & | + - * % ~ ^ < >
    prevCanStartRegex =
      c === 40 || c === 91 || c === 58 || c === 59 || c === 44 || c === 61 ||
      c === 33 || c === 63 || c === 38 || c === 124 || c === 43 || c === 45 ||
      c === 42 || c === 37 || c === 126 || c === 94 || c === 60 || c === 62
    i++
  }
  return { staticSpecs, dynamicSpecs }
}

function replaceExactOnce(src: string, target: string, replacement: string): string | undefined {
  const idx = src.indexOf(target)
  if (idx === -1 || src.indexOf(target, idx + 1) !== -1) return undefined
  return src.slice(0, idx) + replacement + src.slice(idx + target.length)
}

// Defer Storybook 11's eager `init_test()` (testing-library/dom, aria-query,
// html-entities, user-event, vitest/expect, chai — ~900 KB unminified) until a
// story actually runs a `play` function, wraps an action spy, or accesses
// `storybook/test` / `context.canvas` / `context.userEvent`.
// Strictly verified: every anchor must match exactly once across the inspected
// chunks, otherwise falls back to the unmodified runtime with zero changes.
function detectLazyTestPatches(fileContents: Map<string, string>): Map<string, string> | undefined {
  let mainRel: string | undefined
  let loadersRel: string | undefined
  let testRel: string | undefined

  for (const [rel, code] of fileContents) {
    if (!mainRel && code.includes('globalsNameReferenceMap = {') && code.includes('"storybook/test": test_exports,')) {
      mainRel = rel
    }
    if (!loadersRel && code.includes('var init_loaders = __esmMin((() => {\n\tinit_test();')) {
      loadersRel = rel
    }
    if (!testRel && code.includes('var init_preview = __esmMin((() => {\n\tinit_csf();\n\tinit_instrumenter();\n\tinit_test();')) {
      testRel = rel
    }
  }
  if (!mainRel || !loadersRel || !testRel) return undefined

  let mainCode: string | undefined = fileContents.get(mainRel)!
  mainCode = replaceExactOnce(mainCode, '\tinit_test();\n\tglobalsNameValueMap = {', '\tglobalsNameValueMap = {')
  if (!mainCode) return undefined
  mainCode = replaceExactOnce(mainCode, '"storybook/test": test_exports,', '"storybook/test": null,')
  if (!mainCode) return undefined
  mainCode = replaceExactOnce(
    mainCode,
    'globalThis[globalsNameReferenceMap[key]] = globalsNameValueMap[key];',
    `if (key === "storybook/test") {\n` +
    `\t\t\tlet __resolvedTest = false;\n` +
    `\t\t\tconst __resolveTest = () => {\n` +
    `\t\t\t\tif (!__resolvedTest) {\n` +
    `\t\t\t\t\t__resolvedTest = true;\n` +
    `\t\t\t\t\tinit_test();\n` +
    `\t\t\t\t\tObject.defineProperty(globalThis, globalsNameReferenceMap[key], { value: test_exports, writable: true, configurable: true, enumerable: true });\n` +
    `\t\t\t\t}\n` +
    `\t\t\t\treturn test_exports;\n` +
    `\t\t\t};\n` +
    `\t\t\tconst __lazyConfigure = (...args) => {\n` +
    `\t\t\t\tif (__resolvedTest || globalThis.__sbTestReady) return __resolveTest().configure(...args);\n` +
    `\t\t\t\t(globalThis.__sbPendingTestCfg ??= []).push(args);\n` +
    `\t\t\t};\n` +
    `\t\t\tglobalThis[globalsNameReferenceMap[key]] = new Proxy({}, {\n` +
    `\t\t\t\tget(_t, prop) {\n` +
    `\t\t\t\t\tif (prop === "configure" && !__resolvedTest && !globalThis.__sbTestReady) return __lazyConfigure;\n` +
    `\t\t\t\t\treturn Reflect.get(__resolveTest(), prop);\n` +
    `\t\t\t\t},\n` +
    `\t\t\t\thas(_t, prop) { return prop === "configure" ? true : Reflect.has(__resolveTest(), prop); },\n` +
    `\t\t\t\townKeys() { return Reflect.ownKeys(__resolveTest()); },\n` +
    `\t\t\t\tgetOwnPropertyDescriptor(_t, prop) { return Reflect.getOwnPropertyDescriptor(__resolveTest(), prop); },\n` +
    `\t\t\t});\n` +
    `\t\t\tif (!("__STORYBOOK_CREATE_MOCK_INSTANCE__" in globalThis)) {\n` +
    `\t\t\t\tObject.defineProperty(globalThis, "__STORYBOOK_CREATE_MOCK_INSTANCE__", {\n` +
    `\t\t\t\t\tconfigurable: true, enumerable: true,\n` +
    `\t\t\t\t\tget() { delete globalThis.__STORYBOOK_CREATE_MOCK_INSTANCE__; init_test(); return globalThis.__STORYBOOK_CREATE_MOCK_INSTANCE__; },\n` +
    `\t\t\t\t\tset(v) { Object.defineProperty(globalThis, "__STORYBOOK_CREATE_MOCK_INSTANCE__", { value: v, writable: true, configurable: true, enumerable: true }); }\n` +
    `\t\t\t\t});\n` +
    `\t\t\t}\n` +
    `\t\t} else { globalThis[globalsNameReferenceMap[key]] = globalsNameValueMap[key]; }`,
  )
  if (!mainCode) return undefined

  const loadersCode = replaceExactOnce(
    fileContents.get(loadersRel)!,
    'var init_loaders = __esmMin((() => {\n\tinit_test();',
    'var init_loaders = __esmMin((() => {',
  )
  if (!loadersCode) return undefined

  let testCode: string | undefined = fileContents.get(testRel)!
  testCode = replaceExactOnce(
    testCode,
    'function onMockCall(callback) {\n\tlisteners.add(callback);\n\treturn () => void listeners.delete(callback);\n}',
    `var __pendingMockListeners = new Set();\n` +
    `function onMockCall(callback) {\n` +
    `\tif (!listeners) { __pendingMockListeners.add(callback); return () => void __pendingMockListeners.delete(callback); }\n` +
    `\tlisteners.add(callback);\n` +
    `\treturn () => void listeners.delete(callback);\n` +
    `}`,
  )
  if (!testCode) return undefined
  testCode = replaceExactOnce(
    testCode,
    'listeners = /* @__PURE__ */ new Set();',
    'listeners = /* @__PURE__ */ new Set(__pendingMockListeners); __pendingMockListeners.clear();',
  )
  if (!testCode) return undefined
  testCode = replaceExactOnce(
    testCode,
    'var init_test = __esmMin((() => {',
    'var __testInited = false;\nvar init_test = __esmMin((() => {\n\t__testInited = true;',
  )
  if (!testCode) return undefined
  testCode = replaceExactOnce(
    testCode,
    '\tsb = { mock: () => {} };\n}));',
    '\tsb = { mock: () => {} };\n\tglobalThis.__sbTestReady = true;\n\tif (globalThis.__sbPendingTestCfg?.length) {\n\t\tfor (const a of globalThis.__sbPendingTestCfg.splice(0)) configure(...a);\n\t}\n}));',
  )
  if (!testCode) return undefined
  testCode = replaceExactOnce(
    testCode,
    'var init_preview = __esmMin((() => {\n\tinit_csf();\n\tinit_instrumenter();\n\tinit_test();',
    'var init_preview = __esmMin((() => {\n\tinit_csf();\n\tinit_instrumenter();',
  )
  if (!testCode) return undefined
  testCode = replaceExactOnce(
    testCode,
    'resetAllMocksLoader = ({ parameters }) => {',
    'resetAllMocksLoader = ({ parameters }) => {\n\t\tif (!__testInited) return;',
  )
  if (!testCode) return undefined
  testCode = replaceExactOnce(
    testCode,
    'if (isMockFunction(value)) {',
    'if (__testInited && isMockFunction(value)) {',
  )
  if (!testCode) return undefined
  testCode = replaceExactOnce(
    testCode,
    'const mock = fn(value);',
    'init_test(); const mock = fn(value);',
  )
  if (!testCode) return undefined
  testCode = replaceExactOnce(
    testCode,
    'enhanceContext = async (context) => {',
    `enhanceContext = async (context) => {\n` +
    `\t\tif (!context.playFunction && !__testInited) {\n` +
    `\t\t\tif (globalThis.HTMLElement && context.canvasElement instanceof globalThis.HTMLElement) {\n` +
    `\t\t\t\tlet __c;\n` +
    `\t\t\t\tconst __getC = () => (__c ?? (init_test(), __c = within(context.canvasElement)));\n` +
    `\t\t\t\tcontext.canvas = new Proxy({}, {\n` +
    `\t\t\t\t\tget(_t, p) { const r = __getC(); const v = Reflect.get(r, p, r); return typeof v === "function" ? v.bind(r) : v; },\n` +
    `\t\t\t\t\thas(_t, p) { return Reflect.has(__getC(), p); },\n` +
    `\t\t\t\t\townKeys() { return Reflect.ownKeys(__getC()); },\n` +
    `\t\t\t\t\tgetOwnPropertyDescriptor(_t, p) { return Reflect.getOwnPropertyDescriptor(__getC(), p); },\n` +
    `\t\t\t\t});\n` +
    `\t\t\t}\n` +
    `\t\t\tlet __u;\n` +
    `\t\t\tconst __getU = () => (__u ?? (init_test(), __u = instrument({ userEvent: uninstrumentedUserEvent.setup() }, { intercept: true, getKeys: (obj) => Object.keys(obj).filter((key) => key !== "eventWrapper") }).userEvent));\n` +
    `\t\t\tcontext.userEvent = new Proxy({}, {\n` +
    `\t\t\t\tget(_t, p) { const r = __getU(); const v = Reflect.get(r, p, r); return typeof v === "function" ? v.bind(r) : v; },\n` +
    `\t\t\t\thas(_t, p) { return Reflect.has(__getU(), p); },\n` +
    `\t\t\t\townKeys() { return Reflect.ownKeys(__getU()); },\n` +
    `\t\t\t\tgetOwnPropertyDescriptor(_t, p) { return Reflect.getOwnPropertyDescriptor(__getU(), p); },\n` +
    `\t\t\t});\n` +
    `\t\t\treturn;\n` +
    `\t\t}\n` +
    `\t\tinit_test();`,
  )
  if (!testCode) return undefined

  return new Map<string, string>([
    [mainRel, mainCode],
    [loadersRel, loadersCode],
    [testRel, testCode],
  ])
}

const LEADING_IMPORT_RE = /(?:[ \t]*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|\r?\n))*[ \t]*import\s+(?:[^;'"\n]*?\bfrom\s+)?(['"])([^'"\n]+)\1\s*;?[ \t]*(?:\r?\n|$)/y
const BODY_MAYBE_IMPORT_RE = /(?:^|[\s;{}])(?:import\s*(?:\(|['"]|[*{\w])|export\s*(?:\*|\{[^}]*\})\s*from\b)/

function scanModuleSpecifiersFast(code: string): { staticSpecs: string[]; dynamicSpecs: string[] } | undefined {
  let pos = 0
  const staticSpecs: string[] = []
  while (pos < code.length) {
    LEADING_IMPORT_RE.lastIndex = pos
    const m = LEADING_IMPORT_RE.exec(code)
    if (!m) break
    staticSpecs.push(m[2])
    pos = LEADING_IMPORT_RE.lastIndex
  }
  if (!BODY_MAYBE_IMPORT_RE.test(code.slice(pos))) {
    return { staticSpecs, dynamicSpecs: [] }
  }
  return scanModuleSpecifiers(code)
}

function computePreviewRuntimeStatKey(resolvedDir: string): string | undefined {
  try {
    const rtSt = statSync(join(resolvedDir, 'runtime.js'))
    if (!rtSt.isFile()) return undefined
    const hash = createHash('sha256')
    hash.update(SB_RUNTIME_CACHE_VERSION + '\0')
    hash.update(`runtime.js:${rtSt.size}:${rtSt.mtimeMs}\0`)
    const chunksDir = join(resolvedDir, '_chunks')
    if (existsSync(chunksDir)) {
      const names = readdirSync(chunksDir).sort()
      for (const name of names) {
        const st = statSync(join(chunksDir, name))
        if (st.isFile()) hash.update(`_chunks/${name}:${st.size}:${st.mtimeMs}\0`)
      }
    }
    return hash.digest('hex').slice(0, 20)
  } catch {
    return undefined
  }
}

function inspectPrebuiltStorybookRuntime(previewDir: string): PrebuiltStorybookRuntimeInfo | undefined {
  const resolvedDir = resolvePath(previewDir)
  const cached = prebuiltStorybookRuntimeCache.get(resolvedDir)
  if (cached !== undefined) return cached || undefined

  try {
    const runtimeAbs = join(resolvedDir, 'runtime.js')
    if (!existsSync(runtimeAbs) || !statSync(runtimeAbs).isFile()) {
      prebuiltStorybookRuntimeCache.set(resolvedDir, false)
      return undefined
    }
    const runtimeReal = realpathSync(runtimeAbs)
    const dirPrefix = resolvedDir.replaceAll('\\', '/') + '/'
    const visited = new Set<string>()
    const fileContents = new Map<string, string>()
    const queue = ['runtime.js']

    while (queue.length) {
      const rel = queue.pop()!
      if (visited.has(rel)) continue
      const full = resolvePath(resolvedDir, rel)
      const fullNorm = full.replaceAll('\\', '/')
      if (!fullNorm.startsWith(dirPrefix) || !existsSync(full) || !statSync(full).isFile()) {
        prebuiltStorybookRuntimeCache.set(resolvedDir, false)
        return undefined
      }
      visited.add(rel)
      const code = readFileSync(full, 'utf8')
      if (code.includes('process.env.NODE_ENV') && /\bprocess\.env\.NODE_ENV\b/.test(code)) {
        prebuiltStorybookRuntimeCache.set(resolvedDir, false)
        return undefined
      }
      const scanned = scanModuleSpecifiersFast(code)
      if (!scanned) {
        prebuiltStorybookRuntimeCache.set(resolvedDir, false)
        return undefined
      }
      for (const spec of scanned.dynamicSpecs) {
        if (!spec.startsWith('./') && !spec.startsWith('../')) {
          prebuiltStorybookRuntimeCache.set(resolvedDir, false)
          return undefined
        }
      }
      for (const spec of scanned.staticSpecs) {
        if (!spec.startsWith('./') && !spec.startsWith('../')) {
          prebuiltStorybookRuntimeCache.set(resolvedDir, false)
          return undefined
        }
        const targetAbs = resolvePath(dirname(full), spec)
        const targetNorm = targetAbs.replaceAll('\\', '/')
        if (!targetNorm.startsWith(dirPrefix)) {
          prebuiltStorybookRuntimeCache.set(resolvedDir, false)
          return undefined
        }
        const targetRel = relative(resolvedDir, targetAbs).replaceAll('\\', '/')
        if (!visited.has(targetRel)) queue.push(targetRel)
      }
      fileContents.set(rel, code)
    }

    const relFiles = ['runtime.js', ...[...visited].filter(f => f !== 'runtime.js').sort()]
    const lazyTestChunks = detectLazyTestPatches(fileContents)
    const hash = createHash('sha256')
    hash.update(SB_RUNTIME_CACHE_VERSION + (lazyTestChunks ? 'lazy1' : 'raw') + '\0')
    for (const rel of relFiles) {
      hash.update(rel + '\0')
      hash.update(fileContents.get(rel)!)
      hash.update('\0')
    }
    const info: PrebuiltStorybookRuntimeInfo = {
      previewDir: resolvedDir,
      runtimeAbs,
      runtimeAbsNorm: runtimeAbs.replaceAll('\\', '/'),
      runtimeReal,
      runtimeRealNorm: runtimeReal.replaceAll('\\', '/'),
      relFiles,
      fingerprint: hash.digest('hex').slice(0, 20),
      ...(lazyTestChunks ? { lazyTestChunks } : {}),
    }
    prebuiltStorybookRuntimeCache.set(resolvedDir, info)
    return info
  } catch {
    prebuiltStorybookRuntimeCache.set(resolvedDir, false)
    return undefined
  }
}

function loadOptimizedStorybookRuntimeFromDisk(
  vendorRoot: string,
  fingerprint: string,
): { dir: string; files: string[] } | undefined {
  const cacheId = vendorRoot + '\0' + fingerprint
  const mem = optimizedStorybookRuntimeCache.get(cacheId)
  if (mem) {
    if (existsSync(join(mem.dir, '.ready'))) return mem
    optimizedStorybookRuntimeCache.delete(cacheId)
  }
  const dir = join(vendorRoot, SB_RUNTIME_CACHE_VERSION + fingerprint)
  const ready = join(dir, '.ready')
  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(ready) || !existsSync(manifestPath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!parsed || !Array.isArray(parsed.files) || !parsed.files.includes('runtime.js')) return undefined
    for (const f of parsed.files) {
      if (typeof f !== 'string' || !existsSync(join(dir, f))) return undefined
    }
    const now = new Date()
    void utimes(dir, now, now).catch(() => {})
    const entry = { dir, files: parsed.files }
    optimizedStorybookRuntimeCache.set(cacheId, entry)
    return entry
  } catch {
    return undefined
  }
}

function resolveActiveStorybookRuntime(
  coreLoc: StorybookCoreLoc,
  vendorRoot?: string,
): ActiveStorybookRuntime | undefined {
  const previewDir = resolvePath(join(coreLoc.pkgDir, 'dist/preview'))
  if (vendorRoot && !prebuiltStorybookRuntimeCache.has(previewDir)) {
    const statKey = computePreviewRuntimeStatKey(previewDir)
    if (statKey) {
      const metaPath = join(vendorRoot, '.sb-rt-meta-' + statKey + '.json')
      if (existsSync(metaPath)) {
        try {
          const parsed = JSON.parse(readFileSync(metaPath, 'utf8'))
          if (parsed && typeof parsed.fingerprint === 'string' && Array.isArray(parsed.relFiles)) {
            const optimized = loadOptimizedStorybookRuntimeFromDisk(vendorRoot, parsed.fingerprint)
            if (optimized) {
              const runtimeAbs = join(previewDir, 'runtime.js')
              const runtimeReal = realpathSync(runtimeAbs)
              const info: PrebuiltStorybookRuntimeInfo = {
                previewDir,
                runtimeAbs,
                runtimeAbsNorm: runtimeAbs.replaceAll('\\', '/'),
                runtimeReal,
                runtimeRealNorm: runtimeReal.replaceAll('\\', '/'),
                relFiles: parsed.relFiles,
                fingerprint: parsed.fingerprint,
              }
              prebuiltStorybookRuntimeCache.set(previewDir, info)
              return { info, mode: 'optimized', srcDir: optimized.dir, relFiles: optimized.files }
            }
          }
        } catch {}
      }
    }
  }
  const info = inspectPrebuiltStorybookRuntime(previewDir)
  if (!info) return undefined
  if (vendorRoot) {
    const optimized = loadOptimizedStorybookRuntimeFromDisk(vendorRoot, info.fingerprint)
    if (optimized) {
      const statKey = computePreviewRuntimeStatKey(previewDir)
      if (statKey) {
        const metaPath = join(vendorRoot, '.sb-rt-meta-' + statKey + '.json')
        if (!existsSync(metaPath)) {
          void mkdir(vendorRoot, { recursive: true, mode: 0o700 })
            .then(() => writeFile(metaPath, JSON.stringify({ fingerprint: info.fingerprint, relFiles: info.relFiles })))
            .catch(() => {})
        }
      }
      return { info, mode: 'optimized', srcDir: optimized.dir, relFiles: optimized.files }
    }
  }
  return { info, mode: 'prebuilt', srcDir: info.previewDir, relFiles: info.relFiles }
}

async function copyPrebuiltStorybookRuntime(
  runtime: ActiveStorybookRuntime,
  output: string,
): Promise<void> {
  const dstDir = join(output, '__vendor', 'sb-runtime')
  if (runtime.mode === 'optimized' || !runtime.info.lazyTestChunks?.size) {
    await linkOrCopyFiles(runtime.srcDir, dstDir, runtime.relFiles)
    return
  }
  const patched = runtime.info.lazyTestChunks
  const dirs = new Set<string>([dstDir])
  for (const rel of runtime.relFiles) dirs.add(dirname(join(dstDir, rel)))
  await Promise.all([...dirs].map(dir => mkdir(dir, { recursive: true })))
  await Promise.all(runtime.relFiles.map(async rel => {
    const dst = join(dstDir, rel)
    const patchedCode = patched.get(rel)
    if (patchedCode !== undefined) {
      await writeFile(dst, patchedCode)
      return
    }
    const src = join(runtime.srcDir, rel)
    try { await link(src, dst) }
    catch (err: any) {
      if (err?.code === 'EEXIST') return
      await copyFile(src, dst)
    }
  }))
}

function createStorybookPrebuiltRuntimePlugin(runtime: ActiveStorybookRuntime, useHookFilter: boolean) {
  const { info } = runtime
  const target = { id: SB_RUNTIME_PREFIX + 'runtime.js', external: true as const }
  const handler = (source: string) => {
    if (
      source === 'storybook/internal/preview/runtime' ||
      source === info.runtimeAbs ||
      source === info.runtimeReal
    ) {
      return target
    }
    const norm = source.includes('\\') ? source.replaceAll('\\', '/') : source
    if (norm === info.runtimeAbsNorm || norm === info.runtimeRealNorm) {
      return target
    }
    if (norm.endsWith('/storybook/dist/preview/runtime.js')) {
      try {
        if (realpathSync(source) === info.runtimeReal) return target
      } catch {}
    }
    return null
  }
  return {
    name: 'design-sb-prebuilt-runtime',
    enforce: 'pre' as const,
    resolveId: useHookFilter
      ? { filter: { id: /preview[/\\]runtime(?:\.js)?$/ }, handler }
      : handler,
  }
}

function scheduleOptimizedStorybookRuntime(
  minifierMod: any,
  info: PrebuiltStorybookRuntimeInfo,
  vendorRoot: string,
): void {
  const cacheKey = SB_RUNTIME_CACHE_VERSION + info.fingerprint
  if (loadOptimizedStorybookRuntimeFromDisk(vendorRoot, info.fingerprint)) return
  const inflightKey = vendorRoot + '\0' + cacheKey
  if (sbRuntimePrebundleInflight.has(inflightKey)) return

  const task = (async () => {
    await mkdir(vendorRoot, { recursive: true, mode: 0o700 })
    const tmpDir = join(vendorRoot, '.tmp-sbrt-' + randomBytes(6).toString('hex'))
    const finalDir = join(vendorRoot, cacheKey)
    try {
      // Fast path (Vite 8 / Rolldown / OXC): minify each prebuilt chunk in parallel in Rust
      // (~45ms total, zero re-bundling!). Keeping the chunk split lets Chromium's V8
      // script streamer parse all chunks in parallel across background threads.
      if (typeof minifierMod?.minify === 'function') {
        const dirs = new Set<string>([tmpDir])
        for (const rel of info.relFiles) dirs.add(dirname(join(tmpDir, rel)))
        await Promise.all([...dirs].map(dir => mkdir(dir, { recursive: true })))
        let ok = true
        await Promise.all(info.relFiles.map(async rel => {
          const raw = info.lazyTestChunks?.get(rel) ?? await readFile(join(info.previewDir, rel), 'utf8')
          const res = await minifierMod.minify(rel, raw, { compress: true, mangle: true })
          if (!res || typeof res.code !== 'string' || (Array.isArray(res.errors) && res.errors.length > 0)) {
            ok = false
            return
          }
          await writeFile(join(tmpDir, rel), res.code)
        }))
        if (!ok) {
          await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
          return
        }
        await writeFile(join(tmpDir, 'manifest.json'), JSON.stringify({ files: info.relFiles }))
        await writeFile(join(tmpDir, '.ready'), 'ok')
        try {
          await rename(tmpDir, finalDir)
        } catch {
          await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
        }
        const statKey = computePreviewRuntimeStatKey(info.previewDir)
        if (statKey) {
          void writeFile(
            join(vendorRoot, '.sb-rt-meta-' + statKey + '.json'),
            JSON.stringify({ fingerprint: info.fingerprint, relFiles: info.relFiles }),
          ).catch(() => {})
        }
        void evictVendorCache(vendorRoot, cacheKey)
        return
      }

      if (typeof minifierMod?.build !== 'function') {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
        return
      }
      const viteMod = minifierMod
      const bundlerKey = viteMod.rolldownVersion ? 'rolldownOptions' : 'rollupOptions'
      const patchedByAbs = new Map<string, string>()
      if (info.lazyTestChunks) {
        for (const [rel, code] of info.lazyTestChunks) {
          const abs = resolvePath(info.previewDir, rel)
          patchedByAbs.set(abs, code)
          patchedByAbs.set(abs.replaceAll('\\', '/'), code)
          try {
            const real = realpathSync(abs)
            patchedByAbs.set(real, code)
            patchedByAbs.set(real.replaceAll('\\', '/'), code)
          } catch {}
        }
      }
      const plugins = patchedByAbs.size
        ? [{
            name: 'design-sb-runtime-lazy-test',
            enforce: 'pre' as const,
            load(id: string) {
              return patchedByAbs.get(id) ?? patchedByAbs.get(id.replaceAll('\\', '/')) ?? null
            },
          }]
        : []
      await viteMod.build({
        configFile: false,
        root: info.previewDir,
        base: './',
        mode: 'production',
        logLevel: 'silent',
        publicDir: false,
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
            input: { runtime: info.runtimeAbs },
            preserveEntrySignatures: 'allow-extension',
            treeshake: true,
            output: {
              format: 'es',
              entryFileNames: '[name].js',
              chunkFileNames: '[name]-[hash].js',
            },
          },
        },
      })
      const files = (await readdir(tmpDir)).filter(f => f.endsWith('.js')).sort()
      if (!files.includes('runtime.js')) {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
        return
      }
      const ordered = ['runtime.js', ...files.filter(f => f !== 'runtime.js')]
      await writeFile(join(tmpDir, 'manifest.json'), JSON.stringify({ files: ordered }))
      await writeFile(join(tmpDir, '.ready'), 'ok')
      try {
        await rename(tmpDir, finalDir)
      } catch {
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      }
      void evictVendorCache(vendorRoot, cacheKey)
    } catch {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    }
  })().finally(() => {
    if (sbRuntimePrebundleInflight.get(inflightKey) === task) {
      sbRuntimePrebundleInflight.delete(inflightKey)
    }
  })
  sbRuntimePrebundleInflight.set(inflightKey, task)
}

function createStorybookPreloadPlugin(prebuiltRuntime?: ActiveStorybookRuntime) {
  return {
    name: 'design-sb-preload',
    enforce: 'post' as const,
    transformIndexHtml(_html: string, ctx?: { bundle?: Record<string, any> }) {
      const tags: Array<{ tag: string; attrs: Record<string, string>; injectTo: 'head' | 'head-prepend' }> = [
        // Start fetching ./index.json in parallel with JS module evaluation so
        // PreviewWeb.getStoryIndexFromServer() resolves from cache immediately.
        {
          tag: 'link',
          attrs: { rel: 'preload', href: './index.json', as: 'fetch', crossorigin: '' },
          injectTo: 'head-prepend',
        },
      ]
      if (prebuiltRuntime) {
        for (const rel of prebuiltRuntime.relFiles) {
          tags.push({
            tag: 'link',
            attrs: { rel: 'modulepreload', crossorigin: '', href: SB_RUNTIME_PREFIX + rel },
            injectTo: 'head-prepend',
          })
        }
      }
      const bundle = ctx?.bundle
      if (!bundle) return tags
      type ChunkMeta = { fileName: string; isEntry: boolean; imports: string[]; dynamicImports: string[]; size: number }
      const chunks: ChunkMeta[] = []
      const chunkMap = new Map<string, ChunkMeta>()
      for (const item of Object.values(bundle)) {
        if (!item || item.type !== 'chunk' || typeof item.fileName !== 'string') continue
        const entry: ChunkMeta = {
          fileName: item.fileName.replace(/^\.\//, ''),
          isEntry: Boolean(item.isEntry),
          imports: Array.isArray(item.imports) ? item.imports.map((i: string) => i.replace(/^\.\//, '')) : [],
          dynamicImports: Array.isArray(item.dynamicImports) ? item.dynamicImports.map((i: string) => i.replace(/^\.\//, '')) : [],
          size: typeof item.code === 'string' ? item.code.length : 0,
        }
        chunks.push(entry)
        chunkMap.set(entry.fileName, entry)
      }
      const preload = new Set<string>()
      const addStaticClosure = (rootName: string, target: Set<string>) => {
        const stack = [rootName]
        while (stack.length) {
          const name = stack.pop()!
          if (target.has(name)) continue
          const meta = chunkMap.get(name)
          if (!meta) continue
          if (!meta.isEntry) target.add(name)
          for (const imp of meta.imports) {
            if (!target.has(imp) && chunkMap.has(imp)) stack.push(imp)
          }
        }
      }
      const entryAndStatic = new Set<string>()
      const directDynamicRoots = new Set<string>()
      for (const c of chunks) {
        if (!c.isEntry) continue
        entryAndStatic.add(c.fileName)
        addStaticClosure(c.fileName, preload)
      }
      for (const name of preload) entryAndStatic.add(name)
      for (const name of entryAndStatic) {
        const meta = chunkMap.get(name)
        if (!meta) continue
        for (const dyn of meta.dynamicImports) {
          if (chunkMap.has(dyn) && !preload.has(dyn)) directDynamicRoots.add(dyn)
        }
      }
      // React Storybook always dynamically imports `react-dom/client` via react-dom-shim;
      // always preload react-dom chunks even on large catalogs.
      for (const c of chunks) {
        if (!c.isEntry && /(?:^|\/)react-dom/i.test(c.fileName)) {
          addStaticClosure(c.fileName, preload)
        }
      }
      // On small/medium catalogs, preload direct dynamic story chunks + their static deps
      // (while leaving nested dynamic chunks such as sheet-presentation lazy).
      if (directDynamicRoots.size > 0 && directDynamicRoots.size <= 8) {
        const candidate = new Set<string>()
        for (const rootName of directDynamicRoots) addStaticClosure(rootName, candidate)
        let bytes = 0
        for (const name of candidate) {
          if (!preload.has(name)) bytes += chunkMap.get(name)?.size ?? 0
        }
        if (bytes <= 1_536 * 1024) {
          for (const name of candidate) preload.add(name)
        }
      } else {
        const nonEntry = chunks.filter(c => !c.isEntry && !preload.has(c.fileName))
        const totalNonEntryBytes = nonEntry.reduce((sum, c) => sum + c.size, 0)
        if (nonEntry.length <= 12 && totalNonEntryBytes <= 256 * 1024) {
          for (const c of nonEntry) preload.add(c.fileName)
        }
      }
      for (const fileName of [...preload].sort()) {
        tags.push({
          tag: 'link',
          attrs: { rel: 'modulepreload', crossorigin: '', href: './' + fileName },
          injectTo: 'head',
        })
      }
      return tags
    },
  }
}

type PreviewPresetRun = {
  root: string
  base: string
  configDir?: string
  changes?: FileChanges
  stories?: string[]
  argTypes?: string
  webpack: boolean
  captureOnly?: boolean
  prebuiltRuntime?: ActiveStorybookRuntime
  vendorEntry?: VendorCacheEntry
  observeState?: GraphObserveState
  capturedConfig?: Record<string, any>
  onVitePublicDir?: (dir: string | undefined) => void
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
      if (run.onVitePublicDir && run.configDir) {
        if (config.publicDir !== false && config.publicDir !== '') {
          const projectRoot = resolvePath(run.configDir, '..')
          const candidate = resolvePath(projectRoot, typeof config.publicDir === 'string' ? config.publicDir : 'public')
          run.onVitePublicDir(existsSync(candidate) ? candidate : undefined)
        } else {
          run.onVitePublicDir(undefined)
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
      const runtimePlugins = run.prebuiltRuntime
        ? [createStorybookPrebuiltRuntimePlugin(run.prebuiltRuntime, isRolldown)]
        : []
      const preloadPlugin = createStorybookPreloadPlugin(run.prebuiltRuntime)
      if (run.vendorEntry) {
        const externalPlugin = createVendorExternalPlugin(run.vendorEntry, '/__vendor/', run.root, run.base, {
          allowVirtualImporters: true,
          injectModulePreload: true,
        })
        config.plugins = [...runtimePlugins, externalPlugin, ...cleanPlugins, preloadPlugin]
      } else if (run.observeState) {
        const observePlugin = createGraphVendorObservePlugin(run.root, run.base, run.observeState, isRolldown)
        config.plugins = [...runtimePlugins, observePlugin, ...cleanPlugins, preloadPlugin]
      } else {
        config.plugins = [...runtimePlugins, ...cleanPlugins, preloadPlugin]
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

const BUILDER_VITE_PRESET_ALLOWED_KEYS = new Set(['optimizeViteDeps', 'staticDirs', 'viteCorePlugins', 'default'])

async function canSkipBuilderViteCorePreset(
  direct: StorybookDirectState,
  corePresets: any[] | undefined,
): Promise<boolean> {
  if (!Array.isArray(corePresets) || corePresets.length !== 1 || typeof corePresets[0] !== 'string') {
    return false
  }
  const ref = corePresets[0]
  const norm = normalizeFileOrPath(ref)
  if (!/(?:^|[/\\])@storybook[/\\]builder-vite[/\\]dist[/\\]preset\.js$/.test(norm)) return false
  direct.builderPresetSkippable ??= new Map()
  const cached = direct.builderPresetSkippable.get(norm)
  if (cached !== undefined) return cached
  try {
    const mod = await import(ref.startsWith('file://') ? ref : pathToFileURL(norm).href)
    const keys = Object.keys(mod)
    const ok = keys.length > 0 && keys.every(k => BUILDER_VITE_PRESET_ALLOWED_KEYS.has(k))
    direct.builderPresetSkippable.set(norm, ok)
    return ok
  } catch {
    direct.builderPresetSkippable.set(norm, false)
    return false
  }
}

// Fast direct Vite preview-only build that bypasses `buildStaticStandalone`:
// - Never loads `@storybook/builder-manager` (saves ~98 ms!)
// - Never loads the full `core-server/index.js` barrel or `common-preset.js`
// - Avoids double `loadAllPresets`, duplicate `loadConfigFromFile`, open services, and duplicate root font copies
// - Runs `previewBuilder.build`, `writeIndexJson`, `staticDirs`, runtime hardlinks, and vendor hardlinks in parallel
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
  prebuiltRuntime?: ActiveStorybookRuntime
  vendorEntry?: VendorCacheEntry
  cachedIndex?: any
}): Promise<'ok' | 'fallback'> {
  const {
    coreLoc, root, base, configDir, output, storiesKey, preset, sbPkg,
    state, useTempCore, configOrDepsChanged, prebuiltRuntime, vendorEntry, cachedIndex,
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
  const skipBuilderCorePreset = await canSkipBuilderViteCorePreset(direct, previewBuilder.corePresets)
  let resolveVitePublicDir!: (dir: string | undefined) => void
  const vitePublicDirPromise = skipBuilderCorePreset && !preset.captureOnly
    ? new Promise<string | undefined>(resolve => { resolveVitePublicDir = resolve })
    : undefined
  if (vitePublicDirPromise) {
    preset.configDir = resolvedConfigDir
    preset.onVitePublicDir = resolveVitePublicDir
  }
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
        ...(skipBuilderCorePreset ? [] : (previewBuilder.corePresets || [])),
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
    if (vitePublicDirPromise) {
      const vitePublicDir = await vitePublicDirPromise
      if (vitePublicDir) {
        await copyStaticDirsDirect([{ from: vitePublicDir, to: '/' }], resolvedOutputDir, resolvedConfigDir, coreLoc.assetsBrowser, common)
      }
    }
  })()
  const vendorTask = vendorEntry ? copyVendorFiles(vendorEntry, resolvedOutputDir) : Promise.resolve()
  const runtimeTask = prebuiltRuntime ? copyPrebuiltStorybookRuntime(prebuiltRuntime, resolvedOutputDir) : Promise.resolve()
  const previewTask = previewBuilder.build({
    startTime: process.hrtime(),
    options: fullOptions,
  }).finally(() => {
    if (vitePublicDirPromise) resolveVitePublicDir(undefined)
  })
  await Promise.all([previewTask, writeIndexTask, staticTask, vendorTask, runtimeTask])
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
  return computeVendorKey('sb-vendor-v6', root, base, viteVersion, extraFiles, extraTag)
}

// ---------------------------------------------------------------------------
// Direct Rolldown Storybook Preview Builder
// Bypasses storybook/dist/core-server, storybook/dist/common, csf-tools,
// @storybook/builder-vite, loadAllPresets, and vite.build for verified
// standard Vite-backed React/Vue Storybooks while preserving 100% runtime
// semantics and clean bailout to the existing direct Vite Storybook path.
// ---------------------------------------------------------------------------

const SB_ROLLDOWN_ENTRY_ID = '\0design-sb:entry.js'
const ROLLDOWN_SB_BAILOUT = Symbol('rolldown-sb-bailout')
const STATIC_EVAL_FAIL = Symbol('static-eval-fail')

const STATIC_ASSET_EXT = /\.(?:svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|otf|mp4|webm|ogg|mp3|wav|flac|aac)$/i
const UNSUPPORTED_ASSET_EXT = /\.(?:scss|sass|less|styl|stylus|pcss|postcss|wasm|svelte|mdx)$/i
const ROLLDOWN_SB_INVALIDATING = /(?:^|\/)(?:postcss\.config\.[^/]+|\.postcssrc(?:\.[^/]+)?|tailwind\.config\.[^/]+|\.env(?:\.[^/]+)?|public\/|\.storybook(?:\/|$))/
const SB_STORY_FILE_CHANGE = /\.(?:stories|story)\.(?:[mc]?[jt]sx?|vue|mdx)$|\.mdx$/i
const VITE_CONFIG_FILES = [
  'vite.config.js', 'vite.config.mjs', 'vite.config.ts',
  'vite.config.mts', 'vite.config.cjs', 'vite.config.cts',
]
const UNSAFE_SB_PROJECT_FILES = [
  'postcss.config.js', 'postcss.config.cjs', 'postcss.config.mjs', 'postcss.config.ts', 'postcss.config.cts', 'postcss.config.mts',
  '.postcssrc', '.postcssrc.json', '.postcssrc.js', '.postcssrc.cjs', '.postcssrc.mjs', '.postcssrc.yaml', '.postcssrc.yml',
  'tailwind.config.js', 'tailwind.config.cjs', 'tailwind.config.mjs', 'tailwind.config.ts', 'tailwind.config.cts', 'tailwind.config.mts',
  '.env', '.env.local', '.env.production', '.env.production.local',
]
const SB_ASSET_MIME: Record<string, string> = {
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
const SB_GLOBALS_MAP: Record<string, string> = {
  '@storybook/global': '__STORYBOOK_MODULE_GLOBAL__',
  'storybook/test': '__STORYBOOK_MODULE_TEST__',
  'storybook/actions': '__STORYBOOK_MODULE_ACTIONS__',
  'storybook/preview-api': '__STORYBOOK_MODULE_PREVIEW_API__',
  'storybook/internal/channels': '__STORYBOOK_MODULE_CHANNELS__',
  'storybook/internal/client-logger': '__STORYBOOK_MODULE_CLIENT_LOGGER__',
  'storybook/internal/core-events': '__STORYBOOK_MODULE_CORE_EVENTS__',
  'storybook/internal/preview-errors': '__STORYBOOK_MODULE_CORE_EVENTS_PREVIEW_ERRORS__',
  'storybook/internal/types': '__STORYBOOK_MODULE_TYPES__',
  'storybook/internal/preview-api': '__STORYBOOK_MODULE_PREVIEW_API__',
  '@storybook/addon-docs/blocks': '__STORYBOOK_BLOCKS_EMPTY_MODULE__',
}
const SB_GLOBALS_CODE_RE = /(?:storybook\/|@storybook\/(?:global|addon-docs\/blocks))/
const ALLOWED_SB_MAIN_KEYS = new Set([
  'stories', 'framework', 'addons', 'staticDirs', 'core', 'docs', 'tags', 'features', 'typescript',
])
const SAFE_SB_ADDONS = new Set([
  '@storybook/addon-essentials',
  '@storybook/addon-docs',
  '@storybook/addon-essentials/docs',
  '@storybook/addon-a11y',
  '@storybook/addon-links',
  '@storybook/addon-onboarding',
  '@storybook/addon-vitest',
  '@storybook/addon-interactions',
])
const ALLOWED_SB_ENV_KEYS = new Set([
  'STORYBOOK_DISABLE_TELEMETRY',
  'STORYBOOK_PROJECT_ROOT',
  'STORYBOOK_CLI',
])
const DEFAULT_SB_FEATURES: Record<string, unknown> = {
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
}
const DEFAULT_SB_FILES_GLOB = '**/*.@(mdx|stories.@(mjs|tsx|ts|jsx|js))'

const rolldownModCache = new Map<string, any>()
const rolldownExpCache = new Map<string, any>()
const pluginVueModCache = new Map<string, any>()
const sbPreviewTemplatesCache = new Map<string, { head: string; body: string }>()
const sbAssetsBrowserFilesCache = new Map<string, string[]>()
const warmedRolldownMods = new WeakSet<object>()

class RolldownStorybookBailoutError extends Error {
  readonly [ROLLDOWN_SB_BAILOUT] = true
  constructor(reason: string) {
    super(reason)
  }
}

function isRolldownSbBailout(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  if ((err as any)[ROLLDOWN_SB_BAILOUT]) return true
  const errors = (err as any).errors
  if (Array.isArray(errors) && errors.some(isRolldownSbBailout)) return true
  const cause = (err as any).cause
  if (cause && isRolldownSbBailout(cause)) return true
  const msg = (err as any).message
  if (typeof msg === 'string' && msg.includes('__DESIGN_SB_ROLLDOWN_BAILOUT__')) return true
  return false
}

function bailoutRolldownSb(reason: string): never {
  throw new RolldownStorybookBailoutError('__DESIGN_SB_ROLLDOWN_BAILOUT__:' + reason)
}

function stripJsCommentsSimple(src: string): string {
  return src.replace(
    /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    m => (m.startsWith('//') || m.startsWith('/*') ? ' ' : m),
  )
}

function hasUnsupportedCssFeatures(css: string): boolean {
  return /(?:^|[\s;{}])@import\b/i.test(css) || /\burl\(\s*['"]?(?!data:|https?:|#|\/\/)/i.test(css)
}

// Exact Storybook 11 CSF ID, name, and tag helpers (matching storybook/dist/csf).
function sbToStartCaseStr(str: string): string {
  return str
    .replace(/_/g, ' ')
    .replace(/-/g, ' ')
    .replace(/\./g, ' ')
    .replace(/([^\n])([A-Z])([a-z])/g, (_s, a, b, c) => `${a} ${b}${c}`)
    .replace(/([a-z])([A-Z])/g, (_s, a, b) => `${a} ${b}`)
    .replace(/([a-z])([0-9])/gi, (_s, a, b) => `${a} ${b}`)
    .replace(/([0-9])([a-z])/gi, (_s, a, b) => `${a} ${b}`)
    .replace(/(\s|^)(\w)/g, (_s, a, b) => `${a}${b.toUpperCase()}`)
    .replace(/ +/g, ' ')
    .trim()
}

function sbStoryNameFromExport(key: string): string {
  return sbToStartCaseStr(key)
}

function sbSanitize(str: string): string {
  return str
    .toLowerCase()
    .replace(/[ \u2019\u2013\u2014\u2015\u2032\u00bf'`~!@#$%^&*()_|+\-=?;:'",.<>\{\}\[\]\\\/]/gi, '-')
    .replace(/-+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
}

function sbSanitizeSafe(str: string, part: string): string {
  const sanitized = sbSanitize(str)
  if (!sanitized) throw new Error(`Invalid ${part} '${str}'`)
  return sanitized
}

function sbToId(kind: string, name?: string): string {
  return `${sbSanitizeSafe(kind, 'kind')}${name ? `--${sbSanitizeSafe(name, 'name')}` : ''}`
}

function sbValidateTitle(title: string): boolean {
  const parts = title.trim().split(/\s*\/\s*/)
  let parent: string | undefined
  for (const name of parts) {
    if (!name.trim()) return false
    const id = sbSanitize(parent ? `${parent}-${name}` : name)
    if (!id || parent === id) return false
    parent = id
  }
  return true
}

function sbCombineTags(...tags: string[]): string[] {
  const result = new Set<string>()
  for (const tag of tags) {
    if (tag.startsWith('!')) result.delete(tag.slice(1))
    else if (tag.trim()) result.add(tag)
  }
  return [...result]
}

async function ensureRolldownStorybookModules(
  root: string,
  base: string,
  framework: 'react' | 'vue',
  state?: WarmState,
): Promise<{ rolldownMod: any; rolldownExpMod: any; pluginVueMod?: any } | undefined> {
  const rolldownEntry = state?.rolldownEntry && existsSync(state.rolldownEntry)
    ? state.rolldownEntry
    : findInModules([base, root], 'rolldown/dist/index.mjs')
  if (!rolldownEntry) return undefined
  const rolldownExpEntry = join(dirname(rolldownEntry), 'experimental-index.mjs')
  if (!existsSync(rolldownExpEntry)) return undefined

  const pluginVueEntry = framework === 'vue'
    ? (state?.pluginVueEntry && existsSync(state.pluginVueEntry)
        ? state.pluginVueEntry
        : findInModules([base, root], '@vitejs/plugin-vue/dist/index.mjs'))
    : undefined
  if (framework === 'vue' && !pluginVueEntry) return undefined

  const loadRd = state?.rolldownEntry === rolldownEntry && state.rolldownMod
    ? Promise.resolve(state.rolldownMod)
    : rolldownModCache.has(rolldownEntry)
      ? Promise.resolve(rolldownModCache.get(rolldownEntry)).then(mod => {
          if (state) { state.rolldownMod = mod; state.rolldownEntry = rolldownEntry }
          return mod
        })
      : import(pathToFileURL(rolldownEntry).href).then(mod => {
          if (typeof mod?.rolldown !== 'function') return undefined
          rolldownModCache.set(rolldownEntry, mod)
          if (state) { state.rolldownMod = mod; state.rolldownEntry = rolldownEntry }
          return mod
        }).catch(() => undefined)

  const loadExp = state?.rolldownEntry === rolldownEntry && state.rolldownExpMod
    ? Promise.resolve(state.rolldownExpMod)
    : rolldownExpCache.has(rolldownExpEntry)
      ? Promise.resolve(rolldownExpCache.get(rolldownExpEntry)).then(mod => {
          if (state) state.rolldownExpMod = mod
          return mod
        })
      : import(pathToFileURL(rolldownExpEntry).href).then(mod => {
          if (typeof mod?.parseSync !== 'function') return undefined
          rolldownExpCache.set(rolldownExpEntry, mod)
          if (state) state.rolldownExpMod = mod
          return mod
        }).catch(() => undefined)

  const loadVue = pluginVueEntry
    ? (state?.pluginVueEntry === pluginVueEntry && state.pluginVueMod
        ? Promise.resolve(state.pluginVueMod)
        : pluginVueModCache.has(pluginVueEntry)
          ? Promise.resolve(pluginVueModCache.get(pluginVueEntry)).then(mod => {
              if (state) { state.pluginVueMod = mod; state.pluginVueEntry = pluginVueEntry }
              return mod
            })
          : import(pathToFileURL(pluginVueEntry).href).then(mod => {
              pluginVueModCache.set(pluginVueEntry, mod)
              if (state) { state.pluginVueMod = mod; state.pluginVueEntry = pluginVueEntry }
              return mod
            }).catch(() => undefined))
    : Promise.resolve(undefined)

  const [rolldownMod, rolldownExpMod, pluginVueMod] = await Promise.all([loadRd, loadExp, loadVue])
  if (!rolldownMod || !rolldownExpMod || (framework === 'vue' && !pluginVueMod)) return undefined
  return { rolldownMod, rolldownExpMod, pluginVueMod }
}

async function warmRolldownEngine(rolldownMod: any, framework: 'react' | 'vue'): Promise<void> {
  if (!rolldownMod || typeof rolldownMod.rolldown !== 'function' || warmedRolldownMods.has(rolldownMod)) return
  warmedRolldownMods.add(rolldownMod)
  let bundle: any
  try {
    bundle = await rolldownMod.rolldown({
      input: '\0design-sb-warmup.js',
      onwarn() {},
      treeshake: true,
      transform: {
        define: { 'process.env.NODE_ENV': '"production"' },
        ...(framework === 'react' ? { jsx: { runtime: 'automatic' } } : {}),
      },
      plugins: [{
        name: 'design-sb-warmup',
        resolveId: { filter: { id: /^\0design-sb-warmup\.js$/ }, handler: () => '\0design-sb-warmup.js' },
        load: { filter: { id: /^\0design-sb-warmup\.js$/ }, handler: () => 'export const _w = 1;' },
      }],
    })
    await bundle.generate({ format: 'es' })
  } catch {}
  finally {
    await bundle?.close?.().catch(() => {})
  }
}

function createWrappedVuePluginForSb(pluginVueMod: any, base: string) {
  const factory = pluginVueMod?.default ?? pluginVueMod
  const cachedCompiler = vueCompilerByBase.get(base)
  const vuePlugin = cachedCompiler ? factory({ compiler: cachedCompiler }) : factory()
  const fakeConfig = {
    root: base,
    isProduction: true,
    command: 'build',
    base: './',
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

function inspectSimpleViteConfig(dir: string): 'none' | 'react' | 'vue' | undefined {
  let cfgFile: string | undefined
  for (const name of VITE_CONFIG_FILES) {
    const p = join(dir, name)
    if (existsSync(p)) { cfgFile = p; break }
  }
  if (!cfgFile) return 'none'
  if (cfgFile.endsWith('.cjs') || cfgFile.endsWith('.cts')) return undefined

  let src: string
  try {
    const info = statSync(cfgFile)
    if (info.size > 4096) return undefined
    src = readFileSync(cfgFile, 'utf8')
  } catch {
    return undefined
  }
  const stripped = stripJsCommentsSimple(src).trim()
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
  if (!inner) return 'none'

  const pluginsMatch = /^plugins\s*:\s*\[([\s\S]*)\]$/.exec(inner)
  if (!pluginsMatch) return undefined
  const pluginList = pluginsMatch[1].trim().replace(/,\s*$/, '').trim()
  if (!pluginList) return 'none'

  const callMatch = /^([A-Za-z_$][\w$]*)\s*\(\s*\)$/.exec(pluginList)
  if (!callMatch) return undefined
  const callee = callMatch[1]
  if (callee === reactIdent) return 'react'
  if (callee === vueIdent) return 'vue'
  return undefined
}

function unwrapTsExpr(node: any): any {
  let cur = node
  while (
    cur &&
    (cur.type === 'TSAsExpression' ||
      cur.type === 'TSSatisfiesExpression' ||
      cur.type === 'TSTypeAssertion' ||
      cur.type === 'TSNonNullExpression' ||
      cur.type === 'ParenthesizedExpression')
  ) {
    cur = cur.expression
  }
  return cur
}

function getAstPropertyKey(prop: any): string | undefined {
  if (!prop || prop.type !== 'Property' || prop.computed) return undefined
  if (prop.key?.type === 'Identifier') return prop.key.name
  if (prop.key?.type === 'Literal' && typeof prop.key.value === 'string') return prop.key.value
  return undefined
}

function evalStaticAstValue(rawNode: any): any {
  const node = unwrapTsExpr(rawNode)
  if (!node || typeof node !== 'object') return STATIC_EVAL_FAIL
  if (node.type === 'Literal') {
    if (node.regex || node.bigint !== undefined) return STATIC_EVAL_FAIL
    if (
      typeof node.value === 'string' ||
      typeof node.value === 'number' ||
      typeof node.value === 'boolean' ||
      node.value === null
    ) {
      return node.value
    }
    return STATIC_EVAL_FAIL
  }
  if (node.type === 'TemplateLiteral') {
    if (Array.isArray(node.expressions) && node.expressions.length === 0 && Array.isArray(node.quasis) && node.quasis.length === 1) {
      const cooked = node.quasis[0]?.value?.cooked
      if (typeof cooked === 'string') return cooked
    }
    return STATIC_EVAL_FAIL
  }
  if (node.type === 'UnaryExpression') {
    const arg = evalStaticAstValue(node.argument)
    if (arg === STATIC_EVAL_FAIL) return STATIC_EVAL_FAIL
    if (node.operator === '-' && typeof arg === 'number') return -arg
    if (node.operator === '+' && typeof arg === 'number') return +arg
    if (node.operator === '!' && typeof arg === 'boolean') return !arg
    return STATIC_EVAL_FAIL
  }
  if (node.type === 'ArrayExpression') {
    const out: any[] = []
    for (const el of node.elements ?? []) {
      if (!el || el.type === 'SpreadElement') return STATIC_EVAL_FAIL
      const val = evalStaticAstValue(el)
      if (val === STATIC_EVAL_FAIL) return STATIC_EVAL_FAIL
      out.push(val)
    }
    return out
  }
  if (node.type === 'ObjectExpression') {
    const out: Record<string, any> = {}
    for (const prop of node.properties ?? []) {
      if (!prop || prop.type !== 'Property' || prop.computed || prop.method || prop.shorthand || prop.kind !== 'init') {
        return STATIC_EVAL_FAIL
      }
      const key = getAstPropertyKey(prop)
      if (key === undefined) return STATIC_EVAL_FAIL
      const val = evalStaticAstValue(prop.value)
      if (val === STATIC_EVAL_FAIL) return STATIC_EVAL_FAIL
      out[key] = val
    }
    return out
  }
  return STATIC_EVAL_FAIL
}

function evalStaticString(node: any): string | undefined {
  const val = evalStaticAstValue(node)
  return typeof val === 'string' ? val : undefined
}

function evalStaticStringArray(node: any): string[] | undefined {
  const val = evalStaticAstValue(node)
  if (!Array.isArray(val) || !val.every(v => typeof v === 'string')) return undefined
  return val
}

function resolveRendererEntryPreview(framework: 'react' | 'vue', searchDirs: string[]): string | undefined {
  const pkgName = framework === 'vue' ? '@storybook/vue3' : '@storybook/react'
  const direct = findInModules(searchDirs, pkgName + '/dist/entry-preview.js')
  if (direct) return direct
  for (const dir of searchDirs) {
    const pkgAnchor = join(dir, 'package.json')
    if (!existsSync(pkgAnchor)) continue
    try {
      const resolved = createRequire(pkgAnchor).resolve(pkgName + '/entry-preview')
      if (existsSync(resolved)) return resolved
    } catch {}
  }
  return undefined
}

function resolveVueEsmBundler(searchDirs: string[]): string | undefined {
  const direct = findInModules(searchDirs, 'vue/dist/vue.esm-bundler.js')
  if (direct) return direct
  for (const dir of searchDirs) {
    const pkgAnchor = join(dir, 'package.json')
    if (!existsSync(pkgAnchor)) continue
    try {
      const resolved = createRequire(pkgAnchor).resolve('vue/dist/vue.esm-bundler.js')
      if (existsSync(resolved)) return resolved
    } catch {}
  }
  return undefined
}

function normalizeStaticStorySpecifier(entry: unknown): RolldownStorybookStorySpec | undefined {
  if (typeof entry === 'string') {
    const norm = entry.replaceAll('\\', '/').trim()
    if (!norm || norm.startsWith('!')) return undefined
    const parts = norm.split('/')
    let globIdx = -1
    for (let i = 0; i < parts.length; i++) {
      if (/[*?[\]{}()!@]/.test(parts[i])) { globIdx = i; break }
    }
    if (globIdx === -1) {
      // Exact file or bare directory
      const last = parts[parts.length - 1]
      if (/\.[a-z0-9]+$/i.test(last)) {
        const dir = parts.slice(0, -1).join('/') || '.'
        return { directory: dir, files: last, titlePrefix: '' }
      }
      return { directory: norm, files: DEFAULT_SB_FILES_GLOB, titlePrefix: '' }
    }
    const dir = parts.slice(0, globIdx).join('/') || '.'
    const files = parts.slice(globIdx).join('/')
    if (!files) return undefined
    return { directory: dir, files, titlePrefix: '' }
  }
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const obj = entry as Record<string, unknown>
    for (const k of Object.keys(obj)) {
      if (k !== 'directory' && k !== 'files' && k !== 'titlePrefix') return undefined
    }
    if (typeof obj.directory !== 'string' || !obj.directory.trim()) return undefined
    const files = obj.files === undefined ? DEFAULT_SB_FILES_GLOB : (typeof obj.files === 'string' ? obj.files : undefined)
    const titlePrefix = obj.titlePrefix === undefined ? '' : (typeof obj.titlePrefix === 'string' ? obj.titlePrefix : undefined)
    if (!files || titlePrefix === undefined || files.startsWith('!')) return undefined
    return {
      directory: obj.directory.replaceAll('\\', '/').trim(),
      files: files.replaceAll('\\', '/').trim(),
      titlePrefix: titlePrefix.trim(),
    }
  }
  return undefined
}

function normalizeStaticDirsForRolldown(
  rawStaticDirs: unknown,
  configDir: string,
): RolldownStorybookStaticDir[] | undefined {
  if (rawStaticDirs === undefined) return []
  if (!Array.isArray(rawStaticDirs)) return undefined
  const out: RolldownStorybookStaticDir[] = []
  const reservedTop = new Set(['iframe.html', 'index.json', '__vendor', 'assets', 'sb-common-assets'])
  for (const item of rawStaticDirs) {
    let rawFrom: string
    let rawTo = ''
    if (typeof item === 'string') {
      const idx = item.lastIndexOf(':')
      const isWinDrive = process.platform === 'win32' && /^[a-zA-Z]:[\\/]/.test(item) && idx === 1
      if (idx !== -1 && !isWinDrive) {
        rawFrom = item.slice(0, idx)
        rawTo = item.slice(idx + 1)
      } else {
        rawFrom = item
      }
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>
      if (typeof obj.from !== 'string' || (obj.to !== undefined && typeof obj.to !== 'string')) return undefined
      rawFrom = obj.from
      rawTo = (obj.to as string | undefined) ?? ''
    } else {
      return undefined
    }
    if (!rawFrom.trim()) return undefined
    const fromAbs = resolvePath(configDir, rawFrom)
    if (!existsSync(fromAbs)) return undefined
    const st = statSync(fromAbs)
    let toRel = rawTo.replaceAll('\\', '/').replace(/^\/+/, '').replace(/\/+$/, '')
    if (!toRel && st.isFile()) toRel = basename(fromAbs)
    if (toRel.split('/').some(seg => seg === '..')) return undefined
    if (toRel) {
      const top = toRel.split('/')[0]
      if (reservedTop.has(top)) return undefined
    } else if (st.isDirectory()) {
      try {
        for (const name of readdirSync(fromAbs)) {
          if (reservedTop.has(name)) return undefined
        }
      } catch {
        return undefined
      }
    }
    out.push({ fromAbs, toRel })
  }
  return out
}

function isTsconfigRolldownSafe(dir: string, root: string): boolean {
  let cur = resolvePath(dir)
  const stop = resolvePath(root)
  for (let depth = 0; depth < 12; depth++) {
    const tsPath = join(cur, 'tsconfig.json')
    if (existsSync(tsPath)) {
      try {
        const rawTs = stripJsCommentsSimple(readFileSync(tsPath, 'utf8')).replace(/,\s*([}\]])/g, '$1')
        const tsCfg = JSON.parse(rawTs)
        if (tsCfg?.extends) return false
        const co = tsCfg?.compilerOptions
        if (co && (
          co.paths || co.baseUrl || co.jsxImportSource || co.jsxFactory ||
          co.jsxFragmentFactory || co.experimentalDecorators || co.emitDecoratorMetadata ||
          (co.jsx && co.jsx !== 'react-jsx' && co.jsx !== 'preserve')
        )) {
          return false
        }
      } catch {
        return false
      }
    }
    if (cur === stop) break
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return true
}

function inspectRolldownStorybook(
  root: string,
  base: string,
  configDir: string,
  parseSync: (fileName: string, code: string) => any,
  overrideStories?: string[],
): RolldownStorybookPlan | undefined {
  // Reject custom VITE_* or STORYBOOK_* process env vars (except standard internal ones).
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue
    if (k.startsWith('VITE_') || (k.startsWith('STORYBOOK_') && !ALLOWED_SB_ENV_KEYS.has(k))) {
      return undefined
    }
  }

  const projectRoot = resolvePath(configDir, '..')
  const checkDirs = [...new Set([base, root, projectRoot])]
  for (const dir of checkDirs) {
    for (const file of UNSAFE_SB_PROJECT_FILES) {
      if (existsSync(join(dir, file))) return undefined
    }
  }
  for (const dir of new Set([base, projectRoot])) {
    const publicDir = join(dir, 'public')
    if (existsSync(publicDir)) {
      try {
        if (readdirSync(publicDir).length > 0) return undefined
      } catch {
        return undefined
      }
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
  if (!isTsconfigRolldownSafe(base, root)) return undefined

  const viteFramework = inspectSimpleViteConfig(base)
  if (!viteFramework) return undefined
  if (projectRoot !== base) {
    const altVite = inspectSimpleViteConfig(projectRoot)
    if (!altVite || (altVite !== 'none' && viteFramework !== 'none' && altVite !== viteFramework)) {
      return undefined
    }
  }

  if (!existsSync(configDir)) return undefined
  let cfgEntries: string[]
  try {
    cfgEntries = readdirSync(configDir)
  } catch {
    return undefined
  }
  for (const name of cfgEntries) {
    if (
      name === 'preview-head.html' ||
      name === 'preview-body.html' ||
      name === 'manager-head.html' ||
      name === 'manager-body.html' ||
      /^config\.[cm]?[jt]sx?$/i.test(name) ||
      /^main\.c[jt]s$/i.test(name) ||
      /^preview\.c[jt]s$/i.test(name)
    ) {
      return undefined
    }
  }

  let mainFile: string | undefined
  for (const name of ['main.ts', 'main.mts', 'main.js', 'main.mjs']) {
    const p = join(configDir, name)
    if (existsSync(p)) { mainFile = p; break }
  }
  if (!mainFile) return undefined

  let mainSrc: string
  try {
    const st = statSync(mainFile)
    if (st.size > 16384) return undefined
    mainSrc = readFileSync(mainFile, 'utf8')
  } catch {
    return undefined
  }

  let previewFile: string | undefined
  for (const name of ['preview.tsx', 'preview.ts', 'preview.mts', 'preview.jsx', 'preview.js', 'preview.mjs']) {
    const p = join(configDir, name)
    if (existsSync(p)) { previewFile = p; break }
  }
  if (previewFile) {
    try {
      const st = statSync(previewFile)
      if (st.size > 65536) return undefined
      const previewSrc = readFileSync(previewFile, 'utf8')
      if (
        /\bsb\.mock\b/.test(previewSrc) ||
        /\bdefinePreview\b/.test(previewSrc) ||
        /\bimport\.meta\.(?:glob|hot|url)\b/.test(previewSrc) ||
        /\bimport\.meta\.env(?!\.(?:MODE|BASE_URL|PROD|DEV|SSR|STORYBOOK)\b)/.test(previewSrc)
      ) {
        return undefined
      }
    } catch {
      return undefined
    }
  }

  let parsedMain: any
  try {
    parsedMain = parseSync(mainFile, mainSrc)
  } catch {
    return undefined
  }
  if (!parsedMain || (Array.isArray(parsedMain.errors) && parsedMain.errors.length > 0)) return undefined

  const constObjects = new Map<string, any>()
  let defaultExpr: any
  for (const stmt of parsedMain.program?.body ?? []) {
    if (stmt.type === 'EmptyStatement' || stmt.type === 'TSTypeAliasDeclaration' || stmt.type === 'TSInterfaceDeclaration') {
      continue
    }
    if (stmt.type === 'ImportDeclaration') {
      if (stmt.importKind !== 'type') return undefined
      continue
    }
    if (stmt.type === 'VariableDeclaration' && stmt.kind === 'const' && stmt.declarations?.length === 1) {
      const decl = stmt.declarations[0]
      if (decl.id?.type !== 'Identifier') return undefined
      const init = unwrapTsExpr(decl.init)
      if (init?.type !== 'ObjectExpression') return undefined
      constObjects.set(decl.id.name, init)
      continue
    }
    if (stmt.type === 'ExportDefaultDeclaration') {
      defaultExpr = unwrapTsExpr(stmt.declaration)
      continue
    }
    return undefined
  }
  if (!defaultExpr) return undefined
  if (defaultExpr.type === 'Identifier') {
    defaultExpr = constObjects.get(defaultExpr.name)
  }
  if (!defaultExpr || defaultExpr.type !== 'ObjectExpression') return undefined

  const mainObj = evalStaticAstValue(defaultExpr)
  if (mainObj === STATIC_EVAL_FAIL || !mainObj || typeof mainObj !== 'object' || Array.isArray(mainObj)) {
    return undefined
  }
  for (const k of Object.keys(mainObj)) {
    if (!ALLOWED_SB_MAIN_KEYS.has(k)) return undefined
  }

  // Validate framework
  let fwName: string | undefined
  let fwOptions: Record<string, unknown> = {}
  if (typeof mainObj.framework === 'string') {
    fwName = mainObj.framework
  } else if (mainObj.framework && typeof mainObj.framework === 'object' && !Array.isArray(mainObj.framework)) {
    for (const k of Object.keys(mainObj.framework)) {
      if (k !== 'name' && k !== 'options') return undefined
    }
    if (typeof mainObj.framework.name !== 'string') return undefined
    fwName = mainObj.framework.name
    if (mainObj.framework.options !== undefined) {
      if (!mainObj.framework.options || typeof mainObj.framework.options !== 'object' || Array.isArray(mainObj.framework.options)) {
        return undefined
      }
      fwOptions = { ...mainObj.framework.options }
      if ('builder' in fwOptions) {
        const b = fwOptions.builder
        if (b && typeof b === 'object' && Object.keys(b as Record<string, unknown>).length > 0) return undefined
      }
    }
  } else {
    return undefined
  }

  let framework: 'react' | 'vue'
  if (fwName === '@storybook/react-vite') {
    if (viteFramework !== 'none' && viteFramework !== 'react') return undefined
    framework = 'react'
  } else if (fwName === '@storybook/vue3-vite') {
    if (viteFramework !== 'none' && viteFramework !== 'vue') return undefined
    framework = 'vue'
    fwOptions = { ...fwOptions, docgen: false }
  } else {
    return undefined
  }

  // Validate addons
  if (mainObj.addons !== undefined) {
    if (!Array.isArray(mainObj.addons)) return undefined
    for (const addon of mainObj.addons) {
      if (typeof addon === 'string') {
        if (!SAFE_SB_ADDONS.has(addon)) return undefined
      } else if (addon && typeof addon === 'object' && !Array.isArray(addon)) {
        if (typeof addon.name !== 'string' || !SAFE_SB_ADDONS.has(addon.name)) return undefined
        if (addon.options && typeof addon.options === 'object' && Object.keys(addon.options).length > 0) {
          if (addon.name !== '@storybook/addon-docs' && addon.name !== '@storybook/addon-essentials/docs') {
            return undefined
          }
        }
      } else {
        return undefined
      }
    }
  }

  // Validate core
  let channelOptions: Record<string, unknown> = {}
  if (mainObj.core !== undefined) {
    if (!mainObj.core || typeof mainObj.core !== 'object' || Array.isArray(mainObj.core)) return undefined
    for (const [k, v] of Object.entries(mainObj.core as Record<string, unknown>)) {
      if (k === 'disableTelemetry' || k === 'disableProjectJson' || k === 'enableCrashReports') continue
      if (k === 'channelOptions') {
        if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
        channelOptions = { ...(v as Record<string, unknown>) }
        continue
      }
      if (k === 'builder') {
        if (v === '@storybook/builder-vite') continue
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          const b = v as Record<string, unknown>
          if (b.name !== '@storybook/builder-vite') return undefined
          if (b.options && typeof b.options === 'object' && Object.keys(b.options as Record<string, unknown>).length > 0) {
            return undefined
          }
          continue
        }
        return undefined
      }
      return undefined
    }
  }

  // Validate features
  const features: Record<string, unknown> = { ...DEFAULT_SB_FEATURES }
  if (mainObj.features !== undefined) {
    if (!mainObj.features || typeof mainObj.features !== 'object' || Array.isArray(mainObj.features)) return undefined
    for (const [k, v] of Object.entries(mainObj.features as Record<string, unknown>)) {
      if (typeof v !== 'boolean') return undefined
      if ((k === 'experimentalRSC' || k === 'developmentModeForBuild' || k === 'experimentalTestSyntax') && v) {
        return undefined
      }
      if (!(k in DEFAULT_SB_FEATURES)) {
        features[k] = v
      } else if (
        k !== 'componentsManifest' &&
        k !== 'docgenServer' &&
        k !== 'experimentalLiveServerSnippets' &&
        k !== 'menuOnboardingChecklist' &&
        k !== 'sidebarOnboardingChecklist'
      ) {
        features[k] = v
      }
    }
  }

  const tagsOptions: Record<string, unknown> =
    mainObj.tags && typeof mainObj.tags === 'object' && !Array.isArray(mainObj.tags)
      ? { ...mainObj.tags }
      : {}

  const staticDirs = normalizeStaticDirsForRolldown(mainObj.staticDirs, configDir)
  if (!staticDirs) return undefined

  const rawStories = overrideStories ?? mainObj.stories
  if (!Array.isArray(rawStories) || rawStories.length === 0) return undefined
  const storySpecs: RolldownStorybookStorySpec[] = []
  for (const s of rawStories) {
    const spec = normalizeStaticStorySpecifier(s)
    if (!spec) return undefined
    storySpecs.push(spec)
  }

  const searchDirs = [...new Set([base, configDir, root])]
  const rendererEntryPreview = resolveRendererEntryPreview(framework, searchDirs)
  if (!rendererEntryPreview) return undefined

  let vueEsmBundlerPath: string | undefined
  if (framework === 'vue') {
    vueEsmBundlerPath = resolveVueEsmBundler(searchDirs)
    if (!vueEsmBundlerPath) return undefined
  }

  return {
    root,
    base,
    configDir,
    framework,
    mainFile,
    ...(previewFile ? { previewFile } : {}),
    rendererEntryPreview,
    ...(vueEsmBundlerPath ? { vueEsmBundlerPath } : {}),
    storySpecs,
    staticDirs,
    frameworkOptions: fwOptions,
    channelOptions,
    docsOptions: {},
    tagsOptions,
    features,
  }
}

// Pure-JS glob compiler supporting *, **, ?, [abc], {a,b}, and nested @(a|b).
// Returns undefined on unsupported extglobs (!(..), +(..), *(..), ?(..)) or negation.
function globPatternToRegexBody(glob: string): string | undefined {
  let i = 0
  const len = glob.length

  const parseSequence = (stopChars: string): string | undefined => {
    let out = ''
    while (i < len) {
      const ch = glob[i]
      if (stopChars.includes(ch)) break
      if (ch === '\\') {
        if (i + 1 >= len) return undefined
        out += glob[i + 1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        i += 2
        continue
      }
      if (ch === '*' && glob[i + 1] === '*') {
        // Handle **/ or /** or standalone **
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 3
          continue
        }
        out += '.*'
        i += 2
        continue
      }
      if (ch === '*') {
        if (glob[i + 1] === '(') return undefined
        out += '[^/]*'
        i++
        continue
      }
      if (ch === '?') {
        if (glob[i + 1] === '(') return undefined
        out += '[^/]'
        i++
        continue
      }
      if ((ch === '!' || ch === '+') && glob[i + 1] === '(') {
        return undefined
      }
      if (ch === '@' && glob[i + 1] === '(') {
        i += 2
        const alts: string[] = []
        while (true) {
          const part = parseSequence('|)')
          if (part === undefined) return undefined
          alts.push(part)
          if (i >= len) return undefined
          if (glob[i] === '|') { i++; continue }
          if (glob[i] === ')') { i++; break }
          return undefined
        }
        out += '(?:' + alts.join('|') + ')'
        continue
      }
      if (ch === '{') {
        i++
        const alts: string[] = []
        while (true) {
          const part = parseSequence(',}')
          if (part === undefined) return undefined
          alts.push(part)
          if (i >= len) return undefined
          if (glob[i] === ',') { i++; continue }
          if (glob[i] === '}') { i++; break }
          return undefined
        }
        out += '(?:' + alts.join('|') + ')'
        continue
      }
      if (ch === '[') {
        const end = glob.indexOf(']', i + 1)
        if (end === -1) return undefined
        let cls = glob.slice(i + 1, end)
        if (cls.startsWith('!')) cls = '^' + cls.slice(1)
        out += '[' + cls + ']'
        i = end + 1
        continue
      }
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      i++
    }
    return out
  }

  const body = parseSequence('')
  if (body === undefined || i !== len) return undefined
  return body
}

function compileStoryGlob(filesGlob: string): { re: RegExp; body: string } | undefined {
  const norm = filesGlob.replaceAll('\\', '/').replace(/^\.\//, '')
  if (!norm || norm.startsWith('!')) return undefined
  const body = globPatternToRegexBody(norm)
  if (!body) return undefined
  try {
    return { re: new RegExp('^' + body + '$'), body }
  } catch {
    return undefined
  }
}

function matchStoryFilesInDir(dirAbs: string, fileRe: RegExp): string[] {
  const results: string[] = []
  const walk = (cur: string, relPrefix: string) => {
    let entries
    try { entries = readdirSync(cur, { withFileTypes: true }) }
    catch { return }
    for (const e of entries) {
      const name = e.name
      if (name === 'node_modules' || name === '.git') continue
      if (name.startsWith('.') && e.isDirectory()) continue
      const full = join(cur, name)
      const rel = relPrefix ? relPrefix + '/' + name : name
      if (e.isDirectory()) {
        walk(full, rel)
      } else if (e.isFile() || e.isSymbolicLink()) {
        if (fileRe.test(rel)) results.push(rel)
      }
    }
  }
  walk(dirAbs, '')
  results.sort()
  return results
}

type ParsedStaticStoryFile = {
  title: string
  metaId?: string
  metaTags: string[]
  componentPath?: string
  stories: Array<{
    exportName: string
    explicitName?: string
    tags: string[]
    hasPlay: boolean
  }>
}

function parseCsfStaticAst(
  absPath: string,
  base: string,
  code: string,
  parseSync: (fileName: string, code: string) => any,
): ParsedStaticStoryFile | undefined {
  let parsed: any
  try {
    parsed = parseSync(absPath, code)
  } catch {
    return undefined
  }
  if (!parsed || (Array.isArray(parsed.errors) && parsed.errors.length > 0)) return undefined

  const body: any[] = parsed.program?.body ?? []
  const localImportSources = new Map<string, string>()
  const constObjects = new Map<string, any>()
  let defaultDecl: any
  let metaIdentName: string | undefined
  const stories: ParsedStaticStoryFile['stories'] = []
  const exportedStoryNames = new Set<string>()

  for (const stmt of body) {
    if (stmt.type === 'ImportDeclaration') {
      if (stmt.importKind === 'type') continue
      const src = stmt.source?.value
      if (typeof src === 'string' && (src.startsWith('./') || src.startsWith('../'))) {
        for (const spec of stmt.specifiers ?? []) {
          if (spec.importKind === 'type') continue
          if (spec.local?.name) localImportSources.set(spec.local.name, src)
        }
      }
      continue
    }
    if (stmt.type === 'VariableDeclaration' && stmt.kind === 'const' && stmt.declarations?.length === 1) {
      const decl = stmt.declarations[0]
      if (decl.id?.type === 'Identifier') {
        const init = unwrapTsExpr(decl.init)
        if (init?.type === 'ObjectExpression') {
          constObjects.set(decl.id.name, init)
        }
      }
      continue
    }
    if (stmt.type === 'ExportDefaultDeclaration') {
      defaultDecl = unwrapTsExpr(stmt.declaration)
      if (defaultDecl?.type === 'Identifier') {
        metaIdentName = defaultDecl.name
      }
      continue
    }
    if (stmt.type === 'ExportAllDeclaration') {
      return undefined
    }
    if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.exportKind === 'type') continue
      if (stmt.source || !stmt.declaration) return undefined
      const decl = stmt.declaration
      if (decl.type === 'TSTypeAliasDeclaration' || decl.type === 'TSInterfaceDeclaration') continue
      if (decl.type === 'FunctionDeclaration') {
        const exportName = decl.id?.name
        if (!exportName || exportName === '__namedExportsOrder') return undefined
        exportedStoryNames.add(exportName)
        stories.push({ exportName, tags: [], hasPlay: false })
        continue
      }
      if (decl.type === 'VariableDeclaration') {
        if (decl.kind !== 'const' || decl.declarations?.length !== 1) return undefined
        const d = decl.declarations[0]
        if (d.id?.type !== 'Identifier') return undefined
        const exportName = d.id.name
        if (exportName === '__namedExportsOrder') return undefined
        const init = unwrapTsExpr(d.init)
        if (!init) return undefined
        if (init.type === 'ObjectExpression') {
          let explicitName: string | undefined
          let storyTags: string[] = []
          let hasPlay = false
          for (const prop of init.properties ?? []) {
            if (!prop || prop.type !== 'Property' || prop.computed) return undefined
            const key = getAstPropertyKey(prop)
            if (key === undefined) return undefined
            if (key === 'name' || key === 'storyName') {
              const s = evalStaticString(prop.value)
              if (s === undefined) return undefined
              explicitName = s
            } else if (key === 'tags') {
              const t = evalStaticStringArray(prop.value)
              if (!t) return undefined
              storyTags = t
            } else if (key === 'play') {
              hasPlay = true
            }
          }
          exportedStoryNames.add(exportName)
          stories.push({ exportName, ...(explicitName !== undefined ? { explicitName } : {}), tags: storyTags, hasPlay })
          continue
        }
        if (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') {
          exportedStoryNames.add(exportName)
          stories.push({ exportName, tags: [], hasPlay: false })
          continue
        }
        return undefined
      }
      return undefined
    }
  }

  if (!stories.length || !defaultDecl) return undefined

  // Reject post-declaration mutations to exported stories or meta variable
  // (e.g. `MyStory.storyName = ...`, `MyStory.play = ...`, `Object.assign(MyStory, ...)`).
  for (const stmt of body) {
    if (stmt.type !== 'ExpressionStatement') continue
    const expr = unwrapTsExpr(stmt.expression)
    if (expr?.type === 'AssignmentExpression' && expr.left?.type === 'MemberExpression') {
      const obj = unwrapTsExpr(expr.left.object)
      if (obj?.type === 'Identifier' && (exportedStoryNames.has(obj.name) || obj.name === metaIdentName)) {
        return undefined
      }
    }
    if (expr?.type === 'CallExpression') {
      const firstArg = unwrapTsExpr(expr.arguments?.[0])
      if (firstArg?.type === 'Identifier' && (exportedStoryNames.has(firstArg.name) || firstArg.name === metaIdentName)) {
        return undefined
      }
    }
  }

  const metaObj = defaultDecl.type === 'Identifier' ? constObjects.get(defaultDecl.name) : defaultDecl
  if (!metaObj || metaObj.type !== 'ObjectExpression') return undefined

  let title: string | undefined
  let metaId: string | undefined
  let metaTags: string[] = []
  let componentIdent: string | undefined

  for (const prop of metaObj.properties ?? []) {
    if (!prop || prop.type !== 'Property' || prop.computed) return undefined
    const key = getAstPropertyKey(prop)
    if (key === undefined) return undefined
    if (key === 'includeStories' || key === 'excludeStories') return undefined
    if (key === 'title') {
      title = evalStaticString(prop.value)
      if (title === undefined) return undefined
    } else if (key === 'id') {
      metaId = evalStaticString(prop.value)
      if (metaId === undefined) return undefined
    } else if (key === 'tags') {
      const t = evalStaticStringArray(prop.value)
      if (!t) return undefined
      metaTags = t
    } else if (key === 'component') {
      const compNode = unwrapTsExpr(prop.value)
      if (compNode?.type === 'Identifier') componentIdent = compNode.name
    }
  }

  if (!title) return undefined

  let componentPath: string | undefined
  if (componentIdent) {
    const rawImport = localImportSources.get(componentIdent)
    if (rawImport) {
      const resolved = resolvePath(dirname(absPath), rawImport)
      const rel = relative(base, resolved).replaceAll('\\', '/')
      componentPath = rel.startsWith('../') ? rel : './' + rel
    }
  }

  return {
    title,
    ...(metaId !== undefined ? { metaId } : {}),
    metaTags,
    ...(componentPath ? { componentPath } : {}),
    stories,
  }
}

function indexStorybookStatic(
  plan: RolldownStorybookPlan,
  storiesKey: string,
  parseSync: (fileName: string, code: string) => any,
): RolldownStorybookStaticIndex | undefined {
  const seenFiles = new Set<string>()
  const matchedFiles: Array<{ abs: string; importPath: string; titlePrefix: string }> = []
  const storiesMeta: RolldownStorybookStaticIndex['storiesMeta'] = []

  for (const spec of plan.storySpecs) {
    const dirAbs = resolvePath(plan.configDir, spec.directory)
    const compiled = compileStoryGlob(spec.files)
    if (!compiled) return undefined
    const relDir = relative(plan.base, dirAbs).replaceAll('\\', '/')
    const normDir = relDir === '' ? '.' : (relDir.startsWith('../') ? relDir : './' + relDir)
    const dirPrefixRe = normDir === '.'
      ? '^\\.[\\\\/]?'
      : '^' + normDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('/', '[\\\\/]') + '[\\\\/]'
    storiesMeta.push({
      titlePrefix: spec.titlePrefix,
      files: spec.files,
      directory: normDir,
      importPathMatcher: `${dirPrefixRe}(?:${compiled.body})$`,
    })
    if (!existsSync(dirAbs)) continue
    const relMatches = matchStoryFilesInDir(dirAbs, compiled.re)
    for (const rel of relMatches) {
      if (/\.mdx$/i.test(rel)) return undefined
      if (!JS_FILE_EXT.test(rel)) return undefined
      const abs = resolvePath(dirAbs, rel)
      if (seenFiles.has(abs)) continue
      seenFiles.add(abs)
      const relToBase = relative(plan.base, abs).replaceAll('\\', '/')
      const importPath = relToBase.startsWith('../') ? relToBase : './' + relToBase
      matchedFiles.push({ abs, importPath, titlePrefix: spec.titlePrefix })
    }
  }

  if (!matchedFiles.length) return undefined

  const entries: Record<string, Record<string, unknown>> = {}
  const storyFiles: RolldownStorybookStaticIndex['storyFiles'] = []

  for (const file of matchedFiles) {
    let code: string
    try {
      code = readFileSync(file.abs, 'utf8')
    } catch {
      return undefined
    }
    if (!code.trim()) continue
    if (/\bimport\.meta\.glob\b/.test(code)) return undefined
    const parsed = parseCsfStaticAst(file.abs, plan.base, code, parseSync)
    if (!parsed) return undefined

    const fullTitle = file.titlePrefix ? `${file.titlePrefix}/${parsed.title}` : parsed.title
    if (!sbValidateTitle(fullTitle)) return undefined
    const exportOrder: string[] = []
    for (const story of parsed.stories) {
      const exportStoryName = sbStoryNameFromExport(story.exportName)
      let id: string
      try {
        id = sbToId(parsed.metaId ?? fullTitle, exportStoryName)
      } catch {
        return undefined
      }
      if (Object.hasOwn(entries, id)) return undefined
      const name = story.explicitName ?? exportStoryName
      const tags = sbCombineTags(
        'dev',
        'test',
        'manifest',
        ...parsed.metaTags,
        ...story.tags,
        ...(story.hasPlay ? ['play-fn'] : []),
      )
      entries[id] = {
        type: 'story',
        subtype: 'story',
        id,
        name,
        title: fullTitle,
        importPath: file.importPath,
        ...(parsed.componentPath ? { componentPath: parsed.componentPath } : {}),
        tags,
        exportName: story.exportName,
      }
      exportOrder.push(story.exportName)
    }
    storyFiles.push({ abs: file.abs, importPath: file.importPath, exportOrder })
  }

  if (!storyFiles.length) return undefined
  return {
    base: plan.base,
    configDir: plan.configDir,
    storiesKey,
    indexJson: JSON.stringify({ v: 5, entries }),
    storyFiles,
    storiesMeta,
  }
}

function rewriteStorybookGlobalImports(
  code: string,
  id: string,
  parseSync: (fileName: string, code: string) => any,
): string | null {
  if (!SB_GLOBALS_CODE_RE.test(code)) return null
  if (/import\s*\(\s*['"](?:storybook\/|@storybook\/(?:global|addon-docs\/blocks))/.test(code)) {
    bailoutRolldownSb('sb-global-dyn-import:' + id)
  }
  const cleanId = id.split('?')[0]
  let parsed: any
  try {
    parsed = parseSync(cleanId || 'module.js', code)
  } catch {
    return null
  }
  if (!parsed || (Array.isArray(parsed.errors) && parsed.errors.length > 0)) return null

  const edits: Array<{ start: number; end: number; text: string }> = []
  let didRewriteValue = false

  for (const stmt of parsed.program?.body ?? []) {
    if (stmt.type === 'ExportAllDeclaration' || (stmt.type === 'ExportNamedDeclaration' && stmt.source)) {
      const src = stmt.source?.value
      if (typeof src === 'string' && Object.hasOwn(SB_GLOBALS_MAP, src)) {
        bailoutRolldownSb('sb-global-reexport:' + id)
      }
      continue
    }
    if (stmt.type !== 'ImportDeclaration') continue
    const src = stmt.source?.value
    if (typeof src !== 'string' || !Object.hasOwn(SB_GLOBALS_MAP, src)) continue
    if (stmt.importKind === 'type') {
      edits.push({ start: stmt.start, end: stmt.end, text: '' })
      continue
    }

    const globalRef = SB_GLOBALS_MAP[src]
    const specs: any[] = (stmt.specifiers ?? []).filter((s: any) => s.importKind !== 'type')
    let replacement = ''
    if (!specs.length) {
      replacement = `void ${globalRef};`
    } else {
      let defaultLocal: string | undefined
      let nsLocal: string | undefined
      const named: string[] = []
      for (const s of specs) {
        if (s.type === 'ImportDefaultSpecifier') {
          defaultLocal = s.local.name
        } else if (s.type === 'ImportNamespaceSpecifier') {
          nsLocal = s.local.name
        } else if (s.type === 'ImportSpecifier') {
          const impName = s.imported.type === 'Identifier'
            ? s.imported.name
            : JSON.stringify(String(s.imported.value))
          const locName = s.local.name
          named.push(impName === locName ? locName : `${impName}: ${locName}`)
        }
      }
      const parts: string[] = []
      if (defaultLocal && nsLocal) {
        parts.push(`const { default: ${defaultLocal} } = ${globalRef};`)
        parts.push(`const ${nsLocal} = ${globalRef};`)
      } else if (nsLocal) {
        parts.push(`const ${nsLocal} = ${globalRef};`)
      } else if (defaultLocal || named.length) {
        const destruct = [
          ...(defaultLocal ? [`default: ${defaultLocal}`] : []),
          ...named,
        ]
        parts.push(`const { ${destruct.join(', ')} } = ${globalRef};`)
      } else {
        parts.push(`void ${globalRef};`)
      }
      replacement = parts.join(' ')
    }
    edits.push({ start: stmt.start, end: stmt.end, text: replacement })
    didRewriteValue = true
  }

  if (!edits.length) return null
  let out = ''
  let pos = 0
  for (const edit of edits) {
    out += code.slice(pos, edit.start) + edit.text
    pos = edit.end
  }
  out += code.slice(pos)
  if (didRewriteValue && !/[/\\]dist[/\\]preview[/\\]/.test(cleanId)) {
    return `import { setup as __sbInitializePreviewGlobals } from "${SB_RUNTIME_PREFIX}runtime.js";\n__sbInitializePreviewGlobals();\n${out}`
  }
  return out
}

function createRolldownSbGlobalsPlugin(parseSync: (fileName: string, code: string) => any) {
  return {
    name: 'design-sb-external-globals',
    transform: {
      filter: { code: SB_GLOBALS_CODE_RE },
      handler(code: string, id: string) {
        const rewritten = rewriteStorybookGlobalImports(code, id, parseSync)
        return rewritten !== null ? { code: rewritten, map: null } : null
      },
    },
  }
}

// Lean vendor frontier observer for direct Rolldown Storybook builds: skips
// `this.resolve` roundtrips for importers already inside real `node_modules`.
function createRolldownSbVendorObservePlugin(
  root: string,
  base: string,
  out: GraphObserveState,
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
  const isBuiltinHelper = (id: string) =>
    id === '\0vite/preload-helper.js' ||
    id === '\0commonjsHelpers.js' ||
    id.startsWith('\0rolldown/') ||
    id.startsWith(SB_RUNTIME_PREFIX)

  return {
    name: 'design-sb-vendor-observe',
    resolveId: {
      filter: { id: /^(?:[^./#\0]|.*[/\\]node_modules[/\\])/ },
      async handler(this: any, source: string, importer?: string, options?: any) {
        if (!importer || source.startsWith('\0') || source.includes('?') || NON_JS_ASSET_EXT.test(source)) return null
        if (Object.hasOwn(SB_GLOBALS_MAP, source)) return null
        if (source.startsWith('./') || source.startsWith('../')) return null
        if (/^(?:virtual:|data:|https?:|node:|#)/.test(source)) return null
        // Skip importers already inside real node_modules — frontier specs always
        // originate from non-pure (user/virtual/workspace) modules.
        if (isRealNmJs(importer)) return null
        const isAbs = source.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(source)
        if (isAbs) {
          if (!source.includes('/node_modules/') && !source.includes('\\node_modules\\')) return null
          if (!JS_FILE_EXT.test(source)) return null
          let set = sourceToResolved.get(source)
          if (!set) { set = new Set(); sourceToResolved.set(source, set) }
          set.add(source)
          return null
        }
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
        if (!resolved || resolved.external || !resolved.id || resolved.id.startsWith('\0') || resolved.id.includes('?')) return null
        if (!JS_FILE_EXT.test(resolved.id)) return null
        let set = sourceToResolved.get(resolved.id)
        if (!set) { set = new Set(); sourceToResolved.set(resolved.id, set) }
        set.add(source)
        return null
      },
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
          if (deps.some(d => !pure.has(d) && !isBuiltinHelper(d))) {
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

async function prebundleGraphVendorWithRolldown(
  rolldownMod: any,
  parseSync: (fileName: string, code: string) => any,
  base: string,
  opts: {
    define: Record<string, string>
    vueEsmBundlerPath?: string
    activeRuntime?: ActiveStorybookRuntime
    preloadDynamicMatch?: RegExp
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

  const prevNodeEnv = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  try {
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
  } finally {
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = prevNodeEnv
  }

  if (!Object.keys(inputMap).length) {
    opts.onDisable(opts.key)
    return
  }

  await mkdir(opts.vendorRoot, { recursive: true, mode: 0o700 })
  const tmpDir = join(opts.vendorRoot, '.tmp-' + randomBytes(6).toString('hex'))
  const finalDir = join(opts.vendorRoot, opts.key)
  const plugins: any[] = []
  if (virtualEntries.size) {
    plugins.push({
      name: 'design-vendor-virtual',
      resolveId: {
        filter: { id: /^\0design-vendor:/ },
        handler(id: string) { return virtualEntries.has(id) ? id : null },
      },
      load: {
        filter: { id: /^\0design-vendor:/ },
        handler(id: string) { return virtualEntries.get(id) ?? null },
      },
    })
  }
  plugins.push({
    name: 'design-sb-runtime-ext',
    resolveId: {
      filter: { id: /^\/__vendor\/sb-runtime\// },
      handler(id: string) { return { id, external: true } },
    },
  })
  if (opts.activeRuntime) {
    plugins.push(createStorybookPrebuiltRuntimePlugin(opts.activeRuntime, true))
  }
  if (opts.vueEsmBundlerPath) {
    const vuePath = opts.vueEsmBundlerPath
    plugins.push({
      name: 'design-sb-vue-alias',
      resolveId: {
        filter: { id: /^vue$/ },
        handler() { return vuePath },
      },
    })
  }
  plugins.push(createRolldownSbGlobalsPlugin(parseSync))

  let bundle: any
  try {
    bundle = await rolldownMod.rolldown({
      input: inputMap,
      cwd: base,
      platform: 'browser',
      resolve: {
        conditionNames: ['storybook', 'stories', 'test', 'import', 'module', 'browser', 'default'],
        mainFields: ['browser', 'module', 'jsnext:main', 'jsnext'],
      },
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
    const { preloadFiles, staticDeps } = extractVendorStaticGraph(outputs, files, opts.preloadDynamicMatch)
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
    void evictVendorCache(opts.vendorRoot, opts.key)
  } catch {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    opts.onDisable(opts.key)
  } finally {
    await bundle?.close?.().catch(() => {})
  }
}

function getStorybookPreviewTemplates(coreLoc: StorybookCoreLoc): { head: string; body: string } {
  const cached = sbPreviewTemplatesCache.get(coreLoc.pkgDir)
  if (cached) return cached
  const headPath = join(coreLoc.pkgDir, 'assets/server/base-preview-head.html')
  const bodyPath = join(coreLoc.pkgDir, 'assets/server/base-preview-body.html')
  const templates = {
    head: existsSync(headPath) ? readFileSync(headPath, 'utf8') : '',
    body: existsSync(bodyPath) ? readFileSync(bodyPath, 'utf8') : '',
  }
  sbPreviewTemplatesCache.set(coreLoc.pkgDir, templates)
  return templates
}

async function copyStorybookCommonAssetsFast(assetsBrowserDir: string, output: string): Promise<void> {
  if (!existsSync(assetsBrowserDir)) return
  let files = sbAssetsBrowserFilesCache.get(assetsBrowserDir)
  if (!files) {
    files = (await readdir(assetsBrowserDir, { withFileTypes: true }))
      .filter(e => e.isFile())
      .map(e => e.name)
    sbAssetsBrowserFilesCache.set(assetsBrowserDir, files)
  }
  if (!files.length) return
  await linkOrCopyFiles(assetsBrowserDir, join(output, 'sb-common-assets'), files)
}

async function copyRolldownStaticDirs(staticDirs: RolldownStorybookStaticDir[], output: string): Promise<void> {
  if (!staticDirs.length) return
  const skipPaths = new Set(['index.html', 'iframe.html', 'index.json', 'project.json'].map(f => resolvePath(output, f)))
  await Promise.all(staticDirs.map(async ({ fromAbs, toRel }) => {
    const targetPath = toRel ? join(output, toRel) : output
    await cp(fromAbs, targetPath, {
      dereference: true,
      preserveTimestamps: true,
      filter: (_src, dest) => !skipPaths.has(resolvePath(dest)),
      recursive: true,
      force: true,
    })
  }))
}

function collectStorybookChunkPreloads(bundleObj: Record<string, any>): string[] {
  type ChunkMeta = { fileName: string; isEntry: boolean; imports: string[]; dynamicImports: string[]; size: number }
  const chunks: ChunkMeta[] = []
  const chunkMap = new Map<string, ChunkMeta>()
  for (const item of Object.values(bundleObj)) {
    if (!item || item.type !== 'chunk' || typeof item.fileName !== 'string') continue
    const entry: ChunkMeta = {
      fileName: item.fileName.replace(/^\.\//, ''),
      isEntry: Boolean(item.isEntry),
      imports: Array.isArray(item.imports) ? item.imports.map((i: string) => i.replace(/^\.\//, '')) : [],
      dynamicImports: Array.isArray(item.dynamicImports) ? item.dynamicImports.map((i: string) => i.replace(/^\.\//, '')) : [],
      size: typeof item.code === 'string' ? item.code.length : 0,
    }
    chunks.push(entry)
    chunkMap.set(entry.fileName, entry)
  }
  const preload = new Set<string>()
  const addStaticClosure = (rootName: string, target: Set<string>) => {
    const stack = [rootName]
    while (stack.length) {
      const name = stack.pop()!
      if (target.has(name)) continue
      const meta = chunkMap.get(name)
      if (!meta) continue
      if (!meta.isEntry) target.add(name)
      for (const imp of meta.imports) {
        if (!target.has(imp) && chunkMap.has(imp)) stack.push(imp)
      }
    }
  }
  const entryAndStatic = new Set<string>()
  const directDynamicRoots = new Set<string>()
  for (const c of chunks) {
    if (!c.isEntry) continue
    entryAndStatic.add(c.fileName)
    addStaticClosure(c.fileName, preload)
  }
  for (const name of preload) entryAndStatic.add(name)
  for (const name of entryAndStatic) {
    const meta = chunkMap.get(name)
    if (!meta) continue
    for (const dyn of meta.dynamicImports) {
      if (chunkMap.has(dyn) && !preload.has(dyn)) directDynamicRoots.add(dyn)
    }
  }
  for (const c of chunks) {
    if (!c.isEntry && /(?:^|\/)react-dom/i.test(c.fileName)) {
      addStaticClosure(c.fileName, preload)
    }
  }
  if (directDynamicRoots.size > 0 && directDynamicRoots.size <= 8) {
    const candidate = new Set<string>()
    for (const rootName of directDynamicRoots) addStaticClosure(rootName, candidate)
    let bytes = 0
    for (const name of candidate) {
      if (!preload.has(name)) bytes += chunkMap.get(name)?.size ?? 0
    }
    if (bytes <= 1_536 * 1024) {
      for (const name of candidate) preload.add(name)
    }
  } else {
    const nonEntry = chunks.filter(c => !c.isEntry && !preload.has(c.fileName))
    const totalNonEntryBytes = nonEntry.reduce((sum, c) => sum + c.size, 0)
    if (nonEntry.length <= 12 && totalNonEntryBytes <= 256 * 1024) {
      for (const c of nonEntry) preload.add(c.fileName)
    }
  }
  return [...preload].sort()
}

function renderStorybookIframeHtml(opts: {
  coreLoc: StorybookCoreLoc
  plan: RolldownStorybookPlan
  storiesMeta: RolldownStorybookStaticIndex['storiesMeta']
  entryFileName: string
  cssFileName?: string
  activeRuntime: ActiveStorybookRuntime
  vendorEntry?: VendorCacheEntry
  chunkPreloads: string[]
}): string {
  const { coreLoc, plan, storiesMeta, entryFileName, cssFileName, activeRuntime, vendorEntry, chunkPreloads } = opts
  const templates = getStorybookPreviewTemplates(coreLoc)
  const headPreloads: string[] = [
    '    <link rel="preload" href="./index.json" as="fetch" crossorigin="">',
    ...activeRuntime.relFiles.map(rel => `    <link rel="modulepreload" crossorigin="" href="${SB_RUNTIME_PREFIX}${rel}">`),
  ]
  if (vendorEntry) {
    for (const vf of (vendorEntry.preloadFiles ?? vendorEntry.files)) {
      headPreloads.push(`    <link rel="modulepreload" href="/__vendor/${vf}">`)
    }
  }
  const tailPreloads = chunkPreloads.map(f => `    <link rel="modulepreload" crossorigin="" href="./${f}">`)
  const cssTag = cssFileName ? `\n    <link rel="stylesheet" crossorigin href="./${cssFileName}">` : ''
  const fontBlock = existsSync(coreLoc.assetsBrowser)
    ? `    <style>
      @font-face {
        font-family: 'Nunito Sans';
        font-style: normal;
        font-weight: 400;
        font-display: swap;
        src: url('./sb-common-assets/nunito-sans-regular.woff2') format('woff2');
      }
      @font-face {
        font-family: 'Nunito Sans';
        font-style: italic;
        font-weight: 400;
        font-display: swap;
        src: url('./sb-common-assets/nunito-sans-italic.woff2') format('woff2');
      }
      @font-face {
        font-family: 'Nunito Sans';
        font-style: normal;
        font-weight: 700;
        font-display: swap;
        src: url('./sb-common-assets/nunito-sans-bold.woff2') format('woff2');
      }
      @font-face {
        font-family: 'Nunito Sans';
        font-style: italic;
        font-weight: 700;
        font-display: swap;
        src: url('./sb-common-assets/nunito-sans-bold-italic.woff2') format('woff2');
      }
    </style>\n`
    : ''

  return `<!doctype html>
<html lang="en">
  <head>
${headPreloads.join('\n')}
    <meta charset="utf-8" />
    <title>Storybook</title>
    <meta name="viewport" content="width=device-width, initial-scale=1" />
${fontBlock}    <script>
      window.CONFIG_TYPE = 'PRODUCTION';
      window.LOGLEVEL = 'error';
      window.FRAMEWORK_OPTIONS = ${JSON.stringify(plan.frameworkOptions)};
      window.CHANNEL_OPTIONS = ${JSON.stringify(plan.channelOptions)};
      window.FEATURES = ${JSON.stringify(plan.features)};
      window.STORIES = ${JSON.stringify(storiesMeta)};
      window.DOCS_OPTIONS = ${JSON.stringify(plan.docsOptions)};
      window.TAGS_OPTIONS = ${JSON.stringify(plan.tagsOptions)};
      window["__STORYBOOK_BLOCKS_EMPTY_MODULE__"] = {};
      window.module = undefined;
      window.global = window;
    </script>
${templates.head}${cssTag}
${tailPreloads.join('\n')}
  </head>
  <body>
${templates.body}
    <div id="storybook-root"></div>
    <div id="storybook-docs"></div>
    <script type="module" crossorigin src="./${entryFileName}"></script>
  </body>
</html>
`
}

function generateStorybookVirtualEntry(
  plan: RolldownStorybookPlan,
  staticIndex: RolldownStorybookStaticIndex,
  args?: Options['args'],
): string {
  const imports: string[] = [
    `import { setup } from ${JSON.stringify(SB_RUNTIME_PREFIX + 'runtime.js')};`,
    `import * as __sbRendererPreview from ${JSON.stringify(plan.rendererEntryPreview)};`,
  ]
  const configs = ['__sbRendererPreview']
  if (plan.previewFile) {
    imports.push(`import * as __sbUserPreview from ${JSON.stringify(plan.previewFile)};`)
    configs.push('__sbUserPreview')
  }
  let argTypesDecl = ''
  if (args && Object.keys(args).length) {
    const types = Object.fromEntries(
      Object.entries(args).map(([name, value]) => [name, { type: { name: typeof value } }]),
    )
    argTypesDecl = `const __sbArgTypesPreview = { argTypes: ${JSON.stringify(types)} };\n`
    configs.push('__sbArgTypesPreview')
  }
  const importerEntries = staticIndex.storyFiles
    .map(f => `  ${JSON.stringify(f.importPath)}: () => import(${JSON.stringify(f.abs)})`)
    .join(',\n')

  return `${imports.join('\n')}
setup();
const { createBrowserChannel } = __STORYBOOK_MODULE_CHANNELS__;
const { addons, PreviewWeb, composeConfigs } = __STORYBOOK_MODULE_PREVIEW_API__;
const channel = createBrowserChannel({ page: 'preview' });
addons.setChannel(channel);
${argTypesDecl}const importers = {
${importerEntries}
};
async function importFn(path) {
  return await importers[path]();
}
function getProjectAnnotations() {
  return composeConfigs([${configs.join(', ')}]);
}
window.__STORYBOOK_PREVIEW__ = window.__STORYBOOK_PREVIEW__ || new PreviewWeb(importFn, getProjectAnnotations);
window.__STORYBOOK_STORY_STORE__ = window.__STORYBOOK_STORY_STORE__ || window.__STORYBOOK_PREVIEW__.storyStore;
`
}

async function tryRunRolldownStorybookBuild(opts: {
  coreLoc: StorybookCoreLoc
  root: string
  base: string
  configDir: string
  output: string
  stories?: string[]
  storiesKey: string
  args?: Options['args']
  state?: WarmState
  activeRuntime: ActiveStorybookRuntime
  vendorRoot?: string
  vendorKey?: string
  vendorEntry?: VendorCacheEntry
  runtimeCacheRoot?: string
  rolldownEnvChanged: boolean
  storyFilesChanged: boolean
}): Promise<boolean> {
  const {
    coreLoc, root, base, configDir, output, stories, storiesKey, args, state,
    activeRuntime, vendorRoot, vendorKey, vendorEntry, runtimeCacheRoot,
    rolldownEnvChanged, storyFilesChanged,
  } = opts
  if (state && vendorKey && state.sbRolldownDisabledKey === vendorKey) return false

  const cachedPlan = !rolldownEnvChanged &&
    !stories &&
    state?.sbRolldownPlan &&
    state.sbRolldownPlan.base === base &&
    state.sbRolldownPlan.configDir === configDir
    ? state.sbRolldownPlan
    : undefined

  // Load Rolldown (+ experimental parseSync/minify) first; if cachedPlan exists
  // for Vue we can load plugin-vue concurrently right away.
  const initialMods = await ensureRolldownStorybookModules(
    root,
    base,
    cachedPlan?.framework ?? 'react',
    state,
  )
  if (!initialMods) return false

  let plan = cachedPlan
  if (!plan) {
    plan = inspectRolldownStorybook(root, base, configDir, initialMods.rolldownExpMod.parseSync, stories)
    if (!plan) return false
    if (state && !stories) state.sbRolldownPlan = plan
  }

  const mods = plan.framework === 'vue' && !initialMods.pluginVueMod
    ? await ensureRolldownStorybookModules(root, base, 'vue', state)
    : initialMods
  if (!mods || (plan.framework === 'vue' && !mods.pluginVueMod)) return false

  const parseSync = mods.rolldownExpMod.parseSync as (fileName: string, code: string) => any

  let staticIndex = !storyFilesChanged &&
    state?.sbRolldownStatic &&
    state.sbRolldownStatic.base === base &&
    state.sbRolldownStatic.configDir === configDir &&
    state.sbRolldownStatic.storiesKey === storiesKey
    ? state.sbRolldownStatic
    : undefined

  if (!staticIndex) {
    staticIndex = indexStorybookStatic(plan, storiesKey, parseSync)
    if (!staticIndex) return false
    if (state) state.sbRolldownStatic = staticIndex
  }

  const entryCode = generateStorybookVirtualEntry(plan, staticIndex, args)
  const exportOrderByAbs = new Map<string, string[]>()
  for (const sf of staticIndex.storyFiles) {
    exportOrderByAbs.set(sf.abs, sf.exportOrder)
    exportOrderByAbs.set(sf.abs.replaceAll('\\', '/'), sf.exportOrder)
  }

  const shouldObserve = Boolean(
    state && !vendorEntry && !stories && vendorRoot && vendorKey && state.sbVendorDisabledKey !== vendorKey,
  )
  const observeState: GraphObserveState | undefined = shouldObserve ? { frontier: [] } : undefined

  const cssIdToPath = new Map<string, string>()
  const assetIdToPath = new Map<string, string>()
  const cssSeen = new Set<string>()
  const cssChunks: string[] = []
  const plugins: any[] = []

  // 1. Virtual preview entry + external prebuilt Storybook runtime
  plugins.push({
    name: 'design-sb-rolldown-entry',
    resolveId: {
      filter: { id: /^(?:\0design-sb:entry\.js|\/__vendor\/sb-runtime\/)/ },
      handler(source: string) {
        if (source === SB_ROLLDOWN_ENTRY_ID) return SB_ROLLDOWN_ENTRY_ID
        if (source.startsWith(SB_RUNTIME_PREFIX)) return { id: source, external: true }
        return null
      },
    },
    load: {
      filter: { id: /^\0design-sb:entry\.js$/ },
      handler() { return { code: entryCode, moduleType: 'js' } },
    },
  })
  plugins.push(createStorybookPrebuiltRuntimePlugin(activeRuntime, true))

  // 2. Vendor externalization (warm/parallel) OR lean frontier observer (cold)
  if (vendorEntry) {
    plugins.push(createVendorExternalPlugin(vendorEntry, '/__vendor/', root, base, {
      allowVirtualImporters: true,
      injectModulePreload: false,
      useHookFilter: true,
    }))
  } else if (observeState) {
    plugins.push(createRolldownSbVendorObservePlugin(root, base, observeState))
  }

  // 3. Vue exact alias (`vue` -> `vue/dist/vue.esm-bundler.js`) for runtime template compilation
  if (plan.framework === 'vue' && plan.vueEsmBundlerPath) {
    const vueBundler = plan.vueEsmBundlerPath
    plugins.push({
      name: 'design-sb-vue-alias',
      resolveId: {
        filter: { id: /^vue$/ },
        handler() { return vueBundler },
      },
    })
  }

  // 4. Storybook global package import rewriter (`storybook/test`, `storybook/preview-api`, etc.)
  plugins.push(createRolldownSbGlobalsPlugin(parseSync))

  // 5. Inject `__namedExportsOrder` into story modules (exact match to Storybook builder-vite)
  plugins.push({
    name: 'design-sb-export-order',
    transform: {
      filter: { id: /\.(?:stories|story)\.[cm]?[jt]sx?$/i },
      handler(code: string, id: string) {
        const cleanId = id.split('?')[0]
        const order = exportOrderByAbs.get(cleanId) ?? exportOrderByAbs.get(cleanId.replaceAll('\\', '/'))
        if (!order || code.includes('__namedExportsOrder')) return null
        return {
          code: `${code}\n;export const __namedExportsOrder = ${JSON.stringify(order)};\n`,
          map: null,
        }
      },
    },
  })

  // 6. CSS, static assets, import.meta guards, and HTML + index.json emission
  plugins.push({
    name: 'design-sb-rolldown-assets',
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
              bailoutRolldownSb('vue-query:' + source)
            }
            return null
          }
          bailoutRolldownSb('query:' + source)
        }
        if (UNSUPPORTED_ASSET_EXT.test(source) || /\.module\.css$/i.test(source)) {
          bailoutRolldownSb('ext:' + source)
        }
        const isCss = /\.css$/i.test(source)
        const isAsset = !isCss && STATIC_ASSET_EXT.test(source)
        if (!isCss && !isAsset) return null

        const finish = (resolvedPath: string | undefined) => {
          if (!resolvedPath || !existsSync(resolvedPath)) return null
          if (isCss) {
            const vid = '\0design-sb-css:' + resolvedPath.replace(/\.css$/i, '.js')
            cssIdToPath.set(vid, resolvedPath)
            return { id: vid, moduleSideEffects: true }
          }
          const vid = '\0design-sb-asset:' + resolvedPath + '.js'
          assetIdToPath.set(vid, resolvedPath)
          return { id: vid, moduleSideEffects: false }
        }

        if (source.startsWith('.')) {
          if (!importer || importer.startsWith('\0')) bailoutRolldownSb('rel-no-importer:' + source)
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
      filter: { id: /^\0design-sb-(?:css|asset):/ },
      handler(this: any, id: string) {
        const cssPath = cssIdToPath.get(id)
        if (cssPath) {
          const cssText = readFileSync(cssPath, 'utf8')
          if (hasUnsupportedCssFeatures(cssText)) bailoutRolldownSb('css-feature:' + cssPath)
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
            const mime = SB_ASSET_MIME[ext] ?? 'application/octet-stream'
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
            code: `export default ${JSON.stringify('./' + fileName)};\n`,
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
          /\bimport\.meta\.env(?!\.(?:MODE|BASE_URL|PROD|DEV|SSR|STORYBOOK)\b)/.test(code)
        ) {
          bailoutRolldownSb('import-meta:' + id)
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
      if (!entryFileName) bailoutRolldownSb('missing-entry-chunk')
      let cssFileName: string | undefined
      if (cssChunks.length > 0) {
        const combinedCss = cssChunks.join('\n')
        const cssHash = createHash('sha256').update(combinedCss).digest('base64url').slice(0, 8)
        cssFileName = `assets/style-${cssHash}.css`
        this.emitFile({ type: 'asset', fileName: cssFileName, source: combinedCss })
      }
      const chunkPreloads = collectStorybookChunkPreloads(bundleObj)
      const html = renderStorybookIframeHtml({
        coreLoc,
        plan: plan!,
        storiesMeta: staticIndex!.storiesMeta,
        entryFileName,
        cssFileName,
        activeRuntime,
        vendorEntry,
        chunkPreloads,
      })
      this.emitFile({ type: 'asset', fileName: 'iframe.html', source: html })
      this.emitFile({ type: 'asset', fileName: 'index.json', source: staticIndex!.indexJson })
    },
  })

  // 7. Vue SFC compilation + style collection
  if (plan.framework === 'vue') {
    plugins.push(createWrappedVuePluginForSb(mods.pluginVueMod, base))
    plugins.push({
      name: 'design-sb-vue-style-collect',
      transform: {
        filter: { id: /[?&]type=style\b.*lang\.css|lang\.css.*[?&]type=style\b/ },
        handler(code: string, id: string) {
          if (hasUnsupportedCssFeatures(code)) bailoutRolldownSb('vue-css-feature:' + id)
          cssChunks.push(code)
          return { code: '', moduleType: 'js' }
        },
      },
    })
  }

  const define: Record<string, string> = {
    'process.env.NODE_ENV': '"production"',
    'import.meta.env.MODE': '"production"',
    'import.meta.env.BASE_URL': '"./"',
    'import.meta.env.PROD': 'true',
    'import.meta.env.DEV': 'false',
    'import.meta.env.SSR': 'false',
    'import.meta.env.STORYBOOK': '"true"',
    ...(plan.framework === 'vue' ? {
      __VUE_OPTIONS_API__: 'true',
      __VUE_PROD_DEVTOOLS__: 'false',
      __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
    } : {}),
  }

  await mkdir(output, { recursive: true })
  const ioTask = Promise.all([
    vendorEntry ? copyVendorFiles(vendorEntry, output) : Promise.resolve(),
    copyPrebuiltStorybookRuntime(activeRuntime, output),
    copyStorybookCommonAssetsFast(coreLoc.assetsBrowser, output),
    plan.staticDirs.length ? copyRolldownStaticDirs(plan.staticDirs, output) : Promise.resolve(),
  ])

  let bundle: any
  try {
    bundle = await mods.rolldownMod.rolldown({
      input: { iframe: SB_ROLLDOWN_ENTRY_ID },
      cwd: base,
      platform: 'browser',
      resolve: {
        conditionNames: ['storybook', 'stories', 'test', 'import', 'module', 'browser', 'default'],
        mainFields: ['browser', 'module', 'jsnext:main', 'jsnext'],
      },
      onwarn() {},
      treeshake: true,
      transform: {
        define,
        ...(plan.framework === 'react' ? { jsx: { runtime: 'automatic' } } : {}),
      },
      plugins,
    })
    await Promise.all([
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
  } catch (err: any) {
    await ioTask.catch(() => {})
    const vuePluginInternalErr =
      plan.framework === 'vue' &&
      err instanceof Error &&
      typeof err.stack === 'string' &&
      err.stack.includes('@vitejs/plugin-vue') &&
      (err.name === 'TypeError' || err.message.includes('Cannot read properties'))
    if (isRolldownSbBailout(err) || vuePluginInternalErr) {
      await emptyDir(output)
      if (state && vendorKey) state.sbRolldownDisabledKey = vendorKey
      return false
    }
    throw err
  } finally {
    await bundle?.close?.().catch(() => {})
  }

  // Schedule minified sb-runtime immediately in background (Rust OXC minify ~45ms,
  // zero Vite import needed!) so it's ready on disk for warm & parallel builds.
  if (activeRuntime.mode === 'prebuilt' && runtimeCacheRoot && typeof mods.rolldownExpMod?.minify === 'function') {
    scheduleOptimizedStorybookRuntime(mods.rolldownExpMod, activeRuntime.info, runtimeCacheRoot)
  }

  // Schedule minified sb-vendor-v6 prebundling directly with Rolldown in background.
  if (shouldObserve && observeState && observeState.frontier.length > 0 && state && vendorRoot && vendorKey) {
    const vendorDefine: Record<string, string> = {
      'process.env.NODE_ENV': '"production"',
      ...(plan.framework === 'vue' ? {
        __VUE_OPTIONS_API__: 'true',
        __VUE_PROD_DEVTOOLS__: 'false',
        __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: 'false',
      } : {}),
    }
    const pending = prebundleGraphVendorWithRolldown(mods.rolldownMod, parseSync, base, {
      define: vendorDefine,
      vueEsmBundlerPath: plan.vueEsmBundlerPath,
      activeRuntime,
      preloadDynamicMatch: /(?:^|\/)(?:chunk-)?react-dom/i,
      vendorRoot,
      key: vendorKey,
      frontier: observeState.frontier,
      onReady: entry => { state.sbVendor = entry },
      onDisable: key => { state.sbVendorDisabledKey = key },
    }).catch(() => {}).finally(() => {
      if (state.sbVendorPending === pending) state.sbVendorPending = undefined
    })
    state.sbVendorPending = pending
  }

  return true
}

async function preloadRolldownStorybook(
  root: string,
  base: string,
  configDir: string,
  coreLoc: StorybookCoreLoc,
  viteEntry: string | undefined,
  vendorRoot: string,
  state: WarmState,
  options: Options,
): Promise<{ handled: boolean; warmReady: boolean }> {
  const activeRuntime = resolveActiveStorybookRuntime(coreLoc, vendorRoot)
  if (!activeRuntime) return { handled: false, warmReady: false }

  const initialMods = await ensureRolldownStorybookModules(root, base, 'react', state)
  if (!initialMods) return { handled: false, warmReady: false }

  const parseSync = initialMods.rolldownExpMod.parseSync as (fileName: string, code: string) => any
  const plan = inspectRolldownStorybook(root, base, configDir, parseSync)
  if (!plan) return { handled: false, warmReady: false }

  const mods = plan.framework === 'vue'
    ? await ensureRolldownStorybookModules(root, base, 'vue', state)
    : initialMods
  if (!mods || (plan.framework === 'vue' && !mods.pluginVueMod)) return { handled: false, warmReady: false }

  state.sbRolldownPlan = plan
  const viteVersion = viteVersionFromEntry(viteEntry, state.viteEntry === viteEntry ? state.viteMod : undefined)
  const key = computeStorybookVendorKey(root, base, configDir, coreLoc.pkgPath, viteVersion, false)
  const loaded = loadVendorFromDisk(vendorRoot, key)
  if (loaded) state.sbVendor = loaded

  const requestedOnly = (options.previewSettings as { stories?: string } | undefined)?.stories === 'requested'
  if (!requestedOnly) {
    const staticIndex = indexStorybookStatic(plan, '', parseSync)
    if (staticIndex) state.sbRolldownStatic = staticIndex
  }
  getStorybookPreviewTemplates(coreLoc)
  await warmRolldownEngine(mods.rolldownMod, plan.framework)
  if (!state.sbVendor) {
    const refreshed = loadVendorFromDisk(vendorRoot, key)
    if (refreshed) state.sbVendor = refreshed
  }
  return { handled: true, warmReady: Boolean(state.sbVendor && (requestedOnly || state.sbRolldownStatic)) }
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

  const changedFiles = opts.changes
    ? [...opts.changes.changed, ...opts.changes.deleted].map(f => f.replaceAll('\\', '/'))
    : []
  const configOrDepsChanged = !opts.changes || opts.changes.all ||
    changedFiles.some(f => VENDOR_INVALIDATING.test(f) || /(?:^|\/)\.storybook(?:\/|$)/.test(f))
  const rolldownEnvChanged = configOrDepsChanged || changedFiles.some(f => ROLLDOWN_SB_INVALIDATING.test(f))
  const storyFilesChanged = rolldownEnvChanged || changedFiles.some(f => SB_STORY_FILE_CHANGE.test(f))
  if (configOrDepsChanged) {
    vueCompilerByBase.delete(base)
    if (state) {
      state.sbVendor = undefined
      state.sbVendorDisabledKey = undefined
    }
  }
  if (rolldownEnvChanged && state) {
    state.sbRolldownPlan = undefined
    state.sbRolldownDisabledKey = undefined
    state.sbRolldownStatic = undefined
  } else if (storyFilesChanged && state) {
    state.sbRolldownStatic = undefined
  }

  const allowVendor = Boolean(state && viteEntry)
  const hasPersistentCache = Boolean(opts.cacheDir) || (basename(root) === 'src' && /^slot-\d+$/.test(basename(dirname(root))))
  const runtimeCacheRoot = hasPersistentCache ? sharedWorkspaceVendorDir(root, opts.cacheDir) : undefined
  const vendorRoot = allowVendor ? sharedWorkspaceVendorDir(root, opts.cacheDir) : undefined
  const activeRuntime = resolveActiveStorybookRuntime(coreLoc, runtimeCacheRoot)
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

  const start = performance.now()
  let exitCode: number | null = 0

  // Fastest path: Direct Rolldown Storybook preview builder (bypasses core-server,
  // builder-vite, loadAllPresets, csf-tools, and vite.build for standard React/Vue
  // Storybooks). Falls back cleanly on any unsupported config/CSF/CSS/asset feature.
  if (!opts.useTempCore && activeRuntime) {
    forgetVueTypes([base], editedFiles(base, opts.changes))
    let builtRolldown = false
    try {
      builtRolldown = await withStdoutToStderr(() =>
        tryRunRolldownStorybookBuild({
          coreLoc,
          root,
          base,
          configDir: resolvedConfigDir,
          output,
          stories: opts.stories,
          storiesKey,
          args: opts.args,
          state,
          activeRuntime,
          vendorRoot,
          vendorKey,
          vendorEntry,
          runtimeCacheRoot,
          rolldownEnvChanged,
          storyFilesChanged,
        }),
      )
    } catch (error) {
      exitCode = 1
      recordBuildTiming('storybook', 'build', 5, ['--preview-only', '--quiet'], start, exitCode)
      throw error
    }
    if (builtRolldown) {
      recordBuildTiming('storybook', 'build', 5, ['--preview-only', '--quiet'], start, 0)
      return
    }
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
        const isRolldown = Boolean(viteMod.rolldownVersion)
        const cleanPlugins = filterPlugins(sbWarm.viteConfig.plugins, SB_INTERNAL_DROP_PLUGINS)
        const outDirPlugin = {
          name: 'design-sb-outdir',
          enforce: 'post' as const,
          config: () => ({ build: { outDir: output, emptyOutDir: false } }),
          configEnvironment: (name: string) => name === 'client' ? { build: { outDir: output, emptyOutDir: false } } : null,
        }
        const warmPlugins: any[] = []
        if (activeRuntime) {
          warmPlugins.push(createStorybookPrebuiltRuntimePlugin(activeRuntime, isRolldown))
        }
        if (vendorEntry) {
          warmPlugins.push(createVendorExternalPlugin(vendorEntry, '/__vendor/', root, base, {
            allowVirtualImporters: true,
            injectModulePreload: true,
          }))
        }
        warmPlugins.push(...cleanPlugins, outDirPlugin, createStorybookPreloadPlugin(activeRuntime))

        const prevCwd = process.cwd()
        process.env.STORYBOOK_PROJECT_ROOT = root
        process.env.STORYBOOK_DISABLE_TELEMETRY = '1'
        if (prevCwd !== base) process.chdir(base)
        // Overlap static/vendor/runtime hard-linking with Vite bundling; `emptyOutDir: false`
        // and `publicDir: false` keep their output paths disjoint (`iframe.html` + `assets/*`
        // vs static assets + `__vendor/*`).
        const ioTask = Promise.all([
          linkOrCopyFiles(sbWarm.staticSourceDir, output, sbWarm.staticFiles),
          vendorEntry ? copyVendorFiles(vendorEntry, output) : Promise.resolve(),
          activeRuntime ? copyPrebuiltStorybookRuntime(activeRuntime, output) : Promise.resolve(),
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
        if (activeRuntime?.mode === 'prebuilt' && runtimeCacheRoot) {
          scheduleOptimizedStorybookRuntime(viteMod, activeRuntime.info, runtimeCacheRoot)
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
  const shouldObserve = Boolean(
    allowVendor && !vendorEntry && !opts.stories && vendorRoot && vendorKey && state!.sbVendorDisabledKey !== vendorKey,
  )
  const observeState: GraphObserveState | undefined = shouldObserve ? { frontier: [] } : undefined
  const preset: PreviewPresetRun = {
    root,
    base,
    configDir: resolvedConfigDir,
    changes: opts.changes,
    stories: opts.stories,
    argTypes,
    webpack: false,
    prebuiltRuntime: activeRuntime,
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
      let runtimeCopied = false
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
          prebuiltRuntime: activeRuntime,
          vendorEntry,
        })
        if (directStatus === 'ok') {
          vendorCopied = Boolean(vendorEntry)
          runtimeCopied = Boolean(activeRuntime)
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
      const [, , staticFiles] = await Promise.all([
        vendorEntry && !vendorCopied ? copyVendorFiles(vendorEntry, output) : Promise.resolve(),
        activeRuntime && !runtimeCopied ? copyPrebuiltStorybookRuntime(activeRuntime, output) : Promise.resolve(),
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
      const needRuntimeOptimize = Boolean(activeRuntime?.mode === 'prebuilt' && runtimeCacheRoot && viteEntry && state)
      if (shouldObserve && observeState && observeState.frontier.length > 0 && state && vendorRoot && vendorKey && viteEntry) {
        const baseExtraPlugins = pickNamedPlugins(
          preset.capturedConfig?.plugins,
          new Set(['storybook:external-globals-plugin', 'storybook:react-dedupe']),
        )
        let loadedViteMod: any
        const pending = (async () => {
          let viteMod = state.viteEntry === viteEntry ? state.viteMod : undefined
          if (!viteMod) {
            viteMod = await import(pathToFileURL(viteEntry).href)
            state.viteMod = viteMod
            state.viteEntry = viteEntry
          }
          loadedViteMod = viteMod
          const vendorPlugins = [
            ...(activeRuntime ? [createStorybookPrebuiltRuntimePlugin(activeRuntime, Boolean(viteMod.rolldownVersion))] : []),
            ...baseExtraPlugins,
          ]
          await prebundleGraphVendor(viteMod, base, {
            mode: observeState.capturedMode || 'production',
            define: observeState.capturedDefine,
            resolve: preset.capturedConfig?.resolve,
            extraPlugins: vendorPlugins,
            preloadDynamicMatch: /(?:^|\/)(?:chunk-)?react-dom/i,
            vendorRoot,
            key: vendorKey,
            frontier: observeState.frontier,
            onReady: entry => { state.sbVendor = entry },
            onDisable: key => { state.sbVendorDisabledKey = key },
          })
        })().catch(() => {}).finally(() => {
          if (state.sbVendorPending === pending) state.sbVendorPending = undefined
          // After per-project vendor finishes (fast ~100ms, never blocking warm1),
          // build the shared minified runtime in the background for
          // subsequent warm and parallel builds.
          if (needRuntimeOptimize && loadedViteMod && activeRuntime && runtimeCacheRoot) {
            scheduleOptimizedStorybookRuntime(loadedViteMod, activeRuntime.info, runtimeCacheRoot)
          }
        })
        state.sbVendorPending = pending
      } else if (needRuntimeOptimize && activeRuntime && runtimeCacheRoot && viteEntry && state) {
        const existingVite = state.viteEntry === viteEntry ? state.viteMod : undefined
        if (existingVite) {
          scheduleOptimizedStorybookRuntime(existingVite, activeRuntime.info, runtimeCacheRoot)
        } else {
          void import(pathToFileURL(viteEntry).href).then(mod => {
            state.viteMod = mod
            state.viteEntry = viteEntry
            scheduleOptimizedStorybookRuntime(mod, activeRuntime.info, runtimeCacheRoot)
          }).catch(() => {})
        }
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

      let viteReadyPromise: Promise<any> | undefined
      const getViteReady = (): Promise<any> => {
        if (!viteEntry) return Promise.resolve(undefined)
        if (!viteReadyPromise) {
          viteReadyPromise = state.viteEntry === viteEntry && state.viteMod
            ? Promise.resolve(state.viteMod)
            : import(pathToFileURL(viteEntry).href).then(mod => {
                state.viteMod = mod
                state.viteEntry = viteEntry
                return mod
              }).catch(() => undefined)
        }
        return viteReadyPromise
      }

      if (viteEntry) {
        if (explorer === 'app' || !explorer) {
          tasks.push((async () => {
            const viteMod = await getViteReady()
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
          const configDir = join(base, '.storybook')
          // Fast path: preload direct Rolldown Storybook without importing Vite,
          // storybook/dist/common, or @storybook/builder-vite.
          const rdPreload = await preloadRolldownStorybook(
            root, base, configDir, coreLoc, viteEntry, vendorRoot, state, options,
          )
          if (rdPreload.handled) {
            if (explorer === 'storybook' && rdPreload.warmReady) warmReady = true
            return
          }

          inspectPrebuiltStorybookRuntime(join(coreLoc.pkgDir, 'dist/preview'))
          if (!state.sbPkg) {
            state.sbPkg = JSON.parse(await readFile(coreLoc.pkgPath, 'utf8'))
          }
          const viteVersion = viteVersionFromEntry(viteEntry, state.viteEntry === viteEntry ? state.viteMod : undefined)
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
              await getViteReady()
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
            getViteReady(),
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
