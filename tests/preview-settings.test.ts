// A project can describe its previews in .agentic-design/project.json.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { previewSettings } from '../adapters/explorers/settings.ts'
import { pilot } from './fixture.ts'

const write = (root: string, files: Record<string, string | object>) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), typeof content === 'string' ? content : JSON.stringify(content))
  }
}

test('Mistakes in the preview settings are named', () => {
  assert.equal(previewSettings(undefined), undefined)
  assert.deepEqual(previewSettings({ package: '.' }), { package: '.' })
  for (const [preview, message] of [
    [[], /Expected preview to be an object/],
    [{ story: 'button--primary' }, /Missing preview\.package/],
    [{ package: '../other' }, /Expected preview\.package to be a path inside the project/],
    [{ package: '/etc' }, /Expected preview\.package to be a path inside the project/],
    [{ package: '.', storys: 'all' }, /Unknown setting preview\.storys/],
    [{ package: '.', stories: 'some' }, /Expected preview\.stories to be "all" or "requested"/],
    [{ package: '.', prepare: { command: 'make' } }, /Expected prepare\.command to be a command and its arguments/],
    [{ package: '.', prepare: { ignore: [] } }, /Missing prepare\.command/],
    [{ package: '.', screens: { title: 'Screens', width: 10 } }, /Expected screens\.width to be a number from 200 to 4000/],
  ] as const) assert.throws(() => previewSettings(preview), message)
})

test('The settings that ship for a project apply until it has its own', async t => {
  for (const file of readdirSync('adapters/projects')) {
    const shipped = previewSettings(JSON.parse(readFileSync(join('adapters/projects', file), 'utf8')).preview)!
    const p = pilot()
    t.after(() => p.cleanup())
    p.env.DESIGN_STORYBOOK_ADAPTER = 'adapters/explorers/build.ts'
    write(p.checkout, {
      'package.json': { name: file.replace('.json', ''), private: true, workspaces: ['packages/*'] },
      [shipped.package + '/package.json']: { name: 'kit' },
      [shipped.package + '/index.html']: '<button>Buy</button>',
      'packages/site/package.json': { name: 'site' },
      'packages/site/index.html': '<h1>Shop</h1>',
      ...Object.fromEntries((shipped.include ?? []).map(path =>
        path.includes('.') ? [path, '{}'] : [path + '/package.json', { name: path.replace('packages/', '') }])),
    })
    const bound = async (brief: string) => (await p.call('task.bind', {
      checkout: p.checkout, trusted: true, delegate: true, story: 'auto', brief, baseline: false,
    })).options.package
    assert.equal(await bound('Use the shipped settings'), shipped.package)
    write(p.checkout, { '.agentic-design/project.json': { preview: { package: 'packages/site', include: [] } } })
    assert.equal(await bound('Use the settings of the project'), 'packages/site')
  }
})

test('A build gets the listed files, and generated files stay until their sources change', async t => {
  const p = pilot()
  t.after(() => p.cleanup())
  p.env.DESIGN_STORYBOOK_ADAPTER = 'adapters/explorers/build.ts'
  write(p.checkout, {
    'package.json': { name: 'shop', private: true, workspaces: ['packages/*'] },
    // Shared configuration alone would require the complete project.
    'tsconfig.json': {},
    '.agentic-design/project.json': { preview: {
      package: 'packages/site',
      include: ['tools', 'packages/theme'],
      exclude: ['packages/site/shots'],
      prepare: { command: ['node', 'tools/generate.mjs'], ignore: ['packages/site/index.html'] },
    } },
    'tools/generate.mjs': `
      import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
      const out = 'packages/site/assets/theme.css'
      const runs = existsSync(out) ? Number(readFileSync(out, 'utf8').match(/run (\\d+)/)[1]) : 0
      mkdirSync('packages/site/assets', { recursive: true })
      writeFileSync(out, '/* run ' + (runs + 1) + ' */ button { color: ' + readFileSync('packages/theme/color.txt', 'utf8') + ' }')`,
    'packages/site/package.json': { name: 'site' },
    'packages/site/index.html': '<link rel="stylesheet" href="assets/theme.css"><button>Buy</button>',
    'packages/site/shots/before.txt': 'large',
    'packages/theme/package.json': { name: 'theme' },
    'packages/theme/color.txt': 'teal',
    // A second application makes the choice ambiguous without the settings.
    'packages/admin/package.json': { name: 'admin' },
    'packages/admin/index.html': '<h1>Admin</h1>',
  })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: p.checkout })
  git('add', '.')
  git('-c', 'user.name=pilot', '-c', 'user.email=pilot@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'Shop')

  const task = await p.call('task.bind', { checkout: p.checkout, trusted: true, delegate: true, story: 'auto', brief: 'Improve the button', baseline: false })
  assert.equal(task.options.package, 'packages/site')
  assert.deepEqual(task.inputScope, {
    kind: 'workspace', filters: ['site', 'theme'], omitted: ['packages/site/shots'],
    roots: ['.agentic-design/project.json', 'package.json', 'packages/admin/package.json', 'packages/site', 'packages/theme', 'tools'],
  })
  const { slots } = await p.call('round.reserve', { taskId: task.id, eventId: task.events[0].id, count: 3 })
  assert.ok(existsSync(join(slots[0].dir, 'packages/theme/color.txt')))
  for (const path of ['packages/admin/index.html', 'packages/site/shots', 'tsconfig.json'])
    assert.ok(!existsSync(join(slots[0].dir, path)), path)

  const styles = async (revisionId: string, edits: Record<string, string> = {}, dir = '') => {
    write(dir, edits)
    const { attempt } = await p.call('preview.build', { taskId: task.id, revisionId })
    const site = join(p.env.DESIGN_HOME, 'jobs', attempt, 'site')
    return readFileSync(join(site, 'assets/theme.css'), 'utf8')
  }
  assert.equal(await styles(task.revisions[0].id), '/* run 1 */ button { color: teal }')
  const markup = { 'packages/site/index.html': '<link rel="stylesheet" href="assets/theme.css"><button>Order</button>' }
  assert.equal(await styles(slots[0].id, markup, slots[0].dir), '/* run 1 */ button { color: teal }')
  assert.equal(await styles(slots[1].id, { 'packages/theme/color.txt': 'red' }, slots[1].dir), '/* run 2 */ button { color: red }')
  // The third draft never had the red theme.
  assert.equal(await styles(slots[2].id, markup, slots[2].dir), '/* run 3 */ button { color: teal }')
})
