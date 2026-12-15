// Runs once per build in the local job directory. The private pairing stays
// here. The server sees a sealed source bundle, adapter settings and job IDs.
import { readFile } from 'node:fs/promises'
import { buildProfile } from './network-auth.ts'
import { encodeRequest, request, readResponse } from './network-build-protocol.ts'
import { pack, unpack } from './network-bundle.ts'
import { json, post, requestId, rpc } from './network-transport.ts'
import { join } from 'node:path'

async function build() {
  const home = process.env.DESIGN_HOME!
  const {checkout,permission,taskId,revisionId,attempt,story,options} =
    JSON.parse(await readFile('build.json','utf8'))
  const check = () => {
    if (Number(process.env.DESIGN_PARENT_PID) !== process.ppid) throw new Error('Local service stopped')
    return buildProfile(home,checkout,permission)
  }
  const server = {...check(),requestId:requestId(process.env.DESIGN_REQUEST_ID)}
  const ready = await rpc(server,'/network/build/check',{},15_000)
  if (ready?.protocol !== 1 || ready.deviceId !== server.device.id)
    throw new Error('This server does not support preview builds')
  const source = await pack(join(process.cwd(),'src'),'source')
  const upload = request({taskId,revisionId,attempt},{story,options},source)
  const controller = new AbortController()
  const timer = setInterval(()=>{
    try { check() } catch (error) { controller.abort(error) }
  },500).unref()
  try {
    check()
    const result = await post(server,'/network/build',encodeRequest(upload),660_000,controller.signal)
    const {bytes,output} = readResponse(upload.job,await json(result.body!))
    check()
    await unpack(bytes,join(process.cwd(),'site'),'site')
    check()
    process.stdout.write(JSON.stringify(output))
  } finally { clearInterval(timer) }
}

build().catch(error=>{
  console.error(error.message === 'fetch failed' ? 'Cannot reach the preview server. Check its address and TLS connection.' : error.message)
  process.exitCode = 1
})
