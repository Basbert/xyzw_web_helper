<template>
  <div class="helper-quantity-select">
    <n-select
      :value="selection"
      :options="quantityOptions"
      :disabled="disabled"
      :data-testid="testId"
      @update:value="selectQuantity"
    />
    <n-input-number
      v-if="selection === 'custom'"
      :value="customQuantity"
      :min="1"
      :max="Number.MAX_SAFE_INTEGER"
      :step="1"
      :validator="isValidQuantity"
      :show-button="false"
      :disabled="disabled"
      :data-testid="`${testId}-custom`"
      aria-label="自定义消耗数量"
      placeholder="输入数量"
      @update:value="updateCustomQuantity"
    />
  </div>
</template>

<script setup>
import { computed, ref } from "vue";

const props = defineProps({
  value: { type: Number, default: 10 },
  options: { type: Array, required: true },
  disabled: { type: Boolean, default: false },
  testId: { type: String, required: true },
});
const emit = defineEmits(["update:value"]);

const selection = ref(props.value);
const customQuantity = ref(null);
const quantityOptions = computed(() => [
  ...props.options,
  { label: "自定义", value: "custom" },
]);

const isValidQuantity = (value) => Number.isSafeInteger(value) && value > 0;

function selectQuantity(value) {
  selection.value = value;
  emit("update:value", value === "custom" ? customQuantity.value : value);
}

function updateCustomQuantity(value) {
  customQuantity.value = value;
  emit("update:value", isValidQuantity(value) ? value : null);
}
</script>

<style scoped>
.helper-quantity-select {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  min-width: 0;
}
</style>
