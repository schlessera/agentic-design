<script setup lang="ts">
import {computed,ref,watch,onMounted} from 'vue'
import { ArrowRight, ArrowUpRight, FileArchive, FolderGit2, Layers, LoaderCircle, Plus, Search, Terminal } from '@lucide/vue'
import type {DesignClient,ProjectRow,Task} from '../sdk/client'
import type {Package} from '../adapters/explorers/discover'
import {hostNames,message,project} from './labels'

const props=defineProps<{client:DesignClient,tasks:ProjectRow[],server?:boolean}>()
const emit=defineEmits<{open:[id:string]}>()
const modes=[{id:'repo',title:'Open checkout',icon:FolderGit2},{id:'new',title:'Start from scratch',icon:Plus},{id:'import',title:'Import',icon:FileArchive}] as const
const availableModes=props.server?modes.filter(item=>item.id!=='import'):modes
const labels={storybook:'Storybook',histoire:'Histoire',temporary:'Temporary Storybook',app:'Application'}
const mode=ref<typeof modes[number]['id']>('repo')
const name=ref(''), checkout=ref(''), template=ref(''), story=ref(''), brief=ref(''), file=ref('')
const baseline=ref(true), trusted=ref(false), busy=ref(false), error=ref(''), inspected=ref('')
const packages=ref<Package[]>([]), pkg=ref(''), explorer=ref(''), component=ref(''), starter=ref('vue'), execution=ref('native')
const kind=ref('session'), count=ref(5), query=ref('')
const defaults=ref({starter:'vue',explorer:'app',execution:'native'})
onMounted(async()=>{
  try{
    defaults.value=await props.client.call<typeof defaults.value>('project.defaults',{})
    starter.value=defaults.value.starter
    if(mode.value==='new'){
      execution.value=defaults.value.execution
      explorer.value=defaults.value.explorer
    }
  }catch(e){error.value=message(e)}
})
const selected=computed(()=>packages.value.find(p=>p.path===pkg.value))
const inspect=computed(()=>mode.value==='repo' && (inspected.value!==checkout.value || !inspected.value))
const containerRequired=ref(false)
const buildTarget=ref<Task['previewBuild']>()
const previewBuild=computed(()=>mode.value==='repo' && !inspect.value ? buildTarget.value : undefined)
const isolated=computed(()=>mode.value==='repo' && containerRequired.value && !inspect.value)
const recent=computed(()=>props.tasks.filter(t=>[t.id,t.name,t.checkout,t.story,t.events[0]?.text,t.worker?.name,t.worker?.taskId].some(v=>v?.toLowerCase().includes(query.value.toLowerCase()))))
const ambiguous=computed(()=>selected.value?.explorers.includes('histoire') && selected.value.explorers.includes('storybook'))
watch([mode,checkout,file,template,starter,kind],()=>{error.value='';trusted.value=false})
watch([selected,ambiguous],()=>{
  explorer.value=ambiguous.value?'':selected.value?.explorers[0]??''
  component.value=''; story.value=''
})
watch(mode,()=>{
  explorer.value=mode.value==='repo' ? (ambiguous.value?'':selected.value?.explorers[0]??'') : starter.value==='static'?'app':defaults.value.explorer
  execution.value=mode.value==='new'?defaults.value.execution:'native'
})
watch(starter,()=>{if(starter.value==='static')explorer.value='app'})

async function submit(){
  if (busy.value) return
  error.value=''
  busy.value=true
  try{
    if(inspect.value){
      const response=await props.client.call<{packages:Package[],containerRequired:boolean,previewBuild?:Task['previewBuild']}>('project.discover',{checkout:checkout.value})
      containerRequired.value=response.containerRequired
      buildTarget.value=response.previewBuild
      packages.value=response.packages
      const first=packages.value.find(p=>p.explorers.some(e=>['storybook','histoire'].includes(e))) ??
        packages.value.find(p=>p.explorers.length) ?? packages.value[0]
      pkg.value=first?.path??''
      inspected.value=checkout.value
      return
    }
    const repo=mode.value==='repo', fresh=mode.value==='new'
    const options=repo?{package:pkg.value,explorer:explorer.value||undefined,component:component.value||undefined}:
      starter.value==='git'?{}:{explorer:explorer.value||'app'}
    const input=mode.value==='import'?{
      trusted:trusted.value,path:file.value,checkout:kind.value==='session'&&checkout.value||undefined,
    }:{
      name:fresh?name.value||undefined:undefined, trusted:trusted.value, execution:isolated.value?'container':execution.value, options,
      checkout:repo?checkout.value:undefined,story:repo && story.value||'auto',baseline:repo && baseline.value,
      starter:fresh?starter.value:undefined,template:fresh && starter.value==='git'?template.value:undefined,
      brief:brief.value||undefined,count:brief.value?count.value:undefined,
    }
    const task=await props.client.call<Task>(repo?'task.bind':fresh?'project.create':kind.value+'.import',input)
    emit('open',task.id)
  }catch(e){error.value=message(e)}
  finally{busy.value=false}
}
</script>

<template>
  <main class="launch">
    <div class="deck">
      <div class="lead">
        <h1>Design projects</h1>
        <span><i class="online"></i> {{server?'Server workspace':'Local workspace'}}</span>
      </div>
      <div class="split">
        <section>
          <div class="modes">
            <button v-for="item in availableModes" :key="item.id" :aria-pressed="item.id===mode" :disabled="busy" @click="mode=item.id">
              <component :is="item.icon"/>{{item.title}}
            </button>
          </div>
          <form @submit.prevent="submit">
            <fieldset :disabled="busy">
              <p v-if="server">Use server paths here. To work on another machine’s checkout, share the task from that machine.</p>
              <template v-if="mode==='import'">
                <label>Import format<select v-model="kind"><option value="session">Agentic Design session</option><option value="archive">Claude Design archive</option></select></label>
                <label>Local file<input required v-model.trim="file" placeholder="/path/to/export.zip"></label>
                <small v-if="kind==='archive'">Inspect HTML or ZIP pages. You’ll see which assets and interactions could be recovered.</small>
                <label v-else>Matching checkout <small>Leave blank for a standalone session</small><input v-model.trim="checkout" placeholder="/path/to/checkout"></label>
              </template>
              <template v-if="mode==='repo'">
                <label>{{server?'Server':'Local'}} Git checkout<input required v-model.trim="checkout" placeholder="/path/to/project"></label>
                <p v-if="inspect">Find components, applications and stories without running project code.</p>
                <template v-else>
                  <label>Package<select v-model="pkg"><option v-for="p in packages" :value="p.path" :key="p.path">{{p.path}} · {{p.name}} · {{p.framework}}{{p.uiSdk?' · UI SDK':''}}</option></select></label>
                  <div class="row"><label>Preview<select v-model="explorer" :required="!!selected?.explorers.length">
                    <option value="">{{selected?.explorers.length?'Choose explorer':'Auto-detect after edits'}}</option>
                    <option v-for="v in selected?.explorers" :key="v" :value="v">{{labels[v]}}</option>
                  </select></label>
                  <label v-if="explorer==='temporary'">Component<select v-model="component" required><option value="">Choose component</option><option v-for="c in selected?.components" :key="c">{{c}}</option></select></label>
                  <label v-else-if="explorer!=='app'">Example ID<input v-model.trim="story" placeholder="Auto"></label></div>
                  <details v-if="selected?.stories.length">
                    <summary>{{selected.stories.length}} story files</summary>
                    <div class="catalog"><div v-for="path in selected.stories" :key="path">{{path}}</div></div>
                  </details>
                  <label class="inline"><input type="checkbox" v-model="baseline">Compare with the current UI</label>
                </template>
              </template>
              <template v-if="mode==='new'">
                <label>Project name<input required v-model.trim="name" placeholder="Untitled project"></label>
                <div class="row">
                  <label>Starting point<select v-model="starter">
                    <option value="vue">Vue</option><option value="vue-ui-sdk">Vue + UI SDK</option><option value="react">React</option>
                    <option value="react-ui-sdk">React + UI SDK</option><option value="static">HTML + CSS</option><option value="git">Git template</option>
                  </select></label>
                  <label v-if="!['static','git'].includes(starter)">Preview<select v-model="explorer"><option value="app">Application</option><option value="storybook">Storybook</option><option value="histoire">Histoire</option></select></label>
                </div>
                <label v-if="starter==='git'">Git template<input required v-model.trim="template" :placeholder="server?'HTTPS URL or absolute server path':'HTTPS URL or absolute local path'"></label>
              </template>
              <template v-if="!inspect">
                <template v-if="mode!=='import'">
                  <label>Design brief <small>Optional</small><textarea rows="3" v-model.trim="brief" placeholder="What should change? Describe the problem or the alternatives you want to explore."></textarea></label>
                  <p v-if="previewBuild">This checkout sends source snapshots, including uncommitted changes, to <strong>{{previewBuild.server}}</strong> for Docker preview builds. Browser captures and patch verification stay on the checkout machine.</p>
                  <div class="row">
                    <label v-if="brief">Alternatives<input v-model.number="count" required type="number" min="1" max="26"></label>
                    <label>{{previewBuild?'Verification environment':'Build environment'}}
                      <select v-if="isolated" disabled><option>Docker required by project</option></select>
                      <select v-else v-model="execution"><option value="native">{{server?'Server':'Local'}} toolchain</option><option value="container">Docker only</option></select>
                    </label>
                  </div>
                  <small>Your agent can pick up the brief once connected. Starting a project doesn’t run a model.</small>
                </template>
                <label class="inline"><input type="checkbox" required v-model="trusted">I trust this {{mode==='import'?'file':'project'}} and allow {{previewBuild?'its source to be sent to the build server and run there.':'its code to run in previews.'}}</label>
              </template>
              <p v-if="error" role="alert">{{error}}</p>
              <button type="submit" class="primary"><LoaderCircle v-if="busy" class="spin"/>{{busy?'Working…':inspect?'Find components':mode==='import'?'Import project':'Open canvas'}}<ArrowRight v-if="!busy"/></button>
            </fieldset>
          </form>
        </section>
        <div class="history-list">
          <div class="recent"><h2>Recent projects</h2><span>{{tasks.length}}</span></div>
          <label v-if="tasks.length>4" class="search"><Search/><input placeholder="Filter projects" aria-label="Filter projects" v-model="query"></label>
          <div class="list">
            <button class="project" v-for="task in recent" :key="task.id" @click="emit('open',!task.worker && task.integration?.active && task.integration.targetTaskId || task.id)">
              <span class="badge"><Layers v-if="task.standalone"/><FolderGit2 v-else/></span>
              <span><strong>{{task.name||project(task)}}</strong>
                <small>{{task.events[0]?.text||(task.story==='auto'?task.checkout:task.story)}}</small>
                <small v-if="task.worker" :class="{warning:!task.worker.online}">
                  Worker · {{ task.worker.name }} · {{ task.worker.online ? 'Online' : 'Offline' }} · {{task.autoDelivery ? 'T3 inbox' : hostNames[task.host]}}
                </small>
                <small v-else>{{ server ? 'Server · ' : '' }}{{task.autoDelivery ? 'T3 inbox' : hostNames[task.host]}} · {{task.integration?.missing?'Implementation missing':task.integration?.active?'Checkout active':task.connected?'Connected':task.lockedId?'Direction locked':task.standalone?'Standalone':'Checkout'}}</small>
                <small v-if="task.previewBuild" :title="task.previewBuild.server">Preview builds · {{task.previewBuild.server}}</small>
              </span><ArrowUpRight/>
            </button>
            <p v-if="tasks.length && !recent.length">No matching projects.</p>
            <div class="no-projects" v-if="!tasks.length">
              <div class="mini dots" aria-hidden="true"><div v-for="n in 3" :key="n"><b></b><em></em><em></em><em></em></div></div>
              <h3>Your canvases will appear here</h3>
              <p>Start from a brief or an existing interface. Compare directions, combine the parts you like, then check every state.</p>
            </div>
          </div>
          <div class="terminal"><Terminal/><span>{{server?'On the server':'From a coding agent'}}, run <code>design open . --trust</code></span></div>
          <details v-if="server" class="sharing">
            <summary>Share a checkout from another machine</summary>
            <p>Open the project on a paired worker that allows task sharing. Run these commands there with its profile name and local task ID.</p>
            <code>design worker NAME share TASK_ID</code>
            <code>design worker NAME</code>
            <p>Keep the worker running for live previews and feedback. Confirm checkout writes on the worker by default.</p>
          </details>
        </div>
      </div>
    </div>
  </main>
</template>

<style scoped>
.launch{overflow:auto;flex:1;background:#f7f8fb;padding:clamp(20px,5vw,68px) 20px}
.deck{margin:auto;max-width:1070px}
.lead,.lead span,.recent,.terminal,.modes,.inline,.row,.search{display:flex;align-items:center;gap:10px}
.lead,.recent{justify-content:space-between}
.lead{margin-bottom:26px}.lead span,.terminal{color:var(--muted);font-size:12px}
h1{font-size:30px;font-weight:650;letter-spacing:-.05em}
.split{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1fr);align-items:start;gap:clamp(20px,4vw,60px)}
section{border:1px solid var(--line);border-radius:16px;background:white;box-shadow:var(--floating);overflow:hidden}
.modes{padding:12px;gap:4px;border-bottom:1px solid var(--line);flex-wrap:wrap}
.modes button{flex:auto;white-space:nowrap;min-height:36px}
fieldset{display:grid;gap:18px;border:0;padding:clamp(18px,3vw,30px);margin:0;min-width:0}
label{display:block;font-size:13px;font-weight:550;min-width:0}
label small{font-weight:400;margin-left:4px}
input:not([type=checkbox]),select,textarea{width:100%;margin-top:7px;display:block;font:inherit;font-weight:400;color:#20283b;padding:10px 12px;border:1px solid #d5dae4;border-radius:8px;background:white;resize:vertical}
.inline{font-weight:450;align-items:flex-start}.inline input{accent-color:var(--blue);margin:2px 0;width:16px;height:16px;flex-shrink:0}
.row label{flex:1}.primary{justify-self:end;padding:10px 18px}.primary svg{margin-left:7px}
p,.catalog,summary{font-size:13px;color:var(--muted);line-height:1.6;overflow-wrap:anywhere}
.catalog{max-height:150px;overflow:auto;margin-top:8px}
[role=alert]{color:#a12929}
h2{font-size:17px;font-weight:620;letter-spacing:-.03em}.recent{margin:8px 0 16px}.recent span{color:var(--muted);font-size:13px}
.project{justify-content:flex-start;gap:14px;text-align:left;width:100%;border-bottom:1px solid var(--line);padding:16px 8px}
.project span:nth-child(2){min-width:0}.project small,.project strong{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.project strong{font-size:14px;font-weight:600}.project small{font-weight:420;margin-top:3px}
.project>svg{margin-left:auto;color:var(--muted)}
.badge{padding:10px;border-radius:10px;background:var(--pale);color:var(--blue);display:flex}
.history-list{min-width:0}.list{max-height:62vh;overflow:auto}
.terminal{margin-top:22px;align-items:baseline}.terminal code{white-space:nowrap}
.sharing{margin-top:12px}.sharing summary{color:var(--blue)}.sharing p{margin:8px 0}
.sharing code{display:block;font-size:12px;overflow-wrap:anywhere}
.search{gap:0}.search svg{position:absolute;margin-left:10px;color:var(--muted)}.search input:not([type=checkbox]){margin-top:0;padding-left:34px}
.no-projects{background:white;border:1px solid var(--line);border-radius:13px;padding:14px 14px 22px;text-align:center}
.no-projects p{padding:0 12px}.no-projects h3{margin:20px auto 5px;font-weight:580;font-size:15px;letter-spacing:-.02em}
.mini{display:flex;justify-content:center;align-items:center;gap:6%;height:127px;border-radius:9px}
.mini div{height:74px;width:22%;background:white;box-shadow:var(--floating);border:1px solid #dce1ec;border-radius:6px;padding:10px}
.mini b,.mini em{display:block;background:var(--line);border-radius:2px;height:4px;margin:6px 0}.mini b{height:12px;background:#dfe6fe}.mini em:last-child{width:63%}
.mini div:nth-child(2){outline:2px solid var(--blue)}.mini div:nth-child(2) b{background:#5277ee}
.mini div:last-child b{width:40%;height:28px;float:left;margin-right:6px}
@media(max-width:850px){.split{grid-template-columns:1fr}.deck{max-width:580px}.lead span{display:none}.launch{padding:20px 14px}.list{max-height:none}.lead{margin-bottom:14px}.modes button{font-size:12px}.row{align-items:stretch;flex-direction:column}}
</style>
