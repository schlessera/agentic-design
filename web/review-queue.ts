import type { StateCase } from '../sdk/client'

export function reviewQueue(cases: StateCase[]) {
  const groups = [
    { label: 'failed', cases: [] as StateCase[] },
    { label: 'missing', cases: [] as StateCase[] },
    { label: 'changed', cases: [] as StateCase[] },
    { label: 'unchecked', cases: [] as StateCase[] },
  ]
  for (const item of cases) {
    if (item.status === 'ready') continue
    const index = item.status === 'failed' ? 0 : item.status === 'missing' ? 1 : item.history?.length ? 2 : 3
    groups[index].cases.push(item)
  }
  return groups.filter(group => group.cases.length)
}
