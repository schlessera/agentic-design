<script setup lang="ts">
import {computed,onBeforeUnmount,ref,watch} from 'vue'
import {Check,CircleAlert,Laptop,LoaderCircle,Terminal,X} from '@lucide/vue'
import type {DesignClient,Task} from '../sdk/client'
import {message} from './labels'

type Step = {at:number,kind:'request'|'tool'|'reply'|'retry'|'error'|'idle',text:string,ok?:boolean,ms?:number}
type Activity = {
  state:'starting'|'idle'|'thinking'|'writing'|'tool'|'retrying'|'compacting'|'stopped'
  detail?:string|null, since:number, preview?:string|null, transcript?:string, requestedModel?:string|null
  model?:{provider:string,id:string,thinking?:string}, turns:number, tokens:number, cost:number, steps:Step[]
}
const props=defineProps<{client:DesignClient,task:Task&{workspacePi?:boolean,piActivity?:Activity},server?:boolean}>()
const emit=defineEmits<{refresh:[]}>()
const localId=computed(()=>props.task.worker?.taskId ?? props.task.id)
const dialog=ref<HTMLDialogElement>(), busy=ref(false), error=ref(''), approved=ref(false)
const models=ref<string[]>([]), piDefault=ref(''), modelError=ref('')
const modelKey='agentic-design.pi-model'
const model=ref(read())
function read(){ try{return localStorage.getItem(modelKey) ?? ''}catch{return ''} }
watch(model,value=>{ try{ value ? localStorage.setItem(modelKey,value) : localStorage.removeItem(modelKey) }catch{} })

// A running Pi reports a summary on every task poll. Keep a clock for "how long".
const now=ref(Date.now())
const clock=setInterval(()=>{now.value=Date.now()},1000)
onBeforeUnmount(()=>clearInterval(clock))

const activity=computed(()=>props.task.piActivity)
const working=computed(()=>!!props.task.workspacePi && !!activity.value && !['idle','stopped'].includes(activity.value.state))
const stateLabels:Record<Activity['state'],string>={
  starting:'Starting', idle:'Waiting for feedback', thinking:'Thinking', writing:'Writing',
  tool:'Running a tool', retrying:'Retrying', compacting:'Compacting context', stopped:'Stopped',
}
const status=computed(()=>{
  const a=activity.value
  if(!a) return ''
  return a.state==='tool' && a.detail ? a.detail : stateLabels[a.state] ?? a.state
})
const usedModel=computed(()=>{
  const m=activity.value?.model
  if(m) return `${m.provider}/${m.id}${m.thinking && m.thinking!=='off' ? ' · thinking ' + m.thinking : ''}`
  return activity.value?.requestedModel || ''
})
const label=computed(()=>{
  if(props.task.autoDelivery) return 'T3 delivery'
  if(!props.task.workspacePi) return 'Connect agent'
  if(props.task.worker) return 'Pi on worker'
  return activity.value ? `Pi · ${status.value}` : 'Manage Pi'
})
const steps=computed(()=>[...(activity.value?.steps ?? [])].reverse().slice(0,14))

function elapsed(since:number){
  const s=Math.max(0,Math.round((now.value-since)/1000))
  return s<60 ? `${s}s` : s<3600 ? `${Math.floor(s/60)}m ${String(s%60).padStart(2,'0')}s` : `${Math.floor(s/3600)}h ${Math.floor(s%3600/60)}m`
}
function duration(ms?:number){ return ms===undefined ? '' : ms<1000 ? `${ms}ms` : `${(ms/1000).toFixed(1)}s` }
function usage(a:Activity){
  const parts=[`${a.turns} turn${a.turns===1?'':'s'}`]
  if(a.tokens) parts.push(`${a.tokens>=1000 ? Math.round(a.tokens/1000)+'k' : a.tokens} tokens`)
  if(a.cost) parts.push(`$${a.cost.toFixed(a.cost<1?3:2)}`)
  return parts.join(' · ')
}

async function open(){
  approved.value=false
  error.value=''
  dialog.value?.showModal()
  if(props.task.worker)return
  try{
    const status=await props.client.call<{error?:string,piDefault?:string|null}>('host.status',{taskId:props.task.id})
    if(status.error)error.value=status.error
    piDefault.value=status.piDefault ?? ''
  }catch(e){error.value=message(e)}
  if(props.task.workspacePi||models.value.length)return
  try{
    const list=await props.client.call<{models:string[],error?:string}>('host.piModels',{taskId:props.task.id})
    models.value=list.models
    modelError.value=list.error ?? ''
  }catch(e){modelError.value=message(e)}
}
async function toggle(){
  if(busy.value||(!approved.value&&!props.task.workspacePi))return
  busy.value=true
  error.value=''
  try{
    const input:Record<string,unknown>={taskId:props.task.id,confirm:true}
    if(!props.task.workspacePi && model.value.trim()) input.model=model.value.trim()
    await props.client.call(props.task.workspacePi?'host.stopPi':'host.launchPi',input)
    dialog.value?.close()
    emit('refresh')
  }catch(e){error.value=message(e)}
  finally{busy.value=false}
}
</script>
<template>
  <button v-if="task.host==='cli'||task.workspacePi" class="connect" :class="{shared:task.worker,working}" :aria-label="label" :title="activity?.preview || label" @click="open">
    <LoaderCircle v-if="working" class="spin"/><Terminal v-else/><span>{{label}}</span>
    <small v-if="activity && task.workspacePi && !task.worker">{{elapsed(activity.since)}}</small>
  </button>
  <dialog ref="dialog" aria-labelledby="connect-title" @cancel="busy && $event.preventDefault()">
    <button class="close icon" aria-label="Close agent settings" :disabled="busy" @click="dialog?.close()"><X/></button>
    <h2 id="connect-title">{{task.workspacePi?'Workspace Pi':task.autoDelivery?'T3 delivery':'Connect a coding agent'}}</h2>
    <template v-if="!task.workspacePi">
      <p>Run a connection command {{ task.worker ? 'on ' + task.worker.name : server ? 'on the server' : '' }}
        in <strong>{{task.checkout}}</strong>. For optional project skills, run <kbd>design init</kbd> first.</p>
      <h3>Codex or Claude in T3 Code</h3>
      <template v-if="task.autoDelivery">
        <p>Studio sends new requests to the original T3 thread. No listener is required. Model charges may apply.</p>
        <p>To stop automatic delivery for this checkout, run <kbd>design connect t3 --forget</kbd> in the original project.</p>
        <p>To switch this design to a listener, run</p>
      </template>
      <code>design connect t3 --task {{localId}}</code>
      <p>Choose your conversation and keep the listener running. Feedback can start paid turns.</p>
      <p v-if="!task.autoDelivery">For future designs, run <kbd>design connect t3 --auto</kbd> in the project's T3 terminal to approve automatic delivery.</p>
      <details>
        <summary>Pick up requests manually with CLI or MCP</summary>
        <p>Give your agent the command below. For MCP setup, run <kbd>design connect mcp</kbd>.</p>
        <code>design call task.get '{{JSON.stringify({taskId:localId})}}'</code>
      </details>
      <h3>Pi</h3>
      <code>design connect pi --task {{localId}}</code>
      <p>In a running Pi session with the extension, use <kbd>/design-attach {{localId}}</kbd>.</p>
      <template v-if="!task.worker">
        <p>Or launch a temporary Pi session {{server?'on the server':'here'}}. It receives pending feedback and stops with the service.</p>
        <label class="field">Model
          <input v-model="model" list="pi-models" :disabled="busy" spellcheck="false" autocomplete="off"
            :placeholder="piDefault ? 'Pi default · ' + piDefault : 'Pi default'">
        </label>
        <datalist id="pi-models"><option v-for="m in models" :key="m" :value="m"/></datalist>
        <p class="hint">{{ modelError || (models.length ? `Leave empty for Pi's default, or pick one of ${models.length} configured models.` : "Leave empty for Pi's default.") }}</p>
        <p v-if="activity?.transcript" class="hint">Last Pi session: {{usage(activity)}}{{activity.detail ? ' · ' + activity.detail : ''}}. Transcript: <code class="path">{{activity.transcript}}</code></p>
        <label><input type="checkbox" v-model="approved">Allow Pi to use {{ model.trim() || piDefault || 'its configured model' }} and its tools. Charges may apply.</label>
      </template>
    </template>
    <p v-else-if="task.worker">Manage this Pi session in Studio on {{task.worker.name}}.</p>
    <template v-else>
      <p>Pi receives feedback on this task. Stopping it leaves your design and any unfinished work available here.</p>
      <dl v-if="activity" class="facts">
        <dt>Status</dt><dd :class="{busy:working}"><LoaderCircle v-if="working" class="spin"/>{{status}} · {{elapsed(activity.since)}}</dd>
        <template v-if="usedModel"><dt>Model</dt><dd>{{usedModel}}</dd></template>
        <dt>Usage</dt><dd>{{usage(activity)}}</dd>
        <template v-if="activity.transcript"><dt>Transcript</dt><dd><code class="path">{{activity.transcript}}</code></dd></template>
      </dl>
      <p v-if="activity?.preview" class="preview">{{activity.preview}}</p>
      <ol v-if="steps.length" class="steps" aria-label="Recent Pi activity">
        <li v-for="(step,i) in steps" :key="step.at + ':' + i" :class="step.kind">
          <CircleAlert v-if="step.kind==='error'||step.ok===false" class="bad"/>
          <Check v-else-if="step.ok" class="ok"/>
          <LoaderCircle v-else-if="step.kind==='tool' && i===0 && working" class="spin"/>
          <span v-else class="dot"/>
          <span class="text">{{step.text}}</span>
          <time>{{duration(step.ms) || elapsed(step.at) + ' ago'}}</time>
        </li>
      </ol>
    </template>
    <p v-if="error" role="alert">{{error}}</p>
    <button v-if="!task.worker" class="primary" @click="toggle" :disabled="busy||(!approved&&!task.workspacePi)"><LoaderCircle v-if="busy" class="spin"/><Laptop v-else/>{{task.workspacePi?'Stop Pi':'Start Pi'}}</button>
  </dialog>
</template>
<style scoped>
.connect{color:var(--blue);background:var(--pale);white-space:nowrap;max-width:min(360px,40vw)}
.connect span{overflow:hidden;text-overflow:ellipsis}
.connect small{color:var(--muted);font-variant-numeric:tabular-nums}
dialog{max-width:min(520px,94vw);padding:26px;border:1px solid var(--line);border-radius:16px;color:inherit;box-shadow:var(--floating)}
dialog::backdrop{background:#121c3440}h2{font-size:18px;letter-spacing:-.03em}.close{position:absolute;right:14px;top:14px}
h3,summary{font-size:13px;font-weight:600}h3{margin:18px 0 6px}summary{cursor:pointer}kbd,strong{overflow-wrap:anywhere}
code{user-select:all;overflow-wrap:anywhere;white-space:pre-wrap}h3+code{margin-top:0}
p,code,label{font-size:13px;margin:14px 0;overflow-wrap:anywhere;display:block}
p{color:var(--muted)}code{background:var(--soft);border-radius:8px;padding:12px}
label{display:flex;gap:7px;align-items:flex-start}input{accent-color:var(--blue)}
label.field{flex-direction:column;gap:5px;font-weight:600;margin-bottom:4px}
label.field input{font:inherit;font-weight:400;width:100%;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit}
p.hint{font-size:12px;margin-top:0}
.facts{display:grid;grid-template-columns:auto 1fr;gap:6px 14px;font-size:13px;margin:14px 0}
.facts dt{color:var(--muted)}.facts dd{margin:0;overflow-wrap:anywhere;display:flex;gap:6px;align-items:center}
.facts svg{width:14px;height:14px;flex:none}
code.path{margin:0;padding:4px 6px;font-size:12px}
.preview{font-style:italic;background:var(--soft);border-radius:8px;padding:10px 12px;max-height:5.5em;overflow:hidden}
.steps{list-style:none;padding:0;margin:10px 0;max-height:260px;overflow:auto;font-size:12px;border-top:1px solid var(--line)}
.steps li{display:grid;grid-template-columns:16px 1fr auto;gap:8px;align-items:start;padding:6px 0;border-bottom:1px solid var(--line)}
.steps svg{width:14px;height:14px;margin-top:1px}.steps .ok{color:#2f8a4c}.steps .bad{color:#a12929}
.steps .dot{width:6px;height:6px;border-radius:50%;background:var(--muted);margin:5px 4px}
.steps .request .dot{background:var(--blue)}.steps .text{overflow-wrap:anywhere}
.steps time{color:var(--muted);white-space:nowrap;font-variant-numeric:tabular-nums}
[role=alert]{color:#a12929}.primary{margin-left:auto}
@media(max-width:640px){.connect{font-size:11px;padding:6px}.connect svg{display:none}.connect.working svg{display:block}.connect small{display:none}}
@media(max-width:550px){.shared span{display:none}.shared svg{display:block}}
</style>
