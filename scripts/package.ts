import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { build } from 'vite'
import { cargoMetadata, packageDependencies } from './package-notices.ts'
import { checkNative, packNpm } from './package-npm.ts'
import { releaseName, smoke } from './package-smoke.ts'

const output = resolve(process.argv[2] ?? 'target/package')
process.chdir(fileURLToPath(new URL('../', import.meta.url)))
if (!['linux','darwin'].includes(process.platform)) throw new Error('Build on Linux, macOS or within WSL2')
const {version, license, engines} = JSON.parse(readFileSync('package.json','utf8'))
const cargo = resolve('.local-tools/cargo')
if (existsSync(join(cargo,'bin/cargo'))) {
  process.env.CARGO_HOME = cargo
  process.env.RUSTUP_HOME = resolve('.local-tools/rustup')
  process.env.PATH = join(cargo,'bin') + ':' + process.env.PATH
}
execFileSync('cargo', ['build','--locked','--release'], {stdio:'inherit'})
const metadata = cargoMetadata()
mkdirSync(output, {recursive:true})
const stage = mkdtempSync(join(output,'.build-'))
const dest = join(stage,releaseName)
const runtime = join(dest,'runtime')

function compileSDK() {
  const out = join(runtime,'sdk')
  const sources = readdirSync('sdk').filter(name => name.endsWith('.ts')).map(name => join('sdk',name))
  execFileSync(process.execPath, [
    'node_modules/typescript/bin/tsc','--target','ES2023','--module','ESNext',
    '--moduleResolution','Bundler','--strict','--skipLibCheck','--rewriteRelativeImportExtensions',
    '--declaration','--outDir',out,...sources,
  ], {stdio:'inherit'})
  // The optional in-app inspector imports the explorer bridge for its side
  // effects. Keep that dependency inside the standalone SDK directory.
  cpSync('adapters/explorers/bridge.js',join(out,'bridge.js'))
  for (const name of ['inspector.js','inspector.d.ts']) {
    const file = join(out,name)
    const source = readFileSync(file,'utf8').replace('../adapters/explorers/bridge.js','./bridge.js')
      .replace('./explorer.ts','./explorer.js')
    writeFileSync(file,source)
  }
  const esm = "export * from './client.js'\nexport * from './embed.js'\nexport {connectPreview} from './explorer.js'\n"
  for (const file of ['index.js','index.d.ts']) writeFileSync(join(out,file), esm)
  cpSync('LICENSE', join(out,'LICENSE'))
  writeFileSync(join(out,'package.json'), JSON.stringify({
    name:'@agentic-design/sdk',version,license,type:'module',main:'./index.js',types:'./index.d.ts',
  }, null, 2))
}

function compileWorkers(npm = false) {
  // Node refuses .ts entry points under node_modules even for compiled code.
  // The standalone archive retains the paths used by existing host commands.
  for (const dir of ['adapters','scripts','starters']) {
    for (const file of readdirSync(dir,{recursive:true,withFileTypes:true})) {
      if (!file.isFile()) continue
      const path = join(file.parentPath,file.name)
      if (dir === 'scripts' && !file.name.startsWith('network') && !['limits.json','browser.ts','portable.ts','reference.ts','render.ts','mcp.ts',
        'onboard.ts','onboard-files.ts','onboard-config.ts'].includes(file.name)) continue
      if (path.startsWith('adapters/hosts/fixtures/') || path.endsWith('.test.ts') ||
          path.split('/').includes('node_modules')) continue
      if (!/\.(?:ts|tsx|js|mjs|md|patch|jsx|vue|css|svg)$/.test(path) && path !== 'adapters/explorers/histoire-controls.html' &&
          !path.startsWith('adapters/projects/') && path !== 'scripts/limits.json') continue
      const target = join(runtime,path)
      mkdirSync(dirname(target), {recursive:true})
      if (!path.endsWith('.ts')) {
        if (!npm) cpSync(path,target)
        continue
      }
      const result = ts.transpileModule(readFileSync(path,'utf8'), {
        fileName:path, reportDiagnostics:true,
        compilerOptions:{target:ts.ScriptTarget.ES2023, module:ts.ModuleKind.ESNext,
          rewriteRelativeImportExtensions:npm},
      })
      if (result.diagnostics?.length) throw new Error(path + ' ' + result.diagnostics[0].messageText)
      let js = result.outputText.replaceAll('../sdk/explorer.ts','../sdk/explorer.js')
      if (npm) {
        rmSync(target)
        if (path === 'adapters/hosts/pi-rpc.ts') js = js.replace('"./pi.ts"', '"./pi.js"')
      }
      writeFileSync(npm ? target.replace(/\.ts$/,'.js') : target,js)
    }
  }
  if (npm) {
    for (const file of ['packaging/container/Dockerfile','packaging/container/Dockerfile.dockerignore','adapters/hosts/README.md']) {
      const path = join(runtime,file)
      writeFileSync(path,readFileSync(path,'utf8').replace(/(adapters\/\w+\/[\w-]+)\.ts\b/g,'$1.js'))
    }
  }
}

try {
  mkdirSync(runtime, {recursive:true})
  const binary = join(dest,'design')
  cpSync(join(metadata.target_directory,'release/design'),binary)
  chmodSync(binary,0o755)
  checkNative(binary)
  cpSync('LICENSE', join(dest,'LICENSE'))
  for (const file of ['README.md','install.mjs']) cpSync(join('packaging',file), join(dest,file))
  writeFileSync(join(runtime,'package.json'), JSON.stringify({
    name:'agentic-design', version, license, engines, private:true, type:'module',
    platform:process.platform, arch:process.arch,
  }, null, 2))
  await build({root:'web', build:{outDir:join(runtime,'web/dist'), emptyOutDir:true}})
  compileSDK()
  cpSync('skills',join(runtime,'skills'),{recursive:true})
  compileWorkers()
  cpSync('packaging/container',join(runtime,'packaging/container'),{recursive:true})
  packageDependencies(dest, metadata.packages)
  const archive = join(stage,releaseName + '.tar.gz')
  execFileSync('tar', ['-czf',archive,'-C',stage,releaseName], {stdio:'inherit'})
  await smoke(archive)
  compileWorkers(true)
  for (const file of [archive,...packNpm(dest)]) {
    const target = join(output,basename(file))
    renameSync(file,target)
    console.log(target)
  }
} finally {
  rmSync(stage, {recursive:true, force:true})
}
