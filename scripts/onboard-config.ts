import { execFile, execFileSync } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { chromium } from 'playwright'
import metadata from '../package.json' with { type: 'json' }
import { discover } from '../adapters/explorers/discover.ts'
import { installed, plan } from './onboard-files.ts'
import { commandTimer, runSync } from './network-transport.ts'
import type { Selection, Targets } from './onboard-files.ts'

const execFileAsync = promisify(execFile)

export const version = metadata.version
export const binary = process.env.DESIGN_BIN || 'design'
const runtime = fileURLToPath(new URL('../', import.meta.url))
export const agents = {
  codex: 'Codex',
  t3: 'Codex in T3 Code',
  claude: 'Claude Code',
  pi: 'Pi',
  other: 'Other / AGENTS.md',
}
export const skills = {
  design: 'Start or resume a design',
  explore: 'Compare alternatives',
  review: 'Inspect renders and states',
  refine: 'Refine a direction',
  deliver: 'Verify a patch',
}
export const modes = {
  manual: 'Only on request',
  auto: 'Inspect UI changes automatically',
  required: 'Require inspection before delivery',
}
export const feedback = { manual: 'Pick up saved requests on demand', t3: 'T3 Code listener', pi: 'Pi session' }
export type Scope = 'project' | 'global'

export function projectRoot() {
  const cwd = realpathSync(process.cwd())
  try {
    return realpathSync(
      runSync('git','rev-parse',2,() =>
        execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: 'pipe' })).trimEnd(),
    )
  } catch {
    return cwd
  }
}

export function available(name: string) {
  return (process.env.PATH || '').split(delimiter).some((dir) => {
    if (!dir) return false
    const path = resolve(dir, name)
    try {
      accessSync(path, constants.X_OK)
      return statSync(path).isFile()
    } catch {
      return false
    }
  })
}

export function suggestedAgents(root: string) {
  const result = []
  if (available('t3')) result.push('t3')
  else if (available('codex') || existsSync(join(root, '.agents'))) result.push('codex')
  if (available('claude') || existsSync(join(root, '.claude'))) result.push('claude')
  if (available('pi') || existsSync(join(root, '.pi'))) result.push('pi')
  return result.length ? result : ['codex']
}

function name(skill: string) {
  return skill === 'design' ? 'agentic-design' : 'agentic-design-' + skill
}

export function validate(selection: Selection, scope: Scope) {
  const { agents: hosts, skills: enabled, mode, feedback: host } = selection
  const valid = (keys: string[], choices: object) =>
    Array.isArray(keys) && keys.every((k) => typeof k === 'string' && Object.hasOwn(choices, k))
  if (
    !valid(hosts, agents) ||
    !hosts.length ||
    !valid(enabled, skills) ||
    !Object.hasOwn(modes, mode) ||
    !Object.hasOwn(feedback, host)
  )
    throw new Error('Invalid onboarding selection. See design init --help.')
  if (mode === 'required' && scope === 'global')
    throw new Error('Required inspection is a project setting. Choose --project or use --mode auto.')
  if (host !== 'manual' && !hosts.includes(host))
    throw new Error('Include ' + host + ' in --agents to select its feedback listener.')
}

function guidance(sel: Selection, dir: string, scope: Scope) {
  const paths = sel.skills.map(
    (key) => '- ' + key + ' — `' + (scope === 'global' ? '~/' : '') + dir + '/' + name(key) + '/SKILL.md`',
  )
  const activation =
    sel.mode === 'manual'
      ? 'Use Agentic Design for explicit design requests and saved feedback. Check for an overriding project mandate.'
      : 'For UI changes, including data or copy that affects a screen, check the effective `policy.get` and inspect the affected render before delivery.'
  const lines = [
    '## Agentic Design',
    '',
    activation,
    'Run `design` from the checkout root or, when permitted, `npx --yes @schlessera/agentic-design@' +
      version +
      '`.',
    "Use `design call task.list '{}'` from this checkout to match the brief. Use the supplied task ID when known. Resolve ambiguity with the reviewer.",
    'For a new design run `design discover .` and, with permission to execute project code, `design open . --trust`.',
    'Read `task.get` and `policy.get`. Use `design call OPERATION -` with JSON on stdin or the equivalent design MCP tool.',
    'Use the active claim for bound tasks. Edit only reserved drafts, inspect the actual renders and preserve reviewer choices.',
    'For a routine visual check, inspect Current via `evidence.read`, then record `policy.inspect`. Report missing evidence.',
    'Applying changes or publishing requires separate authorization.',
  ]
  if (sel.mode === 'required') lines.push('A required review must pass on current inputs before delivery.')
  if (sel.feedback !== 'manual')
    lines.push(
      'For automatic feedback, the reviewer can run `design connect ' +
        sel.feedback +
        '` in this checkout. Connecting can start paid turns.',
    )
  if (paths.length) lines.push('', 'Read the relevant workflow when needed.', ...paths)
  return lines.join('\n')
}

export function targets(sel: Selection, scope: Scope): Targets {
  validate(sel, scope)
  const global = scope === 'global'
  const files: Record<string, string> = {}
  const blocks: Record<string, string> = {}
  // Pi also searches .agents/skills. Share one copy with Codex in mixed projects.
  const shared = sel.agents.some((a) => ['codex', 't3', 'other'].includes(a))
  for (const agent of sel.agents) {
    const claude = agent === 'claude'
    const pi = agent === 'pi'
    const piHome = global ? '.pi/agent' : '.pi'
    const dir = (claude ? '.claude' : pi && !shared ? piHome : '.agents') + '/skills'
    const file = claude
      ? global
        ? '.claude/CLAUDE.md'
        : 'CLAUDE.md'
      : !global
        ? 'AGENTS.md'
        : pi
          ? '.pi/agent/AGENTS.md'
          : agent === 'other'
            ? '.agents/AGENTS.md'
            : '.codex/AGENTS.md'
    blocks[file] = guidance(sel, dir, scope)
    for (const skill of sel.skills) {
      const entry = name(skill) + '/SKILL.md'
      files[dir + '/' + entry] = readFileSync(join(runtime, 'skills', entry), 'utf8')
    }
  }
  return {
    files,
    blocks,
    settings: {
      autoDesign: sel.mode !== 'manual',
      ...(sel.mode === 'required' ? { mandatory: true } : {}),
    },
  }
}

export async function frameworks(root: string) {
  const { packages } = await discover(root)
  return packages
    .filter((p) => p.framework !== 'unknown')
    .map((p) => [p.path, p.framework, ...p.explorers].join(' · '))
}

export function mcpServer() {
  // A managed release has no launcher of its own and is removed after later updates.
  // Register the original installation, which starts the active release.
  const root = process.env.DESIGN_LAUNCHER_ROOT || runtime
  // A cached npx installation can disappear. Register a pinned launcher instead.
  if (root.split('/').includes('_npx'))
    return { command: 'npx', args: ['--yes', '@schlessera/agentic-design@' + version, 'mcp'] }
  const wrapper = join(root, 'design.mjs')
  if (existsSync(wrapper)) return { command: process.execPath, args: [wrapper, 'mcp'] }
  return { command: process.env.DESIGN_LAUNCHER || binary, args: ['mcp'] }
}

export function hasChromium() {
  return existsSync(chromium.executablePath())
}

type Check = { name: string; status: 'ok' | 'warn' | 'error'; detail: string }
export async function diagnose(root: string, scope: Scope) {
  const service = JSON.parse(process.env.DESIGN_SERVICE_STATUS || 'null')
  const serviceRunning = !!service && service.releaseVersion === version && service.version === 1

  // Launch independent slow probes concurrently (Chromium, task.list, MCP, discovery)
  // while preserving the exact output order of `checks`.
  const chromiumProbe: Promise<Check> = (async () => {
    try {
      const browser = await chromium.launch({ headless: true, timeout: 10000 })
      try {
        return { name: 'Chromium', detail: browser.version(), status: 'ok' }
      } finally {
        await browser.close()
      }
    } catch {
      return {
        name: 'Chromium',
        detail: 'Run design setup and check the Playwright system libraries.',
        status: 'error',
      }
    }
  })()

  const tasksProbe: Promise<{ counts: { t3: number; pi: number }; failed: boolean }> = serviceRunning
    ? (async () => {
        const counts = { t3: 0, pi: 0 }
        try {
          const done = commandTimer('design', 'task.list', 3)
          let stdout: string
          try {
            stdout = (
              await execFileAsync(binary, ['call', 'task.list', '{}'], {
                timeout: 10000,
                maxBuffer: 32 << 20,
                encoding: 'utf8',
              })
            ).stdout
            done()
          } catch (error) {
            done(error)
            throw error
          }
          const tasks = JSON.parse(stdout)
          for (const t of tasks)
            if (t.connected && (scope === 'global' || t.checkout === root)) {
              if (t.host === 't3') counts.t3++
              if (t.host === 'pi') counts.pi++
            }
          return { counts, failed: false }
        } catch {
          return { counts, failed: true }
        }
      })()
    : Promise.resolve({ counts: { t3: 0, pi: 0 }, failed: false })

  // Listing tools exercises the installed worker without opening a task or
  // starting a design service. Give the worker a disposable, empty profile.
  const mcpProbe: Promise<Check> = (async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'design-doctor-'))
    const client = new Client({ name: 'agentic-design-doctor', version })
    try {
      const transport = new StdioClientTransport({
        command: binary,
        args: ['mcp'],
        stderr: 'ignore',
        env: { DESIGN_HOME: scratch, DESIGN_ROOT: runtime },
      })
      await client.connect(transport, { timeout: 10000 })
      const tools = await client.listTools(undefined, { timeout: 10000 })
      if (!tools.tools.some((t) => t.name === 'design_task_get')) throw new Error('Missing task tools')
      return {
        name: 'MCP',
        detail: tools.tools.length + ' local tools responding. Host registration is managed separately.',
        status: 'ok',
      }
    } catch {
      return {
        name: 'MCP',
        detail: 'Cannot start the local stdio server. Check design runtime and the Node installation.',
        status: 'error',
      }
    } finally {
      try {
        await client.close()
      } finally {
        rmSync(scratch, { recursive: true, force: true })
      }
    }
  })()

  const checkoutProbe: Promise<Check | null> =
    scope === 'project'
      ? (async () => {
          try {
            const matches = await frameworks(root)
            return {
              name: 'Checkout',
              detail:
                matches.join(', ').replace(/\p{C}/gu, ' ') ||
                'No supported UI detected. You can start a standalone design.',
              status: matches.length ? 'ok' : 'warn',
            }
          } catch {
            return {
              name: 'Checkout',
              detail: 'Could not inspect packages. Run design discover . for details.',
              status: 'warn',
            }
          }
        })()
      : Promise.resolve(null)

  const checks: Check[] = []
  function note(name: string, detail: string, status: Check['status'] = 'ok') {
    checks.push({ name, detail, status })
  }
  note('Node.js', process.version + ' · ' + process.platform + ' ' + process.arch)
  const hasGit = available('git')
  note('Git', hasGit ? 'Available' : 'Install Git to work in a checkout.', hasGit ? 'ok' : 'error')
  if (!available('python3')) note('Python', 'Install Python 3 for ZIP and session transfers.', 'warn')

  let selection: Selection | null = null
  const onboardingChecks: Check[] = []
  const flag = scope === 'global' ? ' --global' : ''
  try {
    selection = installed(root, scope)
    if (selection) {
      const changes = plan(root, scope, selection, targets(selection, scope))
      if (changes.mandatory && selection.mode !== 'required')
        onboardingChecks.push({
          name: 'Policy',
          detail: 'An existing project mandate requires inspection and takes priority.',
          status: 'warn',
        })
      if (changes.files.length)
        onboardingChecks.push({
          name: 'Onboarding',
          detail: 'Changes available. Review design update' + flag + ' --dry-run.',
          status: 'warn',
        })
      else
        onboardingChecks.push({
          name: 'Onboarding',
          detail: selection.agents.join(', ') + ' · ' + selection.skills.length + ' skills · ' + selection.mode,
          status: 'ok',
        })
    } else
      onboardingChecks.push({
        name: 'Onboarding',
        detail: 'Optional. Run design init' + flag + ' to install skills.',
        status: 'warn',
      })
  } catch (e) {
    onboardingChecks.push({
      name: 'Onboarding',
      detail: e instanceof Error ? e.message : 'Check managed files.',
      status: 'error',
    })
  }

  const [chromiumCheck, checkoutCheck, tasksResult, mcpCheck] = await Promise.all([
    chromiumProbe,
    checkoutProbe,
    tasksProbe,
    mcpProbe,
  ])

  checks.push(chromiumCheck)
  if (checkoutCheck) checks.push(checkoutCheck)
  checks.push(...onboardingChecks)

  const counts = tasksResult.counts
  if (!service) note('Service', 'Stopped. Starts on demand.')
  else if (!serviceRunning)
    note('Service', 'Version mismatch. Finish active work, run design stop, then restart.', 'error')
  else {
    note('Service', 'Running ' + version)
    if (tasksResult.failed) note('Tasks', 'Cannot inspect current listener status.', 'warn')
  }
  for (const host of ['t3', 'pi'] as const) {
    const chosen = selection?.feedback === host
    if (!chosen && !counts[host] && !selection?.agents.includes(host)) continue
    const ready = host === 'pi' ? available('pi') : available('mcp-remote')
    const how =
      host === 'pi'
        ? 'Install the Pi CLI.'
        : available('npx')
          ? 'Run design connect t3 and approve the npx prompt, or provide a proxy after --.'
          : 'Install mcp-remote or supply a stdio proxy after --.'
    const detail = counts[host]
      ? counts[host] + ' connected'
      : 'No active listener. ' + (ready ? 'Run design connect ' + host + '.' : how)
    note(agents[host], detail, chosen && !counts[host] ? 'warn' : 'ok')
  }
  checks.push(mcpCheck)
  return { version, root, scope, selection, checks, ok: !checks.some((c) => c.status === 'error') }
}
