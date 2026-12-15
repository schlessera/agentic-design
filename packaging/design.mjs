#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const manifest = path => JSON.parse(readFileSync(path, 'utf8'))
const {name, version, optionalDependencies} = manifest(join(root, 'package.json'))
const platform = process.platform + '-' + process.arch
const native = name + '-' + platform

function fail(message) {
  console.error('Agentic Design ' + version + ' · ' + message)
  process.exit(1)
}

const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || major === 22 && minor < 18 || !process.execve)
  fail('Use Node.js 22.18+ or a current LTS release with process.execve.')
if (!optionalDependencies[native])
  fail('Unsupported platform ' + platform + '. Use Linux (including WSL2) or macOS on x64 or arm64.')
if (process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime)
  fail('The Linux binary requires glibc. Use a glibc distribution such as Ubuntu.')

let metadata
try {
  metadata = createRequire(import.meta.url).resolve(native + '/package.json')
} catch {
  fail('Missing ' + native + '@' + version + '. Enable optional dependencies and reinstall with --include=optional.')
}
const installed = manifest(metadata)
if (installed.name !== native || installed.version !== version)
  fail('Expected ' + native + '@' + version + '. Reinstall ' + name + ' with --include=optional.')

// Replace this process so MCP stdio, signals and exit status go directly to Rust.
const binary = join(dirname(metadata), 'design')
const args = process.argv.slice(2)
process.execve(binary, [binary, ...(args.length ? args : ['studio'])], {...process.env, DESIGN_ROOT:root})
