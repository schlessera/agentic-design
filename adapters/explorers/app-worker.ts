// Isolated V8 worker thread for Vite application builds.
// Keeps Vite and framework plugins (such as @vitejs/plugin-vue's descriptorCache)
// completely separate from concurrent Storybook/Histoire builds in the parent thread.
import { parentPort } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'
import { preloadViteAppState, runViteAppBuild, type FileChanges, type WarmState } from './fast.ts'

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
}

const workerState: WarmState = {}

async function ensureVite(viteEntry: string) {
  if (workerState.viteEntry !== viteEntry || !workerState.viteMod) {
    const mod = await import(pathToFileURL(viteEntry).href)
    if (typeof mod.build !== 'function') throw new Error('Vite module missing build()')
    workerState.viteMod = mod
    workerState.viteEntry = viteEntry
  }
  return workerState.viteMod
}

parentPort?.on('message', async (req: PreloadRequest | BuildRequest) => {
  try {
    const viteMod = await ensureVite(req.viteEntry)
    if (req.type === 'preload') {
      await preloadViteAppState(viteMod, req.viteEntry, req.workspaceRoot, req.root, workerState, req.cacheDir)
      parentPort?.postMessage({ id: req.id, ok: true })
      return
    }
    await runViteAppBuild(
      viteMod,
      req.viteEntry,
      req.workspaceRoot,
      req.root,
      req.outDir,
      req.base,
      req.edited,
      { state: workerState, cacheDir: req.cacheDir, changes: req.changes },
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
