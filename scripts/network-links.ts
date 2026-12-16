import { listProfiles, Shares } from './network-auth.ts'

// With a paired sharing worker, task links point at its central Studio. The
// running worker publishes a new grant on its next poll.
function centralLink(home:string, taskId:string, chosen = process.env.DESIGN_WORKER) {
  const workers = listProfiles(home).filter(p => p.device.role === 'worker' && p.device.share)
  if (!workers.length) return undefined
  const worker = chosen ? workers.find(p => p.name === chosen) : workers.length === 1 ? workers[0] : undefined
  if (!worker) throw new Error(chosen ? 'No sharing worker named ' + chosen
    : 'Several sharing workers are paired. Set DESIGN_WORKER=NAME to choose one')
  if (worker.device.expiresAt <= Date.now()) throw new Error('Worker pairing ' + worker.name + ' expired. Pair it again')
  const shares = new Shares(home, worker.device)
  let grant = shares.get(taskId)
  // A concurrent call may publish the same task first.
  try { grant ??= shares.add(taskId, false) } catch (error) { grant = shares.get(taskId); if (!grant) throw error }
  return worker.origin + '/?studio=1&task=' + encodeURIComponent(grant.id)
}

try {
  const url = centralLink(process.env.DESIGN_HOME!, process.argv[2])
  if (url) console.log(url)
} catch (error) {
  console.error((error as Error).message)
  process.exitCode = 1
}
