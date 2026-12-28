import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

type Image = {digest:string, id:string}
const imageId = /^sha256:[0-9a-f]{64}$/
const label = 'org.agentic-design.inputs'
const dockerfile = 'packaging/container/Dockerfile'
const ignore = dockerfile + '.dockerignore'

// Use the packaged Dockerfile's explicit allowlist. Copy only those bytes
// into a fresh context, never the project or the surrounding installation.
function context(runtime:string, destination:string) {
  const hash = createHash('sha256')
  function read(file:string) {
    const source = join(runtime,file)
    let path = runtime
    for (const part of file.split('/')) {
      path = join(path,part)
      const stat = lstatSync(path)
      if (path === source ? !stat.isFile() : !stat.isDirectory())
        throw new Error('Invalid packaged preview image input')
    }
    return readFileSync(source)
  }
  function copy(file:string, bytes = read(file)) {
    const output = join(destination,file)
    mkdirSync(dirname(output),{recursive:true})
    writeFileSync(output,bytes,{flag:'wx'})
    hash.update(file + '\0' + bytes.length + '\0').update(bytes)
    return bytes
  }
  copy(dockerfile)
  const rules = copy(ignore).toString().trim().split(/\r?\n/)
  if (rules.shift() !== '**' || rules.shift() !== '!package.json')
    throw new Error('Invalid packaged preview image allowlist')
  // The adapters only need module mode. Package version and host dependencies
  // must not invalidate an otherwise identical image.
  copy('package.json',Buffer.from('{"type":"module"}\n'))
  // A released updater checks the next release with its own copy of this rule.
  // An input that needs a wider rule would stop that upgrade.
  for (const rule of rules) {
    if (!/^!adapters\/(?:explorers|storybook)\/(?:fixtures\/)?[\w-]+(?:\.stories)?\.(?:[jt]sx?|html)$/.test(rule))
      throw new Error('Unexpected packaged preview image input')
    copy(rule.slice(1))
  }
  return hash.digest('hex')
}

// Like the native runner, never inherit a registry login, Docker context,
// build secrets or proxy settings. Bound the whole CLI process group since
// docker build may launch a buildx plugin with its own lifetime.
async function docker(args:string[], signal?:AbortSignal, timeout = 5_000, cwd?:string) {
  signal?.throwIfAborted()
  const {PATH,XDG_RUNTIME_DIR,DOCKER_HOST} = process.env
  if (DOCKER_HOST !== undefined && !/^unix:\/\/\/[^/?#\p{Cc}][^?#\p{Cc}]*$/u.test(DOCKER_HOST))
    throw new Error('Use a local Docker socket for preview updates')
  const deadline = AbortSignal.timeout(timeout)
  const stop = signal ? AbortSignal.any([signal,deadline]) : deadline
  const action = args[0] === 'image' ? args[1] : args[0]
  return new Promise<string>((resolve,reject) => {
    const child = spawn('docker',args,{
      cwd, detached:true, stdio:['ignore','pipe','ignore'],
      env:{PATH,XDG_RUNTIME_DIR,DOCKER_HOST,DOCKER_CONFIG:cwd ? join(dirname(cwd),'docker') : '/var/empty'},
    })
    const kill = () => {
      if (child.pid) try { process.kill(-child.pid,'SIGKILL') } catch { /* already stopped */ }
    }
    stop.addEventListener('abort',kill,{once:true})
    let output = ''
    child.stdout.setEncoding('utf8').on('data',chunk => {
      if (output.length < 8192) output += chunk
      if (output.length >= 8192) kill()
    })
    child.once('error',() => reject(new Error('Start a local Linux Docker engine and install the Docker CLI')))
    child.once('close',code => {
      stop.removeEventListener('abort',kill)
      if (stop.aborted) reject(stop.reason)
      else if (code !== 0 || output.length >= 8192)
        reject(new Error('Docker preview image ' + action + ' failed'))
      else resolve(output.trim())
    })
  })
}

async function inspect(ref:string, digest:string, signal?:AbortSignal) {
  const format = '{{.Id}} {{index .Config.Labels "' + label + '"}} {{json .Config.Entrypoint}}'
  const result = await docker(['image','inspect','--format',format,ref],signal)
  const [id,inputs,...command] = result.split(' ')
  if (!imageId.test(id) || inputs !== digest || !/^[0-9a-f]{64}$/.test(digest))
    throw new Error('Docker preview image does not match the release inputs')
  return {id,entrypoint:command.join(' ')}
}

export async function verifyImage({digest,id}:Image, signal?:AbortSignal):Promise<void> {
  if (typeof id !== 'string' || typeof digest !== 'string' || !imageId.test(id) ||
      !/^[0-9a-f]{64}$/.test(digest) || (await inspect(id,digest,signal)).id !== id)
    throw new Error('Docker preview image ID has changed')
}

// Run the actual image entrypoint offline, with no mounts. Check both the
// catalog and the resulting file before making a new tag available.
const smoke = `
const fs = require('node:fs')
const html = '<button>Preview</button>'
fs.mkdirSync('/tmp/source')
fs.writeFileSync('/tmp/source/index.html',html)
const [program,...args] = JSON.parse(process.argv[1])
const result = JSON.parse(require('node:child_process').execFileSync(program,[
  ...args,'/tmp/source','/tmp/site','auto','{"explorer":"app","staticPackage":true}'
],{timeout:20_000}))
if (result.path !== '/index.html?view=screen' || result.catalog[0].id !== 'app' ||
    fs.readFileSync('/tmp/site/index.html','utf8') !== html) process.exit(1)
`

export async function prepareImage(runtime:string, signal?:AbortSignal):Promise<Image> {
  signal?.throwIfAborted()
  const dir = mkdtempSync(join(tmpdir(),'design-image-'))
  try {
    const folder = join(dir,'context')
    const digest = context(runtime,folder)
    const tag = 'agentic-design-preview:sha256-' + digest
    const cached = await docker(['image','ls','--quiet','--no-trunc',tag],signal)
    const ref = cached || await docker(['build','--quiet','--label',label + '=' + digest,
      '-f',dockerfile,'.'],signal,10 * 60_000,folder)
    if (!imageId.test(ref)) throw new Error('Invalid Docker preview image ID')
    const {id,entrypoint} = await inspect(ref,digest,signal)
    const cid = join(dir,'container-id')
    try {
      await docker(['run','--rm','--pull=never','--network=none','--read-only','--cap-drop=ALL',
        '--security-opt=no-new-privileges','--tmpfs','/tmp:size=16m','--log-driver=none','--cidfile',cid,
        '--entrypoint=node',id,'-e',smoke,entrypoint],signal,30_000)
    } catch (error) {
      // Stopping the attached CLI need not stop the daemon's container.
      if (lstatSync(cid,{throwIfNoEntry:false})?.isFile()) {
        const container = readFileSync(cid,'utf8').trim()
        if (/^[0-9a-f]{64}$/.test(container))
          await docker(['container','rm','--force',container]).catch(() => {})
      }
      if (signal?.aborted) throw signal.reason
      throw new Error('Docker preview image smoke test failed')
    }
    if (!cached) await docker(['image','tag',id,tag],signal)
    return {digest,id}
  } finally { rmSync(dir,{recursive:true,force:true}) }
}
