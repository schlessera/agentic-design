// Isolated V8 worker thread for Vite application builds.
// Keeps Rolldown/Vite and framework plugins (such as @vitejs/plugin-vue's descriptorCache)
// completely separate from concurrent Storybook/Histoire builds in the parent thread.
import { parentPort } from 'node:worker_threads'
import { preloadHostRolldown, preloadViteAppEntry, runViteAppEntry, type FileChanges, type WarmState } from './vite-app-fast.ts'

type WarmRolldownRequest = {
  id: number
  type: 'warm-rolldown'
}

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
  destEmpty?: boolean
}

const workerState: WarmState = {}
let pendingPreload: Promise<void> | undefined

parentPort?.on('message', async (req: WarmRolldownRequest | PreloadRequest | BuildRequest) => {
  try {
    if (req.type === 'warm-rolldown') {
      void preloadHostRolldown().catch(() => {})
      return
    }
    if (req.type === 'preload') {
      const task = preloadViteAppEntry(req.viteEntry, req.workspaceRoot, req.root, workerState, req.cacheDir).then(() => {})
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
    await runViteAppEntry(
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
        destEmpty: req.destEmpty,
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
