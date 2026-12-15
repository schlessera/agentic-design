#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const source = dirname(fileURLToPath(import.meta.url))
const {platform, arch} = JSON.parse(readFileSync(join(source, 'runtime/package.json'), 'utf8'))
const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || major === 22 && minor < 18) throw new Error('Use Node.js 22.18 or later')
if (platform !== process.platform || arch !== process.arch)
  throw new Error('This archive requires ' + platform + ' on ' + arch)
if (process.argv.length !== 3) throw new Error('Usage: node install.mjs NEW_DIRECTORY')

const dest = resolve(process.argv[2])
mkdirSync(dirname(dest), {recursive:true})
const parent = realpathSync(dirname(dest))
if (parent === source || parent.startsWith(source + sep))
  throw new Error('Choose a directory outside the unpacked release')
// Never replace an existing installation or mix files from different versions.
mkdirSync(dest, {mode:0o700})
try {
  for (const name of ['design','runtime','LICENSE','THIRD_PARTY_NOTICES.txt','rust-library.html','README.md'])
    cpSync(join(source, name), join(dest, name), {recursive:true})
  execFileSync(join(dest, 'design'), ['--help'])
} catch (error) {
  rmSync(dest, {recursive:true, force:true})
  throw error
}
console.log('Installed Agentic Design in ' + dest)
