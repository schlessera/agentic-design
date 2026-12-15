import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {name,platforms} from './package-npm.ts'

const registry = 'https://registry.npmjs.org/'
const {version} = JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'))

// npm versions are immutable. Resolve every collision before the first write,
// including when a previous run published only some of the native packages.
async function lookup(id:string) {
  const response = await fetch(registry + id.replace('/','%2f'), {signal:AbortSignal.timeout(30000)})
  if (response.status === 404) return null
  if (!response.ok) throw new Error('npm registry check failed for ' + id + ' (' + response.status + ')')
  const metadata = await response.json() as {versions:Record<string,{dist:{integrity?:string}}>}
  const published = metadata.versions[version]
  if (!published) return null
  if (!published.dist.integrity) throw new Error('Missing integrity for ' + id)
  return published.dist.integrity
}

export async function publishPlan(dir:string, find:typeof lookup = lookup) {
  const ids = [...platforms.map(platform => name + '-' + platform),name]
  const files:string[] = []
  for (const id of ids) {
    const file = join(dir,id.slice(1).replace('/','-') + '-' + version + '.tgz')
    const manifest = JSON.parse(execFileSync('tar',['-xOzf',file,'package/package.json'],{encoding:'utf8'}))
    if (manifest.name !== id || manifest.version !== version || manifest.private)
      throw new Error('Unexpected package in ' + file)
    const existing = await find(id)
    if (!existing) files.push(file)
    else if (existing !== 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64'))
      throw new Error(id + '@' + version + ' already exists with different contents')
  }
  return files
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_REPOSITORY !== 'schlessera/agentic-design'
      || process.env.GITHUB_REF !== 'refs/heads/main' || process.env.PUBLISH_VERSION !== version)
    throw new Error('Use the manual release workflow on main with the exact package version')
  const tag = version.includes('-') ? 'next' : 'latest'
  for (const file of await publishPlan(resolve('dist'))) {
    execFileSync('npm',['publish',file,'--registry',registry,'--access','public','--tag',tag,
      '--provenance','--ignore-scripts'],{stdio:'inherit'})
  }
}
