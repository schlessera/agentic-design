// Isolated V8 worker thread for Vite application builds.
// Keeps Vite and framework plugins (such as @vitejs/plugin-vue's descriptorCache)
// completely separate from concurrent Storybook/Histoire builds in the parent thread.
import { parentPort } from 'node:worker_threads'
import { pathToFileURL } from 'node:url'
import { forgetVueTypes } from './fast.ts'

type BuildRequest = {
  id: number
  viteEntry: string
  root: string
  outDir: string
  base: string
  edited: string[]
}

let loadedEntry: string | undefined
let viteBuild: ((config: Record<string, unknown>) => Promise<unknown>) | undefined

parentPort?.on('message', async (req: BuildRequest) => {
  try {
    if (loadedEntry !== req.viteEntry || !viteBuild) {
      const mod = await import(pathToFileURL(req.viteEntry).href)
      if (typeof mod.build !== 'function') throw new Error('Vite module missing build()')
      viteBuild = mod.build as (config: Record<string, unknown>) => Promise<unknown>
      loadedEntry = req.viteEntry
    }
    const build = viteBuild
    if (!build) throw new Error('Vite module missing build()')
    forgetVueTypes([req.root], req.edited)
    await build({
      root: req.root,
      base: req.base,
      logLevel: 'silent',
      build: {
        outDir: req.outDir,
        emptyOutDir: true,
        minify: false,
        cssMinify: false,
        sourcemap: false,
        reportCompressedSize: false,
      },
    })
    parentPort?.postMessage({ id: req.id, ok: true })
  } catch (error) {
    parentPort?.postMessage({
      id: req.id,
      ok: false,
      error: error instanceof Error ? (error.stack || error.message) : String(error),
    })
  }
})
