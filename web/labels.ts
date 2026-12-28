import type { Reference, Revision, Task } from '../sdk/client'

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

export function describeRevision(revision?: Revision) {
  return revision?.superseded ? revision.label + ' · earlier' : revision?.label
}

/** Whether a reference belongs to a related task, not to this one. */
export function external(task: Task, ref: Reference) {
  return !!ref.taskId && ref.taskId !== task.id && ref.taskId !== task.worker?.taskId
}

export function describe(task: Task, ref: Reference) {
  const revision = task.revisions.find(r => r.id === ref.revisionId)
  const step = ref.step && (revision?.catalog?.find(item => item.id === ref.step)?.title || ref.step)
  return [external(task, ref) ? ref.taskId?.slice(0, 6) : '', describeRevision(revision) ?? ref.label, step, ref.region]
    .filter(Boolean).join(' · ')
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
