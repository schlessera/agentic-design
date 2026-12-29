// Pairing grants only the workspace operations for the selected task.
// The CLI asks for confirmation through `design resume` before calling task.resume.
export type View = 'component' | 'screen'
export type Theme = 'light' | 'dark' | 'system'
export interface ComparisonSettings {
  view?: View
  width?: number
  height?: number
  theme?: Theme
  sync?: boolean
  step?: string
  selection?: import('./inspector.js').DesignSelection | null
}
export interface Reference {
  taskId?: string
  label?: string
  revisionId: string
  observationId?: string
  region?: string
  view?: View
  role?: 'preference' | 'constraint'
  step?: string
}
export interface ObservationContext extends Omit<ComparisonSettings, 'sync'> {
  caseId?: string
  story?: string
  region?: string
  step?: string
  steps?: import('./explorer.js').PreviewAction[]
  state?: object
}
export interface Observation extends ObservationContext {
  id: string
  kind: 'capture' | 'render' | 'unavailable' | 'replay'
  revisionId: string
}
export interface Revision {
  id: string
  role?: 'design' | 'implementation'
  label: string
  title?: string
  intent?: string
  parent?: string
  caseId?: string
  superseded?: boolean
  previousId?: string
  references?: Reference[]
  views?: View[]
  screenReview?: string
  simulated?: boolean
  framework?: string
  explorer?: string
  // Origin that built this revision. A project can change servers between attempts.
  buildServer?: string
  refreshed?: boolean
  catalog?: Story[]
  screenUrl?: string
  host?: Task['host']
  status: 'draft' | 'building' | 'pending' | 'ready' | 'interrupted' | 'failed' | 'rejected' | 'superseded'
  url?: string
  note?: string
  error?: string
  observations: Observation[]
}
export interface DesignEvent {
  originStatus?: 'pending'|'queued'|'waiting'|'retrying'|'paused'|'disconnected'
  duplicate?: boolean
  id: string
  view?: View
  comparison?: ComparisonSettings
  requestId: string
  kind: 'brief' | 'feedback' | 'question' | 'refine' | 'redirect' | 'verify' | 'recheck' | 'reconcile' | 'implement'
  reply?: {host: Task['host']; text: string}
  text: string
  revisionId?: string
  region?: string
  observationId?: string
  status: 'saved' | 'received' | 'acted'
  resultId?: string
  resultIds?: string[]
  references?: Reference[]
  count?: number
  caseId?: string
}
export interface Story {
  id: string
  title: string
  path: string
  screenPath?: string
  url?: string
  source?: string
}
export interface CaseInput extends Omit<ComparisonSettings, 'sync'> {
  id: string
  title: string
  story?: string
  steps?: import('./explorer.js').PreviewAction[]
  required?: boolean
}
export interface StateCase extends CaseInput {
  status: 'missing' | 'pending' | 'ready' | 'failed'
  url?: string
  revisionId?: string
  history: string[]
  observationId?: string
  note?: string
  error?: string
}
export interface MaterialInput {
  title?: string
  url?: string
  authorized?: boolean
  selector?: string
  open?: string
  width?: number
  height?: number
  theme?: Theme
  data?: string
  path?: string
}
export interface Material extends Omit<MaterialInput, 'authorized' | 'data'> {
  id: string
  title: string
  source: 'url' | 'file' | 'upload'
  measurement: 'observed' | 'inferred'
  uses: { revisionId: string; note: string }[]
  blocked?: number
  truncated?: boolean
}
export interface MaterialDetail {
  material: Material
  image: string
  structure: {
    tag: string
    role?: string
    text?: string
    depth: number
    rect: { x: number; y: number; width: number; height: number }
    styles: Record<string,string>
    state: Record<string,string>
  }[]
}
export interface WriteScope {
  kind: 'story' | 'component' | 'feature' | 'shared'
  paths: string[]
  packages?: string[]
  roles?: ('source'|'story'|'test'|'style'|'asset'|'config')[]
  allEdits?: boolean
  exclude?: string[]
  story?: string
}
export interface ImplementationRequest {
  requestId: string
  revisionId: string
  scope?: WriteScope
  scopeReason?: string
  maxAttempts?: number
  minutes?: number
}
export interface Implementation extends ImplementationRequest {
  status: 'queued' | 'implementing' | 'candidate' | 'verifying' | 'blocked' | 'verified' | 'cancelled' | 'stale'
  scope: WriteScope
  candidateId?: string
  cases: StateCase[]
  patchId?: string
  planId?: string
  runId?: string
  checkIds?: string[]
  checks?: {id: string | null; status: string}[]
  deadlineMs?: number
  /** Set while an agent's question is open. The time limit does not run. */
  pausedAtMs?: number
  spentCents?: number
  repairNote?: string
  attempts: number
  maxAttempts: number
  gaps?: string[]
  rationale?: string
  review?: {required: boolean; passed?: boolean; note?: string}
}
export interface Task {
  implementationVersion?: number
  implementation?: Implementation
  preparedPatch?: Pick<Patch,'revisionId'|'patchId'|'candidateId'|'planId'|'checkIds'>
  autoDelivery?: boolean
  id: string
  // Use id for workspace calls. Only the worker's local CLI uses worker.taskId.
  worker?: { id: string; name: string; taskId: string; online: boolean; allowApply: boolean }
  // Configured destination for new preview builds. The checkout still owns delivery.
  previewBuild?: { server: string; profile: string }
  previewBuildError?: string
  inputScope?: {
    kind: 'static' | 'package' | 'workspace'
    roots: string[]
    omitted?: string[]
    filters: string[]
  }
  checkout: string
  host: 't3' | 'pi' | 'cli'
  sessionId: string
  mode: 'persistent' | 'temporary'
  connected: boolean
  nextAction?: 'host.reconnect'
  offerCount?: number
  transferred?: boolean
  policy: 'reported' | 'verified'
  delegation: 'agent' | 'host' | 'user' | 'none'
  decision: 'agent' | 'reviewer'
  reserved: boolean
  permissions: string[]
  name?: string
  execution?: string
  standalone?: boolean
  materials?: Material[]
  url?: string
  options?: { package?: string; fullProject?: boolean; writeScope?: WriteScope; publicResearch?: boolean; archive?: {
    gaps?: string[]
    pages?: {path:string; revisionId?: string; contentWidth?:number; gaps:string[]}[]
  }}
  reconciliation?: Reconciliation
  integration?: {
    revisionId?: string
    sourceTaskId?: string
    targetTaskId?: string
    active?: boolean
    missing?: boolean
    awaitingVerification?: boolean
    patchId?: string
    lastPatchId?: string
    original?: { revisionId: string; label: string; url: string; screenUrl?: string; cases: StateCase[] }
  }
  baseline?: boolean
  lockedId?: string
  partLocks?: Reference[]
  pendingLock?: { revisionId: string; region?: string; stale?: boolean; replacementId?: string }
  coverage?: { suggestions: CaseInput[]; interactions: string[] }
  refresh?: { status: 'failed' | 'building' | 'ready'; error?: string; stale?: boolean; blocked?: boolean; changedFiles?: string[]; retryRequired?: boolean }
  cases?: StateCase[]
  view?: View
  viewSettings?: ComparisonSettings
  catalog?: Story[]
  simulated?: boolean
  explorer?: string
  framework?: string
  gaps?: string[]
  automation?: {
    active: boolean
    source: string
    check: 'passed' | 'off' | 'outstanding'
    checkReason?: string
    stopReason?: string
    remaining?: { rounds: number; alternatives: number; milliseconds: number }
    spend?: {
      kind?: 'measured' | 'estimated' | 'unknown'
      spentCents?: number
      remainingCents?: number
      hostReason?: string
      reason?: string
    }
  }
  story: string
  revisions: Revision[]
  events: DesignEvent[]
}
export type ProjectRow = Pick<Task, 'id' | 'name' | 'checkout' | 'story' | 'host' | 'standalone' | 'worker' |
  'autoDelivery' | 'connected' | 'lockedId' | 'previewBuild' | 'integration'> & {
  events: Pick<DesignEvent,'text'>[]
}
export interface AgentCandidate {
  id: string
  host: 'pi' | 't3'
  sessionId: string
  mode: Task['mode']
  offered: boolean
}
export type Feedback = Pick<DesignEvent,
  'text'|'requestId'|'revisionId'|'observationId'|'region'|'references'|'count'|'caseId'> & {
  redirect?: boolean
  ask?: boolean
  reserveChoice?: boolean
  reusePending?: boolean
  repeat?: boolean
}
export type ExportInput = Pick<ComparisonSettings,'width'|'height'|'theme'> & {
  format: 'png' | 'pdf' | 'html' | 'source'
  step?: string | null
  actionsById?: Record<string,import('./explorer.js').PreviewAction[]>
  revisionIds?: string[]
  caseIds?: string[]
}
export interface Artifact {
  downloadUrl: string
  filename: string
  warnings: string[]
}
export interface Patch {
  patchId: string
  revisionId: string
  candidateId?: string
  planId?: string
  checkIds?: string[]
  runId?: string
  status: 'prepared' | 'interrupted' | 'replayed' | 'verifying' | 'verified' | 'failed' | 'applying' | 'applied' | 'undoing' | 'undone' | 'drifted' | 'recovery' | 'present' | 'reverted'
  files: { path: string; kind: 'added' | 'modified' | 'deleted'; before: string | null; after: string | null }[]
  designDiff: string
  featureDiff: string
  attributionDiff?: string
  drift?: string[]
  head?: string
  branch?: string
  operationId?: string
  supersededBy?: string
  recoveryDiff?: string
  disputed: string[]
  verificationScope?: 'replay' | 'destination'
  destinationVerified?: boolean
  checks: {
    id?: string
    name: string
    status: string
    detail: string
    tests?: {passed: number; failed: number; skipped: number}
    execution?: 'native' | 'container'
  }[]
  gaps: string[]
  canApply: boolean
  canUndo: boolean
  destination: string
  patchPath?: string
}
export interface SharedPreview {
  taskId: string
  name: string
  revisionId: string
  label: string
  title?: string
  superseded?: boolean
  url?: string
  screenUrl?: string
}
export interface Feature {
  feature: string
  active?: SharedPreview
  needsReconciliation: boolean
  tasks: { taskId:string; name:string; lockedId?:string; delivery?:string; revisions:SharedPreview[] }[]
}
export interface Reconciliation {
  reconciliationId?: string
  status: 'proposed' | 'accepted' | 'conflict'
  comparison?: SharedPreview[]
  viewSettings?: ComparisonSettings
  ownerId?: string
  contributorId?: string
  patchId?: string
  supersededBy?: string
  reserved?: boolean
  stale?: boolean
  reason?: string
  revisionId?: string
  cases?: StateCase[]
}

declare global {
  interface Window { __designCapture?: (revisionId: string, caseId?: string) => Promise<string> }
}

export class DesignRequestError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

// Most revisions have the same stories. The service sends each list once, with
// the first revision that has it. The others then name that revision.
function shareCatalogs(task: Partial<Task> | null) {
  if (!Array.isArray(task?.revisions)) return
  const lists = new Map<string,Story[]>()
  const fill = (entry: {catalog?: (Story & {sameAs?: string})[]}) => {
    const from = entry.catalog?.[0]?.sameAs
    if (from !== undefined) entry.catalog = lists.get(from) ?? []
  }
  for (const revision of task.revisions) {
    fill(revision)
    if (revision.catalog) lists.set(revision.id, revision.catalog)
  }
  fill(task)
}

export class DesignClient {
  private endpoint: string
  private token: Promise<string>
  private images = new Map<string,string>()
  private onUnauthorized?: () => void

  constructor(endpoint?: string, bearer?: string, onUnauthorized?: () => void) {
    this.endpoint = endpoint ?? location.origin
    this.onUnauthorized = onUnauthorized
    this.token = bearer === undefined ? this.pair() : Promise.resolve(bearer)
  }

  private async pair(): Promise<string> {
    const code = new URLSearchParams(location.hash.slice(1)).get('pair')
    if (!code) return sessionStorage.getItem('design.session') ?? ''
    history.replaceState(null, '', location.pathname + location.search)
    const {token} = await this.post<{token:string}>('workspace.pair', {code}, '')
    sessionStorage.setItem('design.session', token)
    return token
  }

  private async post<T>(operation: string, input: object, bearer: string): Promise<T> {
    const response = await fetch(this.endpoint + '/api/' + operation, {
      method: 'POST',
      headers: {'Content-Type':'application/json', Authorization:'Bearer ' + bearer, 'X-Design-Catalogs':'compact'},
      body: JSON.stringify(input),
      ...(operation === 'studio.activity' ? {keepalive:true,signal:AbortSignal.timeout(5000)} : {}),
    })
    // A best-effort activity upload must never change workspace state.
    if (response.status === 401 && bearer && operation !== 'studio.activity') this.onUnauthorized?.()
    if (!response.ok) {
      const body = await response.json().catch(() => undefined)
      throw new DesignRequestError(response.status, body?.error ?? 'Workspace unavailable')
    }
    const result = await response.json()
    for (const task of Array.isArray(result) ? result : [result]) shareCatalogs(task)
    return result
  }

  async call<T>(operation: string, input: object): Promise<T> {
    return this.post<T>(operation, input, await this.token)
  }

  async tasks(): Promise<Task[]> {
    if (!await this.token) return []
    return this.call('task.list', {})
  }
  async projects(): Promise<ProjectRow[]> {
    if (!await this.token) return []
    return this.call('task.list', {projectIndex:true})
  }
  get(taskId: string): Promise<Task> { return this.call('task.get', {taskId}) }
  adapt(taskId: string, checkout: string, story: string, options: {explorer?: string; package?: string}, trusted: boolean): Promise<Task> {
    return this.call('project.adapt', { taskId, checkout, story, options, trusted })
  }
  counterpart(taskId: string): Promise<{ id: string; url?: string }> {
    return this.call('project.counterpart', {taskId})
  }
  addMaterial(taskId: string, input: MaterialInput): Promise<Material> {
    return this.call('reference.add', { taskId, ...input })
  }
  readMaterial(taskId: string, id: string): Promise<MaterialDetail> {
    return this.call('reference.read', { taskId, id })
  }
  useMaterial(taskId: string, id: string, revisionId: string, note: string): Promise<Material> {
    return this.call('reference.use', { taskId, id, revisionId, note })
  }
  library(taskId: string): Promise<Material[]> {
    return this.call('reference.library', { taskId })
  }
  saveMaterial(taskId: string, id: string): Promise<Material> {
    return this.call('reference.save', { taskId, id })
  }
  importMaterial(taskId: string, id: string): Promise<Material> {
    return this.call('reference.import', { taskId, id })
  }
  candidates(taskId: string): Promise<AgentCandidate[]> {
    return this.call('task.candidates', {taskId})
  }
  resume(taskId: string, candidateId: string): Promise<Task> {
    return this.call('task.resume', {taskId, candidateId})
  }
  submit(taskId: string, input: Feedback): Promise<DesignEvent> {
    return this.call('feedback.submit', {...input, taskId})
  }
  decide(taskId: string, decision: Task['decision']): Promise<Task> {
    return this.call('decision.set', {taskId, decision})
  }
  configure(taskId: string, settings: ComparisonSettings): Promise<Task> {
    return this.call('comparison.set', {...settings, taskId})
  }
  lock(taskId: string, revisionId: string, region?: string): Promise<Task> {
    return this.call('direction.lock', {taskId, revisionId, region})
  }
  unlock(taskId: string, region?: string): Promise<Task> {
    return this.call('direction.unlock', {taskId, region})
  }
  inventory(taskId: string, cases: CaseInput[], expectedLockedId?: string): Promise<Task> {
    return this.call('state.inventory', {taskId, cases, expectedLockedId})
  }
  reviewCase(taskId: string, caseId: string, revisionId: string, observationId: string, note: string, passed = true): Promise<Task> {
    return this.call('state.review', {taskId, caseId, revisionId, observationId, note, passed})
  }
  export(taskId: string, input: ExportInput): Promise<Artifact> {
    return this.call('artifact.export', {...input, taskId})
  }
  requestImplementation(taskId: string, request: ImplementationRequest): Promise<Implementation> {
    return this.call('implementation.request', { ...request, taskId })
  }
  inspectImplementation(taskId: string, requestId?: string): Promise<Implementation> {
    return this.call('implementation.inspect', { taskId, requestId })
  }
  cancelImplementation(taskId: string, requestId: string): Promise<Implementation> {
    return this.call('implementation.cancel', { taskId, requestId })
  }
  resumeImplementation(taskId: string, requestId: string, note?: string): Promise<Implementation> {
    return this.call('implementation.resume', { taskId, requestId, note })
  }
  reviewImplementation(taskId: string, requestId: string, candidateId: string, passed: boolean, note: string): Promise<Implementation> {
    return this.call('implementation.review', { taskId, requestId, candidateId, passed, note })
  }
  preparePatch(taskId: string, revisionId: string, options: {candidateId?: string; planId?: string; include?: string[]; exclude?: string[]} = {}): Promise<Patch> {
    return this.call('patch.prepare', {...options, taskId, revisionId})
  }
  inspectPatch(taskId: string, revisionId: string, patchId: string, candidateId?: string): Promise<Patch> {
    return this.call('patch.inspect', {taskId, revisionId, patchId, candidateId})
  }
  verifyPatch(taskId: string, revisionId: string, patchId: string,
    options: { candidateId?: string; checkIds?: string[]; background?: boolean; runId?: string; claimId?: string } = {}): Promise<Patch> {
    return this.call('patch.verify', {...options, taskId, revisionId, patchId})
  }
  async capture(taskId: string, revisionId: string, context: ObservationContext = {}): Promise<Observation> {
    const png = typeof window !== 'undefined' ? await window.__designCapture?.(revisionId, context.caseId) : undefined
    const obs = await this.call<Observation>('observation.record', {...context, taskId, revisionId, png})
    if (png) this.images.set(obs.id, 'data:image/png;base64,' + png)
    return obs
  }
  imageUrl(observation: Observation): string {
    return this.images.get(observation.id) ?? ''
  }
  async loadImage(taskId: string, obs: Observation): Promise<string> {
    if (obs.kind === 'unavailable') return ''
    if (!this.images.has(obs.id)) {
      const {png} = await this.call<{png:string}>('evidence.read', {
        taskId, revisionId: obs.revisionId, observationId: obs.id
      })
      this.images.set(obs.id, 'data:image/png;base64,' + png)
    }
    return this.imageUrl(obs)
  }
}
