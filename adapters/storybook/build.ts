import { printBuild, runBuildCommand } from '../explorers/commands.ts'
import { buildStorybookFast, cleanEnv, type FileChanges, type WarmState } from '../explorers/fast.ts'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { picker, selectExample, storybookCatalog, type Built, type Options } from '../explorers/catalog.ts'

export type BrainKitRuntime = {
  skipInstall?: boolean
  state?: WarmState
  changes?: FileChanges
}

// MS1 runs only in an authorized, disposable copy of the Brain Kit workspace.
// Route build logs to stderr. Only the result belongs on the worker's stdout.
function run(cwd: string, command: string, ...args: string[]) {
  runBuildCommand(command, args, {
    cwd,
    env: cleanEnv(),
    stdio: ['ignore', 2, 2],
  })
}

// Determine which Brain Kit workspace packages need rebuilding when running in
// an incremental warm workspace. Falls back to all three on cold or ambiguous edits.
function changedBrainKitTargets(root: string, changes?: FileChanges): string[] {
  const all = ['ui-kit', 'ui-sdk', 'ui-react']
  if (!changes || changes.all) return all
  if (!all.every(name => existsSync(join(root, 'packages', name, 'dist')))) return all
  const touched = [...changes.changed, ...changes.deleted]
  if (!touched.length) return []
  const targets = new Set<string>()
  for (const file of touched) {
    if (file.startsWith('packages/ui-kit/stories/')) continue // story edits do not affect compiled dist
    if (file.startsWith('packages/ui-kit/')) { targets.add('ui-kit'); targets.add('ui-react') }
    else if (file.startsWith('packages/ui-sdk/')) { targets.add('ui-sdk'); targets.add('ui-kit'); targets.add('ui-react') }
    else if (file.startsWith('packages/ui-react/')) { targets.add('ui-react') }
    else return all
  }
  return all.filter(name => targets.has(name))
}

// The whole UI workspace needs its generated CSS, even for an unrelated
// story. This preparation is independent of the picker-specific fixtures.
export function prepareBrainKit(root: string, filters: string[] = [], runtime: BrainKitRuntime = {}) {
  if (!runtime.skipInstall) {
    run(root, 'bun', 'install', '--frozen-lockfile', '--ignore-scripts', ...filters.flatMap(name => ['--filter', name]))
  }
  const targets = runtime.skipInstall ? changedBrainKitTargets(root, runtime.changes) : ['ui-kit', 'ui-sdk', 'ui-react']
  if (targets.length) {
    run(root, 'bun', 'scripts/build.ts', '--for', targets.join(','), '--jobs=2')
  }
}

export async function brainKitBuild(
  source: string,
  destination: string,
  storyId: string,
  options: Options = {},
  runtime: BrainKitRuntime = {},
): Promise<Built> {
  const root = await realpath(source)
  const kit = join(root, 'packages/ui-kit')
  if ((await readdir(root)).includes('.git')) {
    throw new Error('Use a disposable source copy without Git metadata')
  }
  const pkg = JSON.parse(await readFile(join(kit, 'package.json'), 'utf8'))
  if (pkg.name !== '@schlessera/brain-ui-kit') throw new Error('Expected the Brain Kit UI workspace')

  // Storybook clears its output directory. Never point it at existing files.
  await mkdir(resolve(destination), { recursive: true })
  const output = await realpath(destination)
  if (!relative(root, output).startsWith('..' + sep) || (await readdir(output)).length) {
    throw new Error('Expected an empty preview directory outside the source copy')
  }

  prepareBrainKit(root, options.workspaceFilters, runtime)
  if (process.env.DESIGN_STORYBOOK_TESTS === '1') {
    run(kit, join(root, 'node_modules/.bin/vitest'), 'run',
      '--project=storybook', '--project=storybook-light',
      'stories/chrome/ModelPicker.stories.tsx', 'stories/conversation/ComposerTheme.stories.tsx')
  }

  // Keep the native builder, decorators, theme and source imports. Scope the
  // catalog in a sibling of .storybook so the checkout's files stay intact.
  const warm = Boolean(runtime.state)
  const config = warm ? join(kit, '.agentic-preview-warm') : await mkdtemp(join(kit, '.agentic-preview-'))
  try {
    await mkdir(join(config, 'chrome'), { recursive: true })
    if (warm && runtime.state) runtime.state.sbWrapperDir = config
    if (!warm || !existsSync(join(config, 'main.ts'))) {
      await writeFile(join(config, 'main.ts'), `
        import base from '../.storybook/main.ts'
        export default {
          ...base,
          stories: ['./chrome/ModelPicker.stories.tsx', './Composer.stories.tsx'],
          core: { ...(base.core || {}), disableTelemetry: true, disableProjectJson: true },
          typescript: { ...(base.typescript || {}), reactDocgen: false },
          async viteFinal(cfg, opts) {
            const out = typeof base.viteFinal === 'function' ? await base.viteFinal(cfg, opts) : cfg
            out.logLevel = 'silent'
            out.build = { ...(out.build || {}), minify: false, cssMinify: false, sourcemap: false, reportCompressedSize: false }
            return out
          },
          async storyIndexGenerator(p) {
            const g = await p
            if (g) g.invalidateAll?.()
            return g
          },
        }
      `)
      await writeFile(join(config, 'preview.ts'), 'export { default } from "../.storybook/preview.ts"\n')
      await copyFile(join(kit, '.storybook/preview-head.html'), join(config, 'preview-head.html'))
      await writeFile(join(config, '_stage.tsx'), 'export { stage } from "../stories/_stage.js"\n')
      for (const file of ['Composer.stories.tsx', 'handoff.ts']) {
        await copyFile(new URL('./fixtures/' + file, import.meta.url), join(config, file))
      }
    }
    const stories = await readFile(join(kit, 'stories/chrome/ModelPicker.stories.tsx'), 'utf8')
    // The pinned handoff story alone has no focusable effort rows. Add a
    // separate scenario for observations without rewriting the native cases.
    await writeFile(join(config, 'chrome/ModelPicker.stories.tsx'), stories + `
      import { handoff as previewHandoff } from '../handoff'
      export const TemporaryHandoffWithEffort = PinnedHandoffUnavailable.extend({
        args: { effortLevels: ["medium", "high"], defaultEffort: "medium", lockedAction: previewHandoff },
        play: async ({ canvas }) => {
          await expect(canvas.getByRole("button", { name: /Continue on another backend/ }))
            .toHaveAttribute("aria-disabled", "true");
        }
      });
    `)
    await buildStorybookFast(root, kit, output, {
      configDir: config,
      wrapperAlreadyFast: true,
      state: runtime.state,
      changes: { all: true, changed: [], deleted: [] },
    })
    const catalog = await storybookCatalog(output, { theme: 'dark', ...options })
    for (const entry of catalog) {
      if (entry.id.startsWith('chrome-modelpicker--')) entry.source = 'packages/ui-kit/stories/chrome/ModelPicker.stories.tsx'
      else if (entry.id === 'agentic-composer--handoff') entry.source = 'packages/ui-react/src/components/chat/composer-view.tsx'
    }
    const chosen = selectExample(catalog, storyId === 'auto' ? picker : storyId)
    const screen = selectExample(catalog, options.screen ?? 'agentic-composer--handoff')
    // The pinned fixture only supplies the exact locked and unavailable
    // handoff with effort. Other states still need their own caller fixture.
    const handoff = selectExample(catalog, picker)
    handoff.screenPath = screen.path + '&designOpen=picker'
    screen.screenPath = screen.path
    return { path: chosen.path, screenPath: screen.path + '&designOpen=picker', catalog, framework: 'react', explorer: 'storybook' }
  } finally {
    if (!warm) await rm(config, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [source, destination, id, options] = process.argv.slice(2)
  if (!source || !destination || !id) throw new Error('Usage: build.ts <source-copy> <output-directory> <story-id>')
  await printBuild(() => brainKitBuild(source, destination, id, options && JSON.parse(options)))
}
