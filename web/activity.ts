import { onUnmounted } from 'vue'
import type { DesignClient } from '../sdk/client'
import type { MismatchReason } from '../sdk/explorer'

// Record actions that have no corresponding API call and timings only the
// browser can see. Never send DOM, text, URL, selection or exception data.
type Action = 'open' | 'explore' | 'states' | 'implement' | 'review' | 'select' | 'conversation.open' | 'conversation.close'
  | 'reference' | 'revisit' | 'retry' | 'edit' | 'offline' | 'reconnected' | 'exception' | 'rejection'
  | 'send' | 'preview.ready' | 'preview.timeout' | 'preview.mismatch' | 'choose' | 'toggle' | 'step'
type Details = {revisionId?:string, eventId?:string, durationMs?:number, failed?:boolean, reason?:MismatchReason}
export type Activity = (action:Action, details?:Details) => void

export function useActivity(client:DesignClient, taskId:string) {
  let entries:(Details & {action:Action,clientTimeUs:number})[] = []
  let timer:number | undefined
  let inFlight = 0
  let closed = false
  function schedule() {
    if (!closed && !inFlight && timer === undefined) timer = window.setTimeout(flush, 500)
  }
  async function flush() {
    window.clearTimeout(timer)
    timer = undefined
    // On pagehide or unmount the next timer may never run. Send the remaining
    // keepalive batch even if the previous one is still awaiting a response.
    if (!entries.length) return
    inFlight++
    const batch = entries
    entries = []
    try { await client.call('studio.activity', {taskId,entries:batch}) }
    catch { /* Diagnostics never interrupt the workspace or retry a mutation. */ }
    finally {
      inFlight--
      if (entries.length) schedule()
    }
  }
  const track:Activity = (action,details) => {
    if (closed || entries.length >= 32) return
    entries.push({action,...details,clientTimeUs:Math.round((performance.timeOrigin+performance.now())*1000)})
    schedule()
  }
  const error = () => track('exception')
  const rejection = () => track('rejection')
  window.addEventListener('error',error)
  window.addEventListener('unhandledrejection',rejection)
  window.addEventListener('pagehide',flush)
  onUnmounted(() => {
    closed = true
    window.removeEventListener('error',error)
    window.removeEventListener('unhandledrejection',rejection)
    window.removeEventListener('pagehide',flush)
    void flush()
  })
  return track
}
