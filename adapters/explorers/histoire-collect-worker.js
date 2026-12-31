// Reusable-JSDOM Tinypool worker for dynamic Histoire story collection.
// Keeps one JSDOM instance warm per worker thread and resets document state
// between story runs instead of reconstructing JSDOM on every execution.
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parentPort, workerData } from 'node:worker_threads'

const tinypoolWorkerData =
  globalThis.process?.__tinypool_state__?.workerData ??
  (Array.isArray(workerData) ? workerData[1] : workerData)

let _moduleCache
let _runner
let _runnerKey = ''
let _rpc
let _domEnv
let _invalidationRevision = -1
let _currentStoryPath
const _earlyInvalidations = []

if (parentPort) {
  parentPort.on('message', (message) => {
    if (message?.kind === 'hst:invalidate') {
      if (_moduleCache) _moduleCache.delete(message.file)
      else _earlyInvalidations.push(message.file)
    }
  })
}

let _depsPromise
function initDeps(cfg) {
  if (_depsPromise) return _depsPromise
  _depsPromise = (async () => {
    const hnode = cfg.hnode
    const toUrl = (p) => pathToFileURL(p).href
    // Capture Node's native Event classes before jsdom installs DOM globals.
    await import(toUrl(join(hnode, 'dom/native-events.js')))
    const [
      { createDomEnv },
      { formatCollectCrash, toCloneableError },
      { sanitizeCollectedMeta },
      { createBirpc },
      { ModuleCacheMap, ViteNodeRunner },
    ] = await Promise.all([
      import(toUrl(join(hnode, 'dom/env.js'))),
      import(toUrl(join(hnode, 'collect/errors.js'))),
      import(toUrl(join(hnode, 'collect/meta.js'))),
      import(toUrl(cfg.birpcPath)),
      import(toUrl(cfg.viteNodeClientPath)),
    ])

    _moduleCache = new ModuleCacheMap()
    if (_earlyInvalidations.length) {
      for (const file of _earlyInvalidations) _moduleCache.delete(file)
      _earlyInvalidations.length = 0
    }

    process.on('unhandledRejection', (reason) => {
      throw toCloneableError(reason)
    })
    process.on('uncaughtExceptionMonitor', (error) => {
      process.stderr.write(formatCollectCrash(error, _currentStoryPath) + '\n')
    })

    // Boot the reusable JSDOM environment immediately during worker prewarm so
    // it overlaps with main-thread Vite/Histoire initialization on another core.
    _domEnv = createDomEnv()

    return {
      runPath: resolve(hnode, 'collect/run.js'),
      createDomEnv,
      toCloneableError,
      sanitizeCollectedMeta,
      createBirpc,
      ViteNodeRunner,
    }
  })()
  return _depsPromise
}

if (tinypoolWorkerData?.hnode && tinypoolWorkerData?.birpcPath && tinypoolWorkerData?.viteNodeClientPath) {
  // Kick off eager boot immediately on worker thread startup.
  void initDeps(tinypoolWorkerData).catch(() => {})
}

function resetDomEnv() {
  const win = globalThis.window
  const doc = win?.document
  if (!doc) return
  if (doc.head) doc.head.innerHTML = ''
  if (doc.body) {
    doc.body.innerHTML = ''
    doc.body.className = ''
    doc.body.removeAttribute('style')
  }
  if (doc.documentElement) {
    doc.documentElement.className = ''
    doc.documentElement.removeAttribute('style')
  }
  doc.title = ''
  try { win.history?.replaceState?.(null, '', 'http://localhost:3000/') } catch {}
  try { win.localStorage?.clear?.() } catch {}
  try { win.sessionStorage?.clear?.() } catch {}
}

export default async (payload) => {
  const cfg = tinypoolWorkerData ?? payload.workerConfig
  const deps = await initDeps(cfg)
  process.env.HST_COLLECT = 'true'
  _currentStoryPath = payload.storyFile.relativePath
  _rpc = deps.createBirpc({}, {
    post: (data) => payload.port.postMessage(data),
    on: (data) => payload.port.on('message', data),
  })

  const runnerKey = `${payload.root}\0${payload.base}`
  if (!_runner || _runnerKey !== runnerKey) {
    _runner = new deps.ViteNodeRunner({
      root: payload.root,
      base: payload.base,
      moduleCache: _moduleCache,
      fetchModule(id) {
        return _rpc.fetchModule(id)
      },
      resolveId(id, importer) {
        return _rpc.resolveId(id, importer)
      },
    })
    _runnerKey = runnerKey
  }

  if (!_domEnv) {
    _domEnv = deps.createDomEnv()
  }

  let failed = false
  try {
    const el = globalThis.window.document.createElement('div')
    if (payload.invalidation && payload.invalidation.revision !== _invalidationRevision) {
      if (payload.invalidation.all) _moduleCache.clear()
      else _moduleCache.invalidateDepTree(payload.invalidation.files)
      _invalidationRevision = payload.invalidation.revision
    }
    _moduleCache.delete(payload.storyFile.moduleId)
    _moduleCache.delete(`\0${payload.storyFile.moduleId}`)

    const { run } = await _runner.executeFile(deps.runPath)
    const storyData = []
    await run({
      file: payload.storyFile,
      storyData,
      el,
    })

    if (payload.storyFile.markdownFile) {
      const docEl = globalThis.document.createElement('div')
      docEl.innerHTML = payload.storyFile.markdownFile.html
      const text = docEl.textContent
      storyData.forEach((s) => {
        s.docsText = text
      })
    }

    return {
      storyData: deps.sanitizeCollectedMeta(storyData),
    }
  } catch (e) {
    failed = true
    if (_domEnv) {
      try { _domEnv.destroy() } catch {}
      _domEnv = undefined
    }
    throw deps.toCloneableError(e)
  } finally {
    if (!failed && _domEnv) {
      try {
        resetDomEnv()
      } catch {
        try { _domEnv.destroy() } catch {}
        _domEnv = undefined
      }
    }
    payload.port.close()
  }
}
