<script setup>
defineProps({
  items: { type: Array, default: () => [] },
  heading: { type: String, default: "待处理清单" },
});
</script>

<template>
  <section v-if="items.length" class="daily-follow-ups" :aria-label="heading">
    <strong>{{ heading }}</strong>
    <ul>
      <li v-for="{ name, detail } in items" :key="name">
        <span class="action-name">{{ name }}</span>
        <span class="action-detail">{{ detail }}</span>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.daily-follow-ups {
  margin-top: 12px;
  color: var(--text-primary);
  font-size: var(--font-size-sm, 14px);
}

.daily-follow-ups ul {
  display: grid;
  gap: 8px;
  max-height: min(34vh, 18rem);
  overflow: auto;
  margin: 6px 0 0;
  padding: 0 6px 0 1.25em;
  list-style: disc;
}

.action-name {
  font-weight: 600;
  margin-right: 0.5em;
}

.action-detail {
  color: var(--text-secondary);
  overflow-wrap: anywhere;
}
</style>
