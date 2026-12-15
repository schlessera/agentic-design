<script setup>
import { ref } from 'vue'
import Picker from './Picker.vue'
import landscape from './landscape.svg'
const props = defineProps({initial: {type: String, default: 'Team'}, step: {type: Number, default: 0}})
const space = ref(props.initial)
const page = ref(props.step)
const caption = ref('Hills at dusk')
</script>

<template>
  <main :data-design-step="page">
    <header><small>Field notes</small><mark>{{ page + 1 }} of 3</mark></header>
    <h1>{{ ['Save a reference', 'Add a note', 'Review your note'][page] }}</h1>
    <article>
      <img :src="landscape" alt="Layered green hills at dusk" />
      <Picker v-if="page === 0" :initial="space" @select="space = $event"><template #label>Destination</template></Picker>
      <template v-if="page === 1">
        <label for="note">Description</label>
        <textarea id="note" v-model="caption" />
      </template>
      <h2 v-if="page === 2">{{ caption }}</h2>
      <output>Saved in {{ space }}</output>
    </article>
    <footer>
      <button v-if="page > 0" data-design-sync="back" @click="page--">Back</button>
      <button class="primary" data-design-sync="continue" @click="page = (page + 1) % 3">
        {{ ['Continue', 'Review', 'Start again'][page] }}
      </button>
    </footer>
  </main>
</template>
