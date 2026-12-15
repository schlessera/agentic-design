import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  fchmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod/v4'

const selectionSchema = z.strictObject({
  agents: z.array(z.enum(['codex', 'claude', 'pi', 't3', 'other'])),
  skills: z.array(z.enum(['design', 'explore', 'review', 'refine', 'deliver'])),
  mode: z.enum(['manual', 'auto', 'required']),
  feedback: z.enum(['manual', 't3', 'pi']),
})
export type Selection = {
  agents: string[]
  skills: string[]
  mode: 'manual' | 'auto' | 'required'
  feedback: 'manual' | 'pi' | 't3'
}
export type Targets = {
  files: Record<string, string>
  blocks: Record<string, string>
  settings?: { autoDesign: boolean; mandatory?: boolean }
}
type Scope = 'project' | 'global'
type File = { text: string; mode: number } | null
const manifest = '.agentic-design/onboarding.json'
const begin = '<!-- agentic-design-onboarding:begin -->'
const end = '<!-- agentic-design-onboarding:end -->\n'
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const digest = z.string().regex(/^[0-9a-f]{64}$/)
const setting = z.strictObject({ original: z.boolean().nullable(), applied: z.boolean() }).optional()
const receipt = z.strictObject({
  version: z.literal(1),
  scope: z.enum(['project', 'global']),
  selection: selectionSchema,
  files: z.record(z.string(), digest),
  blocks: z.record(
    z.string(),
    z.strictObject({
      digest,
      padding: z.enum(['', '\n', '\n\n']),
      created: z.boolean(),
    }),
  ),
  settings: z
    .strictObject({
      profile: digest.optional(),
      created: z.boolean(),
      autoDesign: setting,
      mandatory: setting,
    })
    .optional(),
})
type Receipt = z.infer<typeof receipt>

// Paths in a checked-in receipt are untrusted, even on uninstall. Only the
// caller chooses the root, scope and personal settings directory.
function checkPaths(scope: Scope, { files, blocks }: { files: object; blocks: object }) {
  const dirs = ['.agents/skills', '.claude/skills', scope === 'global' ? '.pi/agent/skills' : '.pi/skills']
  const guides =
    scope === 'global'
      ? ['.agents/AGENTS.md', '.codex/AGENTS.md', '.claude/CLAUDE.md', '.pi/agent/AGENTS.md']
      : ['AGENTS.md', 'CLAUDE.md']
  for (const path of Object.keys(files)) {
    if (
      !dirs.some(
        (dir) =>
          path.startsWith(dir + '/') &&
          /^agentic-design(?:-explore|-review|-refine|-deliver)?\/SKILL\.md$/.test(path.slice(dir.length + 1)),
      )
    )
      throw new Error('Unexpected skill destination in onboarding plan')
  }
  for (const path of Object.keys(blocks))
    if (!guides.includes(path)) throw new Error('Unexpected instruction destination in onboarding plan')
}

function profile(root: string) {
  const path = process.env.DESIGN_HOME || join(root, '.local/share/agentic-design')
  if (!isAbsolute(path)) throw new Error('Set DESIGN_HOME to an absolute directory')
  // A temporary HOME under macOS /var can have the physical root /private/var.
  const home = process.env.HOME
  if (home && resolve(path).startsWith(resolve(home) + sep) && realpathSync(home) === root)
    return join(root, relative(home, path))
  return resolve(path)
}

function parse(file: File, scope: Scope, root: string) {
  if (!file) return null
  let state: Receipt
  try {
    state = receipt.parse(JSON.parse(file.text))
  } catch {
    throw new Error('Invalid onboarding record in ' + manifest)
  }
  if (state.scope !== scope) throw new Error('Different installation scope in ' + manifest)
  checkPaths(scope, state)
  if (
    scope === 'global' &&
    state.settings &&
    (state.settings.profile !== hash(profile(root)) || state.settings.mandatory)
  )
    throw new Error('Use the original DESIGN_HOME to manage this global installation')
  return state
}

// Reject links along the entire managed portion of a path. Missing directories
// are created only after confirmation, one at a time.
function parents(root: string, path: string, create = false) {
  const parts = relative(root, dirname(path)).split(sep).filter(Boolean)
  let dir = root
  for (const part of ['', ...parts]) {
    dir = join(dir, part)
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat && part) {
      if (!create) return
      mkdirSync(dir, { mode: 0o700 })
    } else if (!stat?.isDirectory()) throw new Error('Expected an ordinary directory at ' + dir)
  }
}

function read(root: string, path: string): File {
  parents(root, path)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return null
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Expected a regular file up to 1 MiB at ' + path)
  const raw = readFileSync(path)
  const text = raw.toString()
  if (text.includes('\0') || !raw.equals(Buffer.from(text))) throw new Error('Expected UTF-8 text at ' + path)
  return { text, mode: stat.mode & 0o777 }
}

function unchanged(root: string, path: string, expected: File) {
  const actual = read(root, path)
  if (actual?.text !== expected?.text || actual?.mode !== expected?.mode)
    throw new Error(path + ' changed since preview. Review a new plan.')
}

function replace(root: string, path: string, before: File, after: File) {
  unchanged(root, path, before)
  if (!after) return unlinkSync(path)
  parents(root, path, true)
  const tmp = join(dirname(path), '.agentic-design-' + randomUUID())
  const fd = openSync(tmp, 'wx', 0o600)
  let renamed = false
  try {
    try {
      writeFileSync(fd, after.text)
      fchmodSync(fd, after.mode)
    } finally {
      closeSync(fd)
    }
    unchanged(root, path, before)
    if (before) {
      renameSync(tmp, path)
      renamed = true
    } else linkSync(tmp, path) // Never replace a file another installer just created.
  } finally {
    if (!renamed) unlinkSync(tmp)
  }
}

export function installed(root: string, scope: Scope): Selection | null {
  root = realpathSync(root)
  return parse(read(root, join(root, manifest)), scope, root)?.selection ?? null
}

function conflict(name: string): never {
  throw new Error('Existing or edited content in ' + name + '. Review it before changing this installation.')
}

// Keep unrelated fields byte-for-byte, including numbers too large for JS.
// JSON.parse validates the document. Split only at top-level commas outside strings.
function settingsDocument(text: string, name: string) {
  const members = new Map<string, string>()
  const start = text.indexOf('{') + 1
  let cursor = start,
    depth = 0
  function member(raw: string) {
    const key = Object.keys(JSON.parse('{' + raw + '}'))[0]
    if (key === undefined || members.has(key)) throw new Error()
    members.set(key, raw)
  }
  try {
    const data = JSON.parse(text)
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error()
    for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\],]/g)) {
      const token = match[0]
      if (token === '{' || token === '[') depth++
      if (token === '}' || token === ']') depth--
      if (depth === 1 && token === ',') {
        member(text.slice(cursor, match.index))
        cursor = match.index + 1
      }
    }
    const tail = text.slice(cursor, text.lastIndexOf('}')).trimEnd()
    if (tail) member(tail)
    const closing = text.slice(cursor + tail.length)
    return {
      get(key: string): boolean | null {
        if (!members.has(key)) return null
        if (typeof data[key] !== 'boolean') throw new Error('Expected boolean ' + key + ' in ' + name)
        return data[key]
      },
      set(key: string, value: boolean | null) {
        data[key] = value
        if (value === null) members.delete(key)
        else
          members.set(
            key,
            members.get(key)?.replace(/(?:true|false)(\s*)$/, String(value) + '$1') ??
              '\n  "' + key + '": ' + value,
          )
      },
      render: () => text.slice(0, start) + [...members.values()].join(',') + closing,
      empty: () => !members.size,
    }
  } catch {
    throw new Error('Expected a valid JSON object with unique keys in ' + name)
  }
}

export function plan(root: string, scope: Scope, selection: Selection | null, targets: Targets) {
  root = realpathSync(root)
  const global = scope === 'global'
  const personal = global ? profile(root) : undefined
  const settings = global ? '$DESIGN_HOME/settings.json' : '.agentic-design/project.json'
  const observations: { base: string; path: string; before: File }[] = []
  const changes: { base: string; path: string; before: File; after: File; name: string; diff: string }[] = []
  function observe(name: string) {
    const outside = name === settings && personal
    const path = outside ? join(outside, 'settings.json') : join(root, name)
    const base = outside && !path.startsWith(root + sep) ? '/' : root
    const before = read(base, path)
    observations.push({ base, path, before })
    function change(next: string | null, oldLines = before?.text || '', newLines = next || '') {
      if (next === (before?.text ?? null)) return
      if (next !== null && (Buffer.byteLength(next) > 1024 * 1024 || next.includes('\0')))
        throw new Error('Expected text up to 1 MiB at ' + name)
      const after = next === null ? null : { text: next, mode: before?.mode ?? (global ? 0o600 : 0o644) }
      const mark = (s: string, prefix: string) =>
        s &&
        s
          .replace(/\n$/, '')
          .split('\n')
          .map((l) => prefix + l + '\n')
          .join('')
      const diff =
        '--- ' +
        (before ? name : '/dev/null') +
        '\n+++ ' +
        (after ? name : '/dev/null') +
        '\n' +
        mark(oldLines, '-') +
        mark(newLines, '+')
      changes.push({ base, path, name, before, after, diff })
    }
    return { before, change }
  }

  const record = observe(manifest)
  const old = parse(record.before, scope, root)
  if (!selection && !old) return { files: [], diff: '', mandatory: false, apply() {} }
  if (!selection) targets = { files: {}, blocks: {} }
  checkPaths(scope, targets)
  const next: Receipt = {
    version: 1,
    scope,
    selection: selectionSchema.parse(selection ?? old?.selection),
    files: {},
    blocks: {},
  }
  const names = (a: object = {}, b: object) => [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
  for (const name of names(old?.files, targets.files)) {
    const { before, change } = observe(name)
    if (before && hash(before.text) !== old?.files[name]) conflict(name)
    const text = targets.files[name] ?? null
    if (text !== null) next.files[name] = hash(text)
    change(text)
  }
  for (const name of names(old?.blocks, targets.blocks)) {
    const { before, change } = observe(name)
    const text = before?.text ?? ''
    const owned = old?.blocks[name]
    const offset = text.indexOf(begin)
    const stop = text.indexOf(end)
    let prefix = text,
      suffix = '',
      previous = ''
    let padding: '' | '\n' | '\n\n' = !text || text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n'
    if (owned && before) {
      if (offset < 0 || stop < offset || text.lastIndexOf(begin) !== offset || text.lastIndexOf(end) !== stop)
        conflict(name)
      previous = text.slice(offset, stop + end.length)
      prefix = text.slice(0, offset)
      if (hash(previous) !== owned.digest) conflict(name)
      padding = prefix.endsWith(owned.padding) ? owned.padding : ''
      prefix = prefix.slice(0, prefix.length - padding.length)
      suffix = text.slice(stop + end.length)
    } else if (offset >= 0 || text.includes(end.trim())) conflict(name)
    const body = targets.blocks[name]
    if (body === undefined) {
      const rest = prefix + (prefix && !prefix.endsWith('\n') && suffix ? '\n' : '') + suffix
      change(rest || (owned?.created || !before ? null : ''), previous, '')
      continue
    }
    const section = begin + '\n' + body.trimEnd() + '\n' + end
    next.blocks[name] = { digest: hash(section), padding, created: !before || !!owned?.created }
    change(prefix + padding + section + suffix, previous, section)
  }

  let mandatory = false
  if (old?.settings || targets.settings) {
    const { before, change } = observe(settings)
    const doc = settingsDocument(before?.text ?? '{\n}\n', settings)
    const previous = old?.settings
    const fields: NonNullable<Receipt['settings']> = {
      ...(personal && { profile: hash(personal) }),
      created: previous?.created ?? !before,
    }
    let removed = '',
      added = ''
    for (const key of ['autoDesign', 'mandatory'] as const) {
      const owned = previous?.[key]
      const wanted = targets.settings?.[key]
      if (wanted === undefined && !owned) continue
      if (global && key === 'mandatory') throw new Error('Mandatory inspection is a project setting')
      const current = doc.get(key)
      if (owned && owned.applied !== current) conflict(settings + ' (' + key + ')')
      const original = owned ? owned.original : current
      // Onboarding may opt into a mandate but cannot revoke a project mandate.
      const desired = key === 'mandatory' && original ? true : (wanted ?? original)
      if (desired !== original && desired !== null) fields[key] = { original, applied: desired }
      if (current !== desired) {
        if (current !== null) removed += key + ' = ' + current + '\n'
        if (desired !== null) added += key + ' = ' + desired + '\n'
        doc.set(key, desired)
      }
    }
    mandatory = !global && doc.get('mandatory') === true
    if (fields.autoDesign || fields.mandatory || (global && targets.settings)) next.settings = fields
    change(fields.created && doc.empty() ? null : doc.render(), removed, added)
  }
  record.change(selection ? JSON.stringify(next, null, 2) + '\n' : null)
  return {
    files: changes.map((e) => e.name),
    diff: changes.map((e) => e.diff).join(''),
    mandatory,
    apply() {
      if (personal && profile(root) !== personal) throw new Error('DESIGN_HOME changed since preview')
      for (const f of observations) unchanged(f.base, f.path, f.before)
      const completed: typeof changes = []
      try {
        for (const edit of changes) {
          replace(edit.base, edit.path, edit.before, edit.after)
          completed.push(edit)
        }
      } catch (error) {
        const failures = []
        for (const f of completed.reverse()) {
          try {
            replace(f.base, f.path, f.after, f.before)
          } catch {
            failures.push(f.name)
          }
        }
        if (failures.length)
          throw new Error('Could not roll back ' + failures.join(', ') + '. Review manually.', { cause: error })
        throw error
      }
    },
  }
}
