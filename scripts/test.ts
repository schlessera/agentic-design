// Runs the tests with a disposable home folder. A test that forgets to set
// DESIGN_HOME then fails here instead of writing to the developer's own designs
// and diagnostics. Extra flags and file names go to the Node test runner.
import { spawnSync } from 'node:child_process'
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { releaseName } from './package-smoke.ts'

const args = process.argv.slice(2)
const files = args.filter(arg => !arg.startsWith('-'))
if (!files.length) files.push(...globSync(['tests/*.test.ts','web/*.test.ts','adapters/hosts/*.test.ts']).sort())
if (!args.some(arg => arg.startsWith('--test-concurrency'))) args.unshift('--test-concurrency=4')

function need(ready: boolean, what: string, command: string) {
  if (ready) return
  console.error(`Tests need ${what}. Run this first:\n  ${command}`)
  process.exit(1)
}
const binary = resolve('target/debug/design')
need(existsSync(binary),'the debug build','cargo build --locked')
need(existsSync('web/dist/index.html'),'the built Studio','npm run build')
if (process.env.DESIGN_CONTAINER_TESTS === '1') {
  const image = readFileSync('src/container.rs','utf8').match(/const IMAGE: &str = "(.+)"/)![1]
  const { status, stderr } = spawnSync('docker',['image','inspect',image],{encoding:'utf8'})
  need(status === 0 || !/no such image/i.test(stderr),'the preview image',
    `docker build -f packaging/container/Dockerfile -t ${image} .`)
  need(status === 0,'a running Docker service','docker info')
}
if (process.env.DESIGN_REACT_EMBED_TESTS === '1')
  need(existsSync(`target/package/${releaseName}.tar.gz`),'the packaged release','npm run package')

const home = realpathSync(mkdtempSync(join(tmpdir(),'design-tests-')))
const data = join(home,'.local/share/agentic-design')
// Diagnostics are recorded only when the data folder already exists.
mkdirSync(data,{recursive:true,mode:0o700})
// Preview builds receive HOME and few other variables. Point them at the real
// npm cache so installs stay fast and work offline.
writeFileSync(join(home,'.npmrc'),'cache=' + (process.env.npm_config_cache || join(homedir(),'.npm')) + '\n')
const caches = process.platform === 'darwin' ? join(homedir(),'Library/Caches') :
  process.env.XDG_CACHE_HOME || join(homedir(),'.cache')
const env: NodeJS.ProcessEnv = {
  PLAYWRIGHT_BROWSERS_PATH: join(caches,'ms-playwright'),
  DOCKER_CONFIG: join(homedir(),'.docker'),
  ...process.env,
  HOME: home, DESIGN_BIN: binary,
}
delete env.DESIGN_HOME

const { status } = spawnSync(process.execPath,
  ['--test',...args.filter(arg => arg.startsWith('-')),...files],{env,stdio:'inherit'})
const leaked = readdirSync(data,{recursive:true})
rmSync(home,{recursive:true,force:true})
if (leaked.length) {
  console.error('Tests wrote to the default data folder. Set DESIGN_HOME in the test that did:\n  ' + leaked.join('\n  '))
  process.exit(1)
}
process.exit(status ?? 1)
