import metadata from '../package.json' with { type: 'json' }
import { latest, newer } from './network-install.ts'
import { json } from './network-transport.ts'

export type ReleaseInfo = {
  available?: string
  notes?: string
  url?: string
  checkedAt: number
  error?: string
}

const repo = 'schlessera/agentic-design'
const website = 'https://github.com/' + repo
const api = 'https://api.github.com/repos/' + repo
const pageSize = 20

async function github(path: string, signal: AbortSignal) {
  const url = api + path
  const response = await fetch(url, { signal, redirect: 'error', headers: { 'User-Agent': 'Agentic-Design' } })
  if (!response.ok || !response.body || (response.url && response.url !== url)) {
    await response.body?.cancel()
    return
  }
  // The comparison endpoint also returns patches. Only commit subjects are displayed.
  return json(response.body, 2 * 1024 * 1024)
}

function plain(value: string, limit: number) {
  const text = value.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').trim()
  return text.length <= limit ? text : text.slice(0, limit - 1).trimEnd() + '…'
}

async function releaseNotes(version: string, signal: AbortSignal) {
  const tag = 'v' + version
  const release = await github('/releases/tags/' + tag, signal)
  if (release?.tag_name !== tag || release.draft !== false || release.prerelease !== false ||
      typeof release.body !== 'string') return

  // With no merged PRs GitHub's generated release body is just a comparison link.
  // Extract its stable tags and build a fixed API request. Never follow a URL in notes.
  const body = release.body.trim()
  const marker = '**Full Changelog**: ' + website + '/compare/'
  const at = body.lastIndexOf(marker)
  const range = at < 0 ? null : /^v([\d.]{5,32})\.\.\.v([\d.]{5,32})$/.exec(body.slice(at + marker.length))
  const notes = plain(range ? body.slice(0, at) : body, 4000)
  if (notes) return notes
  if (!range || range[2] !== version || !newer(version, range[1])) return
  const comparison = await github('/compare/' + range[0] + '?per_page=' + pageSize + '&page=1', signal)
  if (!Array.isArray(comparison?.commits)) return
  const items: string[] = []
  for (const entry of comparison.commits.slice(0, pageSize)) {
    if (entry?.parents?.length > 1 || typeof entry?.commit?.message !== 'string') continue
    const subject = plain(entry.commit.message.split(/[\r\n]/, 1)[0], 180)
    if (subject) items.push('• ' + subject)
  }
  return items.join('\n') || undefined
}

async function discover(): Promise<ReleaseInfo> {
  const signal = AbortSignal.timeout(5000)
  try {
    const available = await latest(signal)
    if (!newer(available, metadata.version)) return { available, checkedAt: Date.now() }
    // An unavailable changelog cannot invalidate a verified npm release.
    const notes = await releaseNotes(available, signal).catch(() => undefined)
    return { available, notes, url: website + '/releases/tag/v' + available, checkedAt: Date.now() }
  } catch {
    return { checkedAt: Date.now(), error: 'Could not check npm for updates. Try again shortly.' }
  }
}

export class ReleaseFeed {
  private cached?: ReleaseInfo
  private checking?: Promise<ReleaseInfo>

  async check(force = false): Promise<ReleaseInfo> {
    if (this.checking) return this.checking
    if (!force && this.cached) {
      const { error, url, notes, checkedAt } = this.cached
      const minutes = error ? 1 : url && !notes ? 5 : 30
      if (Date.now() - checkedAt < minutes * 60_000) return this.cached
    }
    this.checking = discover().then(info => this.cached = info).finally(() => { this.checking = undefined })
    return this.checking
  }
}
