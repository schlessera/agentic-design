// Fast in-process preview builders shared by both one-shot adapter runs
// (including containers) and persistent native build workers.
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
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
  files: string[]
}

export type WarmHistoire = {
  base: string
  ctx: any
  server?: any
  collector?: any
  watcher: EventEmitter
  mods: any
}

export type WarmState = {
  prepared?: boolean
  discovery?: DiscoveryCache
  appWorker?: AppBuildWorker
  sbCore?: any
  sbPkg?: any
  viteMod?: any
  viteEntry?: string
  viteConfig?: CachedViteConfig
  vendor?: VendorCacheEntry
  vendorDisabledKey?: string
  vendorPending?: Promise<void>
  histoire?: WarmHistoire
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

// Vue compiles `defineProps<Props>()` from the imported type, then keeps both
// the parsed component and that type for the life of the process. A one-shot
// build never notices. A reused process must drop them for every edited file.
export function forgetVueTypes(dirs: string[], files: string[]) {
  if (!files.length) return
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
    this.worker.on('message', (msg: { id: number; ok: boolean; error?: string }) => {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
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

  build(
    viteEntry: string,
    workspaceRoot: string,
    root: string,
    outDir: string,
    base: string,
    edited: string[],
    cacheDir?: string,
    changes?: FileChanges,
  ): Promise<void> {
    if (this.closed) return Promise.reject(new Error('App build worker is closed'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({ id, viteEntry, workspaceRoot, root, outDir, base, edited, cacheDir, changes })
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
const MAX_CACHED_VENDORS = 16

function computeVendorKey(root: string, base: string, viteVersion: string): string {
  const hash = createHash('sha256')
  hash.update('vendor-v2\0')
  hash.update(process.versions.node + '\0' + viteVersion + '\0' + relative(root, base) + '\0')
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
  return hash.digest('hex').slice(0, 24)
}

function loadVendorFromDisk(vendorRoot: string, key: string): VendorCacheEntry | undefined {
  const dir = join(vendorRoot, key)
  const ready = join(dir, '.ready')
  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(ready) || !existsSync(manifestPath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (!parsed || typeof parsed.specToFile !== 'object' || !Array.isArray(parsed.files) || !parsed.files.length) {
      return undefined
    }
    for (const f of parsed.files) {
      if (typeof f !== 'string' || !existsSync(join(dir, f))) return undefined
    }
    const now = new Date()
    void utimes(dir, now, now).catch(() => {})
    return { key, dir, specToFile: parsed.specToFile, files: parsed.files }
  } catch {
    return undefined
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
      if (item.name === keep) continue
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
          treeshake: false,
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
    await writeFile(join(tmpDir, 'manifest.json'), JSON.stringify({ specToFile, files }))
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
  opts: { state?: WarmState; cacheDir?: string; changes?: FileChanges } = {},
): Promise<void> {
  const { state, cacheDir, changes } = opts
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

  const bundlerKey = viteMod.rolldownVersion ? 'rolldownOptions' : 'rollupOptions'
  const baseBuild = baseCfg?.build ?? {}
  const basePlugins = baseCfg?.plugins
    ? (Array.isArray(baseCfg.plugins) ? baseCfg.plugins : [baseCfg.plugins])
    : []

  const allowVendor = Boolean(state && canLoadConfig && !baseBuild.lib)
  const vendorRoot = allowVendor
    ? (cacheDir ? join(cacheDir, 'vendor') : join(dirname(root), '.vendor-cache'))
    : undefined
  const vendorKey = allowVendor
    ? (!configOrDepsChanged && state!.vendor ? state!.vendor.key : computeVendorKey(root, base, String(viteMod.version ?? '')))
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
      treeshake: false,
    },
  }

  if (vendorEntry) {
    const vendorPrefix = (prefix.endsWith('/') ? prefix : prefix + '/') + '__vendor/'
    const externalPlugin = {
      name: 'design-vendor-external',
      enforce: 'pre',
      resolveId(source: string, importer?: string) {
        if (!importer || importer.startsWith('\0')) return null
        const mapped = vendorEntry!.specToFile[source]
        if (mapped) return { id: vendorPrefix + mapped, external: true }
        return null
      },
      transformIndexHtml() {
        return vendorEntry!.files.map(file => ({
          tag: 'link',
          attrs: { rel: 'modulepreload', href: vendorPrefix + file },
          injectTo: 'head-prepend' as const,
        }))
      },
    }
    await viteMod.build({
      ...(baseCfg ?? {}),
      configFile: false,
      root: base,
      base: prefix,
      logLevel: 'silent',
      plugins: [externalPlugin, ...basePlugins],
      build: buildOverrides,
    })
    const dstVendor = join(destination, '__vendor')
    await mkdir(dstVendor, { recursive: true })
    await Promise.all(vendorEntry.files.map(async file => {
      const src = join(vendorEntry!.dir, file)
      const dst = join(dstVendor, file)
      try { await link(src, dst) }
      catch { await copyFile(src, dst) }
    }))
    return
  }

  const shouldObserve = Boolean(allowVendor && vendorRoot && vendorKey && state!.vendorDisabledKey !== vendorKey)
  const observed = new Map<string, ObservedBareDep>()
  let capturedDefine: Record<string, any> | undefined
  const extraPlugins: any[] = []
  if (shouldObserve) {
    extraPlugins.push({
      name: 'design-vendor-observe',
      enforce: 'pre',
      configResolved(resolved: any) {
        if (resolved?.define && typeof resolved.define === 'object') {
          capturedDefine = { ...resolved.define }
        }
      },
      async resolveId(this: any, source: string, importer?: string, options?: any) {
        if (!importer || importer.startsWith('\0') || importer.includes('/node_modules/') || importer.includes('\\node_modules\\')) return null
        if (/^[./#\0]|^(?:virtual:|data:|https?:|node:)/.test(source)) return null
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
      },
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
        await worker.build(viteEntry, root, base, destination, prefix, edited, options.cacheDir, options.changes)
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

function findStorybookCore(dirs: string[]): { entry: string; pkgPath: string; override: string } | undefined {
  for (const dir of dirs) {
    const pkg = join(dir, 'node_modules/storybook')
    const found = {
      entry: join(pkg, 'dist/core-server/index.js'),
      pkgPath: join(pkg, 'package.json'),
      override: join(pkg, 'dist/core-server/presets/common-override-preset.js'),
    }
    if (Object.values(found).every(file => existsSync(file))) return found
  }
  return undefined
}

// Applied after the project's own configuration, so its stories, addons and
// preview annotations keep resolving from the real config directory.
function previewPreset(run: { changes?: FileChanges; stories?: string[]; argTypes?: string; webpack: boolean }) {
  let changes = run.changes
  return {
    type: 'virtual',
    name: 'agentic-design-preview',
    ...(run.stories ? { stories: () => run.stories } : {}),
    ...(run.argTypes ? { previewAnnotations: (files: string[] = []) => [...files, run.argTypes] } : {}),
    framework(value: any) {
      const framework = typeof value === 'string' ? { name: value } : value
      return framework?.name?.includes('vue')
        ? { ...framework, options: { ...framework.options, docgen: false } }
        : value
    },
    core: (value: any) => ({ ...value, disableTelemetry: true, disableProjectJson: true }),
    typescript: (value: any) => ({ ...value, reactDocgen: false }),
    viteFinal(config: any) {
      config.logLevel = 'silent'
      config.build = {
        ...config.build,
        minify: false,
        cssMinify: false,
        sourcemap: false,
        reportCompressedSize: false,
        modulePreload: false,
        cssCodeSplit: false,
      }
      const bundlerKey = config.build.rolldownOptions ? 'rolldownOptions' : 'rollupOptions'
      config.build[bundlerKey] = {
        ...config.build[bundlerKey],
        treeshake: false,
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

  const argTypes = await writeArgTypes(dirname(output), opts.args)
  const preset = { changes: opts.changes, stories: opts.stories, argTypes, webpack: false }
  const start = performance.now()
  let exitCode: number | null = 0
  try {
    forgetVueTypes([base], editedFiles(base, opts.changes))
    await withStdoutToStderr(async () => {
      let sbCore = opts.useTempCore ? opts.state?.tempSbCore : opts.state?.sbCore
      let sbPkg = opts.useTempCore ? opts.state?.tempSbPkg : opts.state?.sbPkg
      if (!sbCore) {
        sbCore = await import(pathToFileURL(coreLoc.entry).href)
        sbPkg = JSON.parse(await readFile(coreLoc.pkgPath, 'utf8'))
        if (opts.state) {
          if (opts.useTempCore) {
            opts.state.tempSbCore = sbCore
            opts.state.tempSbPkg = sbPkg
          } else {
            opts.state.sbCore = sbCore
            opts.state.sbPkg = sbPkg
          }
        }
      }
      if (typeof sbCore.buildStaticStandalone !== 'function') {
        throw Object.assign(new Error('Storybook core-server missing buildStaticStandalone'), { fallbackCli: true })
      }
      const prevCwd = process.cwd()
      process.env.STORYBOOK_PROJECT_ROOT = root
      process.env.STORYBOOK_DISABLE_TELEMETRY = '1'
      if (prevCwd !== base) process.chdir(base)
      try {
        await sbCore.buildStaticStandalone({
          configDir: opts.configDir ?? join(base, '.storybook'),
          overridePresets: [coreLoc.override, previewPreset(preset)],
          outputDir: output,
          previewOnly: true,
          quiet: true,
          test: true,
          disableTelemetry: true,
          loglevel: 'error',
          packageJson: sbPkg,
        })
      } finally {
        if (prevRoot === undefined) delete process.env.STORYBOOK_PROJECT_ROOT
        else process.env.STORYBOOK_PROJECT_ROOT = prevRoot
        if (prevCwd !== base && existsSync(prevCwd)) process.chdir(prevCwd)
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

function findHistoireModules(dirs: string[]): { hnode: string; viteEntry: string } | undefined {
  const hnode = findInModules(dirs, 'histoire/dist/node')
  const viteEntry = findInModules(dirs, 'vite/dist/node/index.js')
  if (!hnode || !viteEntry) return undefined
  const required = [
    'context.js', 'stories.js', 'markdown.js', 'vite/index.js', 'vite/acquire-server.js',
    'collect/index.js', 'build/vite-config.js', 'build/html.js', 'build-serialize.js', 'alias.js',
  ]
  if (!required.every(f => existsSync(join(hnode, f)))) return undefined
  return { hnode, viteEntry }
}

async function applyHistoireControls(output: string, options: Options) {
  if (options.args && Object.keys(options.args).length) {
    // Histoire accepts control updates only from its own origin. Keep the
    // native sandbox and host it under a per-revision, same-origin parent.
    await rename(join(output, '__sandbox.html'), join(output, '__design-story.html'))
    await copyFile(new URL('./histoire-controls.html', import.meta.url), join(output, '__sandbox.html'))
  } else {
    await copyFile(new URL('./histoire-controls.html', import.meta.url), join(output, '__design-controls.html'))
  }
}

export async function destroyWarmHistoire(h?: WarmHistoire) {
  if (!h) return
  await h.collector?.destroy?.().catch(() => {})
  await h.server?.close?.().catch(() => {})
}

export async function buildHistoireFast(
  root: string,
  base: string,
  pkg: Package,
  output: string,
  options: Options,
  state?: WarmState,
  changes?: FileChanges,
): Promise<void> {
  if (!pkg.config) throw new Error('Histoire configuration is missing')
  const found = findHistoireModules([base, root])
  if (!found) {
    // Fallback to native CLI for incompatible Histoire layouts.
    const folder = await mkdtemp(join(base, '.design-config-'))
    try {
      const config = join(folder, 'histoire.config.mjs')
      const threads = Math.max(1, Math.min(pkg.stories.length || 2, 4))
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
      await applyHistoireControls(output, options)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
    return
  }

  const start = performance.now()
  let exitCode: number | null = 0
  let ephemeral: WarmHistoire | undefined
  try {
    await withStdoutToStderr(async () => {
      const prevCwd = process.cwd()
      if (prevCwd !== base) process.chdir(base)
      try {
        let session = state?.histoire && state.histoire.base === base ? state.histoire : undefined
        if (!session) {
          if (state?.histoire) {
            await destroyWarmHistoire(state.histoire)
            state.histoire = undefined
          }
          const load = (p: string) => import(pathToFileURL(join(found.hnode, p)).href)
          const [
            { createContext },
            { findAllStories },
            { scanMarkdownFiles },
            { getViteConfigWithPlugins },
            { acquireViteServer },
            { useCollectStories },
            { createBuildViteConfig },
            { generateEntryHtml },
            { getSerializedStoryData },
            { APP_PATH },
            viteMod,
          ] = await Promise.all([
            load('context.js'),
            load('stories.js'),
            load('markdown.js'),
            load('vite/index.js'),
            load('vite/acquire-server.js'),
            load('collect/index.js'),
            load('build/vite-config.js'),
            load('build/html.js'),
            load('build-serialize.js'),
            load('alias.js'),
            import(pathToFileURL(found.viteEntry).href),
          ])
          const ctx = await createContext({ configFile: join(base, pkg.config!), mode: 'build' })
          ctx.config.collectMaxThreads ??= Math.max(1, Math.min(pkg.stories.length || 2, 4))
          // Register the session first. A failed first build then releases its
          // server and collection threads like any later failure.
          session = {
            base, ctx, watcher: new EventEmitter(),
            mods: { findAllStories, scanMarkdownFiles, createBuildViteConfig, generateEntryHtml, getSerializedStoryData, APP_PATH, viteMod },
          }
          if (state) state.histoire = session
          else ephemeral = session
          await findAllStories(ctx)
          await scanMarkdownFiles(ctx)
          const { viteConfig } = await getViteConfigWithPlugins(true, ctx)
          const server = await acquireViteServer(viteMod.mergeConfig(viteConfig, {
            optimizeDeps: { include: [], noDiscovery: true },
            server: { middlewareMode: true },
          }))
          session.server = server
          await server.pluginContainer.buildStart({})
          const collector = useCollectStories({ server, mainServer: { watcher: session.watcher }, throws: true }, ctx)
          session.collector = collector
          await Promise.all(ctx.storyFiles.map((f: any) => collector.executeStoryFile(f)))
        } else {
          const { ctx, server, collector, watcher, mods } = session
          // Invalidate changed and deleted files in both the Vite collection server and Tinypool workers.
          let storiesToExecute: any[] = ctx.storyFiles
          if (changes?.all || !changes) {
            await mods.findAllStories(ctx)
            await mods.scanMarkdownFiles(ctx)
            collector.clearCache()
            for (const f of ctx.storyFiles) watcher.emit('change', f.path)
            storiesToExecute = ctx.storyFiles
          } else {
            const storyTopologyChanged = [...changes.changed, ...changes.deleted].some(
              f => /\.(?:story|stories)\.|(\.md$)/.test(f),
            )
            if (storyTopologyChanged) {
              await mods.findAllStories(ctx)
              await mods.scanMarkdownFiles(ctx)
            }
            const edited = editedFiles(base, changes)
            forgetVueTypes([base], edited)
            // Vue erases type imports, so nothing links a component to the types
            // it was compiled from. Collect every component again instead.
            const components = edited.some(f => /\.(?:[cm]?tsx?|json)$/.test(f))
              ? [...server.moduleGraph.fileToModulesMap.keys()].filter((f: string) => f.endsWith('.vue'))
              : []
            const invalidated = new Set([...edited, ...components])

            // When edits are incremental on a multi-story project, walk reverse
            // moduleGraph importers BEFORE invalidation to find only affected story files.
            if (!storyTopologyChanged && changes.deleted.length === 0 && ctx.storyFiles.length > 2) {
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
                if (affected.size > 0 && affected.size < ctx.storyFiles.length &&
                  ctx.storyFiles.every((sf: any) => sf.story)) {
                  storiesToExecute = [...affected]
                }
              }
            }

            for (const f of invalidated) watcher.emit('change', f)
            collector.clearCache()
          }
          await Promise.all(storiesToExecute.map((f: any) => collector.executeStoryFile(f)))
        }

        const { ctx, server, mods } = session
        ctx.config.outDir = output
        const cfg = await mods.createBuildViteConfig(ctx, server, output)
        const bundlerKey = cfg.build?.rolldownOptions ? 'rolldownOptions' : 'rollupOptions'
        const sandboxEntry = join(mods.APP_PATH, 'bundle-sandbox.js')
        cfg.plugins ??= []
        cfg.plugins.push({
          name: 'design-histoire-sandbox-only',
          enforce: 'post',
          config(c: any) {
            c.build ??= {}
            c.build[bundlerKey] ??= {}
            c.build[bundlerKey].input = [sandboxEntry]
          },
          configResolved(c: any) {
            if (c.build?.[bundlerKey]) c.build[bundlerKey].input = [sandboxEntry]
          },
        })
        cfg.logLevel = 'silent'
        cfg.build ??= {}
        cfg.build.minify = false
        cfg.build.cssMinify = false
        cfg.build.sourcemap = false
        cfg.build.reportCompressedSize = false
        cfg.build.modulePreload = false
        cfg.build.cssCodeSplit = false
        cfg.build[bundlerKey] = {
          ...(cfg.build[bundlerKey] ?? {}),
          treeshake: false,
        }

        const results = await mods.viteMod.build(cfg)
        const result = Array.isArray(results) ? results[0] : results
        const styleOutput = result.output.find((o: any) => o.name === 'style.css' && o.type === 'asset')
        const sandboxOutput = result.output.find((o: any) => o.name === 'bundle-sandbox' && o.type === 'chunk')
        if (!sandboxOutput) throw new Error('Histoire sandbox entry was not emitted')
        const sandboxHtml = mods.generateEntryHtml(sandboxOutput.fileName, styleOutput?.fileName ?? '', {}, ctx)
        await mkdir(output, { recursive: true })
        await writeFile(join(output, '__sandbox.html'), sandboxHtml, 'utf8')
        await writeFile(join(output, 'histoire.json'), JSON.stringify(mods.getSerializedStoryData(ctx)), 'utf8')
        await applyHistoireControls(output, options)
      } finally {
        if (prevCwd !== base && existsSync(prevCwd)) process.chdir(prevCwd)
      }
    })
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
    })
  } finally {
    if (cleanupConfig && configDir) await rm(configDir, { recursive: true, force: true }).catch(() => {})
    if (harness.cleanup) await rm(harness.dir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function cleanupWarmState(state: WarmState) {
  if (state.appWorker) await state.appWorker.close()
  if (state.histoire) await destroyWarmHistoire(state.histoire)
  if (state.tempConfigDir) await rm(state.tempConfigDir, { recursive: true, force: true }).catch(() => {})
}
