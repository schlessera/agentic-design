<script setup>
import { ref } from 'vue'
import { Select, SelectContent, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@ui-sdk/vue/select'
import './styles.css'
const props = defineProps({ initial: { type:String, default:'Team' }, disabled: Boolean })
const emit = defineEmits(['select'])
const choices = ['Personal', 'Team', 'Shared with the entire studio']
const value = ref(props.initial)
</script>

<template>
  <div data-component="Picker">
    <Select v-model:value="value" :items="choices" :disabled="disabled" @value-change="emit('select', $event)">
      <SelectLabel class="label"><slot name="label">Destination</slot></SelectLabel>
      <SelectTrigger class="select" data-design-sync="destination"><SelectValue /><span aria-hidden>⌄</span></SelectTrigger>
      <SelectContent class="list">
        <SelectItem v-for="name in choices" :key="name" class="option" :value="name" :data-design-sync="name">{{ name }}</SelectItem>
      </SelectContent>
    </Select>
  </div>
</template>
