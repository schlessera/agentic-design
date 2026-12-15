<script setup lang="ts">
import {ref} from 'vue'
import {Laptop,LoaderCircle,Terminal,X} from '@lucide/vue'
import type {DesignClient,Task} from '../sdk/client'
import {message} from './labels'
const props=defineProps<{client:DesignClient,task:Task&{workspacePi?:boolean}}>()
const emit=defineEmits<{refresh:[]}>()
const dialog=ref<HTMLDialogElement>(), busy=ref(false), error=ref(''), approved=ref(false)
async function open(){
  approved.value=false
  error.value=''
  dialog.value?.showModal()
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
  <button v-if="task.host==='cli'||task.workspacePi" class="connect" @click="open"><Terminal/>{{task.workspacePi?'Manage Pi':'Connect agent'}}</button>
  <dialog ref="dialog" aria-labelledby="connect-title" @cancel="busy && $event.preventDefault()">
    <button class="close icon" aria-label="Close agent settings" :disabled="busy" @click="dialog?.close()"><X/></button>
    <h2 id="connect-title">{{task.workspacePi?'Workspace Pi':'Connect a coding agent'}}</h2>
    <template v-if="!task.workspacePi">
      <p>Give your coding agent this task ID. It can read the brief and continue through the CLI or MCP.</p>
      <code>design call task.get '{{JSON.stringify({taskId:task.id})}}'</code>
      <p>For automatic feedback, start the Pi extension in <strong>{{task.checkout}}</strong> and run</p>
      <code>/design-attach {{task.id}}</code>
      <p>Or launch a temporary Pi session here. It can run tools in the project and will receive pending feedback. It stops with the service.</p>
      <label><input type="checkbox" v-model="approved">Allow Pi to use its configured model and tools. Charges may apply.</label>
    </template>
    <p v-else>Pi receives feedback on this task. Stopping it leaves your design and any unfinished work available here.</p>
    <p v-if="error" role="alert">{{error}}</p>
    <button class="primary" @click="toggle" :disabled="busy||(!approved&&!task.workspacePi)"><LoaderCircle v-if="busy" class="spin"/><Laptop v-else/>{{task.workspacePi?'Stop Pi':'Start Pi'}}</button>
  </dialog>
</template>
<style scoped>
.connect{color:var(--blue);background:var(--pale);white-space:nowrap}
dialog{max-width:min(470px,94vw);padding:26px;border:1px solid var(--line);border-radius:16px;color:inherit;box-shadow:var(--floating)}
dialog::backdrop{background:#121c3440}h2{font-size:18px;letter-spacing:-.03em}.close{position:absolute;right:14px;top:14px}
p,code,label{font-size:13px;margin:14px 0;overflow-wrap:anywhere;display:block}
p{color:var(--muted)}code{background:var(--soft);border-radius:8px;padding:12px}
label{display:flex;gap:7px;align-items:flex-start}input{accent-color:var(--blue)}
[role=alert]{color:#a12929}.primary{margin-left:auto}
@media(max-width:640px){.connect{font-size:11px;padding:6px}.connect svg{display:none}}
</style>
