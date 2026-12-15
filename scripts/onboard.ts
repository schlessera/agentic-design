import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import {
  agents,
  available,
  binary,
  diagnose,
  feedback,
  frameworks,
  hasChromium,
  mcpServer,
  modes,
  projectRoot,
  skills,
  suggestedAgents,
  targets,
  validate,
  version,
} from './onboard-config.ts'
import type { Scope } from './onboard-config.ts'
import { installed, plan } from './onboard-files.ts'
import type { Selection } from './onboard-files.ts'
import { runSync } from './network-transport.ts'
import { record } from './network-logs.ts'

const help = `Agentic Design ${version} · onboarding

  design init [--project | --global]    Install or change agent instructions and skills
  design update [--global]              Refresh the saved selection from this CLI
  design uninstall [--global]           Remove managed files and restore prior settings
  design doctor [--global] [--json]     Inspect this setup without starting a service
  design connect [t3|pi]                Connect a coding task in this checkout
  design connect mcp [--json]           Show the stdio server and registration steps

By default, install at the Git checkout root or the current directory.
--global uses your home directory. Tasks, pairing and agent access stay separate.

Options for init
  --agents codex,t3,claude,pi,other     Choose one or more hosts
  --skills all|none|design,explore,review,refine,deliver
  --mode manual|auto|required           Requested, automatic, or mandatory UI review
  --feedback manual|t3|pi               Default for design connect
  --setup                               Also install Playwright Chromium
  --connect                             Start the chosen listener after setup

For init, update and uninstall
  --dry-run                             Preview the full diff without writing
  --yes                                 Apply the selected changes without prompting

Example
  design init --agents t3 --skills design,explore,review --mode auto --feedback t3 --dry-run

The required mode applies to a project. No command here installs a background
service or grants checkout execution, delivery or publication authority.
Use design connect t3 --help for connection options.`

class Cancel extends Error {}
let input: ReturnType<typeof createInterface> | undefined
let lines: AsyncIterator<string> | undefined
async function ask(label: string) {
  input ??= createInterface({ input: process.stdin, crlfDelay: Infinity })
  lines ??= input[Symbol.asyncIterator]()
  process.stdout.write(label + ' ')
  const line = await lines.next()
  if (line.done || ['q', 'quit'].includes(line.value.trim().toLowerCase())) throw new Cancel()
  return line.value.trim().toLowerCase()
}
async function consent(label: string) {
  return ['y', 'yes'].includes(await ask(label + ' [y/N]'))
}

function list(raw: string, options: Record<string, string>, many: boolean, optional = false) {
  const keys = Object.keys(options)
  if (raw === 'all' && many) return keys
  if (raw === 'none' && optional) return []
  const picks = raw.split(/[,\s]+/).map((s) => (/^[1-9]\d*$/.test(s) ? keys[Number(s) - 1] : s))
  if (picks.some((k) => !Object.hasOwn(options, k)) || (!many && picks.length !== 1))
    throw new Error('Choose ' + keys.join(', ') + (optional ? ', all or none' : '') + '.')
  return keys.filter((k) => picks.includes(k))
}

async function select(
  label: string,
  options: Record<string, string>,
  fallback: string[],
  many = false,
  optional = false,
) {
  console.log('\n' + label)
  Object.entries(options).forEach(([key, title], i) =>
    console.log(`  ${i + 1}  ${title}${fallback.includes(key) ? '  ✓' : ''}`),
  )
  for (;;) {
    const raw = await ask(
      `${many ? 'Numbers separated by commas' : 'Choose one'}${optional ? ' or none' : ''} [${fallback.join(', ') || 'none'}]`,
    )
    if (!raw) return fallback
    try {
      return list(raw, options, many, optional)
    } catch (e) {
      console.log((e as Error).message)
    }
  }
}

function options(command: string, args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      global: { type: 'boolean' },
      project: { type: 'boolean' },
      json: { type: 'boolean' },
      agents: { type: 'string' },
      skills: { type: 'string' },
      mode: { type: 'string' },
      feedback: { type: 'string' },
      setup: { type: 'boolean' },
      connect: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
    },
  })
  if (values.global && values.project) throw new Error('Choose either --global or --project.')
  if (values.yes && values['dry-run']) throw new Error('Choose either --yes or --dry-run.')
  for (const key of Object.keys(values)) {
    if (['global', 'project'].includes(key)) continue
    if (
      command === 'doctor'
        ? key === 'json'
        : key !== 'json' && (command === 'init' || ['yes', 'dry-run'].includes(key))
    )
      continue
    throw new Error('Unsupported option --' + key + ' for design ' + command + '.')
  }
  return values
}

function showMcp(args: string[]) {
  const {
    values: { json },
  } = parseArgs({ args, options: { json: { type: 'boolean' } } })
  const server = mcpServer()
  const config = JSON.stringify({ mcpServers: { 'agentic-design': server } }, null, 2)
  if (json) {
    console.log(config)
    return
  }
  console.log(`Local stdio tools for existing tasks · only connect trusted agents
${config}

In T3 Code, ask your agent in the target project
  Use t3_mcp_server_update for this project only. Register agentic-design
  with server ${JSON.stringify(server)}. Keep unrelated servers unchanged.
  To disconnect later, ask it to remove only that project entry.

For another MCP client, use the command and arguments above.
Check design_task_list after reloading the client. To receive canvas feedback
automatically, also run design connect t3 or design connect pi.`)
}

function startListener(host: string, root: string) {
  if (host !== 't3' && host !== 'pi')
    throw new Error('Choose design connect t3 or design connect pi. For stdio tools use design connect mcp.')
  input?.close()
  process.chdir(root)
  process.execve!(binary, [binary, 'connect', host], process.env as Record<string, string>)
}

function printSummary(selection: Selection, scope: Scope, root: string) {
  console.log(`\n${scope === 'global' ? 'All projects' : 'This project'} · ${root}
  Agents       ${selection.agents.join(', ')}
  Skills       ${selection.skills.join(', ') || 'Instructions only'}
  Inspection   ${modes[selection.mode]}
  Feedback     ${feedback[selection.feedback]}`)
}

async function main([command, ...args]: string[]) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(help)
    return
  }
  if (command === 'connect') {
    if (args[0] === 'mcp') return showMcp(args.slice(1))
    if (args.length) throw new Error('Choose design connect t3, pi or mcp.')
    const project = projectRoot()
    const saved =
      (project === realpathSync(homedir()) ? null : installed(project, 'project')) ?? installed(homedir(), 'global')
    const host = saved?.feedback
    if (!host || host === 'manual') {
      const [choice] = await select(
        'How should the agent connect?',
        { t3: agents.t3, pi: agents.pi, mcp: 'Show MCP setup' },
        ['mcp'],
      )
      if (choice === 'mcp') return showMcp([])
      return startListener(choice, project)
    }
    return startListener(host, project)
  }
  const opts = options(command, args)
  const dry = !!opts['dry-run']
  const interactive = !dry && !opts.yes
  const wizard = interactive && command === 'init'
  const home = realpathSync(homedir())
  if (wizard) console.log(`Agentic Design ${version} · Setup\nPress Enter for the marked choices, or q to cancel.`)
  const scope: Scope =
    opts.global || (command === 'doctor' && !opts.project && projectRoot() === home)
      ? 'global'
      : opts.project || !wizard
        ? 'project'
        : ((
            await select(
              'Where should these instructions be available?',
              { project: 'This project', global: 'All projects for this user' },
              ['project'],
            )
          )[0] as Scope)
  const root = scope === 'global' ? home : projectRoot()
  if (scope === 'project' && root === home)
    throw new Error('Select a project directory or use --global for personal setup.')
  if (command === 'doctor') {
    const report = await diagnose(root, scope)
    if (opts.json) console.log(JSON.stringify(report))
    else {
      console.log(`Agentic Design ${version} · ${scope} · ${root}`)
      for (const c of report.checks)
        console.log(`  ${{ ok: '✓', error: '✗', warn: '!' }[c.status]}  ${c.name} · ${c.detail}`)
    }
    if (!report.ok) process.exitCode = 1
    return
  }
  const previous = installed(root, scope)
  if (command !== 'init' && !previous) {
    if (command === 'uninstall') {
      console.log('No onboarding files managed here.')
      return
    }
    throw new Error(
      'No saved selection here. Run design init' + (scope === 'global' ? ' --global' : '') + ' first.',
    )
  }
  const browser = hasChromium()
  if (command === 'init') {
    console.log(
      `\nNode ${process.version} · Git ${available('git') ? 'available' : 'missing'} · Chromium ${browser ? 'installed' : 'needs setup'}`,
    )
    if (scope === 'project') {
      try {
        const matches = await frameworks(root)
        console.log('Checkout · ' + root)
        for (const m of matches.slice(0, 8)) console.log('  ' + m.replace(/\p{C}/gu, ' '))
        if (matches.length > 8)
          console.log('  ' + (matches.length - 8) + ' more packages. Run design discover . to list them.')
        if (!matches.length) console.log('No supported UI detected. You can still add skills before creating a UI.')
      } catch {
        console.log('Could not inspect packages. Run design discover . for details.')
      }
    }
  }

  let selected = previous
  if (command === 'init') {
    const defaults = previous?.agents ?? suggestedAgents(root)
    const hosts =
      opts.agents !== undefined
        ? list(opts.agents, agents, true)
        : wizard
          ? await select('Which agents do you use?', agents, defaults, true)
          : defaults
    const base = previous?.skills ?? Object.keys(skills)
    const enabled =
      opts.skills !== undefined
        ? list(opts.skills, skills, true, true)
        : wizard
          ? await select('Which skills should be installed?', skills, base, true, true)
          : base
    const choices = scope === 'project' ? modes : { manual: modes.manual, auto: modes.auto }
    const mode =
      opts.mode ??
      (wizard
        ? (await select('When should your agent inspect the UI?', choices, [previous?.mode ?? 'manual']))[0]
        : (previous?.mode ?? 'manual'))
    const listeners = Object.fromEntries(
      Object.entries(feedback).filter(([k]) => k === 'manual' || hosts.includes(k)),
    )
    const last = previous?.feedback && Object.hasOwn(listeners, previous.feedback) ? previous.feedback : 'manual'
    const delivery =
      opts.feedback ??
      (wizard && Object.keys(listeners).length > 1
        ? (await select('How should canvas feedback reach your agent?', listeners, [last]))[0]
        : last)
    selected = {
      agents: hosts,
      skills: enabled,
      mode: mode as Selection['mode'],
      feedback: delivery as Selection['feedback'],
    }
  }
  if (command === 'uninstall') selected = null
  if (selected) validate(selected, scope)
  if (opts.connect && selected?.feedback === 'manual')
    throw new Error('Choose --feedback t3 or --feedback pi to use --connect.')
  const changes = plan(root, scope, selected, selected ? targets(selected, scope) : { files: {}, blocks: {} })
  if (selected) printSummary(selected, scope, root)
  else console.log('Remove managed onboarding for ' + root)
  if (changes.mandatory && selected?.mode !== 'required')
    console.log('  Policy       The existing project mandate still requires inspection.')
  const setup =
    opts.setup || (wizard && !browser && (await consent('\nInstall Playwright Chromium for this user?')))
  if (changes.files.length) console.log('\nChanges\n' + changes.files.map((path) => '  ' + path).join('\n'))
  else console.log('\nManaged files are up to date.')
  if (setup) console.log('  Browser · install Chromium with design setup')
  if (selected?.feedback && selected.feedback !== 'manual') {
    console.log('  Listener · foreground only. Connecting can start paid model turns.')
    if (selected.feedback === 't3' && !available('mcp-remote'))
      console.log('  T3 can use mcp-remote via npx after approval, or an authorized proxy after --.')
  }
  if (dry) {
    console.log(changes.diff + '\nPreview only. No changes applied.')
    return
  }
  if (interactive && (changes.files.length || setup)) {
    for (;;) {
      const answer = await ask('Review the full diff [d], type yes to apply, or press Enter to cancel.')
      if (answer === 'yes') break
      if (answer !== 'd') throw new Cancel()
      console.log(changes.diff || 'No file changes.')
    }
  }
  if (setup) runSync('design','setup',1,() => execFileSync(binary, ['setup'], { stdio: 'inherit' }))
  if (changes.files.length) {
    changes.apply()
    console.log('Applied ' + changes.files.length + ' file changes. Nothing was staged.')
  }
  if (!selected) {
    console.log('Onboarding removed. Tasks, CLI and separately registered MCP servers are preserved.')
    return
  }
  console.log(
    '\nReload agent instructions or start a fresh session. Run design doctor' +
      (scope === 'global' ? ' --global' : '') +
      ' to check setup.',
  )
  if (mcpServer().command === 'npx')
    console.log(
      'With npx, replace design in the commands below with npx @schlessera/agentic-design@' + version + '.',
    )
  if (!browser && !setup) console.log('Run design setup before building previews.')
  if (selected.agents.includes('other') && scope === 'global')
    console.log('For other clients, load ~/.agents/AGENTS.md in your agent.')
  console.log('For optional MCP tools, run design connect mcp. To start a design, run design studio.')
  if (selected.feedback !== 'manual') {
    const host = selected.feedback
    console.log('For automatic feedback, run design connect ' + host + ' from the target checkout.')
    if (
      opts.connect ||
      (wizard &&
        scope === 'project' &&
        process.stdin.isTTY &&
        (await consent('Connect now? This can start model turns.')))
    ) {
      startListener(host, scope === 'project' ? root : projectRoot())
    }
  }
}

const started = performance.now()
let cancelled = false
main(process.argv.slice(2))
  .catch((error) => {
    if (error instanceof Cancel) {
      cancelled = true
      console.log('Canceled.')
    }
    else {
      console.error('Agentic Design · ' + (error instanceof Error ? error.message : String(error)))
      process.exitCode = 1
    }
  })
  .finally(() => {
    input?.close()
    const command = process.argv[2]
    if (['init','doctor','update','uninstall','connect'].includes(command) && !process.argv.includes('--help'))
      record('cli.command',{source:'cli',command,durationMs:performance.now()-started,
        outcome:cancelled ? 'cancelled' : process.exitCode ? 'error' : 'ok'})
  })
