// Fast in-process preview builders shared by both one-shot adapter runs
// (including containers) and persistent native build workers.
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { recordBuildTiming, runBuildCommandAsync } from './commands.ts'
import type { Options } from './catalog.ts'
import type { Package } from './discover.ts'

export type FileChanges = {
  all?: boolean
  changed: string[]
  deleted: string[]
}

export type WarmHistoire = {
  base: string
  configDir: string
  ctx: any
  server: any
  collector: any
  watcher: EventEmitter
  mods: any
}

export type WarmState = {
  appWorker?: AppBuildWorker
  sbCore?: any
  sbPkg?: any
  sbWrapperDir?: string
  sbOrigConfigDir?: string
  sbOrigMtime?: number
  viteMod?: any
  viteEntry?: string
  histoire?: WarmHistoire
  tempHarnessDir?: string
  tempSbCore?: any
  tempSbPkg?: any
  tempConfigDir?: string
  tempComponentKey?: string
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

  build(viteEntry: string, root: string, outDir: string, base: string): Promise<void> {
    if (this.closed) return Promise.reject(new Error('App build worker is closed'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({ id, viteEntry, root, outDir, base })
    })
  }

  async close() {
    if (this.closed) return
    this.closed = true
    await this.worker.terminate().catch(() => {})
  }
}

export async function buildViteAppFast(
  root: string,
  base: string,
  destination: string,
  prefix: string,
  options: { state?: WarmState; isolateThread?: boolean } = {},
): Promise<void> {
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
        await worker.build(viteEntry, base, destination, prefix)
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
          await viteMod.build({
            root: base,
            base: prefix,
            logLevel: 'silent',
            build: {
              outDir: destination,
              emptyOutDir: true,
              minify: false,
              cssMinify: false,
              sourcemap: false,
              reportCompressedSize: false,
            },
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

function findStorybookCore(dirs: string[]): { entry: string; pkgPath: string } | undefined {
  for (const dir of dirs) {
    const sb11 = join(dir, 'node_modules/storybook/dist/core-server/index.js')
    const sb11Pkg = join(dir, 'node_modules/storybook/package.json')
    if (existsSync(sb11) && existsSync(sb11Pkg)) return { entry: sb11, pkgPath: sb11Pkg }
  }
  return undefined
}

function findConfigFile(dir: string, stem: string, exts: string[]): string | undefined {
  for (const ext of exts) {
    const p = join(dir, `${stem}.${ext}`)
    if (existsSync(p)) return `${stem}.${ext}`
  }
  return undefined
}

async function prepareStorybookWrapper(base: string, origConfigDir: string, state?: WarmState): Promise<{ dir: string; cleanup: boolean }> {
  const mainFile = findConfigFile(origConfigDir, 'main', ['ts', 'mts', 'mjs', 'js', 'cjs'])
  if (!mainFile) throw new Error('Storybook main configuration is missing')
  const previewFile = findConfigFile(origConfigDir, 'preview', ['ts', 'tsx', 'mts', 'mjs', 'js', 'jsx', 'cjs'])

  const reuse = Boolean(state)
  let wrapperDir = state?.sbWrapperDir
  if (!wrapperDir || state?.sbOrigConfigDir !== origConfigDir || !existsSync(wrapperDir)) {
    if (wrapperDir && existsSync(wrapperDir)) await rm(wrapperDir, { recursive: true, force: true })
    wrapperDir = await mkdtemp(join(base, '.design-sb-fast-'))
    const relOrig = relative(wrapperDir, origConfigDir).replaceAll('\\', '/')
    const mainRef = `${relOrig}/${mainFile}`
    const isTs = mainFile.endsWith('.ts') || mainFile.endsWith('.mts')
    const wrapperMain = join(wrapperDir, isTs ? 'main.ts' : 'main.mjs')
    await writeFile(wrapperMain, `
import origMod from ${JSON.stringify(mainRef)}
const base = origMod?.default ?? origMod ?? {}
const fwRaw = base.framework
const fw = typeof fwRaw === 'string'
  ? { name: fwRaw, options: {} }
  : fwRaw ? { ...fwRaw, options: { ...(fwRaw.options || {}) } } : fwRaw
if (fw && typeof fw === 'object' && typeof fw.name === 'string' && fw.name.includes('vue')) {
  fw.options = { ...(fw.options || {}), docgen: false }
}
export default {
  ...base,
  ...(fw ? { framework: fw } : {}),
  core: { ...(base.core || {}), disableTelemetry: true, disableProjectJson: true },
  typescript: { ...(base.typescript || {}), reactDocgen: false },
  async viteFinal(config, options) {
    const cfg = typeof base.viteFinal === 'function' ? await base.viteFinal(config, options) : config
    cfg.logLevel = 'silent'
    cfg.build = { ...(cfg.build || {}), minify: false, cssMinify: false, sourcemap: false, reportCompressedSize: false }
    return cfg
  },
  async storyIndexGenerator(generatorPromise) {
    const gen = await generatorPromise
    const changes = globalThis.__designSbChanges
    if (gen && changes) {
      if (changes.all) {
        gen.invalidateAll?.()
      } else {
        for (const f of changes.changed) gen.invalidate?.('./' + f, false)
        for (const f of changes.deleted) gen.invalidate?.('./' + f, true)
      }
    }
    return gen
  },
}
`)
    if (previewFile) {
      const prevRef = `${relOrig}/${previewFile}`
      const prevTs = /\.[mc]?tsx?$/.test(previewFile)
      await writeFile(join(wrapperDir, prevTs ? 'preview.ts' : 'preview.mjs'),
        `export { default } from ${JSON.stringify(prevRef)}\nexport * from ${JSON.stringify(prevRef)}\n`)
    }
    for (const html of ['preview-head.html', 'preview-body.html']) {
      const src = join(origConfigDir, html)
      if (existsSync(src)) await copyFile(src, join(wrapperDir, html))
    }
    if (state) {
      state.sbWrapperDir = wrapperDir
      state.sbOrigConfigDir = origConfigDir
    }
  }
  return { dir: wrapperDir, cleanup: !reuse }
}

export async function buildStorybookFast(
  root: string,
  base: string,
  output: string,
  opts: {
    configDir?: string
    wrapperAlreadyFast?: boolean
    state?: WarmState
    changes?: FileChanges
    useTempCore?: boolean
  } = {},
): Promise<void> {
  const coreLoc = findStorybookCore([base, root])
  const prevRoot = process.env.STORYBOOK_PROJECT_ROOT
  if (!coreLoc) {
    await runBuildCommandAsync(
      executable(root, base, 'storybook'),
      [
        'build', '--preview-only', '--quiet', '--output-dir', output,
        ...(opts.configDir ? ['--config-dir', relative(base, opts.configDir)] : []),
      ],
      { cwd: base, env: cleanEnv({ STORYBOOK_PROJECT_ROOT: root }) },
    )
    return
  }

  let wrapper: { dir: string; cleanup: boolean } | undefined
  const start = performance.now()
  let exitCode: number | null = 0
  try {
    const origConfigDir = opts.configDir ?? join(base, '.storybook')
    wrapper = opts.wrapperAlreadyFast
      ? { dir: origConfigDir, cleanup: false }
      : await prepareStorybookWrapper(base, origConfigDir, opts.state)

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
      ;(globalThis as any).__designSbChanges = opts.changes
      if (prevCwd !== base) process.chdir(base)
      try {
        await sbCore.buildStaticStandalone({
          configDir: wrapper!.dir,
          outputDir: output,
          previewOnly: true,
          quiet: true,
          test: true,
          disableTelemetry: true,
          loglevel: 'error',
          packageJson: sbPkg,
        })
      } finally {
        ;(globalThis as any).__designSbChanges = undefined
        if (prevRoot === undefined) delete process.env.STORYBOOK_PROJECT_ROOT
        else process.env.STORYBOOK_PROJECT_ROOT = prevRoot
        if (prevCwd !== base && existsSync(prevCwd)) process.chdir(prevCwd)
      }
    })
  } catch (error) {
    if ((error as { fallbackCli?: boolean })?.fallbackCli) {
      exitCode = null
      await runBuildCommandAsync(
        executable(root, base, 'storybook'),
        [
          'build', '--preview-only', '--quiet', '--output-dir', output,
          ...(opts.configDir ? ['--config-dir', relative(base, opts.configDir)] : []),
        ],
        { cwd: base, env: cleanEnv({ STORYBOOK_PROJECT_ROOT: root }) },
      )
      return
    }
    exitCode = 1
    throw error
  } finally {
    if (exitCode !== null) {
      recordBuildTiming('storybook', 'build', 5, ['--preview-only', '--quiet'], start, exitCode)
    }
    if (wrapper?.cleanup) await rm(wrapper.dir, { recursive: true, force: true }).catch(() => {})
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
  await rm(h.configDir, { recursive: true, force: true }).catch(() => {})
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
          const configDir = await mkdtemp(join(base, '.design-hist-fast-'))
          const configFile = join(configDir, 'histoire.config.mjs')
          const threads = Math.max(1, Math.min(pkg.stories.length || 2, 4))
          await writeFile(configFile, `
            import project from '../${pkg.config}'
            export default {
              ...project,
              collectMaxThreads: project.collectMaxThreads ?? ${threads},
            }
          `)
          const ctx = await createContext({ configFile, mode: 'build' })
          await findAllStories(ctx)
          await scanMarkdownFiles(ctx)
          const { viteConfig } = await getViteConfigWithPlugins(true, ctx)
          const server = await acquireViteServer(viteMod.mergeConfig(viteConfig, {
            optimizeDeps: { include: [], noDiscovery: true },
            server: { middlewareMode: true },
          }))
          await server.pluginContainer.buildStart({})
          const watcher = new EventEmitter()
          const collector = useCollectStories({ server, mainServer: { watcher }, throws: true }, ctx)
          await Promise.all(ctx.storyFiles.map((f: any) => collector.executeStoryFile(f)))

          session = {
            base, configDir, ctx, server, collector, watcher,
            mods: { findAllStories, scanMarkdownFiles, createBuildViteConfig, generateEntryHtml, getSerializedStoryData, APP_PATH, viteMod },
          }
          if (state) state.histoire = session
          else ephemeral = session
        } else {
          const { ctx, collector, watcher, mods } = session
          // Invalidate changed and deleted files in both the Vite collection server and Tinypool workers.
          if (changes?.all || !changes) {
            await mods.findAllStories(ctx)
            await mods.scanMarkdownFiles(ctx)
            collector.clearCache()
            for (const f of ctx.storyFiles) watcher.emit('change', f.path)
          } else {
            const storyTopologyChanged = [...changes.changed, ...changes.deleted].some(
              f => /\.(?:story|stories)\.|(\.md$)/.test(f),
            )
            if (storyTopologyChanged) {
              await mods.findAllStories(ctx)
              await mods.scanMarkdownFiles(ctx)
            }
            for (const f of [...changes.changed, ...changes.deleted]) {
              watcher.emit('change', join(base, f))
            }
            collector.clearCache()
          }
          await Promise.all(ctx.storyFiles.map((f: any) => collector.executeStoryFile(f)))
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
      // Reclaim stale lock older than 10 minutes.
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
  renderer: string,
  vue: boolean,
  frameworkDeps: Record<string, string>,
  installFn: (dir: string) => void,
): Promise<{ dir: string; cleanup: boolean }> {
  const dependencies: Record<string, string> = {
    storybook: '11.0.5',
    [renderer]: '11.0.5',
    typescript: '5.9.3',
    vite: '8.4.3',
    ...frameworkDeps,
  }
  if (vue) dependencies['@vitejs/plugin-vue'] = '6.1.1'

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
  renderer: string,
  installFn: (dir: string) => void,
  opts: { cacheDir?: string; state?: WarmState; changes?: FileChanges } = {},
): Promise<void> {
  const vue = pkg.framework === 'vue'
  const framework = vue ? ['vue'] : ['react', 'react-dom']
  const frameworkDeps: Record<string, string> = {}
  for (const name of framework) {
    const file = [base, root].map(cwd => join(cwd, 'node_modules', name, 'package.json')).find(path => existsSync(path))
    if (!file) throw new Error('Missing framework ' + name)
    frameworkDeps[name] = JSON.parse(await readFile(file, 'utf8')).version
  }

  const harness = await prepareTemporaryHarness(opts.cacheDir, dirname(root), renderer, vue, frameworkDeps, installFn)
  const reuseConfig = Boolean(opts.state && !harness.cleanup)
  const compKey = `${base}\0${component}\0${componentName}`
  let configDir = opts.state?.tempConfigDir
  let cleanupConfig = !reuseConfig
  try {
    if (!configDir || opts.state?.tempHarnessDir !== harness.dir || opts.state?.tempComponentKey !== compKey || !existsSync(configDir)) {
      if (configDir && existsSync(configDir)) await rm(configDir, { recursive: true, force: true })
      configDir = join(harness.dir, '.sb-' + randomBytes(6).toString('hex'))
      await mkdir(configDir, { recursive: true })
      const storyFile = join(configDir, 'Example.stories.js')
      await writeFile(join(configDir, 'main.mjs'), `
        import { loadConfigFromFile, mergeConfig } from 'vite'
        ${vue ? "import vue from '@vitejs/plugin-vue'" : ''}
        export default {
          framework: { name: '${renderer}', options: { ${vue ? 'docgen: false' : ''} } },
          core: { disableTelemetry: true, disableProjectJson: true },
          typescript: { reactDocgen: false },
          stories: ['./Example.stories.js'],
          async viteFinal(config) {
            const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, undefined, ${JSON.stringify(base)})
            const { resolve, css, define, plugins } = loaded?.config ?? {}
            const configPlugins = [...(plugins || [])]
            ${vue ? "if (!configPlugins.flat(Infinity).some(p => p?.name === 'vite:vue')) configPlugins.push(vue())" : ''}
            const merged = mergeConfig(config, {
              resolve: { ...resolve, dedupe: ${JSON.stringify(framework)} },
              css,
              define,
              plugins: configPlugins,
              logLevel: 'silent',
              build: { minify: false, cssMinify: false, sourcemap: false, reportCompressedSize: false },
            })
            return merged
          },
          async storyIndexGenerator(generatorPromise) {
            const gen = await generatorPromise
            const changes = globalThis.__designSbChanges
            if (gen && changes) gen.invalidateAll?.()
            return gen
          },
        }
      `)
      const source = JSON.stringify(join(base, component))
      await writeFile(storyFile, `
        import ${componentName} from ${source}
        export default { title: 'Preview/Component', component: Subject }
        export const Default = {}
      `)
      if (reuseConfig && opts.state) {
        opts.state.tempHarnessDir = harness.dir
        opts.state.tempConfigDir = configDir
        opts.state.tempComponentKey = compKey
      }
    }
    await buildStorybookFast(harness.dir, harness.dir, output, {
      configDir,
      wrapperAlreadyFast: true,
      state: harness.cleanup ? undefined : opts.state,
      changes: opts.changes,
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
  if (state.sbWrapperDir) await rm(state.sbWrapperDir, { recursive: true, force: true }).catch(() => {})
  if (state.tempConfigDir) await rm(state.tempConfigDir, { recursive: true, force: true }).catch(() => {})
}
