<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch, watchEffect } from 'vue'
import { createViewport, definePrimitive } from '@ui-sdk/core'
import {
  Aperture, Camera, Check, ChevronDown, ChevronUp, CircleAlert, Expand, GitFork, Hand,
  Link2, LoaderCircle, LockKeyhole, Minus, Monitor, Moon, MousePointer2, Plus, RotateCcw, Scan,
  ScanSearch, ShieldCheck, Smartphone, Sun, Unlink, ListTree, Palette,
} from '@lucide/vue'
import type { ComparisonSettings, ObservationContext, Revision, Story, Task, Theme } from '../sdk/client'
import { connectPreview, themedUrl } from '../sdk/explorer'
import type { MismatchReason, PreviewAction, Selection } from '../sdk/explorer'
import { exploration, layout, settings, stateTiles, type Tile } from './board'
import { builtOn } from './labels'
import type { Activity } from './activity'
import SelectionStatus from './Selection.vue'
import Foundations from './Foundations.vue'

const props = defineProps<{
  task: Task
  track: Activity
  reference?: string
  caseId?: string
  capturing?: string
  stateMode?: boolean
  active: boolean
}>()
const emit = defineEmits<{
  capture: [tile: Tile, context: ObservationContext]
  activate: [tile: Tile]
  configure: [settings: ComparisonSettings]
}>()

const surface = ref<HTMLDivElement>()
const layer = ref<HTMLDivElement>()
const foundations = ref<InstanceType<typeof Foundations>>()
const panMode = ref(false)
const inspecting = ref(false)
const lineage = ref(false)
const focused = ref('')
const controls = computed(() => settings(props.task,props.reference))
const steps = computed(() => {
  const catalog = new Map<string,Story>()
  for (const tile of tiles.value) {
    if (!tile.revision || (!tile.baseline && tile.row !== row.value) || tile.revision.status !== 'ready') continue
    for (const entry of tile.revision.catalog ?? []) if (!catalog.has(entry.id)) catalog.set(entry.id,entry)
  }
  return catalog
})
const canvasWidth = ref(0)
const canvasHeight = ref(0)
const grid = computed(() => layout(props.task, canvasWidth.value))
const publicRounds = computed(() => grid.value.rounds)
const stateColumns = computed(() => canvasWidth.value && canvasWidth.value <= 540 ? 2 : 3)
const progress: Record<Revision['status'], string> = {
  draft: 'Preparing source', building: 'Building preview', pending: 'Awaiting visual review',
  rejected: 'Needs repair',
  interrupted: 'Build interrupted', failed: 'Build failed', ready: 'Preview unavailable', superseded: 'Superseded',
}
const presetSizes = [
  { width: 390, height: 640, name: 'Phone' }, { width: 768, height: 960, name: 'Tablet' },
  { width: 1280, height: 800, name: 'Desktop' }, { width: 1440, height: 900, name: 'Wide' },
]
const selectedSize = computed(() => presetSizes.findIndex(s => s.width === controls.value.width && s.height === controls.value.height))
function changeSize(event: Event) {
  const size = presetSizes[Number((event.target as HTMLSelectElement).value)]
  if (size) emit('configure', { width: size.width, height: size.height })
}
function changeTheme(event: Event) {
  emit('configure', { theme: (event.target as HTMLSelectElement).value as Theme })
}
function changeStep(event: Event) {
  emit('configure',{step:(event.target as HTMLSelectElement).value})
}

const camera = definePrimitive({
  name: 'design-camera',
  state: () => ({ viewport: { x: 0, y: 0, zoom: 1 } }),
  live: ['viewport'],
  api: context => createViewport(context, {
    key: 'viewport', surface: () => surface.value, minZoom: () => 0.03, maxZoom: () => 2.5,
  }),
  slots: () => ({}),
})({ id: props.stateMode ? 'cases' : 'explore' })
const viewport = camera.api
const view = shallowRef(camera.get().viewport)
const unsubscribe = camera.subscribe(() => { view.value = camera.get().viewport })
const zoom = computed(() => view.value.zoom)
// Move the entire board in one transform. Panning within a row needn't
// render the Vue subtree or rewrite each tile's styles on every wheel event.
watchEffect(() => {
  const { x, y } = view.value
  if (surface.value) surface.value.style.backgroundPosition = x + 'px ' + y + 'px'
  if (layer.value) layer.value.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)'
})
const rows = computed(() => Math.max(1, props.stateMode ? Math.ceil((props.task.cases?.length ?? 0) / stateColumns.value) : publicRounds.value.length))
const center = computed(() => (canvasHeight.value / 2 - view.value.y) / view.value.zoom)
const activeRow = computed(() => {
  const boundary = center.value + (grid.value.stride - controls.value.height) / 2
  const row = grid.value.starts.findLastIndex(top => top <= boundary)
  return Math.max(0, Math.min(row, rows.value - 1))
})
const tiles = computed(() => {
  if (props.stateMode) return stateTiles(props.task,stateColumns.value)
  const all = exploration(props.task,activeRow.value,grid.value)
  // An archive can hold hundreds of independent, interactive documents.
  // Mount only the page the reviewer opened.
  if (!props.task.options?.archive) return all
  const selected = all.find(tile => tile.key === props.reference) ?? all[0]
  return selected ? [{ ...selected, left:0, top:0, width:controls.value.width, height:controls.value.height }] : []
})
const row = computed(() => {
  if (!props.stateMode) return activeRow.value
  let nearest = 0, distance = Infinity
  for (const tile of tiles.value) {
    const d = Math.abs(center.value - tile.top - tile.height / 2)
    if (d < distance) { distance = d; nearest = tile.row }
  }
  return nearest
})
// A fitted or zoomed-out board can show several rounds at once. Moving the
// camera within those rows shouldn't touch any of the preview connections.
const visibleRows = computed<{first:number, last:number}>(previous => {
  const { y, zoom } = view.value
  let first = row.value, last = first
  for (const tile of tiles.value) {
    if (y + tile.top * zoom >= canvasHeight.value || y + (tile.top + tile.height) * zoom <= 0) continue
    first = Math.min(first, tile.row)
    last = Math.max(last, tile.row)
  }
  return previous?.first === first && previous.last === last ? previous : {first,last}
})

const frameBudget = 18
const liveTiles = computed<Map<string,Tile>>(previous => {
  const live = new Map<string,Tile>()
  if (!canvasHeight.value) return live
  const available = new Map(tiles.value.filter(t => t.url).map(t => [t.key,t]))
  if (!props.stateMode && available.size <= frameBudget) return available

  const {first,last} = visibleRows.value
  const selected = props.stateMode ? props.caseId : props.reference
  const nearby:Tile[] = []
  for (const tile of available.values()) {
    if (tile.baseline || tile.key === focused.value || tile.key === props.capturing || tile.key === selected ||
        tile.row === row.value) live.set(tile.key,tile)
    else if (tile.row >= first - 1 && tile.row <= last + 1) nearby.push(tile)
  }
  // Fill visible rows before preloading either edge. Spend the remaining
  // slots on recently viewed documents so a short scroll back is instant.
  const outside = (tile:Tile) => Number(tile.row < first || tile.row > last)
  nearby.sort((a,b) => outside(a) - outside(b) || Math.abs(a.row - row.value) - Math.abs(b.row - row.value))
  for (const tile of nearby) {
    if (live.size >= frameBudget) break
    live.set(tile.key,tile)
  }
  if (previous) for (const [key,old] of previous) {
    if (live.size >= frameBudget) break
    const tile = available.get(key)
    if (tile && mountId(tile) === mountId(old)) live.set(key,tile)
  }
  return live
})
const displayed = computed(() => tiles.value.map(tile => ({
  tile, live: liveTiles.value.has(tile.key), builder: builtOn(props.task, tile.revision),
  x: Math.round(tile.left * zoom.value), y: Math.round(tile.top * zoom.value),
  w: tile.width * zoom.value, h: tile.height * zoom.value,
})))
const paths = computed(() => {
  if (!lineage.value || props.stateMode) return []
  const positions = new Map(displayed.value.map(item => [item.tile.key, item]))
  return displayed.value.flatMap(end => {
    const r = end.tile.revision
    const origins = r?.references?.length ? r.references.map(ref => ref.revisionId) : [r?.parent]
    return [...new Set(origins)].flatMap(id => {
      const start = id && positions.get(id)
      if (!start || start.tile.baseline || start.tile.row >= end.tile.row) return []
      const x1 = start.x + start.w / 2, y1 = start.y + start.h + 4
      const x2 = end.x + end.w / 2, y2 = end.y - 36
      const bend = (y1 + y2) / 2
      return [`M${x1} ${y1} C${x1} ${bend} ${x2} ${bend} ${x2} ${y2}`]
    })
  })
})

function fit(group: Tile[]) {
  const el = surface.value
  if (!el || !el.clientWidth || !group.length) return
  const narrow = el.clientWidth < 590
  const side = narrow ? 16 : 32
  const compact = el.clientHeight < 540
  viewport.fit({
    left: Math.min(...group.map(t => t.left)), top: Math.min(...group.map(t => t.top)),
    right: Math.max(...group.map(t => t.left + t.width)), bottom: Math.max(...group.map(t => t.top + t.height)),
  }, { padding: { left: side, right: side, top: props.stateMode ? 63 : compact ? 91 : 118, bottom: narrow ? 148 : compact ? 84 : 117 }, maxZoom: 1.15 })
}

function fitRow(n = row.value) {
  const group = tiles.value.filter(t => t.row === n && !t.baseline)
  for (const base of tiles.value.filter(t => t.baseline)) group.push({ ...base, top: group[0]?.top ?? base.top })
  fit(group)
}

function navigate(key: string) {
  const tile = tiles.value.find(t => t.key === key)
  if (tile) fit([tile])
}
function chooseRow(n: number) {
  resizeBoard()
  fitRow(n)
  const first = tiles.value.find(t => t.row === n && !t.baseline && t.url)
  if (first) emit('activate', first)
}
function compared(includeMissingSteps = false) {
  return tiles.value.filter(t => (t.row === row.value || t.baseline) &&
    (t.url || includeMissingSteps && t.missingStep) && !t.original)
}
function inspectFoundations() {
  foundations.value?.show(tiles.value.filter(tile => tile.row === row.value && tile.url), bridges)
}
defineExpose({ navigate, compared, fitRow, chooseRow, actionsById })

function startPan(event: PointerEvent) {
  if ((event.target as Element).closest('button, select, iframe, label')) return
  viewport.pointerdown(event)
}
function handleKey(event: KeyboardEvent) {
  if (event.key === 'Escape') inspect(false)
  if (event.target !== surface.value) return
  const directions: Record<string, [number, number]> = {
    ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60],
  }
  if (event.key in directions) {
    event.preventDefault()
    viewport.panBy(...directions[event.key])
  } else viewport.keydown(event)
}

// A preview is identified by its mount, not its label. Stop routing as soon
// as its URL changes, even before the replacement document finishes loading.
const bridges = new Map<string, ReturnType<typeof connectPreview>>()
// Two state cases can run the exact same story and steps in different themes.
const mountId = (tile: Tile) => tile.key + '\n' + tile.url + '\n' + JSON.stringify(tile.state?.steps ?? [])
// A frame starts in the theme current when it mounts. Later theme changes go
// through the bridge, so they never reload a mounted frame.
const sources = new Map<string, { src: string, theme?: Theme }>()
function frameSrc(tile: Tile) {
  const mount = mountId(tile)
  let source = sources.get(mount)
  if (!source) {
    // An inspector selection owns its recorded theme. Other URLs can contain
    // build defaults that the comparison or an individual case overrides.
    const src = themedUrl(tile.url!, tile.theme, undefined, selection.value ? 'preserve' : 'override')
    source = { src, theme: tile.theme }
    sources.set(mount, source)
  }
  return source.src
}
const loaded = ref(new Map<string, string>())
const ready = ref(new Set<string>())
const replayed = ref(new Set<string>())
function canCapture(tile: Tile) {
  return loaded.value.get(tile.key) === mountId(tile) && (!tile.state?.steps?.length || replayed.value.has(tile.key))
}
const warnings = ref(new Map<string, string>())
const mismatches = new Map<string, MismatchReason>()
const selection = computed(() => !props.stateMode && !props.task.options?.archive ? props.task.viewSettings?.selection : null)
const restored = ref(new Map<string, true | string>())
const selectionResult = computed(() => {
  const context = selection.value
  if (!context) return 'Missing observation'
  const tile = tiles.value.find(item => item.baseline && !item.original)
  if (!tile) return 'No current UI to compare'
  if (tile.view !== (context.explorer === 'app' ? 'screen' : 'component')) return 'Another view is open'
  if (tile.width !== context.width || tile.height !== context.height || tile.theme !== context.theme) return 'Display settings changed'
  return tile.selectionWarning ?? restored.value.get(tile.key) ?? 'Waiting for preview'
})
// Record only observed or acknowledged actions on this particular document.
// The export worker applies its fixture first, then these additional actions.
const actions = new Map<string, PreviewAction[]>()
const replayLimit = 40
// A case is reviewed with its own steps only, and an export replays a limited
// number. Offer a fresh preview once a tile shows something else.
const resettable = ref(new Set<string>())
function remember(key: string, action: PreviewAction) {
  const trace = actions.get(key) ?? []
  if (trace.length <= replayLimit) trace.push(action)
  actions.set(key,trace)
  if (props.stateMode || trace.length > replayLimit) resettable.value.add(key)
}
function actionsById(ids: string[]) {
  const result:Record<string,PreviewAction[]> = Object.create(null)
  for (const id of ids) {
    if (queues.has(id)) throw new Error('Wait for the previews to finish matching before exporting.')
    const trace = actions.get(id)
    if (!trace?.length) continue
    const tile = tiles.value.find(t => t.key === id)
    if (trace.length + (tile?.state?.steps?.length ?? 0) > replayLimit)
      throw new Error('Reset ' + (tile?.label ?? 'the preview') + ' before exporting. It has too many interactions to replay.')
    result[id] = trace
  }
  return result
}
const resets = ref(new Map<string, number>())
const frameKey = (tile: Tile) => mountId(tile) + '\n' + (resets.value.get(tile.key) ?? 0)
function reset(tile: Tile) {
  const group = groupKey(tile)
  const synced = controls.value.sync && !props.stateMode
  // The other previews would replay the same interactions in this one.
  if (synced) history.delete(group)
  for (const target of synced ? tiles.value.filter(t => groupKey(t) === group) : [tile]) {
    detach(target.key)
    resets.value.set(target.key, (resets.value.get(target.key) ?? 0) + 1)
  }
}
// Replaying only the final click would skip a disclosure or a previous step.
// Keep a bounded sequence per round and example, and wait for each result
// before dispatching the next action to that preview.
const history = new Map<string, PreviewAction[]>()
const queues = new Map<string, PreviewAction[]>()
const groupKey = (tile: Tile) => tile.row + '/' + (tile.step ?? '')
function enqueue(key: string, actions: PreviewAction[]) {
  const bridge = bridges.get(key)
  if (!bridge || !ready.value.has(key) || !actions.length) return
  const queued = queues.get(key)
  if (queued) {
    queued.push(...actions)
    return
  }
  queues.set(key, actions.slice())
  if (!mismatches.has(key)) warnings.value.set(key, 'Waiting for match')
  bridge.send(actions[0], props.stateMode)
}
function detach(key: string) {
  bridges.get(key)?.dispose()
  bridges.delete(key)
  loaded.value.delete(key)
  ready.value.delete(key)
  warnings.value.delete(key)
  mismatches.delete(key)
  restored.value.delete(key)
  actions.delete(key)
  resettable.value.delete(key)
  replayed.value.delete(key)
  queues.delete(key)
}
function inspect(enable: boolean) {
  inspecting.value = enable
  if (enable) panMode.value = false
  for (const bridge of bridges.values()) bridge.inspect(enable)
}
function capture(tile: Tile, region?: Selection) {
  if (!tile.revision || !tile.url || !canCapture(tile) || props.capturing) return
  const trace = actions.get(tile.key) ?? []
  const steps = [...tile.state?.steps ?? [], ...trace]
  emit('capture', tile, {
    width: tile.width, height: tile.height, theme: tile.theme, view: tile.view, caseId: tile.state?.id,
    region: region?.label, story: tile.state?.story ?? tile.selectedStory ?? props.task.story,
    step: tile.step, steps:steps.length ? steps : undefined, state: { selection: region, action:trace.at(-1) },
  })
}
function sendAction(source: Tile, action: PreviewAction) {
  props.track(action.kind, {revisionId:source.revision?.id})
  remember(source.key, action)
  if (!controls.value.sync || props.stateMode || !props.active) return
  const group = groupKey(source)
  const previous = history.get(group) ?? []
  if (previous.length <= 32) previous.push(action)
  history.set(group, previous)
  for (const target of tiles.value) {
    if (target.key !== source.key && target.url && groupKey(target) === group) enqueue(target.key,[action])
  }
}
const loading = new WeakMap<HTMLIFrameElement, {start:number, timer:number}>()
const vTiming = {
  beforeMount(frame:HTMLIFrameElement, {value:revisionId}:{value?:string}) {
    const start = performance.now()
    const timer = window.setTimeout(() => {
      props.track('preview.timeout', {revisionId,durationMs:performance.now()-start})
    }, 15_000)
    loading.set(frame, {start,timer})
  },
  unmounted(frame:HTMLIFrameElement) {
    clearTimeout(loading.get(frame)?.timer)
    loading.delete(frame)
  },
}
function attach(event: Event, tile: Tile) {
  const frame = event.target as HTMLIFrameElement
  const key = tile.key
  if (!tile.url || frame.src !== frameSrc(tile)) return
  detach(key)
  const mount = mountId(tile)
  loaded.value.set(key, mount)
  const live = () => {
    const item = liveTiles.value.get(key)
    return item && mountId(item) === mount && frameSrc(item) === frame.src ? item : undefined
  }
  const warn = (reason: string) => warnings.value.set(key, reason)
  const bridge = connectPreview(frame, {
    ready() {
      const mounted = live()
      if (!mounted) return
      const timing = loading.get(frame)
      if (timing) {
        clearTimeout(timing.timer)
        loading.delete(frame)
        props.track('preview.ready', {revisionId:mounted.revision?.id,durationMs:performance.now()-timing.start})
      }
      ready.value.add(key)
      bridge.inspect(inspecting.value)
      // Storybook re-renders on every globals update, even an unchanged one.
      if (mounted.theme && mounted.theme !== sources.get(mount)?.theme) bridge.theme(mounted.theme)
      if (mounted.state?.steps?.length) {
        if (mounted.state.steps.length > replayLimit) warn('Too many interactions to restore')
        else enqueue(key, mounted.state.steps)
        return
      }
      const context = selection.value
      if (context && !mounted.original && !mounted.selectionWarning &&
          mounted.view === (context.explorer === 'app' ? 'screen' : 'component')) {
        if (mounted.baseline || controls.value.sync) bridge.restore(context)
      }
      const actions = history.get(groupKey(mounted))
      if (actions && controls.value.sync && !props.stateMode) {
        if (actions.length > 32) warn('Too many interactions to restore')
        else enqueue(key, actions)
      }
    },
    selected(region) {
      const mounted = live()
      if (!mounted || !inspecting.value || !props.active) return
      inspect(false)
      capture(mounted, region)
    },
    escaped() { inspect(false) },
    action(action) {
      const mounted = live()
      if (selection.value && mounted?.baseline) restored.value.set(key,'Preview changed after opening')
      if (mounted && !inspecting.value) sendAction(mounted, action)
    },
    restored(result) {
      if (live()) restored.value.set(key,result)
    },
    mismatch(message, reason) {
      if (!live() || !props.stateMode && !controls.value.sync) return
      if (mismatches.get(key) !== reason) {
        props.track('preview.mismatch', {revisionId:tile.revision?.id,failed:true,reason})
        mismatches.set(key, reason)
      }
      warn(message)
    },
    synced(success) {
      const queue = queues.get(key)
      if (!queue) return
      if (!success) {
        queues.delete(key)
        if (props.stateMode) resettable.value.add(key)
        return
      }
      const action = queue.shift()
      if (action && !props.stateMode) remember(key,action)
      if (queue.length) return bridge.send(queue[0], props.stateMode)
      queues.delete(key)
      if (props.stateMode) replayed.value.add(key)
      warnings.value.delete(key)
      mismatches.delete(key)
    },
    theme(applied) { if (!applied) warn('Theme unavailable') },
  })
  bridges.set(key, bridge)
}
watch(liveTiles, (frames, previous) => {
  for (const [key, src] of loaded.value) {
    const tile = frames.get(key)
    if (!tile || mountId(tile) !== src) detach(key)
  }
  const current = new Set([...frames.values()].map(mountId))
  for (const mount of sources.keys()) if (!current.has(mount)) sources.delete(mount)
  for (const tile of frames.values()) {
    if (tile.theme && tile.theme !== previous.get(tile.key)?.theme && ready.value.has(tile.key))
      bridges.get(tile.key)?.theme(tile.theme)
  }
})
watch(() => controls.value.sync, sync => {
  if (props.stateMode) return
  warnings.value.clear()
  mismatches.clear()
  if (!sync) {
    history.clear()
    queues.clear()
    for (const bridge of bridges.values()) bridge.cancelSync()
  }
})
watch(() => props.active, active => {
  if (!active) inspect(false)
})

let unbind: (() => void) | undefined
const cameraKey = 'design.camera.' + props.task.id + (props.stateMode ? '.states' : '.rounds')
let initialized = false
let lastSize = ''
function resizeBoard() {
  if (!props.active || !surface.value?.clientWidth || !surface.value.clientHeight || !tiles.value.length) return
  canvasWidth.value = surface.value.clientWidth
  canvasHeight.value = surface.value.clientHeight
  const size = [surface.value.clientWidth, surface.value.clientHeight].join('x')
  if (!initialized) {
    initialized = true
    lastSize = size
    const raw = sessionStorage.getItem(cameraKey)
    if (raw) {
      const saved = JSON.parse(raw)
      if (saved.size === size && saved.rows === rows.value) {
        viewport.setViewport(saved.view)
        return
      }
    }
    fitRow(props.stateMode ? 0 : rows.value - 1)
  } else if (size !== lastSize) {
    lastSize = size
    fitRow()
  }
}
const resize = new ResizeObserver(resizeBoard)
function saveCamera() {
  if (initialized) sessionStorage.setItem(cameraKey, JSON.stringify({ size: lastSize, rows: rows.value, view: view.value }))
}
onMounted(() => {
  unbind = viewport.bindPan(surface.value!)
  resizeBoard()
  resize.observe(surface.value!)
  window.addEventListener('pagehide', saveCamera)
})
onUnmounted(() => {
  saveCamera()
  window.removeEventListener('pagehide', saveCamera)
  for (const key of bridges.keys()) detach(key)
  resize.disconnect()
  unbind?.()
  unsubscribe()
  camera.destroy()
})
watch(() => [controls.value.width, controls.value.height].join('x'), () => fitRow())
watch(() => publicRounds.value.map(g => g.items.length).join(','), (_next, previous) => {
  // The baseline can autofocus its first control. Always fit the newly reserved
  // first round. Reveals reuse those slots without changing the camera.
  if (props.active && !props.stateMode && (!previous || document.activeElement?.tagName !== 'IFRAME')) fitRow(rows.value - 1)
})
watch(() => !!tiles.value.length, () => nextTick(resizeBoard))
</script>

<template>
  <section class="canvas" :aria-label="stateMode ? 'State canvas' : 'Exploration canvas'">
    <Foundations v-if="active && !stateMode" :key="row" ref="foundations" />
    <div class="canvas-floor">
    <SelectionStatus v-if="selection" :selection="selection" :result="selectionResult"
      @clear="emit('configure', {selection:null})" />
    <div v-if="!stateMode" class="view-controls floating" role="group" aria-label="Comparison settings">
      <button v-if="!task.options?.archive" :aria-pressed="controls.view === 'component'" @click="emit('configure', {view: 'component'})">Component</button>
      <button v-if="!task.options?.archive" :aria-pressed="controls.view === 'screen'" @click="emit('configure', {view: 'screen'})">
        {{ task.simulated ? 'Simulated screen' : 'Screen' }}
      </button>
      <span v-if="!task.options?.archive" class="separator" />
      <label v-if="!selection && !task.options?.archive && (steps.size || controls.step)" class="picker step-picker"
        :title="steps.get(controls.step)?.title || 'Match a story or step across alternatives'">
        <ListTree />
        <span>{{ controls.step ? steps.get(controls.step)?.title || controls.step : 'Step' }}</span><ChevronDown />
        <select aria-label="Story or step" :value="controls.step" @change="changeStep">
          <option value="">Default</option>
          <option v-if="controls.step && !steps.has(controls.step)" :value="controls.step" disabled>{{ controls.step }} · missing</option>
          <option v-for="entry in steps.values()" :key="entry.id" :value="entry.id">{{ entry.title }}</option>
        </select>
      </label>
      <label class="picker" title="Viewport size">
        <Smartphone v-if="controls.width < 600" /><Monitor v-else />
        <span>{{ controls.width }} × {{ controls.height }}</span><ChevronDown />
        <select aria-label="Viewport size" :value="selectedSize" @change="changeSize">
          <option v-if="selectedSize < 0" value="-1" disabled>{{ controls.width }} × {{ controls.height }}</option>
          <option v-for="(size, index) in presetSizes" :key="size.name" :value="index">{{ size.name }} · {{ size.width }} × {{ size.height }}</option>
        </select>
      </label>
      <label class="picker" title="Theme">
        <Moon v-if="controls.theme === 'dark'" /><Sun v-else />
        <span>{{ controls.theme ?? 'Story' }}</span><ChevronDown />
        <select aria-label="Theme" :value="controls.theme ?? ''" @change="changeTheme">
          <option value="" disabled>Story theme</option>
          <option value="light">Light</option><option value="dark">Dark</option><option value="system">System</option>
        </select>
      </label>
      <button v-if="!task.options?.archive" class="icon" aria-label="Sync interactions" :aria-pressed="controls.sync"
        :title="controls.sync ? 'Sync is on. Click to interact independently.' : 'Sync future interactions'"
        @click="emit('configure', { sync: !controls.sync })">
        <Link2 v-if="controls.sync" /><Unlink v-else />
      </button>
      <button class="icon" aria-label="Design foundations" title="Inspect type, colors and components" :disabled="!compared().length"
        @click="inspectFoundations"><Palette /></button>
      <button v-if="rows > 1" class="icon" aria-label="Show lineage" :aria-pressed="lineage"
        title="Show contributions from previous rounds" @click="lineage = !lineage"><GitFork /></button>
    </div>
    <div ref="surface" class="surface dots" tabindex="0" aria-label="Pan with arrows. Press plus or minus to zoom."
      :class="{ 'hand-mode': panMode }"
      :style="{ backgroundSize: Math.max(12, 20 * zoom) + 'px ' + Math.max(12, 20 * zoom) + 'px' }"
      @wheel="viewport.wheel" @keydown="handleKey" @pointerdown="startPan">
      <div ref="layer" class="tile-layer">
      <svg v-if="paths.length" class="lineage" aria-hidden="true">
        <path v-for="(d,i) in paths" :key="i" :d="d" />
      </svg>
      <article v-for="{tile,live,builder,x,y,w,h} in displayed" :key="tile.key" class="tile" :aria-label="tile.label"
        :class="{
          selected: (stateMode ? caseId : reference) === tile.key,
          locked: !stateMode && task.lockedId === tile.key,
          empty: !tile.revision && !tile.state && !tile.original,
        }"
        :style="{ transform: 'translate(' + x + 'px,' + y + 'px)', width: w + 'px', height: h + 'px' }">
        <header class="tile-bar">
          <button v-if="tile.revision || tile.state" class="tile-name" :disabled="!tile.state && !tile.url"
            :title="tile.title || tile.label" :aria-label="'Reference ' + tile.label"
            :aria-pressed="(stateMode ? caseId : reference) === tile.key" @click="emit('activate', tile)">
            <span :class="tile.baseline || tile.state || task.options?.archive ? 'tile-label' : 'code'">{{ tile.label }}</span>
            <span v-if="tile.title" class="tile-label secondary-title">{{ tile.title }}</span>
            <LockKeyhole v-if="!stateMode && task.lockedId === tile.key" class="locked-icon" aria-label="Locked" />
            <Check v-else-if="!task.options?.archive && (tile.state ?? tile.revision)?.status === 'ready' && !tile.baseline" class="reviewed" aria-label="Reviewed" />
          </button>
          <span v-else-if="tile.original" class="tile-label">{{ tile.label }}</span>
          <template v-else><span class="code">1a</span><span class="tile-label">Round 1</span></template>
          <div class="tile-controls">
            <button v-if="resettable.has(tile.key)" class="icon" :aria-label="'Reset ' + tile.label"
              title="Undo interactions in this preview" @click="reset(tile)"><RotateCcw /></button>
            <button v-if="tile.url && !tile.original && !task.options?.archive" class="icon camera" :disabled="!!capturing || !canCapture(tile)"
              :aria-label="'Capture ' + (tile.baseline ? 'Current' : tile.label)" title="Capture this view for feedback"
              @pointerdown.prevent @click="capture(tile)">
              <LoaderCircle v-if="capturing === tile.key" class="spin" />
              <Camera v-else />
            </button>
            <button class="icon" :aria-label="'Fit ' + tile.label" title="Fit this preview" @click="fit([tile])"><Expand /></button>
          </div>
        </header>
        <div class="window">
          <iframe v-if="tile.url && live" v-timing="tile.revision?.id" :key="frameKey(tile)" :src="frameSrc(tile)" :data-revision-id="tile.revision?.id" :data-case-id="tile.state?.id"
            :width="tile.width" :height="tile.height" :style="{transform: 'scale(' + zoom + ')',
              colorScheme: tile.theme === 'system' ? 'light dark' : tile.theme, backgroundColor: tile.theme ? 'Canvas' : undefined}"
            :title="(tile.baseline && !tile.original ? 'Current' : tile.label) + ' preview'" sandbox="allow-scripts allow-same-origin"
            :inert="(inspecting && !ready.has(tile.key)) || panMode" @focus="focused = tile.key" @blur="focused = ''"
            referrerpolicy="no-referrer" @load="attach($event, tile)" />
          <button v-else-if="tile.url" class="placeholder" @click="navigate(tile.key); emit('activate', tile)">
            <Expand /> Open preview
          </button>
          <div v-else-if="tile.missingStep" class="placeholder" role="status">
            <CircleAlert /><strong>{{ tile.view === 'screen' ? 'Screen step unavailable' : 'Missing step' }}</strong>
            <small>{{ steps.get(controls.step)?.title || controls.step }}</small>
            <button class="secondary" @click="emit('configure',{step:''})">Use default</button>
          </div>
          <div v-else-if="tile.original" class="placeholder" role="status"><CircleAlert />Original view unavailable</div>
          <div v-else-if="tile.state" class="placeholder" role="status">
            <CircleAlert /><strong>{{ tile.state.error || 'Missing preview' }}</strong><small>Ask the agent for a fixture.</small>
          </div>
          <div v-else-if="tile.revision" class="placeholder" role="status">
            <CircleAlert v-if="tile.revision.error || ['ready', 'failed', 'interrupted'].includes(tile.revision.status)" />
            <ShieldCheck v-else-if="tile.revision.status === 'pending'" />
            <LoaderCircle v-else class="spin" />
            <strong>{{ tile.revision.status === 'ready' && tile.view === 'screen' ? 'Screen unavailable' : progress[tile.revision.status] }}</strong>
            <small v-if="tile.revision.error">{{ tile.revision.error }}</small>
          </div>
          <div v-else class="placeholder">
            <Aperture />
            <strong>{{ task.events.length ? 'Waiting for the agent' : 'Your first alternative' }}</strong>
            <small>{{ task.events.length ? 'The preview will appear here after visual review.' : 'Send a brief to start exploring.' }}</small>
          </div>
        </div>
        <footer v-if="builder || tile.detail || warnings.has(tile.key) || tile.state || inspecting || tile.title" class="tile-caption">
          <strong v-if="tile.title" class="compact-title" :title="tile.title">{{ tile.title }}</strong>
          <span v-if="inspecting && !ready.has(tile.key)" class="warning">Selection unavailable</span>
          <span v-else-if="warnings.has(tile.key)" class="warning" :title="warnings.get(tile.key)">{{ warnings.get(tile.key) }}</span>
          <span v-else-if="tile.state" :class="{warning: tile.state.status !== 'ready'}">
            {{ tile.state.status === 'ready' ? 'Reviewed' : tile.state.status === 'pending' ? 'Awaiting review' : tile.state.status }} · {{ tile.detail }}
          </span>
          <span v-else :title="tile.detail">{{ tile.detail }}</span>
          <span v-if="builder" :title="builder">Built on {{ builder }}</span>
        </footer>
      </article>
      </div>
    </div>
    <div class="toolbar" role="group" aria-label="Canvas navigation">
      <button class="icon" :aria-pressed="!panMode && !inspecting" aria-label="Interact with previews" title="Interact" @click="inspect(false); panMode = false">
        <MousePointer2 />
      </button>
      <button class="icon" :aria-pressed="panMode" aria-label="Pan across previews" title="Pan across previews" @click="inspect(false); panMode = true">
        <Hand />
      </button>
      <button v-if="!task.options?.archive" class="icon" :aria-pressed="inspecting" aria-label="Reference a region" title="Select a region without activating controls"
        @click="inspect(!inspecting)"><ScanSearch /></button>
      <span class="separator" />
      <button class="icon" aria-label="Zoom out" :disabled="zoom <= 0.03" @click="viewport.zoomBy(0.8)"><Minus /></button>
      <button class="zoom" title="Reset zoom" @click="viewport.zoomTo(1)">{{ Math.round(100 * zoom) }}%</button>
      <button class="icon" aria-label="Zoom in" :disabled="zoom >= 2.5" @click="viewport.zoomBy(1.25)"><Plus /></button>
      <button class="icon" aria-label="Fit comparison" title="Fit comparison" @click="fitRow()"><Scan /></button>
      <template v-if="rows > 1">
        <span class="separator" />
        <button class="icon" :disabled="!row" aria-label="Previous round" @click="chooseRow(row - 1)"><ChevronUp /></button>
        <button class="round-number" :aria-label="'Go to round ' + (row + 1)" @click="fitRow()">{{ row + 1 }}/{{ rows }}</button>
        <button class="icon" :disabled="row >= rows - 1" aria-label="Next round" @click="chooseRow(row + 1)"><ChevronDown /></button>
      </template>
    </div>
    <span v-if="inspecting" class="inspect-tip" role="status">Choose an element to reference · Esc to exit</span>
    </div>
  </section>
</template>
