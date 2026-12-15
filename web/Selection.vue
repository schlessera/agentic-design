<script setup lang="ts">
import { Check, CircleAlert } from '@lucide/vue'
import type { DesignSelection } from '../sdk/inspector'

defineProps<{ selection:DesignSelection; result:true|string }>()
defineEmits<{ clear:[] }>()
</script>

<template>
  <details class="design-selection">
    <summary :class="{ verified: result === true }">
      <Check v-if="result === true" /><CircleAlert v-else />
      <span>{{ result === true ? 'Observed state matched' : 'Unverified · ' + result }}</span>
    </summary>
    <div>
      <strong>{{ selection.story || selection.pathname }}</strong>
      <p v-if="selection.region">Selected · {{ selection.region.label }}</p>
      <p>{{ selection.width }} × {{ selection.height }} · {{ selection.theme }}</p>
      <p v-for="(value, key) in selection.controls" :key="key">{{ key }} · {{ value }}</p>
      <p v-if="result !== true" role="status">{{ result }}</p>
      <p v-else>Visible text and controls matched the original observation. Visual review is still required.</p>
      <button @click="$emit('clear')">Clear imported selection</button>
    </div>
  </details>
</template>

<style scoped>
.design-selection { position:absolute; z-index:4; top:68px; left:50%; transform:translateX(-50%); max-width:calc(100% - 24px); background:white; border:1px solid var(--line); box-shadow:var(--floating); border-radius:10px; font-size:12px }
summary { display:flex; align-items:center; gap:6px; list-style:none; color:#8a520f; padding:6px 10px }
summary span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
summary.verified { color:var(--green) }
details > div { display:grid; gap:8px; padding:12px; width:min(300px, calc(100vw - 56px)); max-height:40vh; overflow:auto; overflow-wrap:anywhere; border-top:1px solid var(--line) }
button { color:var(--blue); background:var(--pale) }
</style>
