import type { Task, Revision } from '../sdk/client'

export const hostNames = { t3: 'Codex · T3 Code', pi: 'Pi', cli: 'CLI' }
export const evidenceLabels = {
  capture: 'Live capture', render: 'Render', replay: 'Replay', unavailable: 'Image unavailable',
}

export function project(task: Task) {
  if (task.standalone && task.name) return task.name
  return task.checkout.split('/').filter(Boolean).pop() || task.checkout
}

export function title(story: string) {
  return story.split('--').map(part => part.replaceAll('-', ' ').replace(/^./, c => c.toUpperCase()))
}

export function current(rev: Revision) {
  return rev.label === 'Current'
}

export function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
