import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

interface Crate {
  name: string
  version: string
  license: string
  source: string | null
  manifest_path: string
}

interface Dependency {
  version: string
  license: string
  optional?: boolean
  dev?: boolean
}

export function cargoMetadata() {
  const host = execFileSync('rustc', ['-vV'], {encoding:'utf8'}).match(/^host: (.+)$/m)![1]
  return JSON.parse(execFileSync('cargo', [
    'metadata','--locked','--format-version','1','--filter-platform',host,
  ], {encoding:'utf8', maxBuffer:16 * 1024 * 1024})) as {packages:Crate[], target_directory:string}
}

export function packageDependencies(dest: string, crates: Crate[]) {
  const notices = [
    'Agentic Design third-party notices',
    'Rust standard library notices are in rust-library.html.',
    'SQLite is in the public domain. See https://sqlite.org/copyright.html.',
    'Bundled Playwright code also has license files alongside its JavaScript bundles.',
  ]
  function collect(dir: string, name: string, dep: {version:string, license:string}) {
    const files = readdirSync(dir, {withFileTypes:true}).filter(file => file.isFile() &&
      /^(license|licence|notice|copyright|copying|thirdparty|ofl)/i.test(file.name))
    if (!files.length) throw new Error('Missing license files for ' + name)
    notices.push(name + ' ' + dep.version + ' · ' + dep.license)
    for (const file of files) notices.push(file.name + '\n' + readFileSync(join(dir,file.name), 'utf8'))
  }

  for (const crate of crates) if (crate.source) collect(dirname(crate.manifest_path), crate.name, crate)
  const sysroot = execFileSync('rustc', ['--print','sysroot'], {encoding:'utf8'}).trim()
  cpSync(join(sysroot,'share/doc/rust/COPYRIGHT-library.html'), join(dest,'rust-library.html'))

  // Include only locked production modules. Preserve nested versions at the
  // paths npm resolved. Never copy a checkout's .bin links or unrelated modules.
  const {packages} = JSON.parse(readFileSync('package-lock.json','utf8')) as {packages:Record<string,Dependency>}
  for (const [dir, dep] of Object.entries(packages)) {
    if (!dir || dep.dev || dep.optional && !existsSync(dir)) continue
    const pkg = JSON.parse(readFileSync(join(dir,'package.json'), 'utf8'))
    if (pkg.version !== dep.version) throw new Error('Run npm ci to install the locked version of ' + dir)
    collect(dir, pkg.name, dep)
    cpSync(dir, join(dest,'runtime',dir), {
      recursive:true, filter:path => basename(path) !== 'node_modules',
    })
  }
  writeFileSync(join(dest,'THIRD_PARTY_NOTICES.txt'), notices.join('\n\n'))
}
