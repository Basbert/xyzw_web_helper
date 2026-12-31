<template>
  <div class="status-card consumption-progress">
    <div class="card-header">
      <div class="header-left">
        <span class="icon">📊</span>
        <span class="title">消耗活动进度</span>
      </div>
      <n-button
        size="small"
        :disabled="!connected || state.isRunning"
        :loading="refreshing"
        @click="fetchActivityData"
      >
        刷新库存与进度
      </n-button>
    </div>

    <p class="description">
      {{
        plan.active
          ? "按当前活动进度和剩余库存估算"
          : "未确认当前活动进度，按新一期从零开始估算"
      }}
      <span v-if="!connected"> · 当前未连接，库存可能已过时</span>
      <span v-else-if="refreshFailed"> · 刷新未完成，请稍后重试</span>
    </p>

    <div class="estimate">
      <div class="estimate-label">预计黄金道具 / 金鱼目标</div>
      <div class="estimate-value">
        {{ plan.estimatedGold ?? "—" }} / {{ GOLD_TARGET }}
      </div>
      <p v-if="plan.estimatedGold !== null" class="description">
        约相当于 {{ (plan.estimatedGold / GOLD_TARGET).toFixed(2) }} 次所需道具
      </p>
      <p v-else class="description">请刷新角色库存后计算</p>
      <n-progress
        v-if="plan.estimatedGold !== null"
        type="line"
        :percentage="Math.min(100, (plan.estimatedGold / GOLD_TARGET) * 100)"
        :show-indicator="false"
        :height="8"
      />
      <div v-if="plan.active" class="estimate-detail">
        当前黄金 {{ plan.stockGold ?? "—" }} · 普通库存
        {{ plan.stockOrdinary ?? "—" }} · 档位累计 {{ plan.totalObtained }}
      </div>
      <div class="estimate-detail">
        库存预计可再得普通道具 {{ plan.maxAdditional ?? "—" }} 个
      </div>
      <div v-if="plan.remainingOrdinary !== null" class="estimate-detail">
        目标尚需新增 {{ plan.remainingOrdinary }} 个普通道具
        <template
          v-if="
            plan.maxAdditional !== null &&
            plan.maxAdditional < plan.remainingOrdinary
          "
        >
          · 现有库存预计差 {{ plan.remainingOrdinary - plan.maxAdditional }} 个
        </template>
      </div>
      <p class="description">
        按平均 {{ ORDINARY_PER_GOLD }} 个普通道具产出 1
        个黄金道具估算，实际开启有随机性。按现有库存直算，未计活动产出、返箱、购入鱼竿等后续资源。
      </p>
    </div>

    <div class="setting-item">
      <span>预计后续收获盐罐（次）</span>
      <n-input-number
        v-model:value="saltBudget"
        :min="0"
        :max="60"
        :step="1"
        size="small"
      />
    </div>

    <div class="progress-list">
      <div v-for="item in plan.progress" :key="item.id" class="progress-item">
        <div class="item-header">
          <span class="item-name">{{ item.name }}</span>
          <span class="item-values">
            {{ item.current }} / {{ item.nextTarget }} {{ item.unit }}
          </span>
        </div>
        <n-progress
          type="line"
          :percentage="Math.min(100, (item.current / item.nextTarget) * 100)"
          :color="item.isCompleted ? '#52c41a' : '#1890ff'"
          :show-indicator="false"
          :height="8"
        />
        <div class="item-footer">
          <span>
            {{ item.id === 4 ? "预计" : "库存" }}
            {{ item.available ?? "—" }} {{ item.unit }}
          </span>
          <span v-if="item.additionalItems !== null">
            可达 {{ item.reachableTarget }} 档 · 新增普通
            {{ item.additionalItems }}
          </span>
          <span v-else>库存待确认</span>
        </div>
      </div>
    </div>
    <p class="description">
      高级捕获仅计黄金鱼竿，宝箱按木质 1、青铜 10、黄金 20、铂金 50 积分换算。
    </p>

    <div class="setting-item">
      <n-button
        type="primary"
        size="small"
        :disabled="!canPlan"
        @click="showCombosModal = true"
      >
        查看库存可行方案
      </n-button>
      <span v-if="plan.remainingOrdinary === 0" class="description"
        >按估算已满足目标</span
      >
      <span
        v-else-if="
          plan.maxAdditional !== null &&
          plan.maxAdditional < plan.remainingOrdinary
        "
        class="description"
      >
        现有库存预计不足
      </span>
    </div>

    <div v-if="plan.active || inventory.ordinary > 0" class="setting-item">
      <span>使用普通道具</span>
      <n-input-number
        v-model:value="activityNumber"
        :min="1"
        :max="Math.max(1, inventory.ordinary || 0)"
        :step="1"
        size="small"
      />
      <n-button
        type="primary"
        size="small"
        :disabled="!canOpen"
        :loading="state.isRunning"
        @click="openActivityItem"
      >
        打开普通道具
      </n-button>
    </div>
    <n-modal
      v-model:show="showCombosModal"
      preset="card"
      title="库存可行方案（最多 20 个）"
      style="width: min(800px, calc(100vw - 32px))"
    >
      <p class="description">
        优先展示刚好达到目标的组合，同等奖励优先使用各类库存比例较低的方案。
      </p>
      <div class="cp-modal-scroll">
        <div v-if="feasibleCombos.length === 0">
          当前没有需追加消耗的可行方案
        </div>
        <div
          v-for="(combo, index) in feasibleCombos"
          :key="index"
          class="combo"
        >
          <strong>方案 {{ index + 1 }} · 新增普通 {{ combo.reward }} 个</strong>
          <ol>
            <li v-for="step in combo.steps" :key="step.id">
              {{ step.name }}消耗 {{ step.cost }} {{ step.unit }}，达到
              {{ step.threshold }} 档，新增普通 {{ step.delta }} 个
            </li>
          </ol>
        </div>
      </div>
      <template #footer>
        <n-space align="center" justify="end">
          <n-button @click="showCombosModal = false">关闭</n-button>
        </n-space>
      </template>
    </n-modal>
  </div>
</template>

<script setup>
import { useMessage } from "naive-ui";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useTokenStore } from "@/stores/tokenStore";
import {
  calculateConsumptionProgress,
  findConsumptionPlans,
  findConsumptionTasks,
  GOLD_TARGET,
  ORDINARY_PER_GOLD,
  readConsumptionInventory,
} from "@/utils/consumptionProgress";

const tokenStore = useTokenStore();
const message = useMessage();
const state = ref({ isRunning: false });
const activityNumber = ref(4);
const saltBudget = ref(0);
const showCombosModal = ref(false);
const refreshing = ref(false);
const refreshFailed = ref(false);
const activityPayload = ref(null);
const roleVerified = ref(false);
let generation = 0;

const selectedId = computed(() => tokenStore.selectedToken?.id);
const connected = computed(
  () =>
    !!selectedId.value &&
    tokenStore.getWebSocketStatus(selectedId.value) === "connected",
);
const socket = computed(
  () =>
    selectedId.value && tokenStore.getWebSocketClient(selectedId.value)?.socket,
);
const inventory = computed(() =>
  readConsumptionInventory(tokenStore.gameData?.roleInfo),
);
const tasks = computed(() => findConsumptionTasks(activityPayload.value));
const plan = computed(() =>
  calculateConsumptionProgress(inventory.value, tasks.value, saltBudget.value),
);
const canPlan = computed(
  () =>
    plan.value.remainingOrdinary > 0 &&
    plan.value.maxAdditional !== null &&
    plan.value.maxAdditional >= plan.value.remainingOrdinary,
);
const feasibleCombos = computed(() =>
  showCombosModal.value && canPlan.value
    ? findConsumptionPlans(plan.value.progress, plan.value.remainingOrdinary)
    : [],
);
const canOpen = computed(
  () =>
    connected.value &&
    roleVerified.value &&
    !state.value.isRunning &&
    !refreshing.value &&
    Number.isSafeInteger(activityNumber.value) &&
    activityNumber.value > 0 &&
    inventory.value.ordinary !== null &&
    activityNumber.value <= inventory.value.ordinary,
);

async function fetchActivityData() {
  if (!connected.value || refreshing.value) return;
  const id = selectedId.value;
  const current = generation;
  refreshing.value = true;
  refreshFailed.value = false;

  try {
    const [roleResult, activityResult] = await Promise.allSettled([
      tokenStore.sendGetRoleInfo(id, {}, 2),
      tokenStore.sendMessageWithPromise(id, "activity_get", {}, 10000),
    ]);
    if (generation !== current) return;

    activityPayload.value =
      activityResult.status === "fulfilled" ? activityResult.value : null;
    roleVerified.value =
      roleResult.status === "fulfilled" && !!roleResult.value;
    refreshFailed.value = !activityPayload.value || !roleVerified.value;
  } finally {
    if (generation === current) refreshing.value = false;
  }
}

watch(
  () => [selectedId.value, connected.value, socket.value],
  ([id], previous) => {
    generation++;
    activityPayload.value = null;
    roleVerified.value = false;
    refreshing.value = false;
    refreshFailed.value = false;
    showCombosModal.value = false;
    if (id !== previous?.[0]) saltBudget.value = 0;
    if (connected.value) fetchActivityData();
  },
  { immediate: true },
);

watch(
  () => tokenStore.gameData?.commonActivityInfo,
  (value) => {
    if (connected.value && !refreshing.value && value)
      activityPayload.value = value;
  },
);

onBeforeUnmount(() => {
  generation++;
});

async function openActivityItem() {
  if (!canOpen.value) return;
  const id = selectedId.value;
  const current = generation;
  const number = activityNumber.value;
  const currentSocket = socket.value;
  state.value.isRunning = true;

  try {
    await tokenStore.sendMessageWithPromise(
      id,
      "item_openpack",
      { itemId: 5261, index: 0, number },
      10000,
      {
        beforeSend: () =>
          generation === current &&
          selectedId.value === id &&
          socket.value === currentSocket &&
          connected.value,
      },
    );
    if (generation === current)
      message.success("道具开启请求成功，正在刷新库存");
  } catch {
    if (generation === current)
      message.warning("开启结果未确认，请核对库存后再操作");
  } finally {
    if (generation === current && connected.value) await fetchActivityData();
    state.value.isRunning = false;
  }
}
</script>

<style scoped lang="scss">
.status-card {
  background: var(--bg-secondary);
  border-radius: var(--radius-lg);
  padding: var(--spacing-md);
  border: 1px solid var(--border-light);
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.header-left,
.card-header,
.setting-item,
.item-header,
.item-footer {
  display: flex;
  align-items: center;
  gap: 8px;
}
.card-header,
.item-header,
.item-footer {
  justify-content: space-between;
}
.card-header,
.setting-item,
.item-footer {
  flex-wrap: wrap;
}
.title,
.item-name {
  font-weight: 600;
  color: var(--text-primary);
}
.estimate {
  background: var(--bg-primary);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.estimate-label,
.description,
.item-footer {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  margin: 0;
}
.estimate-value {
  font-size: 26px;
  color: var(--primary-color);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.estimate-detail,
.setting-item,
.item-header {
  font-size: var(--font-size-sm);
}
.setting-item .n-input-number {
  width: 92px;
}
.progress-list {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.progress-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.item-values {
  font-variant-numeric: tabular-nums;
}
.cp-modal-scroll {
  max-height: 60vh;
  overflow-y: auto;
}
.combo {
  margin-top: 12px;
  padding: 10px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-md);
}
.combo ol {
  padding-left: 24px;
  margin: 6px 0 0;
}
</style>
