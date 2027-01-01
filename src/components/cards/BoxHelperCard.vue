<template>
  <MyCard class="bottle-helper" :status-class="{ active: state.isRunning }">
    <template #icon>
      <img :src="iconPath" alt="宝箱图标" />
    </template>
    <template #title>
      <h3>宝箱助手</h3>
    </template>
    <template #badge>
      <span>{{ state.isRunning ? "运行中" : "已停止" }}</span>
    </template>
    <template #default>
      <div class="total-points">
        <span class="label">宝箱总积分：</span>
        <span class="value">{{ totalPoints }}</span>
      </div>
      <div class="container">
        <div class="list">
          <div
            class="item"
            v-for="item in boxDataList"
            :key="item.type"
            :data-testid="`box-count-${item.itemId}`"
          >
            <img :src="item.img" :alt="item.type" />
            <div class="box-info">
              <div class="box-type">{{ item.type }}</div>
              <div class="box-count">数量：{{ item.count }}</div>
            </div>
          </div>
        </div>
        <div class="selects">
          <n-select
            v-model:value="type"
            :options="typeOptions"
            :disabled="state.isRunning"
            data-testid="box-type-select"
          />
          <HelperQuantitySelect
            v-model:value="number"
            :options="numberOptions"
            :disabled="state.isRunning"
            test-id="box-number-select"
          />
        </div>
        <HelperRunProgress
          :visible="state.isRunning || !!state.result"
          :completed="state.completed"
          :total="state.total"
          :text="progressText"
        />
      </div>
    </template>
    <template #action>
      <n-button
        type="primary"
        :disabled="state.isRunning ? state.stopRequested : !validNumber"
        secondary
        size="small"
        block
        data-testid="box-open-button"
        @click="state.isRunning ? stopHelper() : handleBoxHelper()"
      >
        {{
          state.isRunning
            ? state.stopRequested
              ? "正在停止"
              : "停止开箱"
            : "开启宝箱"
        }}
      </n-button>
      <n-button
        type="primary"
        size="small"
        :disabled="state.isRunning"
        data-testid="box-claim-points-button"
        @click="batchclaimboxpointreward"
      >
        {{ claimBoxPointButtonText }}
      </n-button>
    </template>
  </MyCard>
</template>

<script setup>
import { useMessage } from "naive-ui";
import { computed, onUnmounted, ref } from "vue";
import { useTokenStore } from "@/stores/tokenStore";
import {
  getClaimableBoxPoints,
  getErrorMessage,
  HELPER_BATCH_DELAY_MS,
  HELPER_COMMAND_TIMEOUT_MS,
  runInventoryVerifiedGameCommand,
  sleep,
} from "@/utils/helperTaskRunner";
import HelperQuantitySelect from "../Common/HelperQuantitySelect.vue";
import HelperRunProgress from "../Common/HelperRunProgress.vue";
import MyCard from "../Common/MyCard.vue";

const tokenStore = useTokenStore();
const message = useMessage();
let isUnmounted = false;

onUnmounted(() => {
  isUnmounted = true;
});

const iconPath = computed(() => `${import.meta.env.BASE_URL}box/zsbx.png`);

const roleInfo = computed(() => tokenStore.gameData?.roleInfo || null);

const boxDataList = computed(() => {
  const getImgPath = (path) =>
    import.meta.env.BASE_URL + path.replace(/^\//, "");
  return [
    {
      type: "木质宝箱",
      itemId: 2001,
      img: getImgPath("/box/mzbx.png"),
      count: roleInfo.value?.role?.items?.[2001]?.quantity || 0,
    },
    {
      type: "青铜宝箱",
      itemId: 2002,
      img: getImgPath("/box/qtbx.png"),
      count: roleInfo.value?.role?.items?.[2002]?.quantity || 0,
    },
    {
      type: "黄金宝箱",
      itemId: 2003,
      img: getImgPath("/box/hjbx.png"),
      count: roleInfo.value?.role?.items?.[2003]?.quantity || 0,
    },
    {
      type: "铂金宝箱",
      itemId: 2004,
      img: getImgPath("/box/bjbx.png"),
      count: roleInfo.value?.role?.items?.[2004]?.quantity || 0,
    },
  ];
});

const totalPoints = computed(() => {
  const wooden = roleInfo.value?.role?.items?.[2001]?.quantity || 0;
  const bronze = roleInfo.value?.role?.items?.[2002]?.quantity || 0;
  const gold = roleInfo.value?.role?.items?.[2003]?.quantity || 0;
  const platinum = roleInfo.value?.role?.items?.[2004]?.quantity || 0;

  return wooden * 1 + bronze * 10 + gold * 20 + platinum * 50;
});

const claimableBoxPoints = computed(() =>
  getClaimableBoxPoints(roleInfo.value),
);
const claimBoxPointButtonText = computed(() =>
  claimableBoxPoints.value > 1000
    ? `领取${claimableBoxPoints.value}宝箱积分`
    : "领取宝箱积分",
);

const type = ref(2001);
const typeOptions = [
  { label: "木质宝箱", value: 2001 },
  { label: "青铜宝箱", value: 2002 },
  { label: "黄金宝箱", value: 2003 },
  { label: "铂金宝箱", value: 2004 },
];

const number = ref(10);
const validNumber = computed(
  () => Number.isSafeInteger(number.value) && number.value > 0,
);
const numberOptions = [
  { label: "10", value: 10 },
  { label: "100", value: 100 },
  { label: "1000", value: 1000 },
  { label: "2000", value: 2000 },
  { label: "5000", value: 5000 },
  { label: "10000", value: 10000 },
];

const state = ref({
  isRunning: false,
  stopRequested: false,
  completed: 0,
  total: 0,
  phase: "",
  result: "",
});
const progressText = computed(() => {
  const run = state.value;
  if (!run.isRunning) return run.result;
  if (run.stopRequested) {
    return run.phase === "checking"
      ? "正在停止，等待库存核对"
      : `正在停止，当前进度 ${run.completed}/${run.total} 个`;
  }
  if (run.phase === "checking") return "正在核对宝箱库存";
  if (run.phase === "confirmed")
    return `库存已核对 ${run.completed}/${run.total} 个`;
  const count = `已获回包的请求共涉及 ${run.completed}/${run.total} 个`;
  return run.phase === "verifying" ? `${count}，正在核对库存` : count;
});

const batchclaimboxpointreward = async () => {
  if (!tokenStore.selectedToken) {
    message.warning("请先选择Token");
    return;
  }
  const tokenId = tokenStore.selectedToken.id;
  const isSessionActive = () =>
    !isUnmounted &&
    tokenStore.selectedToken?.id === tokenId &&
    tokenStore.getWebSocketStatus(tokenId) === "connected";
  if (!isSessionActive()) {
    message.warning("请先连接当前角色");
    return;
  }
  await tokenStore.sendMessage(tokenId, "item_batchclaimboxpointreward");
  await new Promise((r) => setTimeout(r, 500));
  if (!isSessionActive()) return;
  await tokenStore.sendMessage(tokenId, "role_getroleinfo");
  message.success("宝箱积分领取完毕");
};

const stopHelper = () => {
  if (state.value.isRunning) state.value.stopRequested = true;
};

const handleBoxHelper = async () => {
  if (state.value.isRunning) {
    return;
  }

  if (!tokenStore.selectedToken) {
    message.warning("请先选择Token");
    return;
  }

  const tokenId = tokenStore.selectedToken.id;
  const initialClient = tokenStore.getWebSocketClient(tokenId);
  const initialSocket = initialClient?.socket;
  const isSessionActive = () =>
    !isUnmounted &&
    tokenStore.selectedToken?.id === tokenId &&
    tokenStore.getWebSocketStatus(tokenId) === "connected" &&
    tokenStore.getWebSocketClient(tokenId) === initialClient &&
    initialClient?.socket === initialSocket;
  if (!isSessionActive()) {
    message.warning("请先连接当前角色");
    return;
  }
  const ensureActiveSession = () => {
    if (!isSessionActive()) {
      throw new Error("账号或连接已变化，已停止开启宝箱");
    }
  };
  const selectedType = type.value;
  const selectedNumber = number.value;
  if (!validNumber.value) {
    message.warning("请输入有效的消耗数量");
    return;
  }

  Object.assign(state.value, {
    isRunning: true,
    stopRequested: false,
    completed: 0,
    total: selectedNumber,
    phase: "checking",
    result: "",
  });
  message.info("宝箱开启中");

  try {
    const result = await runInventoryVerifiedGameCommand({
      tokenStore: {
        sendMessageWithPromise: async (id, cmd, params, timeoutMs, options) => {
          ensureActiveSession();
          const res = await tokenStore.sendMessageWithPromise(
            id,
            cmd,
            params,
            timeoutMs,
            {
              beforeSend: () =>
                isSessionActive() && options?.beforeSend?.() !== false,
            },
          );
          ensureActiveSession();
          return res;
        },
      },
      tokenId,
      cmd: "item_openbox",
      itemId: selectedType,
      total: selectedNumber,
      shouldStop: () => state.value.stopRequested,
      timeout: HELPER_COMMAND_TIMEOUT_MS,
      delayMs: HELPER_BATCH_DELAY_MS,
      createParams: (amount) => ({ itemId: selectedType, number: amount }),
      queryInventory: async () => {
        ensureActiveSession();
        const res = await tokenStore.sendGetRoleInfo(tokenId);
        ensureActiveSession();
        return res;
      },
      sleepFn: async (ms) => {
        ensureActiveSession();
        await sleep(ms);
        ensureActiveSession();
      },
      onBatchProgress: (progress) => {
        ensureActiveSession();
        Object.assign(state.value, progress);
      },
      onProgress: (progress) => {
        ensureActiveSession();
        state.value.completed = progress.completed;
        state.value.phase = "confirmed";
      },
    });

    if (!isSessionActive()) return;
    await tokenStore.sendMessage(tokenId, "role_getroleinfo");
    // 更新活动进度
    tokenStore.sendMessage(tokenId, "activity_get");
    state.value.completed = result.completed;
    state.value.result = result.stopped
      ? `已停止后续操作，库存已核对 ${result.completed}/${selectedNumber} 个`
      : `宝箱开启完毕，已核对 ${selectedNumber}/${selectedNumber} 个`;
    if (result.stopped) message.info(state.value.result);
    else message.success(state.value.result);
  } catch (error) {
    if (!isUnmounted) {
      state.value.result = state.value.stopRequested
        ? `已停止后续操作，当前进度 ${state.value.completed}/${state.value.total} 个，结果待核对：${getErrorMessage(error)}`
        : `当前进度 ${state.value.completed}/${state.value.total} 个。宝箱开启失败：${getErrorMessage(error)}`;
      message.error(state.value.result);
    }
  } finally {
    state.value.isRunning = false;
    state.value.stopRequested = false;
  }
};
</script>

<style scoped lang="scss">
.container {
  padding: 10px 0;
  display: flex;
  flex-direction: column;

  .list {
    display: flex;
    align-items: center;
    justify-content: space-between;

    .item {
      display: flex;
      flex-direction: column;
      align-items: center;

      > img {
        width: 40px;
        height: 40px;
      }

      .box-info {
        display: flex;
        flex-direction: column;
        align-items: center;

        .box-type {
          font-weight: bold;
          margin-top: 4px;
        }

        .box-count {
          margin-top: 2px;
          color: #666;
        }
      }
    }
  }

  .selects {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    margin-top: 12px;
  }

  .total-points {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 2px;
    padding: 2px;
    background: var(--bg-tertiary);
    border-radius: var(--border-radius-medium);

    .label {
      color: var(--text-secondary);
      font-size: var(--font-size-sm);
    }

    .value {
      color: var(--text-primary);
      font-size: var(--font-size-md);
      font-weight: var(--font-weight-semibold);
    }
  }
}
</style>
