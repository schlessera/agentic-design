// The preview adapter for the pilot. It adds a story and a composer fixture to
// the pinned Brain Kit checkout. Select it with DESIGN_STORYBOOK_ADAPTER.
// It runs only in an authorized, disposable copy of the workspace.
import { install, prepare } from '../../adapters/explorers/build.ts'
import { selectExample, storybookCatalog, type Built, type Options } from '../../adapters/explorers/catalog.ts'
import { printBuild, runBuildCommand } from '../../adapters/explorers/commands.ts'
import { buildStorybookFast, cleanEnv } from '../../adapters/explorers/fast.ts'
import { previewSettings } from '../../adapters/explorers/settings.ts'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const picker = 'chrome-modelpicker--temporary-handoff-with-effort'

export async function brainKitBuild(
  source: string,
  destination: string,
  storyId: string,
  options: Options = {},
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

  install(root, options.workspaceFilters)
  prepare(root, previewSettings(options.previewSettings)?.prepare)
  if (process.env.DESIGN_STORYBOOK_TESTS === '1') {
    // Route logs to stderr. Only the result belongs on the worker's stdout.
    runBuildCommand(join(root, 'node_modules/.bin/vitest'), ['run',
      '--project=storybook', '--project=storybook-light',
      'stories/chrome/ModelPicker.stories.tsx', 'stories/conversation/ComposerTheme.stories.tsx'],
    { cwd: kit, env: cleanEnv(), stdio: ['ignore', 2, 2] })
  }

  // Keep the native builder, decorators, theme and source imports. Scope the
  // catalog in a sibling of .storybook so the checkout's files stay intact.
  const config = await mkdtemp(join(kit, '.agentic-preview-'))
  try {
    await mkdir(join(config, 'chrome'), { recursive: true })
    await writeFile(join(config, 'main.ts'), `
      import base from '../.storybook/main.ts'
      export default {
        ...base,
        stories: ['./chrome/ModelPicker.stories.tsx', './Composer.stories.tsx'],
      }
    `)
    await writeFile(join(config, 'preview.ts'), 'export { default } from "../.storybook/preview.ts"\n')
    await copyFile(join(kit, '.storybook/preview-head.html'), join(config, 'preview-head.html'))
    await writeFile(join(config, '_stage.tsx'), 'export { stage } from "../stories/_stage.js"\n')
    for (const file of ['Composer.stories.tsx', 'handoff.ts']) {
      await copyFile(new URL('./fixtures/' + file, import.meta.url), join(config, file))
    }
    const stories = await readFile(join(kit, 'stories/chrome/ModelPicker.stories.tsx'), 'utf8')
    // The pinned handoff story alone has no focusable effort rows. Add a
    // separate scenario for observations without rewriting the native cases.
    await writeFile(join(config, 'chrome/ModelPicker.stories.tsx'), stories + `
      import { handoff as previewHandoff } from '../handoff'
      export const TemporaryHandoffWithEffort = PinnedHandoffUnavailable.extend({
        // Storybook accepts phone from the URL only if the story declares it.
        args: { effortLevels: ["medium", "high"], defaultEffort: "medium", lockedAction: previewHandoff, phone: false },
        play: async ({ canvas }) => {
          await expect(canvas.getByRole("button", { name: /Continue on another backend/ }))
            .toHaveAttribute("aria-disabled", "true");
        }
      });
    `)
    await buildStorybookFast(root, kit, output, { configDir: config })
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
    await rm(config, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [source, destination, id, options] = process.argv.slice(2)
  if (!source || !destination || !id) throw new Error('Usage: build.ts <source-copy> <output-directory> <story-id>')
  await printBuild(() => brainKitBuild(source, destination, id, options && JSON.parse(options)))
}
