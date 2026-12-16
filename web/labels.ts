import type { Task, Revision } from '../sdk/client'

export const hostNames = { t3: 'Codex · T3 Code', pi: 'Pi', cli: 'CLI' }
export const evidenceLabels = {
  capture: 'Live capture', render: 'Render', replay: 'Replay', unavailable: 'Image unavailable',
}

export function project(task: Pick<Task, 'standalone'|'name'|'checkout'>) {
  if (task.standalone && task.name) return task.name
  return task.checkout.split('/').filter(Boolean).pop() || task.checkout
}

export function title(story: string) {
  return story.split('--').map(part => part.replaceAll('-', ' ').replace(/^./, c => c.toUpperCase()))
}

export function current(rev: Revision) {
  return rev.label === 'Current'
}

// Current project settings can differ from the build behind a saved preview.
export function builtOn(task: Task, revision?: Revision) {
  if (!revision || !['ready', 'pending', 'superseded'].includes(revision.status)) return
  if (revision.buildServer) return revision.buildServer
  if (task.previewBuild) return task.worker?.name ?? 'the checkout machine'
}

export function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
