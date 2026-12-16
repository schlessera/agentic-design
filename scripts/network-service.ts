import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { serverOptions } from './network-options.ts'
import { runSync } from './network-transport.ts'

type Role = 'server' | 'worker'

function absolute(value:string | undefined, name:string) {
  if (!value || !isAbsolute(value) || /[\p{Cc}]/u.test(value))
    throw new Error('Use an absolute path for ' + name)
  return value
}

// systemd parses these words itself. Percent specifiers apply to both
// directives. ExecStart variable expansion is disabled with the ":" prefix.
function quote(value:string) {
  if (/[\p{Cc}]/u.test(value)) throw new Error('Control characters are not allowed in service settings')
  return '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%') + '"'
}

function managed(role:Role, body:string) {
  const digest = createHash('sha256').update(body).digest('hex')
  return '# Managed by design ' + role + ' install · ' + digest + '\n' + body
}

const actions = ['install','status','uninstall']

function unit(role:Role, args:string[]) {
  if (role === 'server') {
    const {port, origin, previews, autoUpdate} = serverOptions(args)
    args = ['--port', String(port)]
    if (origin) args.push('--origin', origin)
    if (previews) args.push('--previews', previews)
    if (autoUpdate) args.push('--auto-update')
  } else if (actions.includes(args[0]) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(args[0] ?? '') ||
      args.length > 2 || args.length === 2 && args[1] !== '--auto-update') {
    throw new Error('Usage: design worker install NAME [--auto-update] [--yes]')
  }
  const env = process.env
  const binary = absolute(env.DESIGN_LAUNCHER || env.DESIGN_BIN, 'DESIGN_BIN')
  const home = absolute(env.DESIGN_HOME, 'DESIGN_HOME')
  const root = env.DESIGN_LAUNCHER_ROOT || env.DESIGN_ROOT
  const budget = env.DESIGN_LOG_BYTES
  if (budget !== undefined && !/^\d{1,15}$/.test(budget))
    throw new Error('Use an unsigned byte count for DESIGN_LOG_BYTES')
  // A worker can run its own Docker previews as well as offload builds.
  const docker = role === 'server' || env.DOCKER_HOST?.startsWith('unix:') ? env.DOCKER_HOST : undefined
  if (docker && !/^unix:\/\/\/[^/?#\p{Cc}][^?#\p{Cc}]*$/u.test(docker))
    throw new Error('Use a local Unix socket for DOCKER_HOST when installing the ' + role)
  const paths = new Set([dirname(process.execPath), ...(env.PATH ?? '').split(':').filter(isAbsolute)])
  return managed(role, [
    '[Unit]',
    'Description=Agentic Design ' + (role === 'server' ? 'server' : 'worker update follower'),
    '',
    '[Service]',
    'Type=exec',
    'UMask=0077',
    'Environment=' + quote('DESIGN_HOME=' + home),
    ...(budget !== undefined ? ['Environment=' + quote('DESIGN_LOG_BYTES=' + budget)] : []),
    ...(docker ? ['Environment=' + quote('DOCKER_HOST=' + docker)] : []),
    ...(root ? ['Environment=' + quote('DESIGN_ROOT=' + absolute(root, 'DESIGN_ROOT'))] : []),
    'Environment=' + quote('PATH=' + [...paths].join(':')),
    'ExecStart=:' + [binary,role,...args].map(quote).join(' '),
    'Restart=always',
    'RestartSec=5s',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n'))
}

function existing(role:Role, path:string) {
  const file = lstatSync(path,{throwIfNoEntry:false})
  if (!file) return ''
  if (file.isFile() && file.uid === process.getuid?.() && file.size <= 1024 * 1024) {
    const text = readFileSync(path, 'utf8')
    if (text === managed(role, text.slice(text.indexOf('\n') + 1))) return text
  }
  throw new Error('Refusing to modify an unmanaged or edited service file at ' + path)
}

// Only consult the generated user unit for an explicitly named server. Its
// home is a candidate until the running gateway has confirmed the origin.
export function installedServerHome() {
  if (process.platform !== 'linux') return
  const config = absolute(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'XDG_CONFIG_HOME')
  const unit = existing('server',join(config,'systemd/user/agentic-design-server.service'))
  const value = /^Environment=("DESIGN_HOME=.*")$/m.exec(unit)?.[1]
  if (!value) return
  const setting = JSON.parse(value).replaceAll('%%','%')
  if (quote(setting) === value) return absolute(setting.slice('DESIGN_HOME='.length),'DESIGN_HOME')
}

function write(path:string, before:string, after:string) {
  mkdirSync(dirname(path), {recursive:true, mode:0o700})
  const tmp = path + '.' + randomUUID()
  writeFileSync(tmp, after, {flag:'wx', mode:0o600})
  try {
    if (before) renameSync(tmp, path)
    else linkSync(tmp, path)
  } finally {
    rmSync(tmp,{force:true})
  }
}

export async function service(role:Role, args:string[]):Promise<void> {
  if (process.platform !== 'linux') throw new Error('User services require Linux with systemd. Run design ' + role + ' in the foreground on this platform.')
  const [action, ...options] = args
  const apply = options.includes('--yes')
  const settings = options.filter(arg => arg !== '--yes')
  if (!actions.includes(action) || action !== 'install' && settings.length)
    throw new Error('Usage: design ' + role + ' install|status|uninstall [--yes]')

  const config = absolute(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'XDG_CONFIG_HOME')
  const name = 'agentic-design-' + role + '.service'
  const path = join(config,'systemd/user', name)
  const before = existing(role,path)
  const after = action === 'install' ? unit(role, settings) : ''
  if (!before && !after) {
    console.log(name + ' is not installed.')
    return
  }
  function systemctl(...command:string[]) {
    const line = ['--user', ...command]
    if (!apply && action !== 'status') return console.log('systemctl ' + line.join(' '))
    try {
      runSync('systemctl',command[0],line.length,
        () => execFileSync('systemctl', line, {stdio:['ignore',action === 'status' ? 'inherit' : 'ignore','inherit']}))
    } catch {
      throw new Error('Could not run systemctl ' + line.join(' ') + '. Check that your systemd user manager is running.')
    }
  }

  if (action === 'status') {
    systemctl('show',name,'--property=LoadState,ActiveState,SubState,UnitFileState','--no-pager')
    return
  }
  if (!apply && before !== after) {
    console.log('--- ' + (before ? path : '/dev/null') + '\n+++ ' + (after ? path : '/dev/null'))
    for (const [prefix,text] of [['-',before],['+',after]])
      for (const line of text.split('\n').slice(0,-1)) console.log(prefix + line)
  }

  // Check for a user manager before writing anything. A failed stop must
  // leave the installed file intact so it can still be managed and retried.
  if (action === 'install') systemctl('show','--property=Version')
  else systemctl('disable','--now',name)
  if (apply && before !== after) {
    if (existing(role,path) !== before) throw new Error('Service file changed during setup')
    if (after) write(path,before,after)
    else unlinkSync(path)
  }
  systemctl('daemon-reload')
  if (action === 'install') {
    if (before && before !== after) {
      systemctl('enable',name)
      systemctl('restart',name)
    } else systemctl('enable','--now',name)
  }
  if (!apply) console.log('Preview only. Add --yes to apply these changes.')
  else console.log(name + (after ? ' enabled and started.' : ' stopped and removed.'))
  if (after) console.log('This user service runs while the systemd user manager is active. Startup before login requires lingering.')
}
