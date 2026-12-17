// This adapter runs in a disposable copy. It never writes to the selected checkout.
import { printBuild, runBuildCommand } from './commands.ts'
import {
  buildHistoireFast,
  buildStorybookFast,
  buildTemporaryStorybookFast,
  buildViteAppFast,
  cleanEnv,
  executable,
  type FileChanges,
  type WarmState,
} from './fast.ts'
import { existsSync } from 'node:fs'
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { discover, selectPackage, type Package } from './discover.ts'
import { histoireCatalog, picker, selectExample, storybookCatalog, type Built, type Example, type Options } from './catalog.ts'
import { brainKitBuild, prepareBrainKit } from '../storybook/build.ts'

// Capture and immediately scrub internal cache path before any project code runs.
const envCacheDir = process.env.DESIGN_PREVIEW_CACHE
if (envCacheDir !== undefined) delete process.env.DESIGN_PREVIEW_CACHE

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

export function install(root: string, filters: string[] = []) {
  const has = (name: string) => existsSync(join(root, name))
  if (!has('package.json')) return
  if (has('bun.lock') || has('bun.lockb')) run(root, 'bun', 'install', '--frozen-lockfile', '--ignore-scripts', ...filters.flatMap(name => ['--filter', name]))
  else if (has('pnpm-lock.yaml')) run(root, 'pnpm', 'install', '--frozen-lockfile', '--ignore-scripts')
  else if (has('yarn.lock')) run(root, 'yarn', 'install', '--frozen-lockfile', '--ignore-scripts')
  else run(root, 'npm', has('package-lock.json') ? 'ci' : 'install',
    ...(has('package-lock.json') ? [] : ['--no-package-lock']),
    '--ignore-scripts', '--prefer-offline', '--no-fund', '--no-audit',
    ...(filters.length ? ['--include-workspace-root', ...filters.map(name => '--workspace=' + name)] : []))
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
  const renderer = pkg.framework === 'vue' ? '@storybook/vue3-vite' : '@storybook/react-vite'
  return { component, componentName, renderer }
}

// Configure a sibling harness so neither the manifest nor the patch acquires
// Storybook. The Vite project retains its aliases, CSS, and rendering plugins.
async function temporaryStorybook(root: string, base: string, pkg: Package, output: string, options: Options, runtime: BuildRuntime) {
  const { component, componentName, renderer } = temporarySubject(pkg, options)
  await buildTemporaryStorybookFast(
    root, base, pkg, output, component, componentName, renderer,
    dir => install(dir),
    { cacheDir: runtime.cacheDir, state: runtime.state, changes: runtime.changes },
  )
  const catalog = await storybookCatalog(output, options)
  return catalog.map(entry => ({ ...entry, source: join(pkg.path, component), title: basename(component) + ' / Default' }))
}

function scopeChanges(changes: FileChanges | undefined, pkgPath: string): FileChanges | undefined {
  if (!changes) return undefined
  if (!pkgPath || pkgPath === '.') return changes
  const prefix = pkgPath.replace(/\/$/, '') + '/'
  return {
    all: changes.all,
    changed: changes.changed.map(f => f.startsWith(prefix) ? f.slice(prefix.length) : f),
    deleted: changes.deleted.map(f => f.startsWith(prefix) ? f.slice(prefix.length) : f),
  }
}

// Keep native stories (including their decorators and relative imports) at
// their original paths. A temporary config must never become part of a patch.
async function buildKitStories(root: string, base: string, output: string, pkg: Package, ids: string[], runtime: BuildRuntime) {
  const wanted = new Set(ids.map(id => id.split('--')[0]))
  const found = new Set<string>()
  const files: string[] = []
  for (const file of pkg.stories) {
    if (!file.endsWith('.stories.tsx') && !file.endsWith('.stories.ts')) continue
    const text = await readFile(join(base, file), 'utf8')
    const match = /\btitle:\s*["']([^"']+)["']/.exec(text)
    const title = match?.[1].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    if (title && wanted.has(title)) {
      found.add(title)
      files.push('../' + file)
    }
  }
  const pkgChanges = scopeChanges(runtime.changes, pkg.path)
  // Generated or explicitly overridden IDs need the complete native index.
  if (found.size !== wanted.size) {
    return await buildStorybookFast(root, base, output, { state: runtime.state, changes: pkgChanges })
  }
  const config = await mkdtemp(join(base, '.design-stories-'))
  try {
    await writeFile(join(config, 'main.ts'), `
      import original from '../.storybook/main.ts'
      export default {
        ...original,
        stories: ${JSON.stringify(files)},
        core: { ...(original.core || {}), disableTelemetry: true, disableProjectJson: true },
        typescript: { ...(original.typescript || {}), reactDocgen: false },
        async viteFinal(cfg, opts) {
          const out = typeof original.viteFinal === 'function' ? await original.viteFinal(cfg, opts) : cfg
          out.logLevel = 'silent'
          out.build = { ...(out.build || {}), minify: false, cssMinify: false, sourcemap: false, reportCompressedSize: false }
          return out
        },
        async storyIndexGenerator(p) {
          const g = await p
          const c = globalThis.__designSbChanges
          if (g && c) g.invalidateAll?.()
          return g
        },
      }
    `)
    await writeFile(join(config, 'preview.ts'), "export { default } from '../.storybook/preview.ts'\n")
    const head = join(base, '.storybook/preview-head.html')
    if (existsSync(head)) await copyFile(head, join(config, 'preview-head.html'))
    await buildStorybookFast(root, base, output, { configDir: config, wrapperAlreadyFast: true, state: runtime.state, changes: pkgChanges })
  } finally { await rm(config, { recursive: true, force: true }) }
}

async function nativeHistoire(root: string, base: string, pkg: Package, output: string, options: Options, runtime: BuildRuntime) {
  await buildHistoireFast(root, base, pkg, output, options, runtime.state, scopeChanges(runtime.changes, pkg.path))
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
) {
  const prefix = nested ? '/__app/' : '/'
  const files = await readdir(base)
  if (files.includes('package.json') && [root, base].some(cwd => existsSync(join(cwd, 'node_modules/.bin/vite')))) {
    await buildViteAppFast(root, base, destination, prefix, { state: runtime.state, isolateThread })
  } else {
    // A plain HTML project needs no package manager. Exclude project metadata
    // and dependencies instead of recursively publishing the checkout.
    await mkdir(destination, { recursive: true })
    for (const file of files) {
      if (/^(?:assets|images|fonts|styles|scripts|public)$/.test(file) ||
        /\.(?:html|css|m?js|jpe?g|svg|webp|avif|png|gif|ico|woff2?)$/.test(file)) {
        await cp(join(base, file), join(destination, file), { recursive: true })
      }
    }
  }
  if (!existsSync(join(destination, 'index.html'))) throw new Error('Expected index.html for the application view')
  return prefix + 'index.html?view=screen' + (options.theme ? '&designTheme=' + encodeURIComponent(options.theme) : '')
}

// Only an explicit native route can claim that a component state has a
// corresponding app screen. Keep route resolution inside its built app.
async function appExamples(base: string, path: string): Promise<Example[]> {
  if (!existsSync(join(base, 'package.json'))) return []
  const manifest = JSON.parse(await readFile(join(base, 'package.json'), 'utf8'))
  const entries = Object.entries(manifest.agenticDesign?.screens ?? {})
  return entries.map(([id, route]) => {
    if (typeof route !== 'string' || !/^[?#]/.test(route)) throw new Error('Use app query or hash routes for named screens')
    const url = new URL(path, 'http://preview.localhost')
    if (route.startsWith('#')) url.hash = route
    else for (const [k, v] of new URLSearchParams(route)) url.searchParams.set(k, v)
    const screenPath = url.pathname + url.search + url.hash
    return { id, title: id.replaceAll('--', ' / '), path: screenPath, screenPath }
  })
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
  await mkdir(resolve(destination), { recursive: true })
  const output = await realpath(destination)
  if (!relative(root, output).startsWith('..' + sep) || (await readdir(output)).length) {
    throw new Error('Expected an empty preview directory outside the source copy')
  }
  const { packages } = await discover(root)
  const brainKit = packages.find(p => p.name === '@schlessera/brain-ui-kit' && p.path === 'packages/ui-kit')
  if (brainKit && (!options.package || options.package === brainKit.path) &&
    (!options.explorer || options.explorer === 'storybook') &&
    (story === 'auto' || story.startsWith('chrome-modelpicker--') || story.startsWith('agentic-composer--'))) {
    return await brainKitBuild(root, output, story, options, effectiveRuntime)
  }
  // An accepted installation can add Storybook to an initially temporary
  // task. Resolve the real settings in that revision, preserving the story ID.
  const automatic = options.explorer === 'temporary' && packages.some(p =>
    (!options.package || p.path === options.package) && p.explorers.includes('storybook') &&
    p.stories.includes('Design.stories.js'))
  const { pkg, explorer } = selectPackage(packages, options.package, automatic ? 'storybook' : options.explorer, options.component)
  const base = join(root, pkg.path)
  const installAt = existsSync(join(root, 'package.json')) ? root : base
  const kit = brainKit === pkg && explorer === 'storybook'
  if (kit) {
    prepareBrainKit(root, options.workspaceFilters, effectiveRuntime)
  } else if (!options.staticPackage && !effectiveRuntime.skipInstall) {
    install(installAt, options.workspaceFilters)
  }
  // A nested example with its own lockfile can coexist with a non-workspace
  // root package. Its unhoisted explorer must resolve from its own project.
  const independent = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb']
    .some(file => existsSync(join(base, file)))
  if (!effectiveRuntime.skipInstall && !options.workspaceFilters?.length && installAt !== base && !existsSync(join(base, 'node_modules')) &&
    (independent || !existsSync(join(root, 'node_modules'))) && existsSync(join(base, 'package.json'))) install(base)
  if (explorer === 'app') {
    const path = await application(root, base, output, false, options, effectiveRuntime, false)
    const catalog = [{ id: 'app', title: pkg.name, path, screenPath: path, source: join(pkg.path, 'index.html') }, ...await appExamples(base, path)]
    return { path: selectExample(catalog, story).path, explorer, framework: pkg.framework, catalog }
  }

  const needApp = Boolean(pkg.application && !options.screen && options.useApp !== false)
  let appTmp: string | undefined
  let appPathPromise: Promise<string> | undefined
  if (needApp) {
    appTmp = await mkdtemp(join(dirname(output), '.design-app-'))
    appPathPromise = application(root, base, appTmp, true, options, effectiveRuntime, true)
  }

  let catalog: Example[]
  let appPath: string | undefined
  try {
    const explorerPromise = (async () => {
      if (explorer === 'storybook') {
        if (kit) await buildKitStories(root, base, output, pkg, options.screen ? [story, options.screen] : [story], effectiveRuntime)
        else await buildStorybookFast(root, base, output, { state: effectiveRuntime.state, changes: scopeChanges(effectiveRuntime.changes, pkg.path) })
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
  }

  if (explorer !== 'temporary') {
    for (const entry of catalog) {
      if (entry.source) entry.source = join(pkg.path, entry.source)
      entry.title = entry.title.trim()
    }
  }
  const selected = selectExample(catalog, story, options.variant)
  // A real application must build successfully. Only a package without a
  // consumer can use the generated settings form as its Screen observation.
  const nativeScreen = (row: Example) => kit && row.id.startsWith('screens-') &&
    !!row.source?.startsWith('packages/ui-kit/stories/screens/') && /^screens\s*\//i.test(row.title)
  const simulated = !pkg.application && !options.screen && !nativeScreen(selected)
  let screenPath
  if (options.screen) {
    selected.screenPath = screenPath = selectExample(catalog, options.screen).path
  } else if (!pkg.application) {
    for (const row of catalog) row.screenPath = nativeScreen(row) ? row.path : row.path + '&designSimulation=settings'
    screenPath = selected.screenPath
  } else if (appPath) {
    const steps = await appExamples(base, appPath)
    for (const row of catalog) row.screenPath = steps.find(step => step.id === row.id)?.screenPath
    screenPath = selected.screenPath ?? appPath
  }
  // The kit's native 390×844 phone includes an exterior bezel and page padding.
  const viewport = kit && nativeScreen(selected) ? { width: 448, height: 912 } : undefined
  return { path: selected.path, screenPath, simulated, explorer, framework: pkg.framework, catalog, viewport }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [source, destination, story = picker, options = '{}'] = process.argv.slice(2)
  if (!source || !destination) throw new Error('Usage: build.ts SOURCE OUTPUT [STORY [JSON]]')
  await printBuild(() => build(source, destination, story, JSON.parse(options) ?? {}))
}
