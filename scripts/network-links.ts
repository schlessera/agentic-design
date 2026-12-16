import { setTimeout as sleep } from 'node:timers/promises'
import { activeGateway, listProfiles, loadProfile, Shares, type Profile } from './network-auth.ts'
import { HttpError, rpc } from './network-transport.ts'

// A durable local grant alone does not mean Studio can serve this task. Nudge
// the worker poll, then wait briefly for acknowledgement from this session.
async function publication(profile:Profile, id:string) {
  const end = performance.now() + 1000
  try {
    for (const delay of [0,70,150,300]) {
      if (delay) await sleep(delay)
      const remaining = Math.floor(end-performance.now())
      if (remaining <= 0) break
      const {status} = await rpc(profile,'/network/worker/link',{id},remaining)
      if (status === 'ready' || status === 'offline' || status === 'client-only') return {status}
      if (status !== 'pending') break
    }
    return {status:'pending'}
  } catch (error) {
    if (error instanceof HttpError) return {status:'pending',message:error.status === 401
      ? 'Worker pairing rejected. Pair the worker again.'
      : 'This server could not confirm publication. Check its version and worker status.'}
    return {status:'offline',message:'Cannot reach the paired server. Check your connection before sharing this link.'}
  }
}

async function centralLink(home:string, taskId:string, chosen = process.argv[3] || process.env.DESIGN_WORKER) {
  const workers = listProfiles(home).filter(p => p.device.role === 'worker' && p.device.share)
  if (!workers.length && !chosen) {
    const server = await activeGateway(home)
    if (!server) return
    const status = server.previews ? 'ready' : 'client-only'
    return {url:server.origin + '/?studio=1&task=' + taskId,link:{status,origin:server.origin,
      message:server.previews ? undefined : 'Direct browser previews are unavailable. Run design client NAME studio.'}}
  }
  const worker = chosen ? workers.find(p => p.name === chosen) : workers.length === 1 ? workers[0] : undefined
  if (!worker) throw new Error(chosen ? 'No sharing worker named ' + chosen
    : 'Several sharing workers are paired. Set DESIGN_WORKER=NAME or pass --worker NAME to choose one')
  if (worker.device.expiresAt <= Date.now()) throw new Error('Worker pairing ' + worker.name + ' expired. Pair it again')
  const profile = loadProfile(home,worker.name)
  if (profile.device.id !== worker.device.id || profile.origin !== worker.origin) throw new Error('Worker profile changed. Retry the link.')
  const shares = new Shares(home, worker.device)
  let grant = shares.get(taskId)
  // A concurrent call may publish the same task first.
  try { grant ??= shares.add(taskId, false) } catch (error) { grant = shares.get(taskId); if (!grant) throw error }
  const {status,message} = await publication(profile,grant.id)
  const hint = status === 'pending' ? 'Publication pending. Check design worker ' + worker.name + ' and retry the link.'
    : status === 'offline' ? 'Worker offline. Start design worker ' + worker.name + ' before sharing this link.'
    : status === 'client-only' ? 'Direct browser previews are unavailable. Run design client NAME studio.' : undefined
  return {url:worker.origin + '/?studio=1&task=' + encodeURIComponent(grant.id),
    link:{status,worker:worker.name,origin:worker.origin,message:message ?? hint}}
}

try {
  const result = await centralLink(process.env.DESIGN_HOME!, process.argv[2])
  if (result) console.log(JSON.stringify(result))
} catch (error) {
  console.error((error as Error).message)
  process.exitCode = 1
}
