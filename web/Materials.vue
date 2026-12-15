<script setup lang="ts">
import { computed, ref, shallowRef } from 'vue'
import { BookmarkPlus, Check, ChevronLeft, ImagePlus, Link2, LoaderCircle, Plus, X } from '@lucide/vue'
import type { DesignClient, Material, MaterialDetail, MaterialInput, Revision, Task, Theme } from '../sdk/client'
import { message } from './labels'
import { settings } from './board'

const props = defineProps<{ task: Task; client: DesignClient; selected?: Revision; disabled?: boolean; server?: boolean }>()
const emit = defineEmits<{ refresh: []; cite: [item: Material]; visit: [id: string] }>()
const modal = ref<HTMLDialogElement>()
const busy = ref('')
const error = ref('')
const screen = ref<'task' | 'library' | 'add' | 'inspect'>('task')
const source = ref<'file' | 'upload' | 'url'>('upload')
const title = ref('')
const path = ref('')
const url = ref('')
const authorized = ref(false)
const selector = ref('')
const disclosure = ref('')
const width = ref(390)
const height = ref(640)
const theme = ref<Theme>('system')
const file = shallowRef<File>()
const saved = ref(false)
const library = shallowRef<Material[]>([])
const detail = shallowRef<MaterialDetail>()
const material = computed(() => detail.value?.material)
const node = ref(0)
const element = computed(() => detail.value?.structure[node.value])
const note = ref('')
const items = computed(() => screen.value === 'library' ? library.value : props.task.materials ?? [])
const publicAllowed = computed(() => !props.task.worker && props.task.options?.publicResearch !== false)
const offline = computed(() => props.task.worker?.online === false)

function open(id?: string) {
  error.value = ''
  if (id) inspect(id)
  else if (props.task.materials?.length) screen.value = 'task'
  else create()
  modal.value?.showModal()
}
defineExpose({ open })
function create() {
  error.value = ''
  source.value = 'upload'
  title.value = path.value = url.value = selector.value = disclosure.value = ''
  authorized.value = false
  file.value = undefined
  const defaults = settings(props.task)
  width.value = defaults.width
  height.value = defaults.height
  theme.value = defaults.theme ?? 'system'
  screen.value = 'add'
}
function selectFile(e: Event) { file.value = (e.target as HTMLInputElement).files?.[0] }
async function imageData(image: File) {
  if (image.size > 8 * 1024 * 1024) throw new Error('Choose an image up to 8 MiB.')
  const reader = new FileReader()
  return new Promise<string>((resolve, reject) => {
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('Could not read the file.'))
    reader.readAsDataURL(image)
  })
}
async function request(action: string, operation: () => Promise<void>) {
  if (busy.value || offline.value) return
  busy.value = action
  error.value = ''
  try { await operation() }
  catch (reason) { error.value = message(reason) }
  finally { busy.value = '' }
}
async function load(id: string) {
  const result = await props.client.readMaterial(props.task.id, id)
  detail.value = result
  saved.value = false
  note.value = ''
  node.value = 0
  screen.value = 'inspect'
}
async function inspect(id: string) {
  await request('Opening reference', () => load(id))
}
async function showLibrary() {
  await request('Opening library', async () => {
    library.value = await props.client.library(props.task.id)
    screen.value = 'library'
  })
}
async function add() {
  await request(source.value === 'url' ? 'Capturing page' : 'Adding image', async () => {
    const input: MaterialInput = { title:title.value.trim() || undefined }
    if (source.value === 'upload') {
      if (!file.value) throw new Error('Choose an image.')
      input.data = await imageData(file.value)
      input.title ||= file.value.name
    } else if (source.value === 'url') {
      if (!authorized.value || !publicAllowed.value) throw new Error('Page capture needs authorization.')
      Object.assign(input,{url:url.value.trim(),width:width.value,height:height.value,theme:theme.value,
        open:disclosure.value.trim() || undefined,selector:selector.value.trim() || undefined,authorized:true})
    } else input.path = path.value.trim()
    const result = await props.client.addMaterial(props.task.id,input)
    emit('refresh')
    await load(result.id)
  })
}
async function save() {
  if (!material.value) return
  const id = material.value.id
  await request('Saving to library', async () => {
    await props.client.saveMaterial(props.task.id,id)
    saved.value = true
  })
}
async function use(id: string) {
  await request('Adding to task', async () => {
    const item = await props.client.importMaterial(props.task.id,id)
    emit('refresh')
    await load(item.id)
  })
}
async function link() {
  if (!props.selected || !material.value || !note.value.trim()) return
  const id = material.value.id
  const revision = props.selected.id
  await request('Linking direction', async () => {
    await props.client.useMaterial(props.task.id,id,revision,note.value.trim())
    emit('refresh')
    await load(id)
  })
}
function cite() {
  if (!material.value) return
  emit('cite',material.value)
  modal.value?.close()
}
</script>

<template>
  <dialog ref="modal" class="agent-dialog options materials" aria-labelledby="materials-title"
    @cancel="busy && $event.preventDefault()" @close="detail = undefined">
    <header>
      <button v-if="screen === 'add' || screen === 'inspect'" class="icon" aria-label="All references" :disabled="!!busy"
        @click="error = ''; screen = 'task'"><ChevronLeft /></button>
      <h2 id="materials-title">{{ screen === 'inspect' ? material?.title : screen === 'add' ? 'Add a reference' : 'References' }}</h2>
      <button class="icon" aria-label="Close references" :disabled="!!busy" @click="modal?.close()"><X /></button>
    </header>
    <p v-if="offline" role="status" class="warning">References will be available when {{ task.worker?.name }} reconnects.</p>
    <template v-if="screen === 'task' || screen === 'library'">
      <nav>
        <button :disabled="!!busy" :aria-pressed="screen === 'task'" @click="error = ''; screen = 'task'">This task</button>
        <button v-if="!task.worker" :disabled="!!busy" :aria-pressed="screen === 'library'" @click="showLibrary">Saved library</button>
        <button :disabled="!!busy || offline" class="secondary" @click="create"><Plus /> Add</button>
      </nav>
      <p v-if="!items.length">{{ task.worker ? 'Add an image for your agent.' : screen === 'task' ? 'Add an image or capture a page for your agent.' : 'Save a reference here to reuse it across projects.' }}</p>
      <section v-for="item in items" :key="item.id">
        <div><strong>{{ item.title }}</strong><small>{{ item.url || item.path || 'Uploaded image' }}</small></div>
        <button v-if="screen === 'task'" :disabled="!!busy || offline" @click="inspect(item.id)">Inspect</button>
        <button v-else :disabled="!!busy" @click="use(item.id)">Add to task</button>
      </section>
    </template>
    <form v-if="screen === 'add'" @submit.prevent="add">
      <nav v-if="!task.worker">
        <button type="button" :aria-pressed="source === 'upload'" @click="source = 'upload'">Upload</button>
        <button v-if="!server" type="button" :aria-pressed="source === 'file'" @click="source = 'file'">Project file</button>
        <button v-if="publicAllowed" type="button" :aria-pressed="source === 'url'" @click="source = 'url'">Web page</button>
      </nav>
      <label>Reference title<input v-model="title" placeholder="Optional" /></label>
      <label v-if="source === 'upload'">Image<input type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml" required @change="selectFile" /></label>
      <label v-if="source === 'file'">Image path in the project<input v-model="path" placeholder="assets/logo.png" required /></label>
      <template v-if="source === 'url'">
        <label>Page URL<input v-model="url" type="url" required @input="authorized = false" /></label>
        <div class="dimensions-row">
          <label>Width<input v-model.number="width" type="number" min="100" max="4096" required /></label>
          <label>Height<input v-model.number="height" type="number" min="100" max="4096" required /></label>
          <label>Theme<select v-model="theme"><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
        </div>
        <label>Control to open<input v-model="disclosure" placeholder="Optional CSS selector, e.g. #menu-button" /></label>
        <label>Region to capture<input v-model="selector" placeholder="Optional CSS selector, e.g. .picker" /></label>
        <label class="inline"><input v-model="authorized" type="checkbox" required /> I have permission to capture this page.</label>
      </template>
      <footer>
        <button v-if="!task.worker" type="button" :disabled="!!busy" @click="showLibrary">Saved library</button>
        <button class="primary" :disabled="!!busy || offline"><ImagePlus /> {{ source === 'url' ? 'Capture page' : 'Add image' }}</button>
      </footer>
    </form>
    <template v-if="screen === 'inspect' && material && detail">
      <small>{{ material.url || material.path || 'Uploaded image' }}</small>
      <p>{{ material.width }} × {{ material.height }} {{ material.theme }} {{ material.selector }} <span v-if="material.open"> · Opened {{ material.open }}</span></p>
      <p v-if="material.blocked || material.truncated" class="warning">
        {{ material.blocked ? material.blocked + ' requests blocked.' : '' }} {{ material.truncated ? 'Structure truncated.' : '' }}
      </p>
      <img class="shot" :src="'data:image/png;base64,' + detail.image" alt="Reference preview" />
      <p v-if="material.measurement === 'inferred'">Image only. Layout and typography are inferred.</p>
      <template v-else-if="element">
        <label>Observed elements
          <select v-model.number="node">
            <option v-for="(n, i) in detail.structure" :key="i" :value="i">{{ i+1 }} · {{ n.role || n.tag }} {{ n.text?.slice(0, 60) }}</option>
          </select>
        </label>
        <details>
          <summary>Computed styles and state · {{ Math.round(element.rect.width) }} × {{ Math.round(element.rect.height) }}</summary>
          <dl><template v-for="(value, key) in {...element.styles, ...element.state}" :key="key"><dt>{{ key }}</dt><dd>{{ value }}</dd></template></dl>
        </details>
      </template>
      <section v-for="(use, i) in material.uses" :key="i">
        <p>{{ use.note }}</p>
        <button @click="modal?.close(); emit('visit', use.revisionId)">{{ task.revisions.find(r => r.id === use.revisionId)?.label ?? 'Earlier design' }}</button>
      </section>
      <form v-if="selected && !selected.superseded && selected.label !== 'Current'" @submit.prevent="link">
        <label>How did this influence {{ selected.label }}?
          <input v-model="note" placeholder="How the pattern fits your project" required />
        </label>
        <button class="secondary" :disabled="!!busy || offline || !note.trim()"><Link2 /> Link to {{ selected.label }}</button>
      </form>
      <footer>
        <button v-if="!task.worker" :disabled="!!busy || saved" @click="save"><Check v-if="saved" /><BookmarkPlus v-else /> {{ saved ? 'Saved' : 'Save to library' }}</button>
        <button class="primary" :disabled="!!busy || disabled" @click="cite">Use in message</button>
      </footer>
    </template>
    <p v-if="busy" role="status"><LoaderCircle class="spin" /> {{ busy }}…</p>
    <p v-if="error" role="alert" class="error">{{ error }}</p>
  </dialog>
</template>

<style scoped>
.materials { width: min(525px, calc(100vw - 28px)) }
header h2 { flex: 1 }
nav, section, .dimensions-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap }
nav { margin: 14px 0 }
nav .secondary, section button { margin-left: auto }
section { border-top: 1px solid var(--line); padding: 8px 0 }
section div, section p { flex: 1; min-width: 100px }
small { display: block }
.dimensions-row { flex-wrap: nowrap; gap: 10px }
.dimensions-row label { flex: 1; min-width: 0 }
.shot { max-width: 100%; max-height: 36vh; margin-inline: auto; border: 1px solid var(--line) }
details { margin-top: 10px; font-size: 12px }
summary { color: var(--blue) }
dl { display: grid; grid-template-columns: minmax(0,1fr) minmax(0,2fr); gap: 3px 8px; padding: 10px; background: var(--soft); border-radius: 8px; margin-top: 8px }
dt { color: var(--muted) }
form .secondary { margin-top: 8px }
</style>
