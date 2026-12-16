<script setup lang="ts">
import { ref } from 'vue'
import { ArrowRight, KeyRound, LoaderCircle } from '@lucide/vue'

defineProps<{ busy: boolean; error: string; gateway: boolean }>()
const emit = defineEmits<{ pair: [code: string] }>()
const code = ref('')
const host = location.host
const origin = location.origin

function submit() {
  if (!code.value) return
  emit('pair', code.value)
  code.value = ''
}
</script>

<template>
  <main class="welcome dots">
    <LoaderCircle v-if="gateway && busy" class="spin" aria-label="Connecting" />
    <section v-else-if="gateway">
      <div class="mark"><KeyRound /></div>
      <h1>Open a new client link</h1>
      <p v-if="error" role="alert">{{ error }}</p>
      <p>Run this command on the client machine, replacing <b>NAME</b> with your profile name. Open the link it prints.</p>
      <code>design client NAME studio</code>
      <small>If your device access expired or was revoked, pair the client again first.</small>
    </section>
    <section v-else>
      <div class="mark"><KeyRound /></div>
      <h1>Pair this browser</h1>
      <p>Connect to <strong>{{ host }}</strong> to work on projects stored on the server.</p>
      <p>Run this on the server. Replace <b>laptop</b> with a name for this browser.</p>
      <code>design server invite browser laptop --origin {{ origin }}</code>
      <small>Use the server’s DESIGN_HOME if you run multiple profiles. Codes expire in five minutes and work once.</small>
      <form @submit.prevent="submit">
        <label>Pairing code
          <input v-model.trim="code" type="password" autocomplete="one-time-code" required
            :disabled="busy" placeholder="Paste your code" spellcheck="false" />
        </label>
        <p v-if="error" role="alert">{{ error }}</p>
        <button class="primary" :disabled="busy || !code">
          <LoaderCircle v-if="busy" class="spin" />{{ busy ? 'Connecting…' : 'Pair browser' }}<ArrowRight v-if="!busy" />
        </button>
        <small>Only pair a browser you trust. It can review designs and approve changes to server files.</small>
      </form>
    </section>
  </main>
</template>

<style scoped>
section { min-width: 0 }
code { overflow-wrap: anywhere; user-select: all; font-size: 13px }
form { display: grid; gap: 14px; margin-top: 21px }
label { font-weight: 560; font-size: 13px }
input { display: block; width: 100%; margin-top: 6px; border-radius: 8px; border: 1px solid #d5dae4; padding: 11px; font-size: 16px }
p[role=alert] { color: #a12929; margin: 0 }
</style>
