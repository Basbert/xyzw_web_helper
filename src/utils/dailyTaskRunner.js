import {
  DAILY_TASK_DEFAULTS,
  readDailyTaskSettingsForExecution,
} from "@/utils/dailyTaskSettings";
import {
  fillHangUpTime,
  getClaimablePointRewards,
  getDailyTaskStates,
  loadDailyTaskConfig,
  runWithDailyTaskLock,
} from "@/utils/dailyTaskState";

import { trackAccountConnection } from "./accountConnection.js";
import { normalizeRoleId } from "./accountIdentity.js";
import { dailyArenaTask } from "./daily/arena.js";
import { dailyDreamTasks } from "./daily/dream.js";
import { runWeeklyQuiz } from "./weeklyQuiz.js";

const taskLabels = {
  1: "登录游戏",
  2: "分享游戏",
  3: "赠送好友金币",
  4: "招募",
  5: "领取挂机奖励",
  6: "点金",
  7: "开启宝箱",
  12: "黑市购买",
  13: "竞技场战斗",
  14: "收获盐罐",
};

const goalSettings = {
  4: "payRecruit",
  5: "claimHangUp",
  7: "openBox",
  12: "blackMarketPurchase",
  13: "arenaEnable",
  14: "claimBottle",
};

const noActionNeeded = {
  system_signinreward: [400190],
  legion_signin: [2300070, 2300190],
  discount_claimreward: [1000020],
  card_claimreward: [1400010, 1000020, 12000116],
  mail_claimallattachment: [3500020],
  collection_claimfreereward: [12000116, 1000020],
  activity_recyclewarorderrewardclaim: [3500020],
};

const skippedStep = Symbol("skipped daily step");
const deferredDetail = Symbol("deferred daily step");
const defer = (detail) => ({ [deferredDetail]: detail });
const serverErrorCode = (error) =>
  Number(/服务器错误:\s*(\d+)\b/.exec(error?.message)?.[1]);

function addFollowUp(items, name, detail) {
  if (!items.has(name)) items.set(name, new Set());
  items.get(name).add(detail);
}

function listFollowUps(items) {
  return Array.from(items, ([name, details]) => ({
    name,
    detail: Array.from(details).join(" "),
  }));
}

function getBottleStatus(role, client) {
  const stopTime = role?.bottleHelpers?.helperStopTime;
  const serverTime = client?.serverTime;
  if (Number.isFinite(stopTime) && stopTime <= 0) return "stopped";
  if (
    !Number.isFinite(stopTime) ||
    !Number.isFinite(serverTime) ||
    serverTime <= 0
  )
    return "unknown";
  return stopTime > serverTime / 1000 ? "running" : "stopped";
}

const getTodayBossId = (dailyTime) => {
  const DAY_BOSS_MAP = [9904, 9905, 9901, 9902, 9903, 9904, 9905]; // 周日~周六
  const dayOfWeek = new Date((dailyTime + 8 * 60 * 60) * 1000).getUTCDay();
  return DAY_BOSS_MAP[dayOfWeek];
};

export class DailyTaskRunner {
  constructor(tokenStore, delaySettings = null, options = {}) {
    this.loadConfig = options.loadConfig || loadDailyTaskConfig;
    this.runDreamShopPurchases = options.runDreamShopPurchases || null;
    this.onDreamShopChecked = options.onDreamShopChecked || null;
    this.runApexDailyGuess = options.runApexDailyGuess || null;
    this.hasCustomSleep = typeof options.sleep === "function";
    this.sleep =
      options.sleep ||
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.getCurrentHour =
      options.getCurrentHour ||
      (() => new Date(Date.now() + 8 * 60 * 60 * 1000).getUTCHours());
    this.tokenStore = tokenStore;
    this.delaySettings = delaySettings || {
      commandDelay: 500,
      taskDelay: 500,
    };
  }

  async waitInterruptible(ms) {
    const duration = Math.max(0, Number(ms) || 0);
    if (duration <= 0) return;
    if (this.hasCustomSleep) {
      await this.sleep(duration);
      return;
    }
    const deadline = Date.now() + duration;
    while (true) {
      if (this.restoringFormation || this.finishingCriticalStep) {
        this.assertRunConnection(
          this.finishingCriticalStep
            ? "原连接已变化，无法确认盐罐重启，请在游戏中检查盐罐状态"
            : undefined,
        );
      } else {
        this.throwIfInterrupted();
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await this.sleep(Math.min(remaining, 250));
    }
  }

  log(message, type = "info") {
    if (this.callbacks?.onLog) {
      this.callbacks.onLog({
        time: new Date().toLocaleTimeString(),
        message,
        type,
      });
    }
  }

  /**
   * Send once; uncertain results stop this run and require a fresh server snapshot.
   * @param {Function} request Transport call without automatic retries.
   * @returns {Promise<*>} Server response.
   */
  async sendRequest(request) {
    if (this.restoringFormation || this.finishingCriticalStep) {
      this.assertRunConnection(
        this.finishingCriticalStep
          ? "原连接已变化，无法确认盐罐重启，请在游戏中检查盐罐状态"
          : undefined,
      );
    } else {
      this.throwIfInterrupted();
    }
    const response = await request();
    if (this.restoringFormation || this.finishingCriticalStep) {
      this.assertRunConnection(
        this.finishingCriticalStep
          ? "原连接已变化，无法确认盐罐重启，请在游戏中检查盐罐状态"
          : undefined,
      );
    } else {
      this.throwIfInterrupted();
    }
    return response;
  }

  assertRunConnection(message = "原连接已变化，未恢复阵容，请在游戏中检查") {
    if (!this.connection?.isIntact()) throw new Error(message);
  }

  async ensureBattleVersionForCombat(tokenId) {
    if (typeof this.tokenStore.getAccountGameData !== "function") {
      return true;
    }
    const readVersion = () =>
      this.tokenStore.getAccountGameData(tokenId)?.value?.battleVersion;
    const isValid = (value) =>
      typeof value === "number" && Number.isFinite(value) && value > 0;
    if (isValid(readVersion())) return true;

    if (typeof this.tokenStore.ensureBattleVersion === "function") {
      // An active daily run can initialize combat after recovery. Passive page
      // initialization still avoids fight_startlevel on the restored socket.
      this.battleVersionRequest ??= this.sendRequest(() =>
        this.tokenStore.ensureBattleVersion(tokenId, {
          allowDuringRestored: true,
        }),
      );
      const ensured = await this.battleVersionRequest;
      if (isValid(ensured) || isValid(readVersion())) return true;
    }

    if (!this.battleVersionWarningLogged) {
      this.battleVersionWarningLogged = true;
      this.log(
        "未能从服务器确认战斗版本号，竞技场和 BOSS 挑战待处理，可稍后重新执行每日任务",
        "warning",
      );
    }
    return false;
  }

  async executeGameCommand(
    tokenId,
    cmd,
    params = {},
    description = "",
    timeout = 8000,
  ) {
    try {
      if (description) this.log(`执行: ${description}`);
      this.roleStateDirty = true;
      const result = await this.sendRequest(() =>
        this.tokenStore.sendMessageWithPromise(tokenId, cmd, params, timeout),
      );
      await this.sleep(this.delaySettings.commandDelay);
      if (description)
        this.log(
          `${description} - ${this.activeCondition !== undefined ? "请求成功，待服务器确认任务状态" : "成功"}`,
          this.activeCondition !== undefined ? "info" : "success",
        );
      return result;
    } catch (error) {
      if (noActionNeeded[cmd]?.includes(serverErrorCode(error))) {
        if (description)
          this.log(`${description} - 无需处理: ${error.message}`);
        return skippedStep;
      }
      if (description) {
        const token = this.tokenStore.gameTokens.find((t) => t.id === tokenId);
        const tokenName = token?.name || tokenId;
        this.log(
          `[${tokenName}] ${description} - 失败: ${error.message}`,
          "error",
        );
      }
      throw error;
    }
  }

  async switchToFormationIfNeeded(tokenId, targetFormation, formationName) {
    try {
      if (!Number.isInteger(targetFormation) || targetFormation <= 0)
        throw new Error("目标阵容无效，停止切换");
      this.log(`检查${formationName}配置...`);
      const teamInfo = await this.executeGameCommand(
        tokenId,
        "presetteam_getinfo",
        {},
        "获取阵容信息",
      );

      if (!teamInfo || !teamInfo.presetTeamInfo) {
        this.log(`阵容信息异常: ${JSON.stringify(teamInfo)}`, "warning");
      }

      const currentFormation = teamInfo?.presetTeamInfo?.useTeamId;
      if (!Number.isInteger(currentFormation))
        throw new Error("服务器未提供有效阵容，停止切换");
      if (this.originalFormation === undefined)
        this.originalFormation = currentFormation;
      this.log(`当前阵容: ${currentFormation}`);

      if (currentFormation === targetFormation) {
        this.log(
          `当前已是${formationName}${targetFormation}，无需切换`,
          "success",
        );
        return false;
      }

      this.log(
        `当前阵容: ${currentFormation}, 目标阵容: ${targetFormation}，开始切换...`,
      );
      // A lost acknowledgement can still follow a server-side switch.
      this.formationChanged = true;
      await this.executeGameCommand(
        tokenId,
        "presetteam_saveteam",
        { teamId: targetFormation },
        `切换到${formationName}${targetFormation}`,
      );

      this.log(`成功切换到${formationName}${targetFormation}`, "success");
      return true;
    } catch (error) {
      this.log(`阵容检查或切换失败: ${error.message}`, "error");
      throw error;
    }
  }

  loadSettings(tokenId) {
    try {
      const token = this.tokenStore.gameTokens?.find(
        (item) => item.id === tokenId,
      ) || { id: tokenId };
      const saved = readDailyTaskSettingsForExecution(
        token,
        this.tokenStore.gameTokens || [],
      );
      const defaultSettings = {
        ...DAILY_TASK_DEFAULTS,
        freeGachaEnable: true,
      };
      return saved ? { ...defaultSettings, ...saved } : defaultSettings;
    } catch (error) {
      console.error("Failed to load settings:", error);
      return null;
    }
  }

  /** Check cancellation and live connection before starting another operation. */
  throwIfInterrupted() {
    const stopped = this.callbacks?.shouldStop?.();
    if (stopped || !this.connection?.isIntact()) {
      const error = new Error(
        stopped
          ? "任务已停止，再次执行将根据服务器任务列表补差"
          : "WebSocket 已断开，停止执行并等待重新查询服务器状态",
      );
      error.interrupted = true;
      throw error;
    }
  }

  /**
   * Read uncached server progress; a response after disconnect is not accepted.
   * @param {string} tokenId Account to query.
   * @returns {Promise<object>} Validated current role snapshot.
   * @throws {Error} On missing task data, a changed task day or disconnected transport.
   */
  async refreshServerRole(tokenId) {
    try {
      this.throwIfInterrupted();
      const response = await this.sendRequest(() =>
        this.tokenStore.sendGetRoleInfo(tokenId, {}, 2),
      );
      await this.sleep(this.delaySettings.commandDelay);
      this.throwIfInterrupted();
      const role = response?.role;
      const roleId = normalizeRoleId(role?.roleId);
      if (this.roleId && roleId && this.roleId !== roleId) {
        const error = new Error("服务器角色已变化，请重新连接后再继续");
        error.interrupted = true;
        throw error;
      }
      this.roleId ??= roleId;
      const states = getDailyTaskStates(role, this.taskConfig);
      if (
        this.taskDay !== undefined &&
        role.dailyTask.dailyTime !== this.taskDay
      ) {
        const error = new Error(
          "服务器每日任务已重置，请重新开始获取当日任务列表",
        );
        error.interrupted = true;
        throw error;
      }
      this.roleData = role;
      this.roleStateDirty = false;
      for (const state of states) {
        const signature = `${state.status}:${state.progress}/${state.required}`;
        if (this.loggedTaskStates?.get(state.condition) === signature) continue;
        this.loggedTaskStates?.set(state.condition, signature);
        const label = taskLabels[state.condition] || `任务${state.id}`;
        const status =
          state.status === "claimed"
            ? "已完成并领奖，跳过"
            : state.status === "claimable"
              ? "已完成，待领奖，跳过重复操作"
              : `未完成，剩余 ${state.remaining}`;
        this.log(
          `${label}: ${state.progress}/${state.required} · ${status}`,
          state.status === "pending" ? "info" : "success",
        );
      }
      const progress = Math.floor(
        (states.filter((state) => state.status === "claimed").length /
          states.length) *
          100,
      );
      if (progress !== this.reportedProgress) {
        this.reportedProgress = progress;
        this.callbacks?.onProgress?.(progress);
      }
      return role;
    } catch (error) {
      if (error.interrupted) throw error;
      const failure = new Error(error.message || "读取服务器任务列表失败");
      failure.serverStateUnavailable = true;
      throw failure;
    }
  }

  getTaskState(condition) {
    const task = getDailyTaskStates(this.roleData, this.taskConfig).find(
      (task) => task.condition === condition,
    );
    if (!task) throw new Error(`官方任务配置中未找到完成条件 ${condition}`);
    return task;
  }

  /**
   * Fill remaining server task counters and claim only eligible unclaimed rewards.
   * @param {string} tokenId Account identity.
   * @param {object} callbacks Log, progress and cancellation hooks.
   * @param {object|null} customSettings Optional task settings.
   * @returns {Promise<object>} Execution counts without any local completion record.
   */
  async run(tokenId, callbacks = {}, customSettings = null) {
    // A settings form can change while this run is waiting for the server.
    // Keep the flat task options tied to the account that started this run.
    const runSettings = customSettings ? { ...customSettings } : null;
    return runWithDailyTaskLock(tokenId, async () => {
      if (this.connection) throw new Error("每日任务执行器正在使用");
      const connection = trackAccountConnection(this.tokenStore, tokenId);
      this.connection = connection;
      try {
        return await this.runTasks(tokenId, callbacks, runSettings);
      } catch (error) {
        error.dailyFollowUps ??= [
          {
            name: "读取本轮任务",
            detail: "请检查连接和设置，再读取服务器任务列表。",
          },
        ];
        throw error;
      } finally {
        connection.stop();
        this.connection = null;
      }
    });
  }

  async runTasks(tokenId, callbacks = {}, customSettings = null) {
    this.callbacks = callbacks;
    this.taskDay = undefined;
    this.roleId = null;
    this.activeCondition = undefined;
    this.originalFormation = undefined;
    this.formationChanged = false;
    this.finishingCriticalStep = false;
    this.battleVersionRequest = null;
    this.battleVersionWarningLogged = false;
    this.roleStateDirty = true;
    this.reportedProgress = undefined;
    this.loggedTaskStates = new Map();
    this.throwIfInterrupted();
    const settings = customSettings || this.loadSettings(tokenId);
    if (!settings) throw new Error("每日任务设置无法读取");
    this.log("读取服务器任务配置与当前任务列表...");
    this.taskConfig = await this.loadConfig(
      {
        sendMessageWithPromise: (id, cmd, params, timeout) =>
          this.sendRequest(() =>
            this.tokenStore.sendMessageWithPromise(id, cmd, params, timeout),
          ),
      },
      tokenId,
    );
    const roleData = await this.refreshServerRole(tokenId);
    this.taskDay = roleData.dailyTask.dailyTime;

    this.log("开始执行每日任务补差");

    // A reached target is completed even when its points are not yet claimed.
    const isTaskCompleted = (condition) =>
      this.getTaskState(condition).remaining === 0;
    const statistics = roleData.statistics ?? {};
    const statisticsTime = roleData.statisticsTime ?? {};
    // Server dailyTime defines the reset boundary; browser dates are not completion evidence.
    const isTodayAvailable = (stamp) =>
      !Number.isFinite(stamp) || stamp < roleData.dailyTask.dailyTime;

    const taskList = [];
    const followUps = new Map();

    // Start the timer before unrelated tasks can interrupt the run.
    if (settings.startBottle ?? DAILY_TASK_DEFAULTS.startBottle) {
      taskList.push({
        name: "检查并启动盐罐",
        followUpName: "检查盐罐计时",
        execute: async () => {
          const freshRole = await this.refreshServerRole(tokenId);
          const readStatus = (role) =>
            getBottleStatus(
              role,
              this.tokenStore.wsConnections?.[tokenId]?.client,
            );
          const status = readStatus(freshRole);
          const confirmedStopped = status === "stopped";

          // The harvest goal and the running timer have independent lifecycles.
          if (
            (!settings.claimBottle || isTaskCompleted(14)) &&
            !confirmedStopped
          ) {
            this.log(
              status === "running"
                ? "盐罐已在运行，无需重启"
                : "盐罐运行状态待核对",
              status === "running" ? "info" : "warning",
            );
            return skippedStep;
          }

          let stopAttempted = false;
          let stopConfirmed = false;
          let startAttempted = false;
          let startConfirmed = false;
          try {
            if (!confirmedStopped) {
              this.throwIfInterrupted();
              this.log("执行: 停止盐罐计时");
              this.roleStateDirty = true;
              stopAttempted = true;
              await this.tokenStore.sendMessageWithPromise(
                tokenId,
                "bottlehelper_stop",
                {},
                8000,
              );
              stopConfirmed = true;
              await this.waitInterruptible(this.delaySettings.commandDelay);
              this.throwIfInterrupted();
            }

            this.throwIfInterrupted();
            this.log("执行: 开始盐罐计时");
            this.roleStateDirty = true;
            startAttempted = true;
            await this.tokenStore.sendMessageWithPromise(
              tokenId,
              "bottlehelper_start",
              {},
              8000,
            );
            startConfirmed = true;
            await this.waitInterruptible(this.delaySettings.commandDelay);
            this.throwIfInterrupted();
          } finally {
            if ((stopAttempted || startAttempted) && !startConfirmed) {
              if (!this.connection?.isIntact()) {
                this.log(
                  stopConfirmed
                    ? "原连接已断开，盐罐已停止且无法确认重启状态，请重新连接或在游戏内手动检查盐罐"
                    : "原连接已断开，盐罐可能已停止且无法确认重启状态，请重新连接或在游戏内手动检查盐罐",
                  "error",
                );
              } else {
                this.finishingCriticalStep = true;
                try {
                  let shouldSendRestart = stopConfirmed && !startAttempted;
                  if (!shouldSendRestart) {
                    this.log(
                      startAttempted
                        ? "盐罐启动请求已发出但结果未确认，正在原连接查询盐罐状态..."
                        : "盐罐停止请求已发出但结果未确认，正在原连接查询盐罐状态...",
                      "warning",
                    );
                    const verifyResp = await this.sendRequest(() =>
                      this.tokenStore.sendGetRoleInfo(tokenId, {}, 2),
                    );
                    const verifiedRole = verifyResp?.role;
                    const verifiedStatus = readStatus(verifiedRole);
                    if (verifiedStatus === "running") {
                      startConfirmed = true;
                      this.log("服务器确认盐罐已在运行，无需重复启动", "info");
                    } else if (verifiedStatus === "stopped") {
                      shouldSendRestart = true;
                    } else {
                      this.log(
                        "无法从服务器确认盐罐运行状态，为避免重复发包不再自动补发，请在游戏内检查盐罐",
                        "warning",
                      );
                    }
                  }

                  if (shouldSendRestart) {
                    this.log(
                      "盐罐已停止，正在原连接上完成盐罐重启收尾...",
                      "warning",
                    );
                    await this.executeGameCommand(
                      tokenId,
                      "bottlehelper_start",
                      {},
                      "重启盐罐收尾",
                    );
                    startConfirmed = true;
                  }
                } catch (restartError) {
                  this.log(
                    `盐罐状态核对或重启收尾未确认，请在游戏内手动检查盐罐状态: ${restartError.message}`,
                    "error",
                  );
                } finally {
                  this.finishingCriticalStep = false;
                }
              }
            }
            if ((confirmedStopped || stopAttempted) && !startConfirmed) {
              addFollowUp(
                followUps,
                "检查盐罐计时",
                "本轮未确认盐罐重新开始计时，请在游戏内核对。",
              );
            }
          }

          this.throwIfInterrupted();
        },
      });
    }

    // 1. 基础任务
    if (!isTaskCompleted(2)) {
      taskList.push({
        name: "分享一次游戏",
        condition: 2,
        execute: () =>
          this.executeGameCommand(
            tokenId,
            "system_mysharecallback",
            { isSkipShareCard: true, type: 3 },
            "分享游戏",
          ),
      });
    }

    if (!isTaskCompleted(3)) {
      taskList.push({
        name: "赠送好友金币",
        condition: 3,
        execute: () =>
          this.executeGameCommand(tokenId, "friend_batch", {}, "赠送好友金币"),
      });
    }

    if (!isTaskCompleted(4)) {
      const freeRecruit = isTodayAvailable(statistics["recruit:one:free"]);
      const paidRecruit =
        this.getTaskState(4).remaining - (freeRecruit ? 1 : 0);
      if (freeRecruit)
        taskList.push({
          name: "免费招募",
          condition: 4,
          execute: () =>
            this.executeGameCommand(
              tokenId,
              "hero_recruit",
              { recruitType: 3, recruitNumber: 1 },
              "免费招募",
            ),
        });

      if (settings.payRecruit && paidRecruit > 0) {
        taskList.push({
          name: "付费招募",
          condition: 4,
          execute: () =>
            this.executeGameCommand(
              tokenId,
              "hero_recruit",
              { recruitType: 1, recruitNumber: paidRecruit },
              "付费招募补足服务器任务进度",
            ),
        });
      }
    }

    if (!isTaskCompleted(6)) {
      const remaining = this.getTaskState(6).remaining;
      for (let i = 0; i < remaining; i++) {
        taskList.push({
          name: `免费点金 ${i + 1}/${remaining}`,
          condition: 6,
          execute: () =>
            this.executeGameCommand(
              tokenId,
              "system_buygold",
              { buyNum: 1 },
              `免费点金 ${i + 1}`,
            ),
        });
      }
    }

    if (!isTaskCompleted(5) && settings.claimHangUp) {
      const remaining = this.getTaskState(5).remaining;
      for (let i = 0; i < remaining; i++) {
        taskList.push({
          name: `领取挂机奖励 ${i + 1}/${remaining}`,
          condition: 5,
          execute: async () => {
            const interval = this.taskConfig.hangUpClaimInterval;
            if (interval) {
              const serverTime =
                this.tokenStore.wsConnections?.[tokenId]?.client?.serverTime;
              const lastTime = roleData.hangUp?.lastTime;
              const wait =
                i === 0 &&
                Number.isFinite(serverTime) &&
                Number.isFinite(lastTime)
                  ? Math.max(lastTime * 1000 + interval - serverTime, 0)
                  : interval;
              if (wait >= 1000) {
                this.log(
                  `等待挂机领取冷却 ${Math.ceil(wait / 1000)} 秒...`,
                  "info",
                );
              }
              await this.waitInterruptible(wait);
            }
            return this.executeGameCommand(
              tokenId,
              "system_claimhangupreward",
              {},
              `领取挂机奖励 ${i + 1}/${remaining}`,
            );
          },
        });
      }
    }

    // Help slots can be empty even after the daily goal and its points were claimed.
    if (settings.claimHangUp) {
      taskList.push({
        name: "按服务器槽位补足挂机加钟",
        execute: async () => {
          try {
            const result = await fillHangUpTime({
              tokenStore: this.tokenStore,
              tokenId,
              readRole: async () => ({
                role: await this.refreshServerRole(tokenId),
              }),
              sendCommand: () =>
                this.executeGameCommand(
                  tokenId,
                  "system_mysharecallback",
                  { isSkipShareCard: true, type: 2 },
                  "挂机加钟",
                ),
              check: () => this.throwIfInterrupted(),
              onLog: (message) => this.log(message),
              sleep: this.sleep,
              delay: 0,
            });
            if (result.remaining)
              return defer(`服务器仍有 ${result.remaining} 个加钟槽位未补满。`);
          } catch (error) {
            if (!error.hangUpStateUnavailable) throw error;
            this.log(`${error.message}，加钟保留待继续`, "warning");
            return defer("服务器未提供完整的槽位或时间，请核对挂机加钟。");
          }
        },
      });
    }

    if (!isTaskCompleted(7) && settings.openBox) {
      taskList.push({
        name: "开启木质宝箱",
        condition: 7,
        execute: () =>
          this.executeGameCommand(
            tokenId,
            "item_openbox",
            { itemId: 2001, number: 10 },
            "开启木质宝箱10个",
          ),
      });
    }

    if (settings.claimBottle && !isTaskCompleted(14)) {
      taskList.push({
        name: "领取盐罐奖励",
        condition: 14,
        execute: () =>
          this.executeGameCommand(
            tokenId,
            "bottlehelper_claim",
            {},
            "领取盐罐奖励",
          ),
      });
    }

    // 2. 竞技场
    if (settings.arenaEnable && isTaskCompleted(13)) {
      this.log(
        "竞技场每日任务已完成，无法确认剩余免费次数，跳过额外挑战",
        "warning",
      );
    }
    if (!isTaskCompleted(13) && settings.arenaEnable) {
      taskList.push(
        dailyArenaTask({
          getCurrentHour: this.getCurrentHour,
          log: (text, type) => this.log(text, type),
          refreshRole: () => this.refreshServerRole(tokenId),
          goalReached: () => isTaskCompleted(13),
          defer,
          prepareBattle: async () => {
            if (!(await this.ensureBattleVersionForCombat(tokenId)))
              return false;
            await this.switchToFormationIfNeeded(
              tokenId,
              settings.arenaFormation,
              "竞技场阵容",
            );
            return true;
          },
          execute: (...args) => this.executeGameCommand(tokenId, ...args),
          sleep: this.sleep,
        }),
      );
    }

    // 3. BOSS（版本确认与阵容确认作为整组战斗的共同前置条件）
    const combatGroupStatus = new Map();
    const prepareCombatGroup = async (
      groupKey,
      targetFormation,
      formationLabel,
    ) => {
      if (combatGroupStatus.has(groupKey))
        return combatGroupStatus.get(groupKey);

      if (!(await this.ensureBattleVersionForCombat(tokenId))) {
        const detail = "未取得战斗版本号，本轮未发起挑战。";
        combatGroupStatus.set(groupKey, detail);
        return detail;
      }
      try {
        await this.switchToFormationIfNeeded(
          tokenId,
          targetFormation,
          formationLabel,
        );
        combatGroupStatus.set(groupKey, null);
        return null;
      } catch (error) {
        if (error?.interrupted) throw error;
        combatGroupStatus.set(groupKey, "未能切换到设定阵容，后续挑战已跳过。");
        throw error;
      }
    };

    if (settings.bossTimes > 0) {
      let alreadyLegionBoss = statistics["legion:boss"] ?? 0;
      if (isTodayAvailable(statisticsTime["legion:boss"])) {
        alreadyLegionBoss = 0;
      }
      const remainingLegionBoss = Math.max(
        settings.bossTimes - alreadyLegionBoss,
        0,
      );

      for (let i = 0; i < remainingLegionBoss; i++) {
        taskList.push({
          name: `军团BOSS ${i + 1}/${remainingLegionBoss}`,
          followUpName: "军团BOSS",
          execute: async () => {
            const detail = await prepareCombatGroup(
              "legionBoss",
              settings.bossFormation,
              "BOSS阵容",
            );
            if (detail) return defer(detail);
            return this.executeGameCommand(
              tokenId,
              "fight_startlegionboss",
              {},
              `军团BOSS ${i + 1}`,
              12000,
            );
          },
        });
      }
    }

    const todayBossId = getTodayBossId(roleData.dailyTask.dailyTime);
    for (let i = 0; i < 3; i++) {
      taskList.push({
        name: `每日BOSS ${i + 1}/3`,
        followUpName: "每日咸王挑战",
        execute: async () => {
          const detail = await prepareCombatGroup(
            "dailyBoss",
            settings.bossFormation,
            "BOSS阵容",
          );
          if (detail) return defer(detail);
          return this.executeGameCommand(
            tokenId,
            "fight_startboss",
            { bossId: todayBossId },
            `每日BOSS ${i + 1}`,
            12000,
          );
        },
      });
    }

    // 4. 固定奖励
    const fixedRewards = [
      ...(Object.values(roleData.signInReward ?? {}).some(
        (stamp) => !isTodayAvailable(stamp),
      )
        ? []
        : [{ name: "福利签到", cmd: "system_signinreward" }]),
      ...(isTodayAvailable(statisticsTime["legion:sign:in"])
        ? [{ name: "俱乐部签到", cmd: "legion_signin" }]
        : []),
      { name: "领取每日礼包", cmd: "discount_claimreward" },
      ...(isTodayAvailable(roleData.cardTime?.[1]?.lastClaimTime)
        ? [{ name: "领取免费礼包", cmd: "card_claimreward" }]
        : []),
      ...(isTodayAvailable(roleData.cardTime?.[4003]?.lastClaimTime)
        ? [
            {
              name: "领取永久卡礼包",
              cmd: "card_claimreward",
              params: { cardId: 4003 },
            },
          ]
        : []),
    ];

    if (settings.claimLegacy) {
      fixedRewards.push({
        name: "领取功法残卷",
        cmd: "legacy_claimhangup",
      });
    }

    if (settings.claimEmail) {
      fixedRewards.push({
        name: "领取邮件奖励",
        cmd: "mail_claimallattachment",
      });
    }

    fixedRewards.forEach((reward) => {
      taskList.push({
        name: reward.name,
        execute: () =>
          this.executeGameCommand(
            tokenId,
            reward.cmd,
            reward.params || {},
            reward.name,
          ),
      });
    });

    taskList.push({
      name: "开始领取珍宝阁礼包",
      followUpName: "领取珍宝阁免费礼包",
      execute: () =>
        this.executeGameCommand(
          tokenId,
          "collection_goodslist",
          {},
          "开始领取珍宝阁礼包",
        ),
    });
    taskList.push({
      name: "领取珍宝阁免费礼包",
      execute: () =>
        this.executeGameCommand(
          tokenId,
          "collection_claimfreereward",
          {},
          "领取珍宝阁免费礼包",
        ),
    });

    if (
      settings.freeGachaEnable !== false &&
      isTodayAvailable(statistics["gacha:free"])
    ) {
      taskList.push({
        name: "免费扭蛋",
        execute: () =>
          this.executeGameCommand(
            tokenId,
            "gacha_drawreward",
            { num: 1, isGroup: false },
            "免费扭蛋",
          ),
      });
    }

    // 5. 免费活动
    if (isTodayAvailable(statistics["artifact:normal:lottery:time"])) {
      for (let i = 0; i < 3; i++) {
        taskList.push({
          name: `免费钓鱼 ${i + 1}/3`,
          followUpName: "免费钓鱼",
          execute: () =>
            this.executeGameCommand(
              tokenId,
              "artifact_lottery",
              { lotteryNumber: 1, newFree: true, type: 1 },
              `免费钓鱼 ${i + 1}`,
            ),
        });
      }
    }

    const kingdoms = ["魏国", "蜀国", "吴国", "群雄"];
    for (let gid = 1; gid <= 4; gid++) {
      if (isTodayAvailable(statisticsTime[`genie:daily:free:${gid}`])) {
        taskList.push({
          name: `${kingdoms[gid - 1]}灯神免费扫荡`,
          execute: () =>
            this.executeGameCommand(
              tokenId,
              "genie_sweep",
              { genieId: gid },
              `${kingdoms[gid - 1]}灯神免费扫荡`,
            ),
        });
      }
    }

    const claimedSweepTickets = isTodayAvailable(
      statisticsTime["genie:sweep:buy"],
    )
      ? 0
      : Math.max(Number(statistics["genie:sweep:buy"]) || 0, 0);
    for (let i = claimedSweepTickets; i < 3; i++) {
      taskList.push({
        name: `领取免费扫荡卷 ${i + 1}/3`,
        followUpName: "领取免费扫荡券",
        execute: () =>
          this.executeGameCommand(
            tokenId,
            "genie_buysweep",
            {},
            `领取免费扫荡卷 ${i + 1}`,
          ),
      });
    }

    // 6. 黑市
    if (!isTaskCompleted(12) && settings.blackMarketPurchase) {
      taskList.push({
        name: "黑市购买1次物品",
        condition: 12,
        execute: () =>
          this.executeGameCommand(
            tokenId,
            "store_purchase",
            { goodsId: 1 },
            "黑市购买1次物品",
          ),
      });
    }

    const gameWeekday = new Date((this.taskDay + 28800) * 1000).getUTCDay();
    taskList.push(
      ...dailyDreamTasks({
        role: roleData,
        tokenId,
        weekday: gameWeekday,
        execute: (...args) => this.executeGameCommand(tokenId, ...args),
        defer,
        purchase:
          settings.dreamShopPurchase && this.runDreamShopPurchases
            ? (options) =>
                this.runDreamShopPurchases({
                  ...options,
                  tokenId,
                  tokenStore: this.tokenStore,
                })
            : null,
        readRole: async () =>
          (
            await this.sendRequest(() =>
              this.tokenStore.sendGetRoleInfo(tokenId, {}, 2),
            )
          )?.role,
        onChecked: this.onDreamShopChecked,
        checkActive: () => this.throwIfInterrupted(),
        sleep: this.sleep,
        log: (text, type) => this.log(text, type),
      }),
    );

    // 深海灯神
    if (
      gameWeekday === 1 &&
      isTodayAvailable(statisticsTime[`genie:daily:free:5`])
    ) {
      taskList.push({
        name: "深海灯神",
        execute: () =>
          this.executeGameCommand(
            tokenId,
            "genie_sweep",
            { genieId: 5, sweepCnt: 1 },
            "深海灯神",
          ),
      });
    }

    // Task IDs are mapped by the official config, not by completion-condition IDs.
    for (const definition of this.taskConfig.tasks) {
      const label =
        taskLabels[definition.completeCondition] || `任务${definition.id}`;
      taskList.push({
        name: `领取任务积分${definition.id}`,
        followUpName: `领取${label}积分`,
        claimCondition: definition.completeCondition,
        execute: () =>
          this.executeGameCommand(
            tokenId,
            "task_claimdailypoint",
            { taskId: definition.id },
            `领取任务积分${definition.id}`,
            5000,
          ),
      });
    }

    const pointRewards = [];
    for (const weekly of [false, true]) {
      const kind = weekly ? "周常" : "日常";
      const definitions = weekly
        ? this.taskConfig.weeklyRewards
        : this.taskConfig.dailyRewards;
      for (const { id, limit } of definitions) {
        const reward = {
          name: `领取${kind} ${limit} 分奖励`,
          pointReward: { id, weekly },
          execute: () =>
            this.executeGameCommand(
              tokenId,
              weekly ? "task_claimweekreward" : "task_claimdailyreward",
              { rewardId: id },
              `领取${kind}积分奖励${id}`,
            ),
        };
        pointRewards.push(reward);
        taskList.push(reward);
      }
    }
    taskList.push({
      name: "领取通行证奖励",
      execute: () =>
        this.executeGameCommand(
          tokenId,
          "activity_recyclewarorderrewardclaim",
          { actId: 1 },
          "领取通行证奖励",
        ),
    });

    if (settings.weeklyQuizEnabled !== false && roleData.study) {
      taskList.push({
        name: "咸鱼大冲关",
        execute: async () => {
          const quiz = await runWeeklyQuiz({
            tokenStore: this.tokenStore,
            tokenId,
            loadConfig: () => this.taskConfig.weeklyQuiz,
            readRole: () => this.refreshServerRole(tokenId),
            check: () => this.throwIfInterrupted(),
            daily: true,
            sleep: this.sleep,
          });
          this.log(
            quiz.message,
            quiz.status === "pending" ? "warning" : "info",
          );
          if (quiz.status === "pending") return defer(quiz.message);
        },
      });
    }

    const summary = {
      completed: 0,
      skipped: 0,
      failed: 0,
      deferred: 0,
      reminders: [],
    };
    if (
      settings.apexGuessEnabled !== false &&
      typeof this.runApexDailyGuess === "function"
    ) {
      taskList.push({
        name: "逐鹿盐山竞猜",
        execute: async () => {
          const outcome = await this.runApexDailyGuess({
            tokenId,
            checkInterrupted: () => this.throwIfInterrupted(),
            log: (msg, type = "info") => this.log(msg, type),
          });
          if (outcome?.reminder && outcome.ok !== false) {
            summary.reminders.push(outcome.reminder);
          }
          if (outcome?.ok === false) {
            return defer(
              outcome.reminder ||
                "未能确认当前场次，或部分竞猜未完成，请前往逐鹿盐山卡片核对。",
            );
          }
        },
      });
    }
    return this.executeTaskList({
      tokenId,
      settings,
      taskList,
      pointRewards,
      summary,
      followUps,
    });
  }

  getEligiblePointRewards(pointRewards) {
    const ids = [false, true].map((weekly) =>
      getClaimablePointRewards(
        this.roleData.dailyTask,
        weekly ? this.taskConfig.weeklyRewards : this.taskConfig.dailyRewards,
        weekly,
      ),
    );
    return new Set(
      pointRewards.filter(({ pointReward: { id, weekly } }) =>
        ids[Number(weekly)].includes(id),
      ),
    );
  }

  async executeTaskList({
    tokenId,
    settings,
    taskList,
    pointRewards,
    summary,
    followUps,
  }) {
    const outcomes = new Map();
    const attemptedConditions = new Set();
    const attemptedClaims = new Set();
    const nameOf = (task) =>
      task.followUpName || taskLabels[task.condition] || task.name;
    const total = taskList.length;
    let nextStep = 0;
    let claimsStarted = false;
    let eligibleRewards;
    let restoreFailed = false;
    this.log(`共有 ${total} 个步骤；每日任务按本轮服务器详情补差`);

    const restoreFormation = async () => {
      if (!this.formationChanged || this.originalFormation === undefined)
        return;
      this.restoringFormation = true;
      try {
        this.assertRunConnection();
        await this.switchToFormationIfNeeded(
          tokenId,
          this.originalFormation,
          "初始阵容",
        );
      } catch (error) {
        restoreFailed = true;
        addFollowUp(
          followUps,
          "恢复初始阵容",
          `未能确认已还原到阵容 ${this.originalFormation}，请在游戏内检查。`,
        );
        this.log(`阵容还原失败: ${error.message}`, "warning");
      } finally {
        this.restoringFormation = false;
      }
    };

    try {
      try {
        for (const [i, task] of taskList.entries()) {
          this.throwIfInterrupted();
          nextStep = i + 1;
          this.activeCondition = task.condition ?? task.claimCondition;
          let started = false;
          try {
            if (task.claimCondition !== undefined && !claimsStarted) {
              if (this.roleStateDirty) await this.refreshServerRole(tokenId);
              claimsStarted = true;
            }
            if (task.pointReward) {
              if (!eligibleRewards) {
                if (this.roleStateDirty) await this.refreshServerRole(tokenId);
                eligibleRewards = this.getEligiblePointRewards(pointRewards);
              }
              if (!eligibleRewards.has(task)) {
                summary.skipped++;
                continue;
              }
            }
            if (this.activeCondition !== undefined) {
              const previous = this.getTaskState(this.activeCondition);
              if (
                task.claimCondition !== undefined
                  ? previous.status !== "claimable"
                  : previous.status !== "pending"
              ) {
                this.log(`跳过 ${task.name}: 服务器任务列表确认无需执行`);
                summary.skipped++;
                continue;
              }
            }
            if (task.condition !== undefined)
              attemptedConditions.add(task.condition);
            if (task.claimCondition !== undefined)
              attemptedClaims.add(task.claimCondition);
            this.log(`执行中: ${task.name}`);
            started = true;
            const result = await task.execute();
            const detail = result?.[deferredDetail];
            let status = "已处理";
            if (detail) {
              summary.deferred++;
              outcomes.set(task, { detail });
              status = "待继续";
            } else if (result === skippedStep) {
              summary.skipped++;
              status = "跳过";
            } else {
              summary.completed++;
              if (this.activeCondition !== undefined || task.pointReward)
                status = "已执行，等待集中核对服务器状态";
            }
            this.log(`${task.name}: ${status}`);
            await this.sleep(this.delaySettings.taskDelay);
          } catch (error) {
            const code = serverErrorCode(error);
            let detail = "操作结果未确认，请在游戏内核对。";
            if (!started) detail = "本步未执行，请在连接恢复后核对。";
            else if (error.notSent)
              detail = "最后一条请求未发出，请核对本项进度。";
            else if (Number.isFinite(code))
              detail = `服务器拒绝这一步（错误码 ${code}），请核对。`;
            outcomes.set(task, { detail, failed: true });
            this.log(`任务执行失败: ${task.name} - ${error.message}`, "error");
            if (
              !error.interrupted &&
              !error.serverStateUnavailable &&
              Number.isFinite(code) &&
              ![200400, 12400000].includes(code)
            ) {
              continue;
            }
            throw error;
          } finally {
            this.activeCondition = undefined;
            this.log(
              `本轮步骤处理进度: ${i + 1}/${total}（${Math.floor(((i + 1) / total) * 100)}%），跳过 ${summary.skipped} 项`,
            );
          }
        }
      } finally {
        await restoreFormation();
      }
      await this.refreshServerRole(tokenId);
      eligibleRewards = this.getEligiblePointRewards(pointRewards);
    } catch (error) {
      for (const [task, { detail }] of outcomes) {
        addFollowUp(followUps, nameOf(task), detail);
      }
      const notStarted = taskList.slice(nextStep);
      const pendingNames = new Set(
        notStarted
          .filter(
            (task) => task.claimCondition === undefined && !task.pointReward,
          )
          .map(nameOf),
      );
      if (pendingNames.size) {
        addFollowUp(
          followUps,
          "本轮未执行的后续动作",
          Array.from(pendingNames).join("、"),
        );
      }
      addFollowUp(
        followUps,
        "核对任务进度和领奖",
        "本轮未取得最终服务器状态。请在连接恢复后重新核对。",
      );
      error.dailyFollowUps = listFollowUps(followUps);
      throw error;
    }

    const serverTasks = getDailyTaskStates(this.roleData, this.taskConfig);
    const statuses = new Map(
      serverTasks.map((task) => [task.condition, task.status]),
    );
    const bottleStatus = getBottleStatus(
      this.roleData,
      this.tokenStore.wsConnections?.[tokenId]?.client,
    );
    if (settings.startBottle ?? DAILY_TASK_DEFAULTS.startBottle) {
      if (bottleStatus !== "running") {
        addFollowUp(
          followUps,
          "检查盐罐计时",
          bottleStatus === "stopped"
            ? "游戏显示盐罐计时已停止，请检查并启动。"
            : "服务器未提供完整盐罐状态，运行情况待核对。",
        );
      } else {
        followUps.delete("检查盐罐计时");
        this.log("服务器确认盐罐正在计时", "success");
      }
    }
    let supplementalIncomplete = followUps.size;
    summary.remainingTasks = 0;
    summary.unclaimedTasks = 0;
    for (const state of serverTasks) {
      if (
        (attemptedConditions.has(state.condition) &&
          state.status === "pending") ||
        (attemptedClaims.has(state.condition) && state.status !== "claimed")
      )
        summary.deferred++;
      const label = taskLabels[state.condition] || `任务${state.id}`;
      if (state.status === "pending") {
        summary.remainingTasks++;
        const disabled = settings[goalSettings[state.condition]] === false;
        let note = "";
        if (disabled) {
          if (state.condition === 4) note = " 付费招募已关闭。";
          else if (state.condition === 14)
            note =
              bottleStatus === "running"
                ? " 自动收获已关闭，盐罐正在计时。"
                : " 自动收获已关闭。";
          else note = " 该项自动执行已关闭。";
        }
        addFollowUp(
          followUps,
          label,
          `游戏进度 ${state.progress}/${state.required}。${note}`,
        );
      } else if (state.status === "claimable") {
        summary.unclaimedTasks++;
        addFollowUp(
          followUps,
          `领取${label}积分`,
          "游戏确认任务已达成，积分仍可领取。",
        );
      }
    }

    summary.remainingRewards = eligibleRewards.size;
    for (const task of eligibleRewards)
      addFollowUp(followUps, task.name, "积分已达标，奖励仍可领取。");

    summary.failed = Number(restoreFailed);
    for (const [task, { detail, failed }] of outcomes) {
      const status = statuses.get(task.condition ?? task.claimCondition);
      let name = nameOf(task);
      if (task.hasAttemptedFight?.() && status !== "pending") {
        // The one-fight daily goal cannot confirm the three-fight sequence.
        const warning = "本轮未确认完成三场竞技场，请在游戏内核对剩余次数。";
        name = "核对竞技场剩余次数";
        addFollowUp(followUps, name, warning);
        this.log(warning, "warning");
        supplementalIncomplete++;
      } else if (
        task.condition !== undefined
          ? status !== "pending"
          : task.claimCondition !== undefined
            ? status !== "claimable"
            : task.pointReward && !eligibleRewards.has(task)
      ) {
        continue;
      } else if (!status && !task.pointReward) {
        supplementalIncomplete++;
      }
      if (failed) summary.failed++;
      addFollowUp(followUps, name, detail);
    }
    summary.incomplete =
      summary.remainingTasks +
      summary.unclaimedTasks +
      summary.remainingRewards +
      supplementalIncomplete;
    summary.followUps = listFollowUps(followUps);
    this.log(
      summary.incomplete
        ? `本轮结束，${summary.incomplete} 个步骤未确认完成；下次重新读取服务器任务列表`
        : "本轮服务器任务补差结束",
      summary.incomplete ? "warning" : "success",
    );
    return summary;
  }
}
