// Isolated V8 worker thread for Vite application builds.
// Keeps Vite and framework plugins (such as @vitejs/plugin-vue's descriptorCache)
// completely separate from concurrent Storybook/Histoire builds in the parent thread.
import { parentPort } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'
import { preloadViteAppState, runViteAppBuild, type FileChanges, type WarmState } from './vite-app-fast.ts'

type PreloadRequest = {
  id: number
  type: 'preload'
  viteEntry: string
  workspaceRoot: string
  root: string
  cacheDir?: string
}

type BuildRequest = {
  id: number
  type?: 'build'
  viteEntry: string
  workspaceRoot: string
  root: string
  outDir: string
  base: string
  edited: string[]
  cacheDir?: string
  changes?: FileChanges
  skipPrebundle?: boolean
}

const workerState: WarmState = {}
let viteLoading: { entry: string; promise: Promise<any> } | undefined
let pendingPreload: Promise<void> | undefined

async function ensureVite(viteEntry: string) {
  if (workerState.viteEntry === viteEntry && workerState.viteMod) {
    return workerState.viteMod
  }
  if (viteLoading?.entry === viteEntry) {
    return await viteLoading.promise
  }
  const promise = import(pathToFileURL(viteEntry).href).then(mod => {
    if (typeof mod.build !== 'function') throw new Error('Vite module missing build()')
    workerState.viteMod = mod
    workerState.viteEntry = viteEntry
    return mod
  })
  viteLoading = { entry: viteEntry, promise }
  try {
    return await promise
  } finally {
    if (viteLoading?.promise === promise) viteLoading = undefined
  }
}

parentPort?.on('message', async (req: PreloadRequest | BuildRequest) => {
  try {
    const viteMod =
      workerState.viteEntry === req.viteEntry && workerState.viteMod
        ? workerState.viteMod
        : await ensureVite(req.viteEntry)
    if (req.type === 'preload') {
      const task = preloadViteAppState(viteMod, req.viteEntry, req.workspaceRoot, req.root, workerState, req.cacheDir)
      pendingPreload = task
      try {
        await task
      } finally {
        if (pendingPreload === task) pendingPreload = undefined
      }
      parentPort?.postMessage({ id: req.id, ok: true })
      return
    }
    if (pendingPreload) await pendingPreload.catch(() => {})
    await runViteAppBuild(
      viteMod,
      req.viteEntry,
      req.workspaceRoot,
      req.root,
      req.outDir,
      req.base,
      req.edited,
      {
        state: workerState,
        cacheDir: req.cacheDir,
        changes: req.changes,
        skipPrebundle: req.skipPrebundle,
      },
    )
    parentPort?.postMessage({ id: req.id, ok: true })
  } catch (error) {
    parentPort?.postMessage({
      id: req.id,
      ok: false,
      error: error instanceof Error ? (error.stack || error.message) : String(error),
    })
  }
})
