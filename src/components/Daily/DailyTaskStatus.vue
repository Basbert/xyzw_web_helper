<template>
  <div class="status-card daily-task">
    <div class="card-header">
      <img
        src="/icons/174023274867420.png"
        alt="每日任务"
        class="status-icon"
      />
      <div class="status-info">
        <h3>每日任务</h3>
        <p>按当前角色的设置执行</p>
      </div>
      <div class="header-right">
        <button
          type="button"
          class="status-badge"
          :class="{ completed: isFull }"
          @click="showTaskDetails = true"
        >
          <div class="status-dot" :class="{ completed: isFull }" />
          <span>任务详情</span>
        </button>

        <button
          class="settings-gear"
          @click="showSettings = true"
          title="任务设置"
          aria-label="任务设置"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
          >
            <path
              d="M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.324.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 011.37.49l1.296 2.247a1.125 1.125 0 01-.26 1.431l-1.003.827c-.293.24-.438.613-.431.992a6.759 6.759 0 010 .255c-.007.378.138.75.43.99l1.005.828c.424.35.534.954.26 1.43l-1.298 2.247a1.125 1.125 0 01-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.57 6.57 0 01-.22.128c-.331.183-.581.495-.644.869l-.213 1.28c-.09.543-.56.941-1.11.941h-2.594c-.55 0-1.02-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 01-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 01-1.369-.49l-1.297-2.247a1.125 1.125 0 01.26-1.431l1.004-.827c.292-.240.437-.613.43-.992a6.932 6.932 0 010-.255c.007-.378-.138-.75-.43-.99l-1.004-.828a1.125 1.125 0 01-.26-1.43l1.297-2.247a1.125 1.125 0 011.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.087.22-.128.332-.183.582-.495.644-.869l.214-1.281z"
            />
            <path d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
          </svg>
        </button>
      </div>
    </div>

    <!-- 卡片内容区域（自适应填充高度，居中展示） -->
    <div class="card-content">
      <!-- 进度条 -->
      <div class="progress-container">
        <n-progress
          v-if="isProgressKnown"
          type="line"
          :percentage="dailyPoint"
          :height="8"
          :border-radius="4"
          :color="progressColor"
          rail-color="#f3f4f6"
        />
        <span v-else class="progress-unavailable">连接后显示每日进度</span>
      </div>

      <!-- 提示信息 -->
      <div class="info-container">
        竞技场阵容 {{ settings.arenaFormation }} · BOSS
        {{ settings.bossTimes }} 次
        <span v-if="showDreamShopSummary"> · 含梦境商店</span>
      </div>
    </div>

    <!-- 一键执行按钮 -->
    <div class="card-actions">
      <button
        class="action-button"
        :disabled="busy || !isConnected"
        @click="runDailyFix"
      >
        <span v-if="busy" class="loading-text">
          <svg class="loading-icon" viewBox="0 0 24 24">
            <path
              fill="currentColor"
              d="M12 22c5.421 0 10-4.579 10-10h-2c0 4.337-3.663 8-8 8s-8-3.663-8-8c0-4.336 3.663-8 8-8V2C6.579 2 2 6.58 2 12c0 5.421 4.579 10 10 10z"
            />
          </svg>
          执行中...
        </span>
        <span v-else-if="!isConnected">连接后执行每日任务</span>
        <span v-else>执行每日任务</span>
      </button>
      <button
        v-if="busy"
        type="button"
        class="stop-action-button"
        @click="stopDailyFix"
      >
        停止后续操作
      </button>
      <button
        v-if="
          runSummary &&
          !busy &&
          runSummary.tokenId === tokenStore.selectedToken?.id
        "
        type="button"
        class="result-link"
        @click="showLog = true"
      >
        查看上次执行结果
      </button>
    </div>

    <!-- 任务设置模态框 -->
    <n-modal
      v-model:show="showSettings"
      preset="card"
      title="任务设置"
      style="width: 90%; max-width: 400px"
    >
      <template #header>
        <div class="modal-header">
          <n-icon>
            <Settings />
          </n-icon>
          <span>任务设置</span>
        </div>
      </template>

      <div class="settings-content">
        <p class="settings-note">更改后自动保存到当前角色</p>
        <n-alert v-if="settingsIssue" type="warning" title="设置需要修复">
          {{
            settingsIssue
          }}。可以重置本角色的设置；所有项目将恢复默认，付费招募、黑市及梦境购买会关闭。
          <div>
            <n-button size="small" @click="resetInvalidSettings"
              >重置设置并关闭付费项目</n-button
            >
          </div>
        </n-alert>
        <section class="settings-group" aria-label="常用设置">
          <div class="settings-group-heading">
            <h3>常用设置</h3>
            <p>选择阵容和需要执行的日常项目</p>
          </div>
          <div class="setting-item">
            <label class="setting-label">竞技场阵容</label>
            <n-select
              v-model:value="settings.arenaFormation"
              :options="formationOptions"
              size="small"
            />
          </div>

          <div class="setting-item">
            <label class="setting-label">BOSS阵容</label>
            <n-select
              v-model:value="settings.bossFormation"
              :options="formationOptions"
              size="small"
            />
          </div>

          <div class="setting-item">
            <label class="setting-label">BOSS次数</label>
            <n-select
              v-model:value="settings.bossTimes"
              :options="bossTimesOptions"
              size="small"
            />
          </div>

          <div class="setting-switches">
            <div class="switch-row">
              <span class="switch-label">自动启动盐罐</span>
              <n-switch
                v-model:value="settings.startBottle"
                aria-label="自动启动盐罐"
              />
            </div>
            <div class="switch-row">
              <span class="switch-label">收获盐罐</span>
              <n-switch
                v-model:value="settings.claimBottle"
                aria-label="收获盐罐"
              />
            </div>

            <div class="switch-row">
              <span class="switch-label">领挂机</span>
              <n-switch
                v-model:value="settings.claimHangUp"
                aria-label="领挂机"
              />
            </div>

            <div class="switch-row">
              <span class="switch-label">领取功法残卷</span>
              <n-switch
                v-model:value="settings.claimLegacy"
                aria-label="领取功法残卷"
              />
            </div>

            <div class="switch-row">
              <span class="switch-label">竞技场</span>
              <n-switch
                v-model:value="settings.arenaEnable"
                aria-label="竞技场"
              />
            </div>

            <div class="switch-row">
              <span class="switch-label">领取邮件奖励</span>
              <n-switch
                v-model:value="settings.claimEmail"
                aria-label="领取邮件奖励"
              />
            </div>

            <div class="switch-row">
              <span class="switch-label">咸鱼大冲关（每周答题）</span>
              <n-switch
                v-model:value="settings.weeklyQuizEnabled"
                aria-label="咸鱼大冲关（每周答题）"
              />
            </div>

            <div class="switch-row">
              <span class="switch-label">逐鹿盐山自动竞猜</span>
              <n-switch
                v-model:value="settings.apexGuessEnabled"
                aria-label="逐鹿盐山自动竞猜"
              />
            </div>
          </div>
        </section>

        <section class="settings-group" aria-label="资源消耗">
          <div class="settings-group-heading">
            <h3>资源消耗</h3>
            <p>按需选择可能消耗游戏资源的操作</p>
          </div>
          <div class="setting-switches">
            <div class="switch-row">
              <span class="switch-label">开宝箱</span>
              <n-switch v-model:value="settings.openBox" aria-label="开宝箱" />
            </div>
            <div class="switch-row">
              <span class="switch-label">黑市购买物品</span>
              <n-switch
                v-model:value="settings.blackMarketPurchase"
                aria-label="黑市购买物品"
              />
            </div>

            <div class="switch-row">
              <span class="switch-label">付费招募</span>
              <n-switch
                v-model:value="settings.payRecruit"
                aria-label="付费招募"
              />
            </div>
            <div class="switch-row">
              <span class="switch-label">梦境金币商品及高级商人黄金鱼竿</span>
              <n-switch
                v-model:value="settings.dreamShopPurchase"
                aria-label="梦境金币商品及高级商人黄金鱼竿"
              />
            </div>
          </div>
        </section>

        <details class="settings-group advanced-settings">
          <summary>高级设置 · 运行延迟</summary>
          <p>通常无需调整；单位为毫秒</p>
          <div class="settings-grid">
            <div class="setting-item">
              <label class="setting-label">命令延迟 (毫秒)</label>
              <n-input-number
                v-model:value="settings.commandDelay"
                :min="0"
                :max="5000"
                :step="100"
                size="small"
              />
            </div>
            <div class="setting-item">
              <label class="setting-label">任务延迟 (毫秒)</label>
              <n-input-number
                v-model:value="settings.taskDelay"
                :min="0"
                :max="5000"
                :step="100"
                size="small"
              />
            </div>
          </div>
        </details>
      </div>
    </n-modal>

    <!-- 任务详情模态框 -->
    <n-modal
      v-model:show="showTaskDetails"
      preset="card"
      title="每日任务详情"
      style="width: 90%; max-width: 400px"
    >
      <template #header>
        <div class="modal-header">
          <n-icon>
            <Calendar />
          </n-icon>
          <span>每日任务详情</span>
          <button
            class="refresh-button"
            :disabled="busy"
            @click="handleRefreshTaskStatus"
          >
            <n-icon>
              <Refresh />
            </n-icon>
            刷新状态
          </button>
        </div>
      </template>

      <div class="task-list">
        <div v-for="task in tasks" :key="task.id" class="task-item">
          <div class="task-item-left">
            <n-icon
              class="task-status-icon"
              :class="{ completed: task.completed }"
            >
              <CheckmarkCircle v-if="task.completed" />
              <EllipseOutline v-else />
            </n-icon>
            <span class="task-name"
              >{{ task.name
              }}<template v-if="task.required"
                >（{{ task.progress }}/{{ task.required }}）</template
              ></span
            >
          </div>
          <n-tag :type="task.completed ? 'success' : 'default'" size="small">
            {{ task.statusText || "状态未知" }}
          </n-tag>
        </div>
      </div>
    </n-modal>

    <!-- 执行日志模态框 -->
    <n-modal
      v-model:show="showLog"
      preset="card"
      title="每日任务执行情况"
      style="width: 90%; max-width: 500px"
    >
      <template #header>
        <div class="modal-header">
          <n-icon>
            <DocumentText />
          </n-icon>
          <span>每日任务执行情况</span>
        </div>
      </template>

      <div v-if="runSummary" class="run-summary" aria-live="polite">
        <strong>{{ runSummary.title }}</strong>
        <p>{{ runSummary.account }}</p>
        <p v-if="runSummary.detail">{{ runSummary.detail }}</p>
        <DailyTaskFollowUps :items="runSummary.followUps" />
      </div>
      <details class="run-log-details" :open="busy">
        <summary>查看执行日志</summary>
        <div ref="logContainer" class="log-container">
          <div
            v-for="logItem in logList"
            :key="logItem.time + logItem.message"
            class="log-item"
          >
            <span class="log-time">{{ logItem.time }}</span>
            <span
              class="log-message"
              :class="{
                error: logItem.type === 'error',
                success: logItem.type === 'success',
                warning: logItem.type === 'warning',
              }"
            >
              {{ logItem.message }}
            </span>
          </div>
        </div>
      </details>
    </n-modal>
  </div>
</template>

<script setup>
import {
  Calendar,
  CheckmarkCircle,
  DocumentText,
  EllipseOutline,
  Refresh,
  Settings,
} from "@vicons/ionicons5";
import { useMessage } from "naive-ui";
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from "vue";
import { useShanghaiClock } from "@/hooks/useShanghaiClock";
import { useTokenStore } from "@/stores/tokenStore";
import { runDailyTasks } from "@/utils/daily/runDailyTasks.js";
import {
  DAILY_TASK_DEFAULTS,
  readDailyTaskSettingsForExecution,
  useDailyTaskSettings,
} from "@/utils/dailyTaskSettings";
import {
  getDailyTaskStates,
  loadDailyTaskConfig,
} from "@/utils/dailyTaskState";
import { isDungeonOpen } from "@/utils/dreamConstants";
import DailyTaskFollowUps from "./DailyTaskFollowUps.vue";

const tokenStore = useTokenStore();
const message = useMessage();

// 响应式数据
const showSettings = ref(false);
const showTaskDetails = ref(false);
const showLog = ref(false);
const busy = ref(false);
const logContainer = ref(null);
const runSummary = ref(null);
let runConnectionGeneration = 0;
watch(
  () => {
    const id = tokenStore.selectedToken?.id;
    return [
      id,
      id ? tokenStore.getWebSocketStatus(id) : null,
      id ? tokenStore.wsConnections?.[id]?.client : null,
    ];
  },
  () => {
    runConnectionGeneration++;
  },
  { flush: "sync" },
);

// 任务设置
const settingsIssue = ref("");
watch(
  () => [tokenStore.selectedToken?.id, tokenStore.selectedToken?.roleId],
  () => {
    settingsIssue.value = "";
  },
  { flush: "sync" },
);
const settingsControls = {};
const settings = useDailyTaskSettings(
  tokenStore,
  (error) => {
    console.error("每日任务设置读写失败:", error);
    settingsIssue.value = error.message || "无法保存或读取每日任务设置";
    message.warning(
      error.message || "无法保存或读取每日任务设置，请检查浏览器存储权限",
    );
  },
  settingsControls,
);
const resetInvalidSettings = () => {
  try {
    settingsControls.reset();
    settingsIssue.value = "";
    message.success("设置已重置，付费项目已关闭，请检查其他选项");
  } catch (error) {
    message.error(error.message || "设置重置失败，请检查浏览器存储权限");
  }
};
const shanghaiNow = useShanghaiClock();
const showDreamShopSummary = computed(
  () =>
    Boolean(tokenStore.selectedToken?.id) &&
    settings.dreamShopPurchase === true &&
    isDungeonOpen(shanghaiNow.value),
);

// 每日任务列表
const tasks = ref([
  { id: 1, name: "登录一次游戏", completed: false },
  { id: 2, name: "分享一次游戏", completed: false },
  { id: 3, name: "赠送好友3次金币", completed: false },
  { id: 4, name: "进行2次招募", completed: false },
  { id: 5, name: "领取5次挂机奖励", completed: false },
  { id: 6, name: "进行3次点金", completed: false },
  { id: 7, name: "开启3次宝箱", completed: false },
  {
    id: 12,
    name: "黑市购买1次物品（请设置采购清单）",
    completed: false,
  },
  { id: 13, name: "进行1场竞技场战斗", completed: false },
  { id: 14, name: "收获1个任意盐罐", completed: false },
]);

// 选项配置
const formationOptions = [1, 2, 3, 4, 5, 6].map((v) => ({
  label: `阵容${v}`,
  value: v,
}));
const bossTimesOptions = [0, 1, 2, 3, 4].map((v) => ({
  label: `${v}次`,
  value: v,
}));

// 计算属性
const roleInfo = computed(() => {
  return tokenStore.selectedTokenRoleInfo;
});

const roleDailyPoint = computed(() => {
  return roleInfo.value?.role?.dailyTask?.dailyPoint ?? 0;
});

const dailyPoint = computed(() => Math.min(roleDailyPoint.value, 100));
const isFull = computed(() => dailyPoint.value >= 100);
const progressColor = computed(() => (isFull.value ? "#10b981" : "#3b82f6"));

// WebSocket连接状态
const isConnected = computed(() => {
  if (!tokenStore.selectedToken) return false;
  const status = tokenStore.getWebSocketStatus(tokenStore.selectedToken.id);
  return status === "connected";
});
const isProgressKnown = computed(
  () =>
    isConnected.value &&
    Number.isFinite(roleInfo.value?.role?.dailyTask?.dailyPoint),
);

// 日志系统
const logList = ref([]);
const LOG_MAX = 500;

const log = (message, type = "info") => {
  const time = new Date().toLocaleTimeString();
  logList.value.push({ time, message, type });

  if (logList.value.length > LOG_MAX) {
    logList.value.splice(0, logList.value.length - LOG_MAX);
  }

  nextTick(() => {
    if (logContainer.value) {
      logContainer.value.scrollTop = logContainer.value.scrollHeight;
    }
  });
};

// 同步服务器任务完成状态
let configRequest = null;
let configTokenId = null;
let statusSyncVersion = 0;

// Configuration is versioned public data; completion always comes from a live response.
const syncCompleteFromServer = async (resp, { silent = false } = {}) => {
  const tokenId = tokenStore.selectedToken?.id;
  if (!tokenId) return;
  const version = ++statusSyncVersion;
  try {
    if (!isConnected.value) throw new Error("WebSocket 已断开，任务状态未知");
    if (configTokenId !== tokenId || !configRequest) {
      configTokenId = tokenId;
      configRequest = loadDailyTaskConfig(tokenStore, tokenId);
    }
    const config = await configRequest;
    if (
      version !== statusSyncVersion ||
      tokenStore.selectedToken?.id !== tokenId
    )
      return;
    if (!isConnected.value) throw new Error("WebSocket 已断开，任务状态未知");
    const states = getDailyTaskStates(resp?.role, config);
    const labels = {
      pending: "未完成",
      claimable: "已完成·待领奖",
      claimed: "已领奖",
    };
    for (const task of tasks.value) {
      const state = states.find((state) => state.condition === task.id);
      task.completed = state ? state.status !== "pending" : false;
      task.statusText = state ? labels[state.status] : "状态未知";
      task.progress = state?.progress;
      task.required = state?.required;
    }
    if (!silent) log("服务器任务状态已同步，完成与领奖分开显示", "success");
  } catch (error) {
    if (version !== statusSyncVersion) return;
    configRequest = null;
    for (const task of tasks.value) {
      task.completed = false;
      task.statusText = "状态未知";
      task.progress = null;
      task.required = null;
    }
    log(`无法判断服务器任务状态: ${error.message}`, "warning");
  }
};

// 刷新角色信息
const refreshRoleInfo = async () => {
  if (!tokenStore.selectedToken) {
    throw new Error("没有选中的Token");
  }

  const tokenId = tokenStore.selectedToken.id;
  log("正在获取角色信息...");

  try {
    const response = await tokenStore.sendGetRoleInfo(tokenId);
    log("角色信息获取成功", "success");

    // 同步任务状态
    if (response) {
      await syncCompleteFromServer(response);
    }

    return response;
  } catch (error) {
    log(`获取角色信息失败: ${error.message}`, "error");
    throw error;
  }
};

const stopDailyFix = () => {
  if (!busy.value) return;
  runConnectionGeneration++;
  log("已请求停止，当前步骤完成后结束", "warning");
  message.info("已请求停止，当前步骤完成后结束");
};

// 一键补差主函数
const runDailyFix = async () => {
  if (!tokenStore.selectedToken || busy.value) {
    message.warning("没有选中Token或正在执行中");
    return;
  }

  if (!isConnected.value) {
    message.error("WebSocket连接未建立，请检查连接状态");
    return;
  }

  const runToken = tokenStore.selectedToken;
  let runSettings;
  try {
    runSettings = {
      ...DAILY_TASK_DEFAULTS,
      ...readDailyTaskSettingsForExecution(
        runToken,
        tokenStore.gameTokens || [],
      ),
    };
    if (
      Object.keys(DAILY_TASK_DEFAULTS).some(
        (key) => runSettings[key] !== settings[key],
      )
    )
      throw new Error("每日任务设置已变化或保存失败，请重新打开并核对设置");
  } catch (error) {
    settingsIssue.value = error.message || "无法读取每日任务设置";
    message.warning(error.message || "无法读取每日任务设置，请检查后重试");
    return;
  }

  busy.value = true;
  showLog.value = true;
  logList.value = [];
  const runGeneration = runConnectionGeneration;
  const accountName = runToken.name || "当前角色";
  const account = `执行账号：${accountName}`;
  runSummary.value = {
    title: "正在执行",
    account,
    tokenId: runToken.id,
    detail: "请保持游戏连接",
  };

  try {
    log("=== 开始执行一键补差任务 ===");

    const result = await runDailyTasks({
      tokenStore,
      tokenId: runToken.id,
      settings: runSettings,
      callbacks: {
        shouldStop: () => runConnectionGeneration !== runGeneration,
        onLog: (logItem) => log(logItem.message, logItem.type),
        onProgress: (progress) => log(`服务器每日任务完成并领奖: ${progress}%`),
      },
    });

    const incomplete = result.followUps?.length ?? result.incomplete;
    const reminders = Array.isArray(result.reminders)
      ? result.reminders.filter(Boolean)
      : [];
    const details = [];
    if (incomplete) details.push(`${incomplete} 项待处理或核对`);
    if (result.failed) details.push(`${result.failed} 个步骤执行失败`);
    if (result.skipped) details.push(`${result.skipped} 个步骤已跳过`);
    if (reminders.length) details.push(...reminders);
    runSummary.value = {
      title:
        incomplete || result.failed ? "本轮结束，请核对结果" : "本轮执行完成",
      account,
      tokenId: runToken.id,
      detail: details.join(" · ") || "服务器任务状态已核对",
      followUps: result.followUps,
    };
    if (incomplete || result.failed) {
      log("=== 本轮结束，请查看待处理清单 ===", "warning");
      message.warning(`${accountName}有项目需要核对，请查看执行结果`);
    } else {
      log("=== 任务执行完成 ===", "success");
      message.success(`${accountName}的每日任务执行完成`);
    }
    for (const reminderText of reminders) {
      message.info(reminderText);
    }
  } catch (error) {
    runSummary.value = {
      title: "本轮执行中断",
      account,
      tokenId: runToken.id,
      detail: error.dailyFollowUps?.length
        ? "本轮提前结束，请核对待处理清单。"
        : error.message || "请检查连接和每日任务设置。",
      followUps: error.dailyFollowUps,
    };
    log(`任务执行失败: ${error.message}`, "error");
    console.error("详细错误信息:", error);
    message.error(`${accountName}的任务执行失败: ${error.message}`);
  } finally {
    busy.value = false;
  }
};

// 刷新任务状态
const handleRefreshTaskStatus = async () => {
  if (!isConnected.value) {
    message.warning("WebSocket未连接，无法刷新任务状态");
    return;
  }

  try {
    log("手动刷新任务状态...");
    await refreshRoleInfo();
    message.success("任务状态刷新成功");
  } catch (error) {
    log(`刷新失败: ${error.message}`, "error");
    message.error(`刷新失败: ${error.message}`);
  }
};

// 监听token选择变化
watch(
  () => tokenStore.selectedToken?.id,
  async (newTokenId, oldTokenId) => {
    if (newTokenId && newTokenId !== oldTokenId) {
      log(`切换到Token: ${tokenStore.selectedToken.name}`);
      // 如果WebSocket已连接，尝试获取最新角色信息
      if (isConnected.value) {
        try {
          await refreshRoleInfo();
        } catch (error) {
          console.warn("切换token后获取角色信息失败:", error.message);
        }
      }
    }
  },
  { immediate: true },
);

// A disconnected page cannot present its last snapshot as current server truth.
watch(isConnected, (connected) => {
  if (!connected) {
    statusSyncVersion++;
    for (const task of tasks.value) {
      task.completed = false;
      task.statusText = "状态未知";
      task.progress = null;
      task.required = null;
    }
  }
});

// 监听角色每日任务字段变化，自动同步任务状态（避免深度监听整个 roleInfo 大对象）
watch(
  () => tokenStore.selectedTokenRoleInfo?.role?.dailyTask,
  (dailyTask) => {
    if (dailyTask?.complete) {
      syncCompleteFromServer(tokenStore.selectedTokenRoleInfo, {
        silent: true,
      });
    }
  },
  { immediate: true, deep: true },
);

// 生命周期
onMounted(() => {
  log("组件初始化完成");
});

onBeforeUnmount(() => {
  runConnectionGeneration++;
  log("组件即将卸载");
});
</script>

<style scoped lang="scss">
// 使用GameStatus中的统一卡片样式
.daily-task {
  border-left: 4px solid #f0a020; // 每日任务专用颜色
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: var(--spacing-lg);
  gap: var(--spacing-md);

  .status-badge {
    &.completed {
      background: rgba(16, 185, 129, 0.1);
      color: var(--success-color);

      .status-dot {
        background: var(--success-color);
      }
    }
  }
}

.card-header {
  display: flex;
  align-items: flex-start;
  gap: var(--spacing-md);
  margin-bottom: 0;
}

.daily-task .card-content {
  flex: 0;
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
}

.progress-container {
  margin-bottom: var(--spacing-md);
}

.info-container {
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  text-align: left;
}

.progress-unavailable {
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}

// 使用GameStatus中的统一按钮样式
.card-actions {
  margin-top: auto;
  padding-top: var(--spacing-sm);
}

.result-link {
  display: block;
  margin: var(--spacing-sm) auto 0;
  padding: 4px 8px;
  border: 0;
  background: transparent;
  color: var(--primary-color);
  cursor: pointer;
  font-size: var(--font-size-sm);
}

.stop-action-button {
  display: block;
  width: 100%;
  margin-top: var(--spacing-xs);
  padding: 8px 12px;
  border: 1px solid rgba(208, 48, 80, 0.4);
  border-radius: var(--border-radius-medium);
  background: rgba(208, 48, 80, 0.08);
  color: #d03050;
  cursor: pointer;
  font-size: var(--font-size-sm);
  font-weight: 500;
}

.stop-action-button:hover {
  background: rgba(208, 48, 80, 0.14);
}

.result-link:focus-visible {
  outline: 2px solid var(--primary-color);
  outline-offset: 2px;
}

.status-icon {
  width: 32px;
  height: 32px;
  object-fit: contain;
  flex-shrink: 0;
}

.header-right {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  margin-left: auto;
}

.header-right .status-badge {
  border: 0;
  cursor: pointer;
}

.header-right button:focus-visible {
  outline: 2px solid var(--primary-color);
  outline-offset: 3px;
}

.settings-gear {
  width: 28px;
  height: 28px;
  padding: var(--spacing-xs);
  border: none;
  border-radius: var(--border-radius-medium);
  background: rgba(107, 114, 128, 0.1);
  color: var(--text-secondary);
  cursor: pointer;
  transition: all var(--transition-fast);
  display: flex;
  align-items: center;
  justify-content: center;

  svg {
    width: 18px;
    height: 18px;
  }

  &:hover {
    background: var(--primary-color);
    color: white;
    transform: rotate(90deg);
  }
}

.action-button {
  width: 100%;
  padding: var(--spacing-sm) var(--spacing-md);
  border: none;
  border-radius: var(--border-radius-medium);
  background: var(--primary-color);
  color: white;
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-medium);
  cursor: pointer;
  transition: all var(--transition-fast);

  &:hover:not(:disabled) {
    background: var(--primary-color-hover);
  }

  &:disabled {
    background: #e5e7eb;
    color: #9ca3af;
    cursor: not-allowed;
  }
}

:global(html[data-theme="dark"] .daily-task .action-button:disabled) {
  background: #374151;
  color: #cbd5e1;
}

:global(html[data-theme="dark"] .daily-task .action-button:disabled span) {
  color: #cbd5e1 !important;
}

.loading-text {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--spacing-xs);
}

.loading-icon {
  width: 16px;
  height: 16px;
  animation: spin 1s linear infinite;
}

@keyframes spin {
  from {
    transform: rotate(0deg);
  }

  to {
    transform: rotate(360deg);
  }
}

// 模态框样式
.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-sm);
  width: 100%;
}

.refresh-button {
  display: flex;
  align-items: center;
  gap: var(--spacing-xs);
  padding: var(--spacing-xs) var(--spacing-sm);
  border: 1px solid var(--border-light);
  border-radius: var(--border-radius-medium);
  background: var(--bg-primary);
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  cursor: pointer;
  transition: all var(--transition-fast);

  &:hover:not(:disabled) {
    background: var(--bg-tertiary);
    border-color: var(--primary-color);
    color: var(--primary-color);
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.settings-content {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-lg);
  padding: var(--spacing-sm) 0;
  max-height: 68vh;
  overflow-y: auto;
}

.settings-grid,
.settings-group {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-md);
}

.settings-note,
.settings-group-heading p,
.advanced-settings p {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}

.settings-group-heading h3 {
  margin: 0 0 var(--spacing-xs);
  font-size: var(--font-size-md);
  color: var(--text-primary);
}

.settings-group + .settings-group {
  padding-top: var(--spacing-md);
  border-top: 1px solid var(--border-light);
}

.advanced-settings summary,
.run-log-details summary {
  color: var(--primary-color);
  cursor: pointer;
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-medium);
}

.advanced-settings[open] summary {
  margin-bottom: var(--spacing-sm);
}

:global(html[data-theme="dark"] .advanced-settings summary),
:global(html[data-theme="dark"] .run-log-details summary),
:global(html[data-theme="dark"] .daily-task .result-link) {
  color: #bdc8ff;
}

.advanced-settings .settings-grid {
  margin-top: var(--spacing-md);
}

.run-summary {
  padding: var(--spacing-md);
  border: 1px solid var(--border-light);
  border-radius: var(--border-radius-medium);
  background: var(--bg-secondary);
  color: var(--text-primary);
}

.run-summary p {
  margin: var(--spacing-xs) 0 0;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
}

.run-log-details {
  margin-top: var(--spacing-md);
}

.setting-item {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm);
}

.setting-label {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

.setting-switches {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-md);
}

.switch-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: var(--spacing-sm) 0;
  border-bottom: 1px solid var(--border-light);

  &:last-child {
    border-bottom: none;
  }
}

.switch-label {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

.task-list {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm);
}

.task-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--spacing-sm) 0;
  border-bottom: 1px solid var(--border-light);

  &:last-child {
    border-bottom: none;
  }
}

.task-item-left {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
}

.task-status-icon {
  width: 20px;
  height: 20px;
  color: var(--text-tertiary);

  &.completed {
    color: var(--success-color);
  }
}

.task-name {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

.log-container {
  background: var(--bg-tertiary);
  border-radius: var(--border-radius-medium);
  padding: var(--spacing-md);
  max-height: 400px;
  overflow-y: auto;
}

.log-item {
  display: flex;
  gap: var(--spacing-sm);
  padding: var(--spacing-xs) 0;
  font-size: var(--font-size-sm);
}

.log-time {
  color: var(--text-tertiary);
  min-width: 80px;
  flex-shrink: 0;
}

.log-message {
  color: var(--text-secondary);

  &.error {
    color: var(--error-color);
  }

  &.success {
    color: var(--success-color);
  }

  &.warning {
    color: #f59e0b;
  }
}

// 响应式设计
@media (max-width: 768px) {
  .daily-task {
    padding: var(--spacing-md);
    min-height: auto;
  }

  .card-header {
    flex-wrap: nowrap;
  }

  .header-right {
    width: auto;
    flex-shrink: 0;
    margin-top: 0;
  }

  .status-info {
    flex: 1;
    min-width: 0;
  }
}
</style>
