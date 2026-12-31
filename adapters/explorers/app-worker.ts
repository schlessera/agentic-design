// Isolated V8 worker thread for Vite application builds.
// Keeps Vite and framework plugins (such as @vitejs/plugin-vue's descriptorCache)
// completely separate from concurrent Storybook/Histoire builds in the parent thread.
import { parentPort } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'
import { runViteAppBuild, type FileChanges, type WarmState } from './fast.ts'

type BuildRequest = {
  id: number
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

parentPort?.on('message', async (req: BuildRequest) => {
  try {
    if (workerState.viteEntry !== req.viteEntry || !workerState.viteMod) {
      const mod = await import(pathToFileURL(req.viteEntry).href)
      if (typeof mod.build !== 'function') throw new Error('Vite module missing build()')
      workerState.viteMod = mod
      workerState.viteEntry = req.viteEntry
    }
    await runViteAppBuild(
      workerState.viteMod,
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
