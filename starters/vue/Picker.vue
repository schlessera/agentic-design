<script setup>
import { ref } from 'vue'
import './styles.css'
const props = defineProps({ initial: { type:String, default:'Team' }, disabled: Boolean })
const emit = defineEmits(['select'])
const choices = ['Personal', 'Team', 'Shared with the entire studio']
const value = ref(props.initial)
</script>

<template>
  <label data-component="Picker"><slot name="label">Destination</slot>
    <select v-model="value" :disabled="disabled" @change="emit('select',value)">
      <option v-for="name in choices" :key="name">{{ name }}</option>
    </select>
  </label>
</template>
