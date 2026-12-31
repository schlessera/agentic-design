// Fast Histoire preview builder and preloader for both cold and warm worker runs.
import { EventEmitter } from 'node:events'
import { existsSync, realpathSync } from 'node:fs'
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
  tinypoolPath: string
  birpcPath: string
  viteNodeServerPath: string
}

type FastCollectModules = {
  getContextRegistry: any
  slash: (s: string) => string
  readStorySourceSha256: any
  formatThrown: any
  finalizeCollectedStoryFile: any
  getCollectThreadCount: any
  createBirpc: any
  ViteNodeServer: any
}

type CachedBuildConfig = {
  cfg: Record<string, any>
  basePlugins: any[]
  bundlerKey: 'rolldownOptions' | 'rollupOptions'
  vueConfigured: boolean
}

type FastWarmHistoire = WarmHistoire & {
  buildCfg?: CachedBuildConfig
}

type HistoireFound = {
  hnode: string
  viteEntry: string
  pkgPath: string
  fastCollect?: FastCollectDeps
}

type GraphObserveState = {
  capturedDefine?: Record<string, any>
  capturedMode?: string
  frontier: any[]
}

const tinypoolCtorCache = new Map<string, any>()
const fastCollectModCache = new Map<string, FastCollectModules>()
const HISTOIRE_CONTROLS_URL = new URL('./histoire-controls.html', import.meta.url)

function findHistoireModules(dirs: string[]): HistoireFound | undefined {
  const hnode = findInModules(dirs, 'histoire/dist/node')
  const viteEntry = findInModules(dirs, 'vite/dist/node/index.js')
  if (!hnode || !viteEntry) return undefined
  const required = [
    'context.js', 'stories.js', 'markdown.js', 'vite/index.js', 'vite/acquire-server.js',
    'collect/index.js', 'build/vite-config.js', 'build/html.js', 'build-serialize.js', 'alias.js',
  ]
  if (!required.every(f => existsSync(join(hnode, f)))) return undefined
  const pkgPath = join(dirname(dirname(hnode)), 'package.json')
  const fastCollect = resolveFastCollectDeps(hnode, pkgPath)
  return { hnode, viteEntry, pkgPath, fastCollect }
}

function resolveFastCollectDeps(hnode: string, pkgPath: string): FastCollectDeps | undefined {
  const internalFiles = [
    'collect/worker.js',
    'collect/finalize.js',
    'collect/catalog-cache.js',
    'collect/errors.js',
    'collect/threads.js',
    'runtime/registry.js',
    'util/fs.js',
  ]
  if (!internalFiles.every(f => existsSync(join(hnode, f)))) return undefined
  try {
    const req = createRequire(pkgPath)
    return {
      workerUrl: pathToFileURL(join(hnode, 'collect/worker.js')).href,
      tinypoolPath: req.resolve('@akryum/tinypool'),
      birpcPath: req.resolve('birpc'),
      viteNodeServerPath: req.resolve('vite-node/server'),
    }
  } catch {
    return undefined
  }
}

function estimateCollectThreads(storyCount: number): number {
  const configured = Math.max(1, Math.min(Math.ceil((storyCount || 1) / 8), 4))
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
    const [
      { getContextRegistry },
      { slash },
      { readStorySourceSha256 },
      { formatThrown },
      { finalizeCollectedStoryFile },
      { getCollectThreadCount },
      { createBirpc },
      { ViteNodeServer },
    ] = await Promise.all([
      load('runtime/registry.js'),
      load('util/fs.js'),
      load('collect/catalog-cache.js'),
      load('collect/errors.js'),
      load('collect/finalize.js'),
      load('collect/threads.js'),
      import(pathToFileURL(deps.birpcPath).href),
      import(pathToFileURL(deps.viteNodeServerPath).href),
    ])
    if (
      typeof getContextRegistry !== 'function' ||
      typeof slash !== 'function' ||
      typeof readStorySourceSha256 !== 'function' ||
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
      readStorySourceSha256,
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

async function loadHistoireModules(hnode: string, state?: WarmState): Promise<HistoireModules> {
  if (state?.hstModules && state.hstModules.hnode === hnode) return state.hstModules
  const load = (p: string) => import(pathToFileURL(join(hnode, p)).href)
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
  ])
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
  if (state) state.hstModules = mods
  return mods
}

// Mirrors Histoire's `useCollectStories`, reusing a pre-spawned Tinypool so
// worker startup and jsdom import overlap with context & Vite server setup.
async function createFastCollector(
  prewarmed: { pool: any; threads: number; Tinypool: any } | undefined,
  collectMods: FastCollectModules | undefined,
  deps: FastCollectDeps | undefined,
  options: { server: any; watcher: EventEmitter; throws?: boolean },
  ctx: any,
  fallbackUseCollectStories: any,
): Promise<{ collector: any; tookPrewarmed: boolean }> {
  if (!prewarmed || !collectMods || !deps) {
    return {
      collector: fallbackUseCollectStories(
        { server: options.server, mainServer: { watcher: options.watcher }, throws: options.throws ?? true },
        ctx,
      ),
      tookPrewarmed: false,
    }
  }

  const { server, watcher } = options
  const {
    getContextRegistry,
    slash,
    readStorySourceSha256,
    formatThrown,
    finalizeCollectedStoryFile,
    getCollectThreadCount,
    createBirpc,
    ViteNodeServer,
  } = collectMods

  const desiredThreads = getCollectThreadCount(ctx.mode, cpus().length, ctx.config.collectMaxThreads)
  let threadPool = prewarmed.pool
  let tookPrewarmed = true
  if (desiredThreads !== prewarmed.threads) {
    await prewarmed.pool.destroy().catch(() => {})
    threadPool = new prewarmed.Tinypool({
      filename: deps.workerUrl,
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
      const sourceSha256 = await readStorySourceSha256(ctx, storyFile)
      const channel = createChannel()
      port = channel.port
      const { workerPort } = channel
      const payload = {
        root: server.config.root,
        base: server.config.base,
        storyFile,
        port: workerPort,
        invalidation: { revision: invalidationRevision, files: [...invalidatedFiles], all: invalidateAll },
      }
      const { storyData } = await threadPool.run(payload, { transferList: [workerPort] })
      if (!Array.isArray(storyData) || storyData.length === 0) {
        delete storyFile.story
        delete storyFile.treePath
        delete storyFile.treeFile
        return { status: 'empty', sourceSha256 }
      }
      const story = structuredClone(storyData[0])
      finalizeCollectedStoryFile(storyFile, ctx, storyData[0])
      return { status: 'collected', sourceSha256, story }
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
): string {
  const extraFiles: Array<{ path: string; label: string }> = [
    { path: join(base, configRel), label: 'HST:config' },
    { path: hstPkgPath, label: 'HST:package.json' },
  ]
  return computeVendorKey('hst-vendor-v4', root, base, viteVersion, extraFiles, configRel)
}

async function createCachedBuildConfig(
  ctx: any,
  server: any,
  mods: any,
  placeholderOutDir: string,
): Promise<CachedBuildConfig> {
  const cfg = await mods.createBuildViteConfig(ctx, server, placeholderOutDir)
  const bundlerKey: 'rolldownOptions' | 'rollupOptions' =
    cfg.build?.rolldownOptions ? 'rolldownOptions' : 'rollupOptions'
  const basePlugins = Array.isArray(cfg.plugins) ? [...cfg.plugins] : []
  return { cfg, basePlugins, bundlerKey, vueConfigured: false }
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
): Record<string, any> {
  const { bundlerKey } = cached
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
    plugins.unshift(createGraphVendorObservePlugin(root, base, observeState))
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

async function initHistoireSession(
  base: string,
  pkg: Package,
  found: HistoireFound,
  state?: WarmState,
  initialOutDir?: string,
): Promise<{ session: FastWarmHistoire; ephemeral: boolean }> {
  // Spawn Tinypool at t = 0 before heavy ESM imports so worker boot + jsdom import
  // run on a parallel core while context.js, vite, and createContext execute here.
  const initialThreads = estimateCollectThreads(pkg.stories.length)
  const prewarmed = await prewarmTinypool(found.fastCollect, initialThreads)
  let poolOwned = false
  let session: FastWarmHistoire | undefined
  try {
    const [hstMods, viteMod, collectMods] = await Promise.all([
      loadHistoireModules(found.hnode, state),
      state?.viteEntry === found.viteEntry && state.viteMod
        ? Promise.resolve(state.viteMod)
        : import(pathToFileURL(found.viteEntry).href),
      loadFastCollectModules(found.hnode, found.fastCollect),
    ])
    if (state) {
      state.viteMod = viteMod
      state.viteEntry = found.viteEntry
    }

    const {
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
    } = hstMods

    const ctx = await createContext({ configFile: join(base, pkg.config!), mode: 'build' })
    ctx.config.collectMaxThreads ??= Math.max(1, Math.min(Math.ceil((pkg.stories.length || 1) / 8), 4))

    // Register the session first so any failure tears down server and collector cleanly.
    session = {
      base,
      ctx,
      watcher: new EventEmitter(),
      collected: false,
      mods: {
        findAllStories,
        scanMarkdownFiles,
        createBuildViteConfig,
        generateEntryHtml,
        getSerializedStoryData,
        APP_PATH,
        viteMod,
      },
    }
    if (state) state.histoire = session

    const [scanRes, serverRes] = await Promise.allSettled([
      findAllStories(ctx).then(() => scanMarkdownFiles(ctx)),
      (async () => {
        const { viteConfig } = await getViteConfigWithPlugins(true, ctx)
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
        session!.server = server
        await server.pluginContainer.buildStart({})
        const { collector, tookPrewarmed } = await createFastCollector(
          prewarmed,
          collectMods,
          found.fastCollect,
          { server, watcher: session!.watcher, throws: true },
          ctx,
          useCollectStories,
        )
        poolOwned = tookPrewarmed
        session!.collector = collector
        return { server, collector }
      })(),
    ])
    if (scanRes.status === 'rejected') throw scanRes.reason
    if (serverRes.status === 'rejected') throw serverRes.reason

    const { server, collector } = serverRes.value
    // Overlap initial story collection in the Tinypool worker with preparing
    // the reusable build Vite config on the main thread.
    const buildCfgPromise = createCachedBuildConfig(
      ctx,
      server,
      session.mods,
      initialOutDir ?? join(base, '.histoire-build-placeholder'),
    )
    const [collectRes, cfgRes] = await Promise.allSettled([
      Promise.all(ctx.storyFiles.map((f: any) => collector.executeStoryFile(f))),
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
}

// Pre-warm Histoire context, collection server, Tinypool worker (with initial
// story collection), build Vite config, and on-disk __vendor/ manifest on peer
// slots so 4-way parallel builds dispatch concurrently instead of serializing.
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
          await Promise.all(session.ctx.storyFiles.map((f: any) => session!.collector.executeStoryFile(f)))
          session.collected = true
        }

        const viteVersion = viteVersionFromEntry(found.viteEntry, session.mods?.viteMod ?? state.viteMod)
        const vendorKey = computeHistoireVendorKey(root, base, pkg.config!, found.pkgPath, viteVersion)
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
          const { ctx, server, collector, watcher, mods } = session
          // Invalidate changed and deleted files in both the Vite collection server and Tinypool workers.
          let storiesToExecute: any[] = ctx.storyFiles
          if (!session.collected) {
            if (changes?.all || !changes) {
              await mods.findAllStories(ctx)
              await mods.scanMarkdownFiles(ctx)
              collector.clearCache()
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
              for (const f of edited) watcher.emit('change', f)
              if (storyTopologyChanged || changes.deleted.length > 0) {
                collector.clearCache()
              }
            }
            storiesToExecute = ctx.storyFiles
          } else if (changes?.all || !changes) {
            await mods.findAllStories(ctx)
            await mods.scanMarkdownFiles(ctx)
            collector.clearCache()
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
            if (!storyTopologyChanged && changes.deleted.length === 0 && ctx.storyFiles.length >= 2) {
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
              collector.clearCache()
            }
          }
          if (storiesToExecute.length > 0) {
            await Promise.all(storiesToExecute.map((f: any) => collector.executeStoryFile(f)))
          }
          session.collected = true
        }

        const { ctx, server, mods } = session
        ctx.config.outDir = output
        if (!session.buildCfg) {
          session.buildCfg = await createCachedBuildConfig(ctx, server, mods, output)
        }
        const sandboxEntry = join(mods.APP_PATH, 'bundle-sandbox.js')

        const allowVendor = Boolean(state)
        const vendorRoot = allowVendor ? sharedWorkspaceVendorDir(root, cacheDir) : undefined
        const vendorKey = allowVendor
          ? (!configOrDepsChanged && state!.hstVendor
              ? state!.hstVendor.key
              : computeHistoireVendorKey(root, base, pkg.config!, found.pkgPath, String(mods.viteMod.version ?? '')))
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
          const pending = prebundleGraphVendor(mods.viteMod, base, {
            mode: observeState.capturedMode || 'production',
            define: observeState.capturedDefine,
            resolve: session.buildCfg.cfg.resolve,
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
