<script setup lang="ts">
import {computed,ref} from 'vue'
import {Laptop,LoaderCircle,Terminal,X} from '@lucide/vue'
import type {DesignClient,Task} from '../sdk/client'
import {message} from './labels'
const props=defineProps<{client:DesignClient,task:Task&{workspacePi?:boolean},server?:boolean}>()
const emit=defineEmits<{refresh:[]}>()
const localId=computed(()=>props.task.worker?.taskId ?? props.task.id)
const label=computed(()=>props.task.workspacePi ? (props.task.worker ? 'Pi on worker' : 'Manage Pi') : 'Connect agent')
const dialog=ref<HTMLDialogElement>(), busy=ref(false), error=ref(''), approved=ref(false)
async function open(){
  approved.value=false
  error.value=''
  dialog.value?.showModal()
  if(props.task.worker)return
  try{
    const status=await props.client.call<{error?:string}>('host.status',{taskId:props.task.id})
    if(status.error)error.value=status.error
  }catch(e){error.value=message(e)}
}
async function toggle(){
  if(busy.value||(!approved.value&&!props.task.workspacePi))return
  busy.value=true
  error.value=''
  try{
    await props.client.call(props.task.workspacePi?'host.stopPi':'host.launchPi',{taskId:props.task.id,confirm:true})
    dialog.value?.close()
    emit('refresh')
  }catch(e){error.value=message(e)}
  finally{busy.value=false}
}
</script>
<template>
  <button v-if="task.host==='cli'||task.workspacePi" class="connect" :class="{shared:task.worker}" :aria-label="label" :title="label" @click="open"><Terminal/><span>{{label}}</span></button>
  <dialog ref="dialog" aria-labelledby="connect-title" @cancel="busy && $event.preventDefault()">
    <button class="close icon" aria-label="Close agent settings" :disabled="busy" @click="dialog?.close()"><X/></button>
    <h2 id="connect-title">{{task.workspacePi?'Workspace Pi':'Connect a coding agent'}}</h2>
    <template v-if="!task.workspacePi">
      <p>Run a connection command {{ task.worker ? 'on ' + task.worker.name : server ? 'on the server' : '' }}
        in <strong>{{task.checkout}}</strong>. For optional project skills, run <kbd>design init</kbd> first.</p>
      <h3>Codex or Claude in T3 Code</h3>
      <code>design connect t3 --task {{localId}}</code>
      <p>Choose your conversation and keep the listener running. Feedback can start paid turns.</p>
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
        <label><input type="checkbox" v-model="approved">Allow Pi to use its configured model and tools. Charges may apply.</label>
      </template>
    </template>
    <p v-else-if="task.worker">Manage this Pi session in Studio on {{task.worker.name}}.</p>
    <p v-else>Pi receives feedback on this task. Stopping it leaves your design and any unfinished work available here.</p>
    <p v-if="error" role="alert">{{error}}</p>
    <button v-if="!task.worker" class="primary" @click="toggle" :disabled="busy||(!approved&&!task.workspacePi)"><LoaderCircle v-if="busy" class="spin"/><Laptop v-else/>{{task.workspacePi?'Stop Pi':'Start Pi'}}</button>
  </dialog>
</template>
<style scoped>
.connect{color:var(--blue);background:var(--pale);white-space:nowrap}
dialog{max-width:min(470px,94vw);padding:26px;border:1px solid var(--line);border-radius:16px;color:inherit;box-shadow:var(--floating)}
dialog::backdrop{background:#121c3440}h2{font-size:18px;letter-spacing:-.03em}.close{position:absolute;right:14px;top:14px}
h3,summary{font-size:13px;font-weight:600}h3{margin:18px 0 6px}summary{cursor:pointer}kbd,strong{overflow-wrap:anywhere}
code{user-select:all;overflow-wrap:anywhere;white-space:pre-wrap}h3+code{margin-top:0}
p,code,label{font-size:13px;margin:14px 0;overflow-wrap:anywhere;display:block}
p{color:var(--muted)}code{background:var(--soft);border-radius:8px;padding:12px}
label{display:flex;gap:7px;align-items:flex-start}input{accent-color:var(--blue)}
[role=alert]{color:#a12929}.primary{margin-left:auto}
@media(max-width:640px){.connect{font-size:11px;padding:6px}.connect svg{display:none}}
@media(max-width:550px){.shared span{display:none}.shared svg{display:block}}
</style>
