<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef } from 'vue'
import { RefreshCw, X } from '@lucide/vue'
import type { Foundations, connectPreview } from '../sdk/explorer'
import type { Tile } from './board'

type Links = Map<string, ReturnType<typeof connectPreview>>
const tiles = shallowRef<Tile[]>([])
const opened = ref(false)
const selected = ref('')
const reading = ref(false)
const data = shallowRef<Foundations>()
const tile = computed(() => tiles.value.find(item => item.key === selected.value))
let links: Links | undefined
let timer: number | undefined
let generation = 0

async function read() {
  clearTimeout(timer)
  const ticket = ++generation
  reading.value = true
  const report = await links?.get(selected.value)?.foundations()
  if (ticket !== generation || !opened.value) return
  reading.value = false
  data.value = report
  timer = window.setTimeout(read,1200)
}
function choose(next: string) {
  selected.value = next
  data.value = undefined
  void read()
}
function show(group: Tile[], bridges: Links) {
  tiles.value = group
  opened.value = true
  links = bridges
  choose(group.find(item=>!item.baseline)?.key ?? group[0]?.key ?? '')
}
function close() {
  generation++
  opened.value = false
  clearTimeout(timer)
  links = undefined
  data.value = undefined
}
function locate(id:number) { links?.get(selected.value)?.locate(id) }
onUnmounted(close)
defineExpose({ show })
</script>

<template>
  <aside v-if="opened" class="foundations" aria-label="Design foundations" @keydown.esc="close">
    <div class="foundation-title">
      <strong>Design foundations</strong>
      <button class="icon" aria-label="Measure again" title="Measure again" :disabled="reading" @click="read"><RefreshCw /></button>
      <button class="icon" aria-label="Close foundations" @click="close"><X /></button>
    </div>
    <div class="switches" v-if="tiles.length > 1">
      <button v-for="item in tiles" :key="item.key" :aria-pressed="selected === item.key" @click="choose(item.key)">{{ item.label }}</button>
    </div>
    <div v-if="data" class="samples">
      <small>{{ tile?.label }} · {{ data.width }} × {{ data.height }} · {{ data.theme }}</small>
      <p>Choose text or a control to find it in the live preview.</p>
      <details open v-if="data.typography.length">
        <summary>Typography</summary>
        <button v-for="item in data.typography" :key="item.id" class="sample" @click="locate(item.id)">
          <strong>{{ item.text }}</strong>
          <small>{{ item.family }} · {{ item.size }} / {{ item.lineHeight }} · {{ item.weight }}</small>
        </button>
      </details>
      <details open v-if="data.colors.length">
        <summary>Rendered colors</summary>
        <div class="color-grid">
          <div v-for="item in data.colors" :key="item.value" class="color">
            <span :style="{backgroundColor:item.value}" />{{ item.value }}
          </div>
        </div>
      </details>
      <details open v-if="data.controls.length">
        <summary>Controls</summary>
        <button v-for="item in data.controls" :key="item.id" class="sample" @click="locate(item.id)">
          <strong>{{ item.label }}</strong>
          <small>{{ item.component || item.role }} · {{ item.width }} × {{ item.height }} · {{ item.state }}</small>
          <small>Padding {{ item.padding }} · Radius {{ item.radius }}</small>
        </button>
      </details>
      <details v-if="data.spacing.length">
        <summary>Spacing</summary>
        <div class="prop" v-for="item in data.spacing" :key="item.property + item.value">
          <span>{{ item.property }} × {{ item.count }}</span><code>{{ item.value }}</code>
        </div>
      </details>
      <details open v-if="data.tokens.length">
        <summary>CSS tokens</summary>
        <div class="prop" v-for="item in data.tokens" :key="item.name + item.value">
          <span>{{ item.name }}</span><code>{{ item.value }}</code>
        </div>
      </details>
      <small v-if="data.truncated">Showing a sample of the visible elements.</small>
    </div>
    <p v-else role="status">{{ reading ? 'Reading the preview…' : 'Open a live preview to inspect its styles.' }}</p>
  </aside>
</template>

<style scoped>
.foundations { order:1; width:min(340px,42%); flex-shrink:0; border-left:1px solid var(--line); background:white; display:flex; flex-direction:column; gap:10px; padding:14px; font-size:13px; z-index:2 }
.foundation-title,.switches,.color,.prop { display:flex; align-items:center; gap:5px }
.foundation-title strong { margin-right:auto }
.switches { flex-wrap:wrap }
.samples { overflow:auto; overflow-wrap:anywhere; padding-right:4px }
p { color:var(--muted); font-size:12px; margin:4px 0 12px }
details { border-top:1px solid var(--line); padding-bottom:8px }
summary { padding:9px 0; font-weight:600 }
.sample { text-align:left; display:grid; justify-content:stretch; width:100%; gap:2px; padding:6px; margin-bottom:3px }
.sample strong { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:550 }
.sample small { font-size:11px; font-weight:400 }
.color-grid { display:grid; gap:5px }
.color { font-family:ui-monospace,monospace; font-size:11px; gap:9px }
.color span { width:27px; height:23px; border:1px solid #87878745; border-radius:5px }
.prop { justify-content:space-between; gap:10px; font-size:12px; margin-bottom:5px }
.prop code { color:var(--muted); text-align:right; font-size:11px }
@media (max-width:740px) { .foundations { position:absolute; inset:auto 0 0; width:100%; height:47%; border-top:1px solid var(--line); z-index:8 } }
</style>
