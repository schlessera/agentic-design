import { createInterface } from 'node:readline'
import { agentTools } from './network-agent.ts'
import { activeGateway, assertNewProfile, configureBuilds, Devices, listProfiles, loadProfile, removeProfile, saveProfile, Shares, validateOrigin, type Role } from './network-auth.ts'
import { Connector, sharing } from './network-connector.ts'
import { listen } from './network-gateway.ts'
import { failure, record } from './network-logs.ts'
import { serverOptions } from './network-options.ts'
import { installedServerHome, service } from './network-service.ts'
import { Core, json, requestId, rpc } from './network-transport.ts'
import { action, Fleet, follow, preparePreview, version } from './network-update.ts'

const help = `Agentic Design ${version} · central workspace

  design server [--port 4545] [--origin HTTPS_URL] [--previews https://*.preview.example.com] [--auto-update]
  design server invite browser|client DEVICE_NAME [--admin] [--origin ORIGIN | --offline]
  design server invite worker DEVICE_NAME [--share] [--builds] [--origin ORIGIN | --offline]
    Issue codes in the running server's DESIGN_HOME. --origin can select a
    matching installed server. Use --offline only before starting that server.
  design server devices
  design server revoke DEVICE_ID
  design client pair NAME URL             Read a client invitation from stdin
  design client NAME studio               Local browser access through one HTTPS endpoint
  design client NAME call OPERATION JSON|-  Work on existing server tasks
  design client NAME mcp                  Stdio MCP tools for existing server tasks
  design client profiles | forget NAME
  design worker pair NAME URL             Read a worker invitation from stdin
  design worker NAME [--auto-update]      Report version and follow network updates
  design worker NAME share TASK_ID [--allow-apply]
  design worker NAME shares | unshare TASK_ID
  design worker NAME builds CHECKOUT [server [--yes] | local]
  design worker profiles | forget NAME

  design server versions | upgrade [--yes] | sync [--yes]
  design worker NAME versions | upgrade [--yes] | sync [--yes]
  design client NAME versions | sync [--yes]
  design server install [server flags] [--yes]
  design worker install NAME [--auto-update] [--yes]
  design server|worker status | uninstall [--yes]

Server listens on 127.0.0.1. Terminate private HTTPS at a proxy that preserves
Host. Direct HTTPS browser access needs a separate wildcard preview domain.
Browser and client invitations grant Studio access to all projects on this
server. Add --admin to let Studio start an update. Worker invitations grant
version status and rollout requests. Add --share to allow publishing selected
local tasks. Run the worker to connect them. All Studio reviewers can see
shared tasks, submit feedback and verify patches on this machine. Only use
--allow-apply if they may also approve local patch writes and undo.
Add --builds to a worker invitation to accept source and run its project
builds in Docker on this server. Use builds CHECKOUT server to preview the
transfer permission and add --yes to enable it. Builds default to local.
Upgrade checks the official npm release. Add --yes to set the network target.
Nodes opt in with --auto-update or sync --yes. Local design update refreshes
skills. Use a separate DESIGN_HOME for each server or worker on one machine.

Run design logs --summary --since 1h on the server for error counts and
latency percentiles. See design logs --help for filters and retention.
Set DESIGN_LOG_BYTES before starting or installing a service.`

const home = process.env.DESIGN_HOME!
const started = performance.now()
const correlation = requestId(process.env.DESIGN_REQUEST_ID)
const elapsed = () => ({requestId:correlation,durationMs:performance.now()-started})
const print = (value:unknown) => console.log(JSON.stringify(value))
const usage = () => new Error('See design server --help for usage.')
const reserved = ['install','status','uninstall','pair','profiles','forget']
async function pair(role:Role,name:string,url:string) {
  if (reserved.includes(name)) throw new Error('Choose a different profile name')
  const origin = validateOrigin(url)
  assertNewProfile(home,name)
  if (process.stdin.isTTY) console.error('Paste the one-use ' + role + ' pairing code for ' + origin)
  const input = createInterface({input:process.stdin,terminal:false})
  let code = ''
  for await (const line of input) { code = line.trim(); break }
  if (!code) throw new Error('Expected a pairing code on stdin')
  const paired = await rpc({origin},'/network/pair',{code,role},20_000)
  if (paired?.device?.role !== role) throw new Error('Pairing returned a different role')
  saveProfile(home,name,{origin,token:paired.token,device:paired.device})
  record('device.paired',{source:role,deviceId:paired.device.id,outcome:'ok',...elapsed()})
  print({name,origin,device:paired.device})
}

async function main(mode:string,args:string[]) {
  if (mode === '__preview') return preparePreview(home,version)
  const [first,second,third,fourth] = args
  if (args.includes('--help') || args.includes('-h') || !args.length && mode !== 'server') return console.log(help)
  if ((mode === 'server' || mode === 'worker') && ['install','status','uninstall'].includes(first)) return service(mode,args)
  const abort = new AbortController()
  const signals = (close?:()=>void) => {
    const stop = () => { abort.abort(); close?.() }
    process.once('SIGINT',stop)
    process.once('SIGTERM',stop)
  }
  if (mode === 'server') {
    if (first === 'invite' && args.length >= 3) {
      const flags = args.slice(3)
      const index = flags.indexOf('--origin')
      const origin = index < 0 ? undefined : validateOrigin(flags.splice(index,2)[1])
      if (flags.some(flag=>!['--share','--admin','--builds','--offline'].includes(flag)) ||
          new Set(flags).size !== flags.length || origin && flags.includes('--offline')) throw usage()
      let target = home
      if (!flags.includes('--offline')) {
        let server = await activeGateway(home)
        if (origin && server?.origin !== origin) {
          const installed = installedServerHome()
          if (installed && installed !== home) {
            target = installed
            server = await activeGateway(target)
          }
        }
        if (!server || origin && server.origin !== origin)
          throw new Error('No matching server running. Use the server’s DESIGN_HOME and --origin with its Studio address. Use --offline only to issue a code before starting the server.')
        if (second === 'browser' && !server.previews)
          throw new Error('This server requires a client invitation. Pair a client and run design client NAME studio.')
      }
      const code = new Devices(target).invite(second as Role,third,flags.includes('--admin'),flags.includes('--share'),flags.includes('--builds'))
      record('device.invited',{source:'server',role:second,outcome:'ok',...elapsed()})
      return console.log(code)
    }
    const fleet = new Fleet(home)
    if (first === 'devices' && args.length === 1) return print(fleet.devices.list())
    if (first === 'revoke' && args.length === 2) {
      fleet.devices.revoke(second)
      record('device.revoked',{source:'server',deviceId:second,outcome:'ok',...elapsed()})
      return print({revoked:second})
    }
    if (['upgrade','versions','sync'].includes(first)) {
      if (args.length !== 1 && !(args.length === 2 && first !== 'versions' && second === '--yes')) throw usage()
      return print(await action(home,first,second === '--yes'))
    }
    const settings = serverOptions(args)
    const core = new Core(home)
    await core.start()
    const {url,close,origin} = await listen(settings,{core,devices:fleet.devices,fleet},started)
    // Re-exec must preserve the paired origin even with an ephemeral port.
    if (!settings.port) fleet.port = new URL(origin).port
    signals(close)
    console.log(url)
    return follow(home,settings.autoUpdate,abort.signal,fleet)
  }
  if (mode !== 'worker' && mode !== 'client') throw usage()
  if (first === 'pair' && args.length === 3) return pair(mode,second,third)
  if (first === 'profiles' && args.length === 1) return print(listProfiles(home).filter(p => p.device.role === mode))
  const name = first === 'forget' ? second : first
  if (mode === 'worker' && second === 'builds' && args.length >= 3)
    return print(configureBuilds(home,name,args.slice(2)))
  const profile = loadProfile(home,name)
  if (profile.device.role !== mode) throw new Error('Choose a ' + mode + ' profile')
  if (first === 'forget' && args.length === 2) {
    if (profile.device.share && new Shares(home,profile.device).list().length)
      throw new Error('Unshare local tasks before forgetting this worker')
    removeProfile(home,name)
    return print({forgotten:name})
  }
  if (['versions','sync'].includes(second) || mode === 'worker' && second === 'upgrade') {
    if (args.length !== 2 && !(args.length === 3 && second !== 'versions' && third === '--yes')) throw usage()
    return print(await action(home,second,third === '--yes',profile))
  }
  if (mode === 'worker') {
    if (['share','shares','unshare'].includes(second)) return print(await sharing(home,profile,args.slice(1)))
    if (args.length !== 1 && !(args.length === 2 && second === '--auto-update')) throw usage()
    let stopping:number|undefined
    signals(()=>{stopping ??= performance.now()})
    console.log('Following ' + profile.origin + ' from ' + profile.device.name)
    const connector = profile.device.share ? new Connector(home,profile) : undefined
    const ready = performance.now()
    const lifecycle = {source:'worker',deviceId:profile.device.id,outcome:'ok',requestId:correlation}
    record('network.started',{...lifecycle,durationMs:ready-started})
    try {
      await Promise.all([follow(home,second === '--auto-update',abort.signal,profile,connector),connector?.run(name,abort.signal)])
      const closed = performance.now()
      record('network.stopped',{...lifecycle,uptimeMs:closed-ready,durationMs:stopping && closed-stopping})
    } finally { abort.abort() }
    return
  }
  if (second === 'studio' && args.length === 2) {
    await rpc(profile,'/network/studio',{op:'workspace.info',input:{}})
    const {url,close} = await listen({port:0,autoUpdate:false,origin:undefined,previews:undefined},profile,started)
    signals(close)
    return console.log(url)
  }
  if (second === 'call' && third && args.length <= 4) {
    const input = fourth === '-' ? await json(process.stdin,12 * 1024 * 1024) : JSON.parse(fourth ?? '{}')
    const target = {...profile,requestId:correlation}
    return print(await rpc(target,'/network/call',{op:third,input}))
  }
  if (second === 'mcp' && args.length === 2) {
    const binary = process.env.DESIGN_BIN!
    return process.execve!(binary,[binary,'mcp'],{...process.env,DESIGN_CLIENT_PROFILE:name} as Record<string,string>)
  }
  throw usage()
}

const [source,...args] = process.argv.slice(2)
function complete(error?:unknown) {
  if (!['server','worker','client'].includes(source) || args.includes('--help') || args.includes('-h')) return
  const action = source === 'server' || reserved.includes(args[0]) ? args[0] : args[1]
  if (['install','uninstall'].includes(action) && !args.includes('--yes')) return
  const known = [...reserved,'devices','invite','revoke','share','shares','unshare','builds','versions','sync','upgrade','call','studio']
  const op = action === 'call' && agentTools.has(args[2]) ? args[2] : undefined
  // Pairing and daemon lifetimes have their own completion events.
  if (!error && (!known.includes(action) || ['invite','revoke','pair','studio'].includes(action) ||
      op && ['service.status','task.list','task.get'].includes(op) && elapsed().durationMs < 1000)) return
  record('network.command',{source,action:known.includes(action) ? action : 'start',op,...elapsed(),
    outcome:error ? 'error' : 'ok',reason:error ? failure(error) : undefined})
}
main(source,args).then(()=>complete()).catch(error => {
  complete(error)
  console.error(error instanceof SyntaxError ? 'Expected valid JSON' : error.message)
  process.exitCode = 1
})
