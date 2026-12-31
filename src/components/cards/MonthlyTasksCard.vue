<template>
  <MyCard class="monthly-tasks" :status-class="monthActivity ? 'active' : ''">
    <template #icon>
      <img src="/icons/1736425783912140.png" alt="月度任务" />
    </template>
    <template #title>
      <h3>月度任务</h3>
      <p>进度与一键补齐</p>
    </template>
    <template #badge>
      <span v-if="remainingDays > 0">剩余 {{ remainingDays }} 天</span>
      <span v-else>本月最后一天</span>
    </template>
    <template #default>
      <div class="monthly-row">
        <div class="row-title">钓鱼进度</div>
        <div class="row-value">
          {{ fishNum }} / {{ FISH_TARGET }}（{{ fishPercent }}%）
        </div>
      </div>
      <div class="monthly-row">
        <div class="row-title">竞技场进度</div>
        <div class="row-value">
          {{ arenaNum }} / {{ ARENA_TARGET }}（{{ arenaPercent }}%）
          <span v-if="!isArenaActivityOpen" class="status-indicator closed"
            >(当前未在开放时间)</span
          >
        </div>
      </div>
      <div class="action-row">
        <button
          class="action-button secondary"
          :disabled="monthLoading || fishToppingUp || arenaToppingUp"
          @click="fetchMonthlyActivity"
        >
          {{ monthLoading ? "刷新中..." : "刷新进度" }}
        </button>

        <n-button-group>
          <n-button
            class="action-button"
            :disabled="monthLoading || fishToppingUp"
            @click="topUpMonthly('fish')"
          >
            {{ fishToppingUp ? "补齐中..." : "钓鱼补齐" }}
          </n-button>
          <n-dropdown
            :options="fishMoreOptions"
            trigger="click"
            @select="onFishMoreSelect"
          >
            <n-button :disabled="monthLoading || fishToppingUp">▾</n-button>
          </n-dropdown>
        </n-button-group>

        <n-button-group>
          <n-button
            class="action-button"
            :disabled="monthLoading || arenaToppingUp || !isArenaActivityOpen"
            @click="topUpMonthly('arena')"
          >
            {{ arenaToppingUp ? "补齐中..." : "竞技场补齐" }}
          </n-button>
          <n-dropdown
            :options="arenaMoreOptions"
            trigger="click"
            @select="onArenaMoreSelect"
          >
            <n-button
              :disabled="monthLoading || arenaToppingUp || !isArenaActivityOpen"
              >▾</n-button
            >
          </n-dropdown>
        </n-button-group>
      </div>
      <p v-if="fishResult" class="description" aria-live="polite">
        {{ fishResult }}
      </p>
      <p class="description muted">
        补齐规则：让“当前天数比例”和“完成比例”一致；若无剩余天数则按满额（{{
          FISH_TARGET
        }}/{{ ARENA_TARGET }}）计算。
      </p>
    </template>
  </MyCard>
</template>

<script setup>
import { useMessage } from "naive-ui";
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { useTokenStore } from "@/stores/tokenStore";
import { runMonthlyFishing } from "@/utils/monthlyFishing";
import MyCard from "../Common/MyCard.vue";

const tokenStore = useTokenStore();
const message = useMessage();

const FISH_TARGET = 320;
const ARENA_TARGET = 240;

const monthLoading = ref(false);
const fishToppingUp = ref(false);
const fishResult = ref("");
const arenaToppingUp = ref(false);
const monthActivity = ref(null);
let isUnmounted = false;
let sessionGeneration = 0;
let monthlyRequestId = 0;
let clockTimer = null;
const currentTimeMs = ref(Date.now());

const monthDate = computed(
  () => new Date(currentTimeMs.value + 8 * 60 * 60 * 1000),
);
const daysInMonth = computed(() =>
  new Date(
    Date.UTC(
      monthDate.value.getUTCFullYear(),
      monthDate.value.getUTCMonth() + 1,
      0,
    ),
  ).getUTCDate(),
);
const dayOfMonth = computed(() => monthDate.value.getUTCDate());
const remainingDays = computed(() =>
  Math.max(0, daysInMonth.value - dayOfMonth.value),
);
const monthProgress = computed(() =>
  Math.min(1, Math.max(0, dayOfMonth.value / daysInMonth.value)),
);

const myMonthInfo = computed(() => monthActivity.value?.myMonthInfo || {});
const myArenaInfo = computed(() => monthActivity.value?.myArenaInfo || {});

const fishNum = computed(() => Number(myMonthInfo.value?.["2"]?.num || 0));
const arenaNum = computed(() => Number(myArenaInfo.value?.num || 0));
const fishPercent = computed(() =>
  Math.min(100, Math.round((fishNum.value / FISH_TARGET) * 100)),
);
const arenaPercent = computed(() =>
  Math.min(100, Math.round((arenaNum.value / ARENA_TARGET) * 100)),
);

const fishShouldBe = computed(() =>
  remainingDays.value === 0
    ? FISH_TARGET
    : Math.min(FISH_TARGET, Math.ceil(monthProgress.value * FISH_TARGET)),
);
const arenaShouldBe = computed(() =>
  remainingDays.value === 0
    ? ARENA_TARGET
    : Math.min(ARENA_TARGET, Math.ceil(monthProgress.value * ARENA_TARGET)),
);

const fishMoreOptions = [{ label: "一键完成", key: "complete-fish" }];
const arenaMoreOptions = [{ label: "一键完成", key: "complete-arena" }];

const isConnected = computed(() => {
  if (!tokenStore.selectedToken) return false;
  return (
    tokenStore.getWebSocketStatus(tokenStore.selectedToken.id) === "connected"
  );
});

const isArenaOpenAt = (timeMs) => {
  const hour = new Date(timeMs + 8 * 60 * 60 * 1000).getUTCHours();
  return hour >= 6 && hour < 22;
};
const isArenaActivityOpen = computed(() => isArenaOpenAt(currentTimeMs.value));

const fetchMonthlyActivity = async (
  targetTokenId = tokenStore.selectedToken?.id,
  { silent = false } = {},
) => {
  const resolvedTokenId =
    typeof targetTokenId === "string" || typeof targetTokenId === "number"
      ? targetTokenId
      : tokenStore.selectedToken?.id;
  if (!resolvedTokenId || !tokenStore.selectedToken) {
    return message.warning("请先选择Token");
  }
  if (
    tokenStore.selectedToken.id !== resolvedTokenId ||
    tokenStore.getWebSocketStatus(resolvedTokenId) !== "connected"
  )
    return false;
  const requestId = ++monthlyRequestId;
  const startGeneration =
    typeof sessionGeneration === "number" ? sessionGeneration : null;
  monthLoading.value = true;
  try {
    const result = await tokenStore.sendMessageWithPromise(
      resolvedTokenId,
      "activity_get",
      {},
      10000,
    );
    const generationChanged =
      startGeneration !== null &&
      typeof sessionGeneration === "number" &&
      sessionGeneration !== startGeneration;
    if (
      isUnmounted ||
      generationChanged ||
      requestId !== monthlyRequestId ||
      tokenStore.selectedToken?.id !== resolvedTokenId
    )
      return false;
    const act =
      result?.activity ||
      result?.body?.activity ||
      result?.data?.activity ||
      result;
    monthActivity.value = act || null;
    if (act && !silent) message.success("月度任务进度已更新");
    return Boolean(act && typeof act === "object");
  } catch (e) {
    const generationChanged =
      startGeneration !== null &&
      typeof sessionGeneration === "number" &&
      sessionGeneration !== startGeneration;
    if (
      !isUnmounted &&
      !generationChanged &&
      requestId === monthlyRequestId &&
      tokenStore.selectedToken?.id === resolvedTokenId
    ) {
      if (!silent) message.error(`获取月度任务失败：${e.message}`);
    }
    return false;
  } finally {
    if (requestId === monthlyRequestId) monthLoading.value = false;
  }
};

const readMonthlyProgress = (activity, type) => {
  const raw =
    type === "fish"
      ? activity?.myMonthInfo?.["2"]?.num
      : activity?.myArenaInfo?.num;
  if (
    raw === undefined ||
    raw === null ||
    (typeof raw !== "number" && typeof raw !== "string") ||
    (typeof raw === "string" && !raw.trim())
  )
    return null;
  const count = Number(raw);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
};

const topUpMonthly = (type) => {
  const isFish = type === "fish";
  const target = isFish ? FISH_TARGET : ARENA_TARGET;
  const current = isFish ? fishNum.value : arenaNum.value;
  currentTimeMs.value = Date.now();
  const shouldBe = isFish ? fishShouldBe.value : arenaShouldBe.value;
  const need = Math.max(0, shouldBe - current);
  if (isFish) return autoTopUpFish(need, shouldBe, target);
  if (need <= 0) return message.success("当前进度已达标，无需补齐");
  return autoTopUpArena(need, shouldBe, target);
};

const completeMonthly = (type) => {
  const isFish = type === "fish";
  const target = isFish ? FISH_TARGET : ARENA_TARGET;
  const current = isFish ? fishNum.value : arenaNum.value;
  const need = Math.max(0, target - current);
  if (isFish) return autoTopUpFish(need, target, target);
  if (need <= 0) return message.success("已满额，无需完成");
  return autoTopUpArena(need, target, target);
};

const onFishMoreSelect = (key) => {
  if (key === "complete-fish") completeMonthly("fish");
};
const onArenaMoreSelect = (key) => {
  if (key === "complete-arena") completeMonthly("arena");
};

const autoTopUpFish = async (_need, shouldBe, target) => {
  if (fishToppingUp.value) return;
  if (!tokenStore.selectedToken) return message.warning("请先选择Token");
  if (!isConnected.value) return message.warning("请先建立WS连接");
  const tokenId = tokenStore.selectedToken.id;
  const initialClient = tokenStore.wsConnections?.[tokenId]?.client ?? null;
  const initialSocket = initialClient?.socket;
  const startGeneration =
    typeof sessionGeneration === "number" ? sessionGeneration : null;
  let sessionInvalidated = false;
  const isSessionActive = () => {
    if (sessionInvalidated) return false;
    const active =
      !isUnmounted &&
      (startGeneration === null || sessionGeneration === startGeneration) &&
      tokenStore.selectedToken?.id === tokenId &&
      tokenStore.getWebSocketStatus(tokenId) === "connected" &&
      (!initialClient ||
        (tokenStore.wsConnections?.[tokenId]?.client === initialClient &&
          initialClient.socket === initialSocket));
    if (!active) sessionInvalidated = true;
    return active;
  };
  fishToppingUp.value = true;
  fishResult.value = "正在读取本月最新进度...";
  try {
    const result = await runMonthlyFishing({
      target: Math.min(shouldBe, target),
      isSessionActive,
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      readProgress: async () => {
        const refreshed = await fetchMonthlyActivity(tokenId, { silent: true });
        return refreshed
          ? readMonthlyProgress(monthActivity.value, "fish")
          : null;
      },
      readRole: () =>
        tokenStore.sendMessageWithPromise(
          tokenId,
          "role_getroleinfo",
          {},
          10000,
          { beforeSend: isSessionActive },
        ),
      send: (cmd, params, timeout) =>
        tokenStore.sendMessageWithPromise(tokenId, cmd, params, timeout, {
          beforeSend: isSessionActive,
        }),
      onStatus: (text) => {
        if (isSessionActive()) fishResult.value = text;
      },
    });
    if (!isSessionActive()) return;
    fishResult.value =
      result.progress === null
        ? result.detail
        : `${result.detail}（月度进度 ${result.progress}/${target}）`;
    if (result.status === "completed") message.success(fishResult.value);
    else message.warning(fishResult.value);
  } finally {
    fishToppingUp.value = false;
  }
};

const pickArenaTargetId = (targets) => {
  const candidate =
    targets?.rankList?.[0] ||
    targets?.roleList?.[0] ||
    targets?.targets?.[0] ||
    targets?.targetList?.[0] ||
    targets?.list?.[0];

  if (candidate?.roleId) return candidate.roleId;
  if (candidate?.id) return candidate.id;
  return targets?.roleId || targets?.id;
};

const autoTopUpArena = async (need, shouldBe, target) => {
  if (!tokenStore.selectedToken) return message.warning("请先选择Token");
  if (!isConnected.value) return message.warning("请先建立WS连接");
  if (readMonthlyProgress(monthActivity.value, "arena") === null)
    return message.warning("请先刷新并确认月度竞技场进度");
  currentTimeMs.value = Date.now();
  if (!isArenaActivityOpen.value)
    return message.warning("竞技场活动已关闭，请在北京时间 6:00-22:00 操作");
  arenaToppingUp.value = true;
  try {
    const tokenId = tokenStore.selectedToken.id;
    const initialClient = tokenStore.wsConnections?.[tokenId]?.client ?? null;
    const initialSocket = initialClient?.socket;
    const startGeneration =
      typeof sessionGeneration === "number" ? sessionGeneration : null;
    let sessionInvalidated = false;
    const isSessionActive = () => {
      if (sessionInvalidated) return false;
      const generationChanged =
        startGeneration !== null &&
        typeof sessionGeneration === "number" &&
        sessionGeneration !== startGeneration;
      const active =
        !isUnmounted &&
        !generationChanged &&
        tokenStore.selectedToken?.id === tokenId &&
        tokenStore.getWebSocketStatus(tokenId) === "connected" &&
        (!initialClient ||
          (tokenStore.wsConnections?.[tokenId]?.client === initialClient &&
            initialClient.socket === initialSocket));
      if (!active) sessionInvalidated = true;
      return active;
    };
    try {
      await tokenStore.sendMessageWithPromise(
        tokenId,
        "arena_startarea",
        {},
        6000,
      );
    } catch {}
    if (!isSessionActive()) return;
    let safetyCounter = 0;
    const safetyMaxFights = 100;
    let round = 1;
    let remaining = need;
    while (
      remaining > 0 &&
      safetyCounter < safetyMaxFights &&
      isSessionActive()
    ) {
      const planFights = Math.ceil(remaining / 2);
      message.info(
        `竞技场补齐 第${round}轮：计划战斗 ${planFights} 场（估算每胜+2）`,
      );
      let roundBlocked = false;
      for (
        let i = 0;
        i < planFights && safetyCounter < safetyMaxFights && isSessionActive();
        i++
      ) {
        let targets;
        try {
          targets = await tokenStore.sendMessageWithPromise(
            tokenId,
            "arena_getareatarget",
            {},
            8000,
          );
        } catch (err) {
          if (isSessionActive()) {
            message.error(`获取竞技场目标失败：${err.message}`);
          }
          roundBlocked = true;
          break;
        }
        if (!isSessionActive()) break;

        console.info("[Arena] 获取竞技场目标响应", targets);
        const targetId = pickArenaTargetId(targets);
        if (!targetId) {
          message.warning("未找到可用的竞技场目标，已停止此轮");
          roundBlocked = true;
          break;
        }
        try {
          await tokenStore.sendMessageWithPromise(
            tokenId,
            "fight_startareaarena",
            { targetId },
            15000,
          );
        } catch (e) {
          if (isSessionActive()) {
            message.error(`竞技场对决失败：${e.message}`);
          }
          roundBlocked = true;
          break;
        }
        safetyCounter++;
        if (!isSessionActive()) break;
        await new Promise((r) => setTimeout(r, 1200));
      }
      if (!isSessionActive()) return;
      const refreshed = await fetchMonthlyActivity(tokenId);
      if (!isSessionActive()) return;
      const currentProgress = readMonthlyProgress(monthActivity.value, "arena");
      if (roundBlocked || !refreshed || currentProgress === null) {
        message.warning("竞技场补齐已停止，请核对最新进度和战斗结果");
        return;
      }
      remaining = Math.max(0, shouldBe - currentProgress);
      round++;
    }
    if (!isSessionActive()) return;
    if (arenaNum.value >= shouldBe || arenaNum.value >= target)
      message.success("竞技场补齐完成");
    else if (safetyCounter >= safetyMaxFights)
      message.warning("达到安全上限，已停止竞技场补齐");
    else message.warning("竞技场补齐已停止，未达到目标");
  } finally {
    arenaToppingUp.value = false;
  }
};

const hasFetchedOnce = ref(false);
watch(
  () => [
    tokenStore.selectedToken?.id,
    tokenStore.selectedToken
      ? tokenStore.wsConnections?.[tokenStore.selectedToken.id]?.client
      : null,
    tokenStore.selectedToken
      ? tokenStore.wsConnections?.[tokenStore.selectedToken.id]?.client?.socket
      : null,
    tokenStore.selectedToken
      ? tokenStore.getWebSocketStatus(tokenStore.selectedToken.id)
      : null,
  ],
  () => {
    sessionGeneration++;
  },
  { flush: "sync" },
);
watch(
  () => tokenStore.selectedToken?.id,
  (newId, oldId) => {
    if (newId === oldId) return;
    hasFetchedOnce.value = false;
    monthActivity.value = null;
    fishResult.value = "";
    if (newId && tokenStore.getWebSocketStatus(newId) === "connected") {
      hasFetchedOnce.value = true;
      fetchMonthlyActivity(newId);
    }
  },
);
watch(
  () =>
    tokenStore.selectedToken
      ? tokenStore.getWebSocketStatus(tokenStore.selectedToken.id)
      : "disconnected",
  (status) => {
    if (status !== "connected") hasFetchedOnce.value = false;
    if (status === "connected" && !hasFetchedOnce.value) {
      hasFetchedOnce.value = true;
      fetchMonthlyActivity(tokenStore.selectedToken?.id);
    }
  },
  { immediate: true },
);

onMounted(() => {
  currentTimeMs.value = Date.now();
  clockTimer = setInterval(() => {
    currentTimeMs.value = Date.now();
  }, 30000);
});
onUnmounted(() => {
  isUnmounted = true;
  sessionGeneration++;
  if (clockTimer !== null) clearInterval(clockTimer);
});

defineExpose({ fetchMonthlyActivity });
</script>

<style scoped lang="scss">
.monthly-row {
  display: flex;
  justify-content: space-between;
  margin-bottom: var(--spacing-xs);
  font-size: var(--font-size-sm);
}
.description.muted {
  color: var(--text-tertiary);
  margin-top: var(--spacing-sm);
}
.action-row {
  display: flex;
  gap: var(--spacing-sm);
  .action-button {
    flex: 1;
  }
}

.action-button {
  width: 100%;
  padding: var(--spacing-sm) var(--spacing-md);
  border: none;
  border-radius: var(--border-radius-medium);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-medium);
  cursor: pointer;
  transition: all var(--transition-fast);
  background: var(--primary-color);
  color: #fff;
  &:hover:not(:disabled) {
    background: var(--primary-color-hover);
    transform: translateY(-1px);
  }
  &:disabled {
    background: var(--bg-tertiary);
    color: var(--text-tertiary);
    cursor: not-allowed;
  }
  &.secondary {
    background: var(--secondary-color);
    &:hover:not(:disabled) {
      background: var(--secondary-color-hover);
    }
  }
}

.status-indicator {
  font-size: var(--font-size-xs);
  margin-left: var(--spacing-xs);
  &.open {
    color: var(--success-color, #059669);
  }
  &.closed {
    color: var(--error-color, #dc2626);
  }
}
</style>
