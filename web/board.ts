import type { ComparisonSettings, Reference, Revision, StateCase, Task, Theme, View } from '../sdk/client'
import { selectedPreview } from '../sdk/explorer.ts'
import { current } from './labels'

export function activeRevisions(task: Task) {
  return task.revisions.filter(r => r.role !== 'implementation' && (!r.caseId || r.status === 'ready') && !r.superseded && (!current(r) || task.baseline !== false))
}

/** The designs that a reviewer can open and refer to. */
export function visibleRevisions(task: Task) {
  return activeRevisions(task).filter(r => r.status === 'ready' || (r.refreshed && r.status === 'pending'))
}

export function roundOf(revision: Revision) {
  return Number(revision.label.match(/^\d+/)?.[0] ?? 1)
}

export function groups(task: Task) {
  const groups = new Map<number, Revision[]>()
  for (const r of activeRevisions(task)) {
    if (current(r)) continue
    const key = task.options?.archive ? 1 : roundOf(r)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(r)
  }
  return [...groups.entries()].sort(([a],[b]) => a - b).map(([number, items]) => ({
    number, items: items.sort((a,b) => a.label.localeCompare(b.label)),
  }))
}

export function nickname(r: Revision) {
  return current(r) ? 'Current UI' : r.label
}

// Layout is in CSS pixels. Zoom is applied after sizing each embedded document.
export interface Tile {
  key: string
  row: number
  left: number
  top: number
  width: number
  height: number
  revision?: Revision
  state?: StateCase
  view: View
  theme?: Theme
  url?: string
  label: string
  title?: string
  detail?: string
  baseline?: boolean
  original?: boolean
  step?: string
  missingStep?: boolean
  selectedStory?: string
  selectionWarning?: string
}

export function settings(task: Task, pageId?: string) {
  const archive = task.options?.archive
  const page = archive?.pages?.find(p => p.revisionId === pageId)
  const width = task.viewSettings?.width || (archive ? page?.contentWidth || 1024 : 390)
  return {
    width,
    height: task.viewSettings?.height || (archive ? Math.min(1440,Math.round(width * 0.7)) : 640),
    view: task.view || 'component' as View,
    theme: task.viewSettings?.theme,
    sync: task.viewSettings?.sync ?? true,
    step: task.viewSettings?.selection ? '' : task.viewSettings?.step || '',
  }
}

/** The settings to change so that the canvas shows what a reference was made from. */
export function restoreView(task: Task, ref: Pick<Reference, 'revisionId'|'observationId'|'view'|'step'>, comparison?: ComparisonSettings) {
  const observation = task.revisions.find(r => r.id === ref.revisionId)?.observations.find(o => o.id === ref.observationId)
  const view = observation?.view ?? ref.view
  const step = observation?.step ?? ref.step ?? comparison?.step ?? ''
  const width = observation?.width ?? comparison?.width
  const height = observation?.height ?? comparison?.height
  const theme = observation?.theme ?? comparison?.theme
  const now = settings(task)
  const changed = view && view !== now.view || step !== now.step ||
    width && width !== now.width || height && height !== now.height || theme && theme !== now.theme
  return { view, step, changes: changed ? { view, step, width, height, theme, selection: step ? null : undefined } : undefined }
}

export function stepUrl(r: Revision, view: View, step?: string) {
  const source = previewUrl(view === 'screen' ? r.screenUrl : r.url)
  if (!step) return source
  const entry = r.catalog?.find(item => item.id === step)
  const path = view === 'screen' ? entry?.screenPath : entry?.path
  const root = previewUrl(r.url)
  if (!root || !path) return
  try {
    const url = new URL(path, root)
    if (url.origin === new URL(root).origin) return url.href
  } catch {
    // Missing or malformed steps must not be presented as a matched view.
  }
}

export function previewUrl(path?: string) {
  if (!path) return
  try {
    const url = new URL(path, location.href)
    if (url.origin !== location.origin && ['http:', 'https:'].includes(url.protocol)) return url.href
  } catch {
    // An unresolvable preview is a visible gap. Never use a same-origin fallback.
  }
}

// A narrow canvas wraps a long comparison while keeping its logical round,
// references and synchronized interactions together.
export function layout(task: Task, available: number) {
  const { width, height } = settings(task)
  const offset = Number(task.baseline !== false && task.revisions.some(r => current(r) && !r.superseded))
    + Number(!!task.integration?.original)
  const rounds = groups(task)
  const columns = !available || available > 680 ? Infinity : rounds.some(g => g.items.length + offset > 4) ? 3 : 2
  const stride = height + Math.max(300, width * 0.7)
  let top = 0
  const starts = rounds.map(({items}) => {
    const start = top
    top += stride * Math.max(1, Math.ceil((items.length + offset) / columns))
    return start
  })
  return { columns, stride, starts, rounds }
}

export function exploration(task: Task, active: number, grid = layout(task, 0)): Tile[] {
  const { width, height, view, theme, step } = settings(task)
  const { revisions, baseline } = task
  const gap = 48
  const base = baseline !== false && revisions.find(r => current(r) && !r.superseded)
  const original = task.integration?.original
  const tiles: Tile[] = []
  function add(row: number, col: number, r?: Revision) {
    const isCurrent = r && current(r)
    const source = r && stepUrl(r,view,step)
    const selected = task.viewSettings?.selection
    const restore = selected && !task.options?.archive && (selected.explorer === 'app' ? view === 'screen' : view === 'component')
      ? selectedPreview(source, r?.catalog ?? [], selected) : undefined
    tiles.push({
      key: r?.id ?? 'first-alternative', revision: r, row,
      left: (col % grid.columns) * (width + gap),
      top: (grid.starts[row] ?? 0) + Math.floor(col / grid.columns) * grid.stride,
      width, height, view, theme, baseline: isCurrent, label: r ? task.options?.archive ? r.title ?? r.label : nickname(r) : '1a',
      title: task.options?.archive ? undefined : r?.title, detail: r?.refreshed && r.status === 'pending' ? 'Awaiting review' : r?.intent,
      selectedStory: restore && !restore.warning ? selected?.story : step || undefined,
      step: step || undefined, missingStep: !!step && !source && (r?.status === 'ready' || r?.refreshed),
      selectionWarning: restore?.warning,
      url: r?.status === 'ready' || (r?.refreshed && r.status === 'pending') ? restore?.url ?? source : undefined,
    })
  }
  if (base) add(active, 0, base)
  if (original) {
    const url = previewUrl(step
      ? original.cases.find(c => c.story === step && (c.view ?? 'component') === view)?.url
      : view === 'screen' ? original.screenUrl : original.url)
    tiles.push({
      key: 'original-' + original.revisionId, row: active, left: base ? width + gap : 0, top: grid.starts[active] ?? 0,
      width, height, view, theme, baseline: true, original: true, label: 'Original ' + original.label, url,
      detail: 'Approved standalone design', step:step || undefined, missingStep:!!step && !url,
    })
  }
  const rounds = grid.rounds
  const offset = tiles.length
  if (!rounds.length && !task.options?.archive) add(0, offset)
  rounds.forEach(({ items }, row) => items.forEach((r, col) => add(row, col + offset, r)))
  return tiles
}

export function stateTiles(task: Task, cols = 3): Tile[] {
  const cases = task.cases ?? []
  const defaults = settings(task)
  // Columns stay put when the evidence or underlying revision changes.
  const spans = Array.from({length: cols}, (_, col) => Math.max(0,
    ...cases.filter((_, n) => n % cols === col).map(c => c.width || defaults.width)))
  let top = 0
  let rowHeight = 0
  return cases.map((c, i) => {
    const row = Math.floor(i / cols)
    if (i > 0 && i % cols === 0) {
      top += rowHeight + 260
      rowHeight = 0
    }
    const width = c.width || defaults.width
    const height = c.height || defaults.height
    const col = i % cols
    const left = spans.slice(0, col).reduce((x, w) => x + w + 62, 0) + (spans[col] - width) / 2
    rowHeight = Math.max(rowHeight, height)
    const revision = task.revisions.find(r => r.id === (c.revisionId || task.lockedId))
    const theme = c.theme ?? defaults.theme
    return {
      key: c.id, state: c, revision, row, left, top, width, height, view: c.view ?? 'component', theme,
      label: c.title, detail: [width + ' × ' + height, theme, c.view].filter(Boolean).join(' · '),
      url: previewUrl(c.url),
    }
  })
}
