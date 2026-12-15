<script setup>
import Coverage from './Coverage.vue'
</script>

<template>
  <Story id="review-coverage" title="State review / Coverage">
    <Variant id="before" title="Before review"><Coverage stage="before" /></Variant>
    <Variant id="after" title="All reviewed"><Coverage stage="after" /></Variant>
    <Variant id="empty" title="Empty inventory"><Coverage stage="empty" /></Variant>
    <Variant id="missing" title="Missing previews"><Coverage stage="missing" /></Variant>
    <Variant id="mixed" title="Changed and unchecked"><Coverage stage="mixed" /></Variant>
  </Story>
</template>
