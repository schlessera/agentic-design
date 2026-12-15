import {execFileSync} from 'node:child_process'
import {chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {dirname, join} from 'node:path'

const {version, license, engines, dependencies} = JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'))
export const name = '@schlessera/agentic-design'
export const platforms = ['linux-x64','linux-arm64','darwin-x64','darwin-arm64']
const common = {
  version, license,
  repository:{type:'git',url:'git+https://github.com/schlessera/agentic-design.git'},
  publishConfig:{access:'public'},
}

export function checkNative(binary:string) {
  const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
  const host = arch + (process.platform === 'darwin' ? '-apple-darwin' : '-unknown-linux-gnu')
  if (!platforms.includes(process.platform + '-' + process.arch) ||
      !execFileSync('rustc',['-vV'],{encoding:'utf8'}).split('\n').includes('host: ' + host))
    throw new Error('Use matching native Node.js and Rust toolchains on macOS or glibc Linux (arm64 or x64)')
  if (execFileSync(binary,['--version'],{encoding:'utf8'}).trim() !== 'design ' + version)
    throw new Error('The npm package and Rust binary must have the same version')
}

// Reuse the standalone installation after the archive has been tested. Nothing
// from the repository root or the caller's node_modules is packed directly.
export function packNpm(dest:string) {
  const stage = dirname(dest)
  const runtime = join(dest,'runtime')
  const native = join(stage,'native')
  mkdirSync(native)
  function pack(cwd:string, manifest:object) {
    for (const file of ['LICENSE','THIRD_PARTY_NOTICES.txt','rust-library.html'])
      cpSync(join(dest,file),join(cwd,file))
    writeFileSync(join(cwd,'package.json'),JSON.stringify({...common,...manifest},null,2) + '\n')
    const file = execFileSync('npm',['pack','--ignore-scripts','--offline','--silent','--pack-destination',stage],
      {cwd,encoding:'utf8'}).trim()
    return join(stage,file)
  }

  cpSync(join(dest,'design'),join(native,'design'))
  const binary = pack(native,{
    name:name + '-' + process.platform + '-' + process.arch,
    description:'Native Agentic Design executable for ' + process.platform + ' ' + process.arch,
    os:[process.platform], cpu:[process.arch],
    ...(process.platform === 'linux' ? {libc:['glibc']} : {}),
  })
  cpSync('packaging/design.mjs',join(runtime,'design.mjs'))
  chmodSync(join(runtime,'design.mjs'),0o755)
  cpSync('packaging/npm.md',join(runtime,'README.md'))
  const cli = pack(runtime,{
    name, description:'Compare live UI alternatives with your coding agent and turn a chosen design into a reviewable patch.',
    type:'module', engines, bin:{design:'design.mjs'},
    dependencies, bundleDependencies:Object.keys(dependencies),
    optionalDependencies:Object.fromEntries(platforms.map(platform => [name + '-' + platform,version])),
  })
  return [binary,cli]
}
