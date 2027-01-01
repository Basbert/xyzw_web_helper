<template>
  <div v-if="visible" class="helper-run-progress" aria-live="polite">
    <n-progress
      v-if="total > 0"
      type="line"
      :percentage="Math.min(100, Math.max(0, (completed / total) * 100))"
      :show-indicator="false"
      :height="8"
    />
    <p>{{ text }}</p>
  </div>
</template>

<script setup>
defineProps({
  visible: { type: Boolean, default: false },
  completed: { type: Number, default: 0 },
  total: { type: Number, default: 0 },
  text: { type: String, default: "" },
});
</script>

<style scoped>
.helper-run-progress {
  display: flex;
  flex-direction: column;
  gap: 6px;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  margin-top: 12px;
}
.helper-run-progress p {
  margin: 0;
  overflow-wrap: anywhere;
}
</style>
