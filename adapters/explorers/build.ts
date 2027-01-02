// This adapter runs in a disposable copy. It never writes to the selected checkout.
import { execFileSync, spawn } from 'node:child_process'
import { printBuild, recordBuildTiming, runBuildCommand } from './commands.ts'
import type { AppBuildWorker, FileChanges, WarmState } from './vite-app-fast.ts'
import { accessSync, constants as fsConstants, existsSync, statSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm } from 'node:fs/promises'
import { basename, delimiter, dirname, join, posix, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { discover, selectPackage, type Package } from './discover.ts'
import type { Built, Example, Options } from './catalog.ts'
import type { PreviewSettings } from './settings.ts'

// Capture and immediately scrub internal cache path before any project code runs.
const envCacheDir = process.env.DESIGN_PREVIEW_CACHE
if (envCacheDir !== undefined) delete process.env.DESIGN_PREVIEW_CACHE

let viteAppFastMod: typeof import('./vite-app-fast.ts') | undefined
let viteAppFastModPromise: Promise<typeof import('./vite-app-fast.ts')> | undefined
const loadViteAppFast = () => (viteAppFastModPromise ??= import('./vite-app-fast.ts').then(m => (viteAppFastMod = m)))

let catalogMod: typeof import('./catalog.ts') | undefined
let catalogModPromise: Promise<typeof import('./catalog.ts')> | undefined
const loadCatalog = () => (catalogModPromise ??= import('./catalog.ts').then(m => (catalogMod = m)))

let settingsModPromise: Promise<typeof import('./settings.ts')> | undefined
const loadSettings = () => (settingsModPromise ??= import('./settings.ts'))

let fastModPromise: Promise<typeof import('./fast.ts')> | undefined
const loadFast = () => (fastModPromise ??= import('./fast.ts'))

let histoireModPromise: Promise<typeof import('./histoire-fast.ts')> | undefined
const loadHistoireFast = () => (histoireModPromise ??= import('./histoire-fast.ts'))

let hostRolldownUrl: string | null | undefined
let hostRolldownPreload: Promise<unknown> | undefined
function preloadHostRolldownEarly(): Promise<unknown> {
  if (hostRolldownPreload) return hostRolldownPreload
  if (hostRolldownUrl === undefined) {
    try {
      const p = fileURLToPath(new URL('../../node_modules/rolldown/dist/index.mjs', import.meta.url))
      hostRolldownUrl = existsSync(p) ? pathToFileURL(p).href : null
    } catch {
      hostRolldownUrl = null
    }
  }
  if (!hostRolldownUrl) return Promise.resolve()
  hostRolldownPreload = import(hostRolldownUrl).catch(() => undefined)
  return hostRolldownPreload
}

// Preload deferred modules during idle ping warmup so pre-spawned slots have
// everything parsed before the first build arrives without delaying installAsync
// when a cold build arrives immediately after worker spawn.
export function warmupBuildModules() {
  void loadViteAppFast().catch(() => {})
  void loadCatalog().catch(() => {})
  void preloadHostRolldownEarly()
}

function cleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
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

export type BuildRuntime = {
  skipInstall?: boolean
  cacheDir?: string
  state?: WarmState
  changes?: FileChanges
  allowReuseRoot?: boolean
}

function run(cwd: string, command: string, ...args: string[]) {
  runBuildCommand(command, args, {
    cwd,
    stdio: ['ignore', 2, 2],
    env: cleanEnv(),
  })
}

const OFFLINE_MISS = /ENOTCACHED|ERR_OFFLINE|EAI_AGAIN|ENOTFOUND|not in cache|no cached|only-if-cached|\boffline\b/i

let cachedPathEnv: string | undefined
const cachedPathLookups = new Map<string, { path: string; index: number } | undefined>()

function findInPath(cmd: string): { path: string; index: number } | undefined {
  const pathEnv = process.env.PATH ?? ''
  if (pathEnv !== cachedPathEnv) {
    cachedPathEnv = pathEnv
    cachedPathLookups.clear()
  } else if (cachedPathLookups.has(cmd)) {
    return cachedPathLookups.get(cmd)
  }
  const dirs = pathEnv.split(delimiter)
  for (let index = 0; index < dirs.length; index++) {
    const dir = dirs[index]
    if (!dir) continue
    const candidate = join(dir, cmd)
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, fsConstants.X_OK)
        const hit = { path: candidate, index }
        cachedPathLookups.set(cmd, hit)
        return hit
      }
    } catch {}
  }
  cachedPathLookups.set(cmd, undefined)
  return undefined
}

function spawnCapture(
  command: string,
  args: string[],
  cwd: string,
  stdio: 'pipe' | 'inherit-stderr',
): Promise<{ code: number | null; stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      stdio: stdio === 'pipe' ? ['ignore', 'pipe', 'pipe'] : ['ignore', 2, 2],
      env: cleanEnv(),
    })
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    if (stdio === 'pipe') {
      child.stdout?.on('data', (chunk: Buffer) => outChunks.push(chunk))
      child.stderr?.on('data', (chunk: Buffer) => errChunks.push(chunk))
    }
    child.on('error', reject)
    child.on('close', code => {
      resolve({
        code,
        stdout: outChunks.length ? Buffer.concat(outChunks) : Buffer.alloc(0),
        stderr: errChunks.length ? Buffer.concat(errChunks) : Buffer.alloc(0),
      })
    })
  })
}

async function runAsync(cwd: string, command: string, ...args: string[]): Promise<void> {
  const start = performance.now()
  let exitCode: number | null = 0
  try {
    const res = await spawnCapture(command, args, cwd, 'inherit-stderr')
    exitCode = res.code
    if (res.code !== 0) {
      throw new Error(`${basename(command)} ${args[0] ?? 'run'} failed (exit ${res.code ?? 'null'})`)
    }
  } catch (error) {
    if (exitCode === 0) exitCode = null
    throw error
  } finally {
    recordBuildTiming(command, args[0] ?? 'build', args.length, args, start, exitCode)
  }
}

function runBunLockedInstall(cwd: string, commonArgs: string[]) {
  const baseArgs = [...commonArgs, '--no-progress', '--no-summary']
  const offlineArgs = ['install', ...baseArgs, '--offline']
  const start = performance.now()
  try {
    const out = execFileSync('bun', offlineArgs, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cleanEnv(),
      maxBuffer: 16 * 1024 * 1024,
    })
    if (out?.length) process.stderr.write(out)
    recordBuildTiming('bun', 'install', offlineArgs.length, offlineArgs, start, 0)
    return
  } catch (error: any) {
    const stderr = error?.stderr ? String(error.stderr) : ''
    if (!OFFLINE_MISS.test(stderr)) {
      if (error?.stdout?.length) process.stderr.write(error.stdout)
      if (error?.stderr?.length) process.stderr.write(error.stderr)
      const exitCode = typeof error?.status === 'number' ? error.status : null
      recordBuildTiming('bun', 'install', offlineArgs.length, offlineArgs, start, exitCode)
      throw error
    }
  }
  // Offline cache missed a package; retry online and record one install timing.
  const fallbackArgs = ['install', ...baseArgs]
  let exitCode: number | null = 0
  try {
    execFileSync('bun', fallbackArgs, {
      cwd,
      stdio: ['ignore', 2, 2],
      env: cleanEnv(),
    })
  } catch (error: any) {
    exitCode = typeof error?.status === 'number' ? error.status : null
    throw error
  } finally {
    recordBuildTiming('bun', 'install', fallbackArgs.length, fallbackArgs, start, exitCode)
  }
}

async function runBunLockedInstallAsync(cwd: string, commonArgs: string[]): Promise<void> {
  const baseArgs = [...commonArgs, '--no-progress', '--no-summary']
  const offlineArgs = ['install', ...baseArgs, '--offline']
  const start = performance.now()
  let res: { code: number | null; stdout: Buffer; stderr: Buffer }
  try {
    res = await spawnCapture('bun', offlineArgs, cwd, 'pipe')
  } catch (error) {
    recordBuildTiming('bun', 'install', offlineArgs.length, offlineArgs, start, null)
    throw error
  }
  if (res.code === 0) {
    if (res.stdout.length) process.stderr.write(res.stdout)
    recordBuildTiming('bun', 'install', offlineArgs.length, offlineArgs, start, 0)
    return
  }
  const stderr = res.stderr.toString('utf8')
  if (!OFFLINE_MISS.test(stderr)) {
    if (res.stdout.length) process.stderr.write(res.stdout)
    if (res.stderr.length) process.stderr.write(res.stderr)
    recordBuildTiming('bun', 'install', offlineArgs.length, offlineArgs, start, res.code)
    throw new Error(`bun install failed (exit ${res.code ?? 'null'})`)
  }
  // Offline cache missed a package; retry online and record one install timing.
  const fallbackArgs = ['install', ...baseArgs]
  let exitCode: number | null = 0
  try {
    const fb = await spawnCapture('bun', fallbackArgs, cwd, 'inherit-stderr')
    exitCode = fb.code
    if (fb.code !== 0) {
      throw new Error(`bun install failed (exit ${fb.code ?? 'null'})`)
    }
  } catch (error) {
    if (exitCode === 0) exitCode = null
    throw error
  } finally {
    recordBuildTiming('bun', 'install', fallbackArgs.length, fallbackArgs, start, exitCode)
  }
}

function runBunInstall(cwd: string, bunBin = 'bun'): boolean {
  const start = performance.now()
  const offlineArgs = ['install', '--ignore-scripts', '--no-save', '--no-progress', '--no-summary', '--offline']
  try {
    const out = execFileSync(bunBin, offlineArgs, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cleanEnv(),
      maxBuffer: 16 * 1024 * 1024,
    })
    if (out?.length) process.stderr.write(out)
    recordBuildTiming('bun', 'install', offlineArgs.length, offlineArgs, start, 0)
    return true
  } catch {
    // Offline cache missed or failed; retry online to populate bun's cache once.
  }
  const onlineArgs = ['install', '--ignore-scripts', '--no-save', '--no-progress', '--no-summary']
  try {
    const out = execFileSync(bunBin, onlineArgs, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cleanEnv(),
      maxBuffer: 16 * 1024 * 1024,
    })
    if (out?.length) process.stderr.write(out)
    recordBuildTiming('bun', 'install', onlineArgs.length, onlineArgs, start, 0)
    return true
  } catch {
    return false
  }
}

async function runBunInstallAsync(cwd: string, bunBin = 'bun'): Promise<boolean> {
  const start = performance.now()
  const offlineArgs = ['install', '--ignore-scripts', '--no-save', '--no-progress', '--no-summary', '--offline']
  try {
    const res = await spawnCapture(bunBin, offlineArgs, cwd, 'pipe')
    if (res.code === 0) {
      if (res.stdout.length) process.stderr.write(res.stdout)
      recordBuildTiming('bun', 'install', offlineArgs.length, offlineArgs, start, 0)
      return true
    }
  } catch {
    // Offline cache missed or failed; retry online to populate bun's cache once.
  }
  const onlineArgs = ['install', '--ignore-scripts', '--no-save', '--no-progress', '--no-summary']
  try {
    const res = await spawnCapture(bunBin, onlineArgs, cwd, 'pipe')
    if (res.code === 0) {
      if (res.stdout.length) process.stderr.write(res.stdout)
      recordBuildTiming('bun', 'install', onlineArgs.length, onlineArgs, start, 0)
      return true
    }
  } catch {
    return false
  }
  return false
}

function runNpmInstall(cwd: string, subcmd: string, commonArgs: string[]) {
  const offlineArgs = [subcmd, ...commonArgs, '--offline']
  const start = performance.now()
  try {
    const out = execFileSync('npm', offlineArgs, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cleanEnv(),
      maxBuffer: 16 * 1024 * 1024,
    })
    if (out?.length) process.stderr.write(out)
    recordBuildTiming('npm', subcmd, offlineArgs.length, offlineArgs, start, 0)
    return
  } catch (error: any) {
    const stderr = error?.stderr ? String(error.stderr) : ''
    if (!OFFLINE_MISS.test(stderr)) {
      if (error?.stdout?.length) process.stderr.write(error.stdout)
      if (error?.stderr?.length) process.stderr.write(error.stderr)
      const exitCode = typeof error?.status === 'number' ? error.status : null
      recordBuildTiming('npm', subcmd, offlineArgs.length, offlineArgs, start, exitCode)
      throw error
    }
  }
  // Offline cache missed a package; retry with --prefer-offline and record one install timing.
  const fallbackArgs = [subcmd, ...commonArgs, '--prefer-offline']
  let exitCode: number | null = 0
  try {
    execFileSync('npm', fallbackArgs, {
      cwd,
      stdio: ['ignore', 2, 2],
      env: cleanEnv(),
    })
  } catch (error: any) {
    exitCode = typeof error?.status === 'number' ? error.status : null
    throw error
  } finally {
    recordBuildTiming('npm', subcmd, fallbackArgs.length, fallbackArgs, start, exitCode)
  }
}

async function runNpmInstallAsync(cwd: string, subcmd: string, commonArgs: string[]): Promise<void> {
  const offlineArgs = [subcmd, ...commonArgs, '--offline']
  const start = performance.now()
  let res: { code: number | null; stdout: Buffer; stderr: Buffer }
  try {
    res = await spawnCapture('npm', offlineArgs, cwd, 'pipe')
  } catch (error) {
    recordBuildTiming('npm', subcmd, offlineArgs.length, offlineArgs, start, null)
    throw error
  }
  if (res.code === 0) {
    if (res.stdout.length) process.stderr.write(res.stdout)
    recordBuildTiming('npm', subcmd, offlineArgs.length, offlineArgs, start, 0)
    return
  }
  const stderr = res.stderr.toString('utf8')
  if (!OFFLINE_MISS.test(stderr)) {
    if (res.stdout.length) process.stderr.write(res.stdout)
    if (res.stderr.length) process.stderr.write(res.stderr)
    recordBuildTiming('npm', subcmd, offlineArgs.length, offlineArgs, start, res.code)
    throw new Error(`npm ${subcmd} failed (exit ${res.code ?? 'null'})`)
  }
  // Offline cache missed a package; retry with --prefer-offline and record one install timing.
  const fallbackArgs = [subcmd, ...commonArgs, '--prefer-offline']
  let exitCode: number | null = 0
  try {
    const fb = await spawnCapture('npm', fallbackArgs, cwd, 'inherit-stderr')
    exitCode = fb.code
    if (fb.code !== 0) {
      throw new Error(`npm ${subcmd} failed (exit ${fb.code ?? 'null'})`)
    }
  } catch (error) {
    if (exitCode === 0) exitCode = null
    throw error
  } finally {
    recordBuildTiming('npm', subcmd, fallbackArgs.length, fallbackArgs, start, exitCode)
  }
}

export function install(root: string, filters: string[] = []) {
  const has = (name: string) => existsSync(join(root, name))
  if (!has('package.json')) return
  if (has('bun.lock') || has('bun.lockb')) {
    runBunLockedInstall(root, [
      '--frozen-lockfile', '--ignore-scripts',
      ...filters.flatMap(name => ['--filter', name]),
    ])
  } else if (has('pnpm-lock.yaml')) {
    run(root, 'pnpm', 'install', '--frozen-lockfile', '--ignore-scripts')
  } else if (has('yarn.lock')) {
    run(root, 'yarn', 'install', '--frozen-lockfile', '--ignore-scripts')
  } else {
    const hasLock = has('package-lock.json')
    const subcmd = hasLock ? 'ci' : 'install'
    const commonArgs = [
      ...(hasLock ? [] : ['--no-package-lock']),
      '--ignore-scripts', '--no-fund', '--no-audit', '--no-progress', '--loglevel=error',
      ...(filters.length ? ['--include-workspace-root', ...filters.map(name => '--workspace=' + name)] : []),
    ]
    if (!hasLock && !has('npm-shrinkwrap.json') && filters.length === 0 && process.env.DESIGN_USE_NPM !== '1') {
      const bunBin = findInPath('bun')
      const npmBin = findInPath('npm')
      if (bunBin && (!npmBin || bunBin.index <= npmBin.index)) {
        if (runBunInstall(root, bunBin.path)) return
      }
    }
    runNpmInstall(root, subcmd, commonArgs)
  }
}

export async function installAsync(root: string, filters: string[] = []): Promise<void> {
  const has = (name: string) => existsSync(join(root, name))
  if (!has('package.json')) return
  if (has('bun.lock') || has('bun.lockb')) {
    await runBunLockedInstallAsync(root, [
      '--frozen-lockfile', '--ignore-scripts',
      ...filters.flatMap(name => ['--filter', name]),
    ])
  } else if (has('pnpm-lock.yaml')) {
    await runAsync(root, 'pnpm', 'install', '--frozen-lockfile', '--ignore-scripts')
  } else if (has('yarn.lock')) {
    await runAsync(root, 'yarn', 'install', '--frozen-lockfile', '--ignore-scripts')
  } else {
    const hasLock = has('package-lock.json')
    const subcmd = hasLock ? 'ci' : 'install'
    const commonArgs = [
      ...(hasLock ? [] : ['--no-package-lock']),
      '--ignore-scripts', '--no-fund', '--no-audit', '--no-progress', '--loglevel=error',
      ...(filters.length ? ['--include-workspace-root', ...filters.map(name => '--workspace=' + name)] : []),
    ]
    if (!hasLock && !has('npm-shrinkwrap.json') && filters.length === 0 && process.env.DESIGN_USE_NPM !== '1') {
      const bunBin = findInPath('bun')
      const npmBin = findInPath('npm')
      if (bunBin && (!npmBin || bunBin.index <= npmBin.index)) {
        if (await runBunInstallAsync(root, bunBin.path)) return
      }
    }
    await runNpmInstallAsync(root, subcmd, commonArgs)
  }
}

// Run the project's own generator, and again when an edit can change what it
// makes. A warm workspace keeps the files that it made before.
export function prepare(root: string, settings: PreviewSettings['prepare'], runtime: BuildRuntime = {}) {
  if (!settings) return
  const { command: [command, ...args], ignore = [] } = settings
  const { skipInstall, changes, state } = runtime
  const ignored = (file: string) => ignore.some(path => file === path || file.startsWith(path + '/'))
  if (state?.prepared && skipInstall && changes && !changes.all &&
    [...changes.changed, ...changes.deleted].every(ignored)) return
  if (state) state.prepared = false
  run(root, command, ...args)
  if (state) state.prepared = true
}

async function moveDir(src: string, dst: string) {
  try {
    await rename(src, dst)
  } catch (err: any) {
    if (err?.code !== 'EXDEV') throw err
    await cp(src, dst, { recursive: true })
    await rm(src, { recursive: true, force: true })
  }
}

export function temporarySubject(pkg: Package, options: Options) {
  const component = options.component ?? pkg.components.find(f => /(^|\/)App\.(vue|tsx|jsx)$/.test(f))
    ?? pkg.components.find(f => !/(^|\/)(main|index)\.[jt]sx/.test(f))
  if (!component || !pkg.components.includes(component)) throw new Error('Choose a component in the selected package')
  if (options.exportName && !/^[$a-zA-Z_][$\w]*$/.test(options.exportName)) throw new Error('Invalid component export')
  const componentName = options.exportName ? '{ ' + options.exportName + ' as Subject }' : 'Subject'
  return { component, componentName }
}

// Configure a sibling harness so neither the manifest nor the patch acquires
// Storybook. The Vite project retains its aliases, CSS, and rendering plugins.
async function temporaryStorybook(root: string, base: string, pkg: Package, output: string, options: Options, runtime: BuildRuntime) {
  const { component, componentName } = temporarySubject(pkg, options)
  const [{ buildTemporaryStorybookFast }, { storybookCatalog }] = await Promise.all([loadFast(), loadCatalog()])
  await buildTemporaryStorybookFast(
    root, base, pkg, output, component, componentName,
    dir => install(dir),
    { cacheDir: runtime.cacheDir, state: runtime.state, changes: runtime.changes, args: options.args },
  )
  const catalog = await storybookCatalog(output, options)
  return catalog.map(entry => ({ ...entry, source: join(pkg.path, component), title: basename(component) + ' / Default' }))
}

// Edits outside the package keep a ../ path, so a sibling package still counts.
function scopeChanges(changes: FileChanges | undefined, pkgPath: string): FileChanges | undefined {
  if (!changes || !pkgPath || pkgPath === '.') return changes
  const scoped = (files: string[]) => files.map(file => posix.relative(pkgPath, file))
  return { all: changes.all, changed: scoped(changes.changed), deleted: scoped(changes.deleted) }
}

// Keep native stories, their decorators and relative imports at their original
// paths. Only the list of stories to build changes.
async function buildRequestedStories(root: string, base: string, output: string, pkg: Package, ids: string[], options: Options, runtime: BuildRuntime) {
  const wanted = new Set(ids.map(id => id.split('--')[0]))
  const candidates = pkg.stories.filter(file => /\.stories\.[jt]sx?$/.test(file))
  const [texts, { buildStorybookFast }] = await Promise.all([
    Promise.all(candidates.map(file => readFile(join(base, file), 'utf8'))),
    loadFast(),
  ])
  const found = new Set<string>()
  const files: string[] = []
  for (let i = 0; i < candidates.length; i++) {
    const match = /\btitle:\s*["']([^"']+)["']/.exec(texts[i])
    const title = match?.[1].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    if (title && wanted.has(title)) {
      found.add(title)
      files.push('../' + candidates[i])
    }
  }
  await buildStorybookFast(root, base, output, {
    // Generated or explicitly overridden IDs need the complete native index.
    stories: found.size === wanted.size ? files : undefined,
    args: options.args,
    state: runtime.state,
    changes: scopeChanges(runtime.changes, pkg.path),
    cacheDir: runtime.cacheDir,
  })
}

function histoireCatalogFromData(
  index: { stories?: Array<{ id: string; title: string; relativePath: string; variants: Array<{ id: string; title: string }> }> },
  options: Options,
): Example[] {
  return (index.stories ?? []).flatMap(story => story.variants.map(variant => {
    const params = new URLSearchParams({ storyId: story.id, variantId: variant.id, nativeScroll: 'true' })
    if (options.theme) params.set('designTheme', options.theme)
    if (options.args && Object.keys(options.args).length) params.set('designArgs', JSON.stringify(options.args))
    return {
      id: story.id + '--' + variant.id,
      storyId: story.id,
      variantId: variant.id,
      title: story.title + ' / ' + variant.title,
      source: story.relativePath,
      path: '/__sandbox.html?' + params,
    }
  }))
}

async function nativeHistoire(root: string, base: string, pkg: Package, output: string, options: Options, runtime: BuildRuntime) {
  const { buildHistoireFast } = await loadHistoireFast()
  const serialized = await buildHistoireFast(root, base, pkg, output, options, runtime.state, scopeChanges(runtime.changes, pkg.path), runtime.cacheDir)
  if (serialized) return histoireCatalogFromData(serialized, options)
  const { histoireCatalog } = await loadCatalog()
  return await histoireCatalog(output, options)
}

async function application(
  root: string,
  base: string,
  destination: string,
  nested: boolean,
  options: Options,
  runtime: BuildRuntime,
  isolateThread = false,
  appWorker?: AppBuildWorker,
  destEmpty = false,
) {
  const prefix = nested ? '/__app/' : '/'
  if (
    existsSync(join(base, 'package.json')) &&
    (existsSync(join(root, 'node_modules/.bin/vite')) || (base !== root && existsSync(join(base, 'node_modules/.bin/vite'))))
  ) {
    const { buildViteAppFast } = viteAppFastMod ?? await loadViteAppFast()
    await buildViteAppFast(root, base, destination, prefix, {
      state: runtime.state,
      isolateThread,
      appWorker,
      changes: runtime.changes,
      cacheDir: runtime.cacheDir,
      destEmpty,
    })
  } else {
    const files = await readdir(base)
    // A plain HTML project needs no package manager. Exclude project metadata
    // and dependencies instead of recursively publishing the checkout.
    await mkdir(destination, { recursive: true })
    await Promise.all(files.filter(file =>
      /^(?:assets|images|fonts|styles|scripts|public)$/.test(file) ||
      /\.(?:html|css|m?js|jpe?g|svg|webp|avif|png|gif|ico|woff2?)$/.test(file),
    ).map(file => cp(join(base, file), join(destination, file), { recursive: true })))
  }
  if (!existsSync(join(destination, 'index.html'))) throw new Error('Expected index.html for the application view')
  return prefix + 'index.html?view=screen' + (options.theme ? '&designTheme=' + encodeURIComponent(options.theme) : '')
}

const packageScreensCache = new WeakMap<Package, Record<string, unknown>>()

async function preloadAppScreens(base: string, pkg: Package): Promise<void> {
  if (packageScreensCache.has(pkg)) return
  const pkgPath = join(base, 'package.json')
  if (!existsSync(pkgPath)) return
  try {
    const manifest = JSON.parse(await readFile(pkgPath, 'utf8'))
    packageScreensCache.set(pkg, (manifest.agenticDesign?.screens ?? {}) as Record<string, unknown>)
  } catch {}
}

// Only an explicit native route can claim that a component state has a
// corresponding app screen. Keep route resolution inside its built app.
async function appExamples(base: string, path: string, pkg?: Package): Promise<Example[]> {
  let screens = pkg ? packageScreensCache.get(pkg) : undefined
  if (!screens) {
    if (!existsSync(join(base, 'package.json'))) return []
    const manifest = JSON.parse(await readFile(join(base, 'package.json'), 'utf8'))
    screens = (manifest.agenticDesign?.screens ?? {}) as Record<string, unknown>
    if (pkg) packageScreensCache.set(pkg, screens)
  }
  const entries = Object.entries(screens)
  if (!entries.length) return []
  return entries.map(([id, route]) => {
    if (typeof route !== 'string' || !/^[?#]/.test(route)) throw new Error('Use app query or hash routes for named screens')
    const url = new URL(path, 'http://preview.localhost')
    if (route.startsWith('#')) url.hash = route
    else for (const [k, v] of new URLSearchParams(route)) url.searchParams.set(k, v)
    const screenPath = url.pathname + url.search + url.hash
    return { id, title: id.replaceAll('--', ' / '), path: screenPath, screenPath }
  })
}

const DISCOVER_STRUCTURAL = /(?:^|\/)(?:package\.json|bun\.lockb?|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json|package-lock\.json|index\.html|histoire\.config\.[cm]?[jt]s|\.storybook(?:\/|$))/
const DISCOVER_ENTRY = /\.(?:(?:stories|story)\.(?:[mc]?[jt]sx?|vue|mdx)|[jt]sx|vue)$/

function needsRediscover(state: WarmState | undefined, root: string, changes?: FileChanges): boolean {
  const cached = state?.discovery
  if (!cached || cached.root !== root) return true
  if (!changes || changes.all) return true
  for (const raw of changes.deleted) {
    const f = raw.replaceAll('\\', '/')
    if (DISCOVER_STRUCTURAL.test(f) || DISCOVER_ENTRY.test(f)) return true
  }
  for (const raw of changes.changed) {
    const f = raw.replaceAll('\\', '/')
    if (DISCOVER_STRUCTURAL.test(f)) return true
    if (DISCOVER_ENTRY.test(f) && !cached.knownFiles.has(f)) return true
  }
  return false
}

function cacheDiscovery(state: WarmState | undefined, root: string, packages: Package[]) {
  if (!state) return
  const knownFiles = new Set<string>()
  for (const p of packages) {
    const prefix = p.path === '.' ? '' : p.path.replaceAll('\\', '/') + '/'
    for (const s of p.stories) knownFiles.add(prefix + s.replaceAll('\\', '/'))
    for (const c of p.components) knownFiles.add(prefix + c.replaceAll('\\', '/'))
  }
  state.discovery = { root, packages, knownFiles }
}

async function resolveSelection(packages: Package[], options: Options) {
  const project = options.previewSettings !== undefined
    ? (await loadSettings()).previewSettings(options.previewSettings)
    : undefined
  // A named component can belong to another package. Find its owner as usual.
  const requested = options.package ?? (options.component ? undefined : project?.package)
  // An accepted installation can add Storybook to an initially temporary
  // task. Resolve the real settings in that revision, preserving the story ID.
  const automatic = options.explorer === 'temporary' && packages.some(p =>
    (!options.package || p.path === options.package) && p.explorers.includes('storybook') &&
    p.stories.includes('Design.stories.js'))
  const { pkg, explorer } = selectPackage(packages, requested, automatic ? 'storybook' : options.explorer, options.component)
  const settings = project?.package === pkg.path ? project : undefined
  return { pkg, explorer, settings }
}

export async function preload(
  source: string,
  options: Options = {},
  runtime: BuildRuntime = {},
): Promise<boolean> {
  const root = await realpath(source)
  if (existsSync(join(root, '.git'))) throw new Error('Use a disposable source copy without Git metadata')
  let packages: Package[]
  if (runtime.state?.discovery && runtime.state.discovery.root === root) {
    packages = runtime.state.discovery.packages
  } else {
    packages = (await discover(root)).packages
    cacheDiscovery(runtime.state, root, packages)
  }
  const { pkg, explorer } = await resolveSelection(packages, options)
  const base = join(root, pkg.path)
  const cacheDir = runtime.cacheDir ?? envCacheDir
  if (explorer === 'app' || !explorer) {
    const state = runtime.state
    if (!state) return false
    const [{ findInModules, preloadViteAppEntry, withStdoutToStderr }] = await Promise.all([
      viteAppFastMod ? Promise.resolve(viteAppFastMod) : loadViteAppFast(),
      loadCatalog(),
      preloadAppScreens(base, pkg),
    ])
    const viteEntry = findInModules([base, root], 'vite/dist/node/index.js')
    if (!viteEntry) return false
    try {
      let warmReady = false
      await withStdoutToStderr(async () => {
        const ready = await preloadViteAppEntry(viteEntry, root, base, state, cacheDir)
        if (explorer === 'app' && ready) {
          warmReady = true
        }
      })
      return warmReady
    } catch {
      return false
    }
  }
  if (explorer === 'histoire' && runtime.state) {
    const state = runtime.state
    const hstPromise = loadHistoireFast().then(({ preloadHistoire }) =>
      preloadHistoire(root, base, pkg, { ...options, explorer }, state, cacheDir),
    )
    let appPromise: Promise<void> | undefined
    if (pkg.application && options.useApp !== false && !options.screen) {
      appPromise = (async () => {
        const { AppBuildWorker, findInModules } = viteAppFastMod ?? await loadViteAppFast()
        const viteEntry = findInModules([base, root], 'vite/dist/node/index.js')
        if (!viteEntry) return
        if (!state.appWorker || !state.appWorker.isAlive()) {
          state.appWorker = new AppBuildWorker()
        }
        await state.appWorker.preload(viteEntry, root, base, cacheDir)
      })().catch(() => {})
    }
    const [warm] = await Promise.all([hstPromise, appPromise])
    return Boolean(warm)
  }
  const fast = await loadFast()
  return Boolean(await (fast as any).preloadExplorer?.(
    root,
    base,
    pkg,
    { ...options, explorer },
    runtime.state,
    cacheDir,
  ))
}

export async function build(
  source: string,
  destination: string,
  story: string,
  options: Options = {},
  runtime: BuildRuntime = {},
): Promise<Built> {
  const effectiveRuntime: BuildRuntime = { ...runtime, cacheDir: runtime.cacheDir ?? envCacheDir }
  const root = await realpath(source)
  if (existsSync(join(root, '.git'))) throw new Error('Use a disposable source copy without Git metadata')
  const resolvedDest = resolve(destination)
  if (!relative(root, resolvedDest).startsWith('..' + sep)) {
    throw new Error('Expected an empty preview directory outside the source copy')
  }
  const createdDest = await mkdir(resolvedDest, { recursive: true })
  const output = await realpath(resolvedDest)
  if (!relative(root, output).startsWith('..' + sep) || (createdDest === undefined && (await readdir(output)).length > 0)) {
    throw new Error('Expected an empty preview directory outside the source copy')
  }
  let packages: Package[]
  if (needsRediscover(effectiveRuntime.state, root, effectiveRuntime.changes)) {
    packages = (await discover(root)).packages
    cacheDiscovery(effectiveRuntime.state, root, packages)
  } else {
    packages = effectiveRuntime.state!.discovery!.packages
  }
  const { pkg, explorer, settings } = await resolveSelection(packages, options)
  const base = join(root, pkg.path)
  const needApp = Boolean(explorer !== 'app' && pkg.application && !options.screen && options.useApp !== false)
  const hasViteDep = Boolean(pkg.versions?.vite)
  const maybeVite8 = Boolean(pkg.versions?.vite && !/^(?:[\^~>=<]*\s*)?[0-7]\./.test(pkg.versions.vite))

  // Fast path for warm `explorer === 'app'` builds with skipInstall and modules already loaded.
  if (explorer === 'app' && effectiveRuntime.skipInstall && viteAppFastMod && catalogMod) {
    prepare(root, settings?.prepare, effectiveRuntime)
    const path = await application(root, base, output, false, options, effectiveRuntime, false, undefined, true)
    const appCatalog = [{ id: 'app', title: pkg.name, path, screenPath: path, source: join(pkg.path, 'index.html') }, ...await appExamples(base, path, pkg)]
    return { path: catalogMod.selectExample(appCatalog, story).path, explorer, framework: pkg.framework, catalog: appCatalog }
  }

  const installAt = existsSync(join(root, 'package.json')) ? root : base

  // Start dependency installation asynchronously BEFORE loading heavy adapters
  // so `bun install` / `npm install` overlaps with vite-app-fast.ts, catalog.ts,
  // host Rolldown preloading, plan inspection, and AppBuildWorker thread boot.
  const installTask = (async () => {
    if (!options.staticPackage && !effectiveRuntime.skipInstall) {
      await installAsync(installAt, options.workspaceFilters)
    }
    // A nested example with its own lockfile can coexist with a non-workspace
    // root package. Its unhoisted explorer must resolve from its own project.
    if (!effectiveRuntime.skipInstall && !options.workspaceFilters?.length && installAt !== base &&
      !existsSync(join(base, 'node_modules')) && existsSync(join(base, 'package.json'))) {
      const independent = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb']
        .some(file => existsSync(join(base, file)))
      if (independent || !existsSync(join(root, 'node_modules'))) {
        await installAsync(base)
      }
    }
  })()

  const overlapTasks: Promise<unknown>[] = [loadCatalog()]
  let eagerWorker: AppBuildWorker | undefined
  let appTmp: string | undefined

  if (explorer === 'app') {
    if (hasViteDep || existsSync(join(base, 'package.json'))) {
      if (maybeVite8 && !effectiveRuntime.state?.rolldownMod) {
        overlapTasks.push(preloadHostRolldownEarly())
      }
      overlapTasks.push(
        loadViteAppFast().then(mod => {
          if (effectiveRuntime.state && maybeVite8) {
            mod.prepareRolldownAppPlan(root, base, effectiveRuntime.state, effectiveRuntime.changes)
          }
        }),
      )
      overlapTasks.push(preloadAppScreens(base, pkg))
    }
  } else {
    if (explorer === 'storybook' || explorer === 'temporary') {
      overlapTasks.push(loadFast())
    } else if (explorer === 'histoire') {
      overlapTasks.push(loadHistoireFast())
    }
    if (needApp) {
      overlapTasks.push(
        mkdtemp(join(dirname(output), '.design-app-')).then(dir => { appTmp = dir }),
      )
      if (existsSync(join(base, 'package.json'))) {
        overlapTasks.push(preloadAppScreens(base, pkg))
        overlapTasks.push(
          loadViteAppFast().then(({ AppBuildWorker }) => {
            const state = effectiveRuntime.state
            let worker: AppBuildWorker
            if (state) {
              if (!state.appWorker || !state.appWorker.isAlive()) {
                state.appWorker = new AppBuildWorker()
              }
              worker = state.appWorker
            } else {
              eagerWorker = new AppBuildWorker()
              worker = eagerWorker
            }
            if (maybeVite8) worker.warmHostRolldown?.()
          }),
        )
      }
    }
  }
  for (const task of overlapTasks) task.catch(() => {})

  let catalog: Example[]
  let appPath: string | undefined
  // The task keeps 'auto', so a renamed default never breaks a saved design.
  const wanted = story === 'auto' && settings?.story ? settings.story : story
  try {
    await Promise.all([installTask, ...overlapTasks])
    const { selectExample, storybookCatalog } = catalogMod ?? await loadCatalog()
    prepare(root, settings?.prepare, effectiveRuntime)
    if (explorer === 'app') {
      const path = await application(root, base, output, false, options, effectiveRuntime, false, undefined, true)
      const appCatalog = [{ id: 'app', title: pkg.name, path, screenPath: path, source: join(pkg.path, 'index.html') }, ...await appExamples(base, path, pkg)]
      return { path: selectExample(appCatalog, story).path, explorer, framework: pkg.framework, catalog: appCatalog }
    }

    let appPathPromise: Promise<string> | undefined
    if (needApp) {
      appTmp ??= await mkdtemp(join(dirname(output), '.design-app-'))
      appPathPromise = application(root, base, appTmp, true, options, effectiveRuntime, true, eagerWorker, true)
    }

    const explorerPromise = (async () => {
      if (explorer === 'storybook') {
        if (settings?.stories === 'requested') await buildRequestedStories(root, base, output, pkg, [wanted, ...(options.screen ? [options.screen] : [])], options, effectiveRuntime)
        else {
          const { buildStorybookFast } = await loadFast()
          await buildStorybookFast(root, base, output, { args: options.args, state: effectiveRuntime.state, changes: scopeChanges(effectiveRuntime.changes, pkg.path), cacheDir: effectiveRuntime.cacheDir })
        }
        return await storybookCatalog(output, options)
      } else if (explorer === 'histoire') {
        return await nativeHistoire(root, base, pkg, output, options, effectiveRuntime)
      } else if (explorer === 'temporary') {
        return await temporaryStorybook(root, base, pkg, output, options, effectiveRuntime)
      } else {
        throw new Error('No supported preview target found')
      }
    })()

    if (appPathPromise) {
      ;[catalog, appPath] = await Promise.all([explorerPromise, appPathPromise])
      await moveDir(appTmp!, join(output, '__app'))
      appTmp = undefined
    } else {
      catalog = await explorerPromise
    }
  } finally {
    if (appTmp) await rm(appTmp, { recursive: true, force: true }).catch(() => {})
    if (eagerWorker) await eagerWorker.close().catch(() => {})
  }

  if (explorer !== 'temporary') {
    for (const entry of catalog) {
      if (entry.source) entry.source = join(pkg.path, entry.source)
      entry.title = entry.title.trim()
    }
  }
  const { selectExample } = catalogMod ?? await loadCatalog()
  const selected = selectExample(catalog, catalog.some(row => row.id === wanted) ? wanted : story, options.variant)
  // A real application must build successfully. Only a package without a
  // consumer can use the generated settings form as its Screen observation.
  const screens = explorer === 'storybook' ? settings?.screens : undefined
  const nativeScreen = (row: Example) => screens !== undefined &&
    row.title.split('/')[0].trim().toLowerCase() === screens.title.toLowerCase()
  const simulated = !pkg.application && !options.screen && !nativeScreen(selected)
  let screenPath
  if (options.screen) {
    selected.screenPath = screenPath = selectExample(catalog, options.screen).path
  } else if (!pkg.application) {
    for (const row of catalog) row.screenPath = nativeScreen(row) ? row.path : row.path + '&designSimulation=settings'
    screenPath = selected.screenPath
  } else if (appPath) {
    const steps = await appExamples(base, appPath, pkg)
    for (const row of catalog) row.screenPath = steps.find(step => step.id === row.id)?.screenPath
    screenPath = selected.screenPath ?? appPath
  }
  const viewport = nativeScreen(selected) && screens?.width && screens.height
    ? { width: screens.width, height: screens.height } : undefined
  return { path: selected.path, screenPath, simulated, explorer, framework: pkg.framework, catalog, viewport }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [source, destination, story = 'auto', options = '{}'] = process.argv.slice(2)
  if (!source || !destination) throw new Error('Usage: build.ts SOURCE OUTPUT [STORY [JSON]]')
  await printBuild(() => build(source, destination, story, JSON.parse(options) ?? {}))
}
