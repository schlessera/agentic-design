// Reused build processes must give the same result as a first build. Each test
// drives the real worker the way the service does and edits files between builds.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test, type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { chromium } from 'playwright'
import type { Built, Options } from '../adapters/explorers/catalog.ts'

const run = promisify(execFile)
type Files = Record<string, string | object>

async function project(t: TestContext, files: Files, modules?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'design-warm-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const source = join(dir, 'src')
  const write = async (edits: Files) => {
    for (const [path, content] of Object.entries(edits)) {
      await mkdir(dirname(join(source, path)), { recursive: true })
      await writeFile(join(source, path), typeof content === 'string' ? content : JSON.stringify(content))
    }
  }
  await write(files)
  if (modules) await symlink(modules, join(source, 'node_modules'))
  else await run('npm', ['install', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund'], { cwd: source })

  const worker = spawn(process.execPath, [resolve('adapters/explorers/worker.ts')], {
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, STORYBOOK_PROJECT_ROOT: source },
  })
  t.after(() => { worker.kill('SIGKILL') })
  let log = ''
  worker.stderr.on('data', data => { log += data })
  const replies: AsyncIterator<string> = createInterface({ input: worker.stdout })[Symbol.asyncIterator]()
  let count = 0
  // Edits are written first, then named in the request, as the service does.
  async function build(options: Options, edits?: Files, deleted: string[] = []) {
    if (edits) await write(edits)
    for (const path of deleted) await rm(join(source, path))
    const site = join(dir, 'site-' + ++count)
    worker.stdin.write(JSON.stringify({
      id: String(count), source, destination: site, story: 'auto', options, skipInstall: true,
      changes: { all: count === 1, changed: Object.keys(edits ?? {}), deleted },
    }) + '\n')
    const reply = JSON.parse((await replies.next()).value)
    if (!reply.ok) throw new Error(reply.error + '\n' + log.slice(-2000))
    const code = async () => {
      const names = await readdir(site, { recursive: true })
      const scripts = names.filter(name => /assets\/.*\.js$/.test(name))
      return (await Promise.all(scripts.map(name => readFile(join(site, name), 'utf8')))).join('\n')
    }
    const built: Built = reply.result
    return { site, built, code: await code(), titles: built.catalog.map(row => row.title).sort() }
  }
  return { source, build }
}

const vueApp = {
  'package.json': { name: 'warm-vue', private: true, type: 'module', scripts: { build: 'vite build', dev: 'vite' },
    dependencies: { vue: '3.5.47' }, devDependencies: { vite: '8.4.3', '@vitejs/plugin-vue': '6.1.1', typescript: '5.9.3' } },
  'vite.config.js': "import vue from '@vitejs/plugin-vue'\nexport default { plugins: [vue()] }\n",
  'index.html': '<!doctype html><div id="app"></div><script type="module" src="/src/main.ts"></script>',
  'src/main.ts': "import { createApp } from 'vue'\nimport App from './App.vue'\ncreateApp(App).mount('#app')\n",
  'src/App.vue': '<script setup lang="ts">import Card from \'./Card.vue\'</script><template><Card first-prop="A" /></template>',
  'src/types.ts': 'export interface CardProps { firstProp?: string }\n',
  'src/Card.vue': '<script setup lang="ts">\nimport type { CardProps } from \'./types\'\ndefineProps<CardProps>()\n</script><template><h1>{{ $props }}</h1></template>',
}
const secondProp = { 'src/types.ts': 'export interface CardProps { firstProp?: string; secondProp?: number }\n' }

test('A warm Vue app uses an imported props type that changed on its own', async t => {
  const { build } = await project(t, vueApp, resolve('node_modules'))
  const first = await build({ explorer: 'app' })
  assert.match(first.code, /firstProp/)
  assert.doesNotMatch(first.code, /secondProp/)
  const second = await build({ explorer: 'app' }, secondProp)
  assert.match(second.code, /secondProp/)
})

if (process.env.DESIGN_EXPLORER_TESTS === '1') {
  test('Storybook keeps its real configuration paths and matches the native catalog', { timeout: 300000 }, async t => {
    const button = (name: string) =>
      `import { Button } from '../src/Button.jsx'\nexport default { title: '${name}', component: Button }\nexport const Primary = {}\n`
    const { source, build } = await project(t, {
      'package.json': { name: 'warm-storybook', private: true, type: 'module',
        dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
        devDependencies: { storybook: '11.0.5', '@storybook/react-vite': '11.0.5', vite: '8.4.3', typescript: '5.9.3' } },
      // Every path here starts from .storybook itself.
      '.storybook/main.js': `export default {
        stories: ['./*.stories.jsx', { directory: './nested', titlePrefix: 'Nested' }, '../src/**/*.stories.jsx'],
        addons: ['./local-preset.js'], staticDirs: ['./public'], framework: '@storybook/react-vite' }`,
      '.storybook/local-preset.js': "export const viteFinal = config => ({ ...config, define: { ...config.define, __MARKER__: '\"local-preset\"' } })\n",
      '.storybook/public/static.txt': 'static file',
      // Only named exports. A default export is optional.
      '.storybook/preview.js': "export const parameters = { marker: 'named-parameters' }\nexport const decorators = [Story => { globalThis.decorated = 'named-decorator'; return Story() }]\n",
      '.storybook/Intro.stories.jsx': button('Intro'),
      '.storybook/nested/Deep.stories.jsx': button('Deep').replace('../src', '../../src'),
      'src/Button.jsx': 'export const Button = () => <button>{__MARKER__}</button>\n',
      'src/Button.stories.jsx': button('Button'),
    })
    const first = await build({ explorer: 'storybook' })
    assert.deepEqual(first.titles, ['Button / Primary', 'Intro / Primary', 'Nested/Deep / Primary'])
    assert.equal(await readFile(join(first.site, 'static.txt'), 'utf8'), 'static file')
    for (const marker of ['local-preset', 'named-parameters', 'named-decorator']) assert.ok(first.code.includes(marker), marker)

    const native = join(source, '../native')
    await run(join(source, 'node_modules/.bin/storybook'), ['build', '--preview-only', '--quiet', '--output-dir', native],
      { cwd: source, env: { ...process.env, CI: '1', STORYBOOK_DISABLE_TELEMETRY: '1' }, maxBuffer: 16 * 1024 * 1024 })
    const ids = async (site: string) => Object.keys(JSON.parse(await readFile(join(site, 'index.json'), 'utf8')).entries).sort()
    assert.deepEqual(await ids(first.site), await ids(native))

    const second = await build({ explorer: 'storybook' }, { '.storybook/Second.stories.jsx': button('Second') }, ['src/Button.stories.jsx'])
    assert.deepEqual(second.titles, ['Intro / Primary', 'Nested/Deep / Primary', 'Second / Primary'])
    assert.deepEqual((await readdir(source)).filter(name => name.startsWith('.design')), [])
  })

  test('Preview settings choose the first story, the stories to build and the screens', { timeout: 300000 }, async t => {
    const { build } = await project(t, {
      'package.json': { name: 'settings-storybook', private: true, type: 'module',
        dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
        devDependencies: { storybook: '11.0.5', '@storybook/react-vite': '11.0.5', vite: '8.4.3', typescript: '5.9.3' } },
      '.storybook/main.js': "export default { stories: ['../src/*.stories.jsx'], framework: '@storybook/react-vite' }\n",
      'src/Button.stories.jsx': "export default { title: 'Button' }\nexport const Primary = { render: () => <button>Buy</button> }\n",
      'src/Checkout.stories.jsx': "export default { title: 'Screens/Checkout' }\nexport const Desk = { render: () => <main>Desk</main> }\nexport const Phone = { render: () => <main>Phone</main> }\n",
    })
    const { built, titles } = await build({ previewSettings: { package: '.', story: 'screens-checkout--phone', stories: 'requested',
      screens: { title: 'Screens', width: 448, height: 912 } } })
    assert.deepEqual(titles, ['Screens/Checkout / Desk', 'Screens/Checkout / Phone'])
    assert.match(built.path, /id=screens-checkout--phone/)
    assert.equal(built.screenPath, built.path)
    assert.equal(built.simulated, false)
    assert.deepEqual(built.viewport, { width: 448, height: 912 })
  })

  // Storybook accepts an argument from the URL only when it knows the type.
  test('A Storybook preview applies arguments that the story does not set', { timeout: 300000 }, async t => {
    const browser = await chromium.launch()
    t.after(() => browser.close())
    const page = await browser.newPage()
    page.setDefaultTimeout(10000)
    const shown = async ({ site, built }: { site: string; built: Built }) => {
      await page.unrouteAll()
      await page.route('**/*', route => route.fulfill({ path: join(site, new URL(route.request().url()).pathname) }).catch(() => route.abort()))
      await page.goto('http://preview.localhost' + built.path)
      return page.locator('#storybook-root > *').innerText()
    }
    const react = await project(t, {
      'package.json': { name: 'arguments', private: true, type: 'module',
        dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
        devDependencies: { storybook: '11.0.5', '@storybook/react-vite': '11.0.5', vite: '8.4.3', typescript: '5.9.3' } },
      '.storybook/main.js': "export default { stories: ['../src/*.stories.jsx'], framework: '@storybook/react-vite' }\n",
      'src/Badge.jsx': 'export const Badge = ({ label, active, size }) => <b>{JSON.stringify([label, active, size])}</b>\n',
      'src/Badge.stories.jsx': "import { Badge } from './Badge.jsx'\nexport default { title: 'Badge', component: Badge }\nexport const Plain = {}\n",
    })
    assert.equal(await shown(await react.build({ args: { label: 'Hello', active: true, size: 3 } })), '["Hello",true,3]')
    // The same process must not remember them.
    const plain = await react.build({})
    assert.equal(await shown(plain), '[null,null,null]')
    assert.ok(!(await readdir(dirname(plain.site))).some(name => name.startsWith('.design-args')))

    const vue = await project(t, vueApp)
    const temporary = await vue.build({ explorer: 'temporary', component: 'src/Card.vue', useApp: false, args: { firstProp: 'Hello' } })
    assert.match(await shown(temporary), /"firstProp": "Hello"/)
  })

  test('A warm Vue Storybook uses an imported props type that changed on its own', { timeout: 300000 }, async t => {
    const { build } = await project(t, {
      ...vueApp,
      'package.json': { name: 'warm-vue-storybook', private: true, type: 'module', dependencies: { vue: '3.5.47' },
        devDependencies: { storybook: '11.0.5', '@storybook/vue3-vite': '11.0.5', vite: '8.4.3', '@vitejs/plugin-vue': '6.1.1', typescript: '5.9.3' } },
      '.storybook/main.js': "export default { stories: ['../src/*.stories.js'], framework: '@storybook/vue3-vite' }\n",
      'src/Card.stories.js': "import Card from './Card.vue'\nexport default { title: 'Card', component: Card }\nexport const Default = {}\n",
    })
    assert.doesNotMatch((await build({ explorer: 'storybook' })).code, /secondProp/)
    assert.match((await build({ explorer: 'storybook' }, secondProp)).code, /secondProp/)
  })

  test('A warm Histoire catalog follows edits to types and sibling packages, and recovers from a failed build', { timeout: 300000 }, async t => {
    const ui = (files: Files) => Object.fromEntries(Object.entries(files).map(([path, content]) => ['packages/ui/' + path, content]))
    const { source, build } = await project(t, {
      'package.json': { name: 'warm-histoire', private: true, type: 'module', workspaces: ['packages/*'] },
      'packages/shared/package.json': { name: '@demo/shared', version: '0.0.1', type: 'module', exports: './index.js' },
      'packages/shared/index.js': "export const tones = ['calm']\n",
      ...ui({
        'package.json': { name: '@demo/ui', version: '0.0.1', type: 'module', dependencies: { '@demo/shared': '*', vue: '3.5.47' },
          devDependencies: { histoire: '1.0.0-beta.6', '@histoire/plugin-vue': '1.0.0-beta.6', vite: '8.4.3', '@vitejs/plugin-vue': '6.1.1', typescript: '5.9.3' } },
        'vite.config.js': vueApp['vite.config.js'],
        'histoire.config.js': "import { HstVue } from '@histoire/plugin-vue'\nexport default { plugins: [HstVue()] }\n",
        'src/types.ts': vueApp['src/types.ts'],
        'src/Card.vue': vueApp['src/Card.vue'],
        // The variant names come from the sibling package and from the compiled props.
        'src/Card.story.vue': `<script setup>
import { tones } from '@demo/shared'
import Card from './Card.vue'
const names = [...tones, ...Object.keys(Card.props)]
</script>
<template><Story title="Card"><Variant v-for="name in names" :key="name" :title="name"><Card /></Variant></Story></template>`,
      }),
    })
    const options: Options = { explorer: 'histoire', package: 'packages/ui' }
    const broken = { 'packages/ui/src/Card.vue': '<script setup>import "./missing.js"</script><template><b /></template>' }
    const fixed = { 'packages/ui/src/Card.vue': vueApp['src/Card.vue'] }
    await assert.rejects(build(options, broken), /missing/)
    assert.deepEqual((await build(options, fixed)).titles, ['Card / calm', 'Card / firstProp'])
    assert.deepEqual((await build(options, { 'packages/shared/index.js': "export const tones = ['calm', 'loud']\n" })).titles,
      ['Card / calm', 'Card / firstProp', 'Card / loud'])
    const typed = await build(options, { 'packages/ui/src/types.ts': secondProp['src/types.ts'] })
    assert.deepEqual(typed.titles, ['Card / calm', 'Card / firstProp', 'Card / loud', 'Card / secondProp'])
    assert.match(typed.code, /secondProp/)
    assert.deepEqual((await readdir(join(source, 'packages/ui'))).filter(name => name.startsWith('.design')), [])
  })
}
