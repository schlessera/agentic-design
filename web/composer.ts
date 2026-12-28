import { computed, ref, shallowRef, watch, type Ref } from 'vue'
import type { DesignClient, Feedback, Material, Observation, Reference, Task } from '../sdk/client'
import type { Activity } from './activity'
import { message } from './labels'

export type Mode = 'explore' | 'states' | 'implement' | 'review'
type Draft = Omit<Feedback, 'requestId'>

/** The message in progress, the design it refers to and its safe delivery. */
export function useComposer(props: { task: Task; client: DesignClient }, mode: Ref<Mode>, track: Activity, refresh: () => void) {
  const text = ref('')
  const count = ref<number | 'ask'>(0)
  const redirect = ref(false)
  const references = ref<Reference[]>([])
  const citations = ref<Material[]>([])
  const cited = (text: string) => props.task.materials?.filter(m => text.includes('[reference ' + m.id + ']')) ?? []
  const displayText = (text: string) => cited(text).reduce((s, item) => s.replaceAll('[reference ' + item.id + ']',''),text).trimEnd()

  const revisionId = ref('')
  const caseId = ref('')
  const observation = shallowRef<Observation>()
  const region = ref('')
  const selected = computed(() => props.task.revisions.find(r => r.id === revisionId.value))
  const evidence = computed(() => selected.value?.observations ?? [])

  const error = ref('')
  const sending = ref(false)
  const capturing = ref('')
  const offline = computed(() => props.task.worker?.online === false)

  // Leaving the task or reloading the tab keeps an unsent draft with everything it refers to.
  const draftKey = 'design.draft.' + props.task.id
  const drafting = computed(() => !!(text.value.trim() || references.value.length || citations.value.length))
  const compose = (): Draft => ({
    text: [text.value.trim(), ...citations.value.map(item => '[reference ' + item.id + ']')].join('\n'),
    count: mode.value === 'explore' && !redirect.value && count.value !== 'ask' ? count.value || undefined : undefined,
    ask: mode.value === 'explore' && count.value === 'ask' || undefined,
    redirect: redirect.value || undefined,
    region: region.value.trim() || observation.value?.region || undefined,
    references: references.value.length ? references.value : undefined,
    caseId: mode.value === 'states' && props.task.cases?.some(c => c.id === caseId.value) ? caseId.value : undefined,
    revisionId: revisionId.value || undefined,
    observationId: observation.value?.id,
  })
  // A lost acknowledgment can safely reuse the same request ID, even after reloading the tab.
  const storageKey = 'design.pending.' + props.task.id
  const retry = shallowRef<Feedback>()
  const duplicate = shallowRef<Feedback>()
  const stored = sessionStorage.getItem(storageKey)
  function restore(pending: Draft) {
    text.value = displayText(pending.text)
    citations.value = cited(pending.text)
    references.value = pending.references ?? []
    count.value = pending.ask ? 'ask' : pending.count ?? 0
    redirect.value = !!pending.redirect
    if (pending.caseId) caseId.value = pending.caseId
    revisionId.value = pending.revisionId ?? ''
    region.value = pending.region ?? ''
    observation.value = evidence.value.find(o => o.id === pending.observationId)
  }
  function resume(pending: Feedback) {
    retry.value = pending
    restore(pending)
  }
  if (stored) resume(JSON.parse(stored))
  const draft = stored ? null : sessionStorage.getItem(draftKey)
  if (draft) restore(JSON.parse(draft))
  watch(() => drafting.value && !retry.value ? JSON.stringify(compose()) : '', value => {
    if (value) sessionStorage.setItem(draftKey, value)
    else sessionStorage.removeItem(draftKey)
  })
  function acknowledge(id: string) {
    if (retry.value?.requestId !== id) return
    sessionStorage.removeItem(storageKey)
    retry.value = undefined
    error.value = ''
    text.value = ''
    references.value = []
    citations.value = []
    count.value = 0
    redirect.value = false
    region.value = ''
    observation.value = undefined
  }
  watch(() => props.task.events, events => {
    const confirmed = retry.value && events.find(e => e.requestId === retry.value?.requestId)
    if (confirmed) acknowledge(confirmed.requestId)
  }, { immediate: true })

  /** Refer to another design, without a capture or a region of the previous one. */
  function select(revision = '', state = '') {
    revisionId.value = revision
    caseId.value = state
    observation.value = undefined
    region.value = ''
  }
  function cite(item: Material) {
    if (!citations.value.some(m => m.id === item.id)) citations.value.push(item)
  }

  /** Resolves to true once the service has saved the message. */
  async function send(repeat = false) {
    if (offline.value || sending.value || capturing.value) return false
    if (repeat ? !duplicate.value || retry.value || text.value : !text.value.trim()) return false
    const started = performance.now()
    if (retry.value) track('retry')
    const payload: Feedback = retry.value ?? (repeat ? {
      ...duplicate.value!, requestId: crypto.randomUUID(), repeat: true,
    } : {
      requestId: crypto.randomUUID(),
      reusePending: true,
      ...compose(),
    })
    duplicate.value = undefined
    if (repeat) resume(payload)
    else retry.value = payload
    sending.value = true
    error.value = ''
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(payload))
      const receipt = await props.client.submit(props.task.id, payload)
      track('send', {eventId:receipt.id, durationMs:performance.now()-started})
      acknowledge(receipt.requestId)
      if (receipt.duplicate) duplicate.value = payload
      refresh()
      return true
    } catch (reason) {
      track('send', {failed:true, durationMs:performance.now()-started})
      if (retry.value) error.value = message(reason)
      return false
    } finally { sending.value = false }
  }
  function edit() {
    track('edit')
    sessionStorage.removeItem(storageKey)
    retry.value = undefined
    error.value = ''
  }

  return {
    text, count, redirect, references, citations, cited, displayText,
    revisionId, caseId, observation, region, selected, evidence, select, cite,
    drafting, restored: !!draft, retry, duplicate, sending, capturing, error, offline, send, edit,
  }
}
export type Composer = ReturnType<typeof useComposer>
