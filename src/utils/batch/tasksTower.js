import { isSameGameValue } from "@/utils/gameValue.js";
import { getTowerActId } from "../towerActId.js";
/**
 * 爬塔类任务
 * 包含: climbTower, climbWeirdTower, batchClaimFreeEnergy
 */
import { normalizeWeirdTowerMaxClimb } from "../towerClimbLimit.js";
import { runWeirdTowerClimb } from "../weirdTowerClimb.js";
import {
  restorePresetFormation,
  switchPresetFormation,
  withManagedConnection,
} from "./connectionManager.js";

/**
 * 创建爬塔类任务执行器
 * @param {object} deps - 依赖项
 * @returns {object} 任务函数集合
 */
export function createTasksTower(deps) {
  const {
    selectedTokens,
    tokens,
    tokenStatus,
    isRunning,
    shouldStop,
    ensureConnection,
    releaseConnectionSlot,
    connectionQueue,
    batchSettings,
    tokenStore,
    addLog,
    message,
    currentRunningTokenId,
    currentSettings,
    loadSettings,
    weirdTowerMaxClimb,
  } = deps;

  /**
   * 爬塔
   */
  const climbTower = async () => {
    if (isRunning.value || selectedTokens.value.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";

      const token = tokens.value.find((t) => t.id === tokenId);
      if (!token) {
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `未找到账号信息 (${tokenId})`,
          type: "error",
        });
        return;
      }
      // 配置无法读取时停止，避免使用其他账号的设置。
      const tokenSettings = loadSettings
        ? loadSettings(tokenId)
        : currentSettings;
      if (!tokenSettings) {
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: "账号设置损坏或冲突，请核对后重试",
          type: "error",
        });
        return;
      }

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始爬塔: ${token.name} ===`,
          type: "info",
        });

        await withManagedConnection(
          {
            tokenId,
            tokenName: token.name,
            ensureConnection,
            releaseConnectionSlot,
            connectionQueue,
            batchSettings,
            tokenStore,
            shouldStop,
            addLog,
            logOnClose: true,
          },
          async ({ check, isConnectionIntact }) => {
            const formationState = {
              originalFormation: undefined,
              changed: false,
            };
            try {
              check();

              await switchPresetFormation({
                tokenStore,
                tokenId,
                check,
                targetFormation: tokenSettings.towerFormation,
                addLog,
                errorMessage: "服务器未提供有效阵容，停止爬塔",
                state: formationState,
              });
              check();

              // Initial check
              await tokenStore
                .sendMessageWithPromise(tokenId, "tower_getinfo", {}, 5000)
                .catch(() => {});
              let roleInfo = await tokenStore.sendGetRoleInfo(tokenId);
              const readEnergy = (response) => {
                const value = response?.role?.tower?.energy;
                if (
                  value === undefined ||
                  value === null ||
                  !Number.isFinite(Number(value))
                ) {
                  throw new Error("服务器未返回当前账号的爬塔体力");
                }
                return Math.max(0, Number(value));
              };
              let energy = readEnergy(roleInfo);
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 初始体力: ${energy}`,
                type: "info",
              });

              let count = 0;
              const MAX_CLIMB = 100;
              let consecutiveFailures = 0;
              let needsReview = false;

              while (energy > 0 && count < MAX_CLIMB && !shouldStop.value) {
                check();
                try {
                  await tokenStore.sendMessageWithPromise(
                    tokenId,
                    "fight_starttower",
                    {},
                    5000,
                  );
                  count++;
                  consecutiveFailures = 0;
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `${token.name} 爬塔第 ${count} 次`,
                    type: "info",
                  });

                  await new Promise((r) => setTimeout(r, 1000));

                  // Track this account's successful fights and periodically confirm
                  // its own server state; the selected account's cache may differ.
                  energy = Math.max(0, energy - 1);
                  if (count % 5 === 0 || energy === 0) {
                    try {
                      roleInfo = await tokenStore.sendGetRoleInfo(tokenId);
                      energy = readEnergy(roleInfo);
                    } catch (e) {
                      needsReview = true;
                      addLog({
                        time: new Date().toLocaleTimeString(),
                        message: `${token.name} 无法确认剩余爬塔体力，已停止: ${e.message}`,
                        type: "warning",
                      });
                      break;
                    }
                  }
                } catch (err) {
                  if (err?.interrupted) throw err;
                  if (err.message && err.message.includes("200400")) {
                    consecutiveFailures++;
                    addLog({
                      time: new Date().toLocaleTimeString(),
                      message: `${token.name} 操作过快 (200400)，重试 ${consecutiveFailures}/3`,
                      type: "warning",
                    });
                    if (consecutiveFailures >= 3) {
                      needsReview = true;
                      break;
                    }
                    await new Promise((r) => setTimeout(r, 5000));
                    continue;
                  }

                  // 处理"上座塔奖励未领取"错误 (1500040)
                  if (err.message && err.message.includes("1500040")) {
                    consecutiveFailures++;
                    addLog({
                      time: new Date().toLocaleTimeString(),
                      message: `${token.name} 上座塔奖励未领取，尝试自动领取 (${consecutiveFailures}/3)...`,
                      type: "warning",
                    });
                    if (consecutiveFailures >= 3) {
                      needsReview = true;
                      break;
                    }

                    // 尝试获取当前塔层数
                    try {
                      // 如果本地没有roleInfo，尝试获取一次
                      if (!roleInfo) {
                        roleInfo = await tokenStore.sendGetRoleInfo(tokenId);
                      }
                      const towerId = roleInfo?.role?.tower?.id;

                      if (towerId !== undefined) {
                        const rewardFloor = Math.floor(towerId / 10);
                        if (rewardFloor > 0) {
                          addLog({
                            time: new Date().toLocaleTimeString(),
                            message: `${token.name} 尝试领取第 ${rewardFloor} 层奖励`,
                            type: "info",
                          });
                          // 发送领取请求，不等待响应，因为可能通过事件处理了
                          tokenStore.sendMessage?.(
                            tokenId,
                            "tower_claimreward",
                            {
                              rewardId: rewardFloor,
                            },
                          );
                        }
                      }
                    } catch (e) {
                      // 忽略获取信息失败
                    }

                    // 等待较长时间让领取生效
                    await new Promise((r) => setTimeout(r, 3000));

                    // 刷新角色信息以更新状态
                    try {
                      roleInfo = await tokenStore.sendGetRoleInfo(tokenId);
                      energy = readEnergy(roleInfo);
                    } catch (e) {}

                    continue;
                  }

                  consecutiveFailures++;
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `战斗出错: ${err.message} (重试 ${consecutiveFailures}/3)`,
                    type: "warning",
                  });

                  if (consecutiveFailures >= 3) {
                    needsReview = true;
                    addLog({
                      time: new Date().toLocaleTimeString(),
                      message: `${token.name} 连续失败次数过多，停止爬塔`,
                      type: "error",
                    });
                    break;
                  }

                  await new Promise((r) => setTimeout(r, 2000));

                  try {
                    roleInfo = await tokenStore.sendGetRoleInfo(tokenId);
                    energy = readEnergy(roleInfo);
                  } catch (e) {
                    // 忽略刷新失败
                  }
                }
              }
              check();
              tokenStatus.value[tokenId] = shouldStop.value
                ? "stopped"
                : needsReview || (count >= MAX_CLIMB && energy > 0)
                  ? "pending"
                  : "completed";
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `=== ${token.name} 爬塔结束，共 ${count} 次 ===`,
                type: "success",
              });
            } finally {
              await restorePresetFormation({
                tokenStore,
                tokenId,
                tokenName: token.name,
                tokenStatus,
                addLog,
                state: formationState,
                isConnectionIntact,
              });
            }
          },
        );
      } catch (error) {
        if (error?.interrupted) {
          tokenStatus.value[tokenId] = "stopped";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 爬塔已停止`,
            type: "warning",
          });
        } else {
          console.error(error);
          tokenStatus.value[tokenId] = "failed";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 爬塔失败: ${error.message}`,
            type: "error",
          });
        }
      }
    });

    await Promise.all(taskPromises);

    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量爬塔结束");
  };

  /**
   * 爬怪异塔
   */
  const climbWeirdTower = async () => {
    const tokenIds = [...selectedTokens.value];
    if (isRunning.value || tokenIds.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;
    const limit = normalizeWeirdTowerMaxClimb(
      weirdTowerMaxClimb?.value ?? weirdTowerMaxClimb,
    );

    tokenIds.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = tokenIds.map(async (tokenId) => {
      if (shouldStop.value) return;

      tokenStatus.value[tokenId] = "running";

      const token = tokens.value.find((t) => t.id === tokenId);
      if (!token) {
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `未找到账号信息 (${tokenId})`,
          type: "error",
        });
        return;
      }
      // 配置无法读取时停止，避免使用其他账号的设置。
      const tokenSettings = loadSettings
        ? loadSettings(tokenId)
        : currentSettings;
      if (!tokenSettings) {
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: "账号设置损坏或冲突，请核对后重试",
          type: "error",
        });
        return;
      }

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始爬怪异塔: ${token.name} ===`,
          type: "info",
        });

        await withManagedConnection(
          {
            tokenId,
            tokenName: token.name,
            ensureConnection,
            releaseConnectionSlot,
            connectionQueue,
            batchSettings,
            tokenStore,
            shouldStop,
            addLog,
            logOnClose: true,
          },
          async ({ check, isConnectionIntact }) => {
            const formationState = {
              originalFormation: undefined,
              changed: false,
            };
            try {
              check();

              await switchPresetFormation({
                tokenStore,
                tokenId,
                check,
                targetFormation: tokenSettings.towerFormation,
                addLog,
                errorMessage: "服务器未提供有效阵容，停止爬怪异塔",
                state: formationState,
              });
              check();

              const log = (message, type) =>
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} ${message}`,
                  type,
                });
              const result = await runWeirdTowerClimb({
                tokenStore,
                tokenId,
                limit,
                checkSession: () => {
                  if (!isConnectionIntact())
                    throw Object.assign(new Error("连接已断开或更换"), {
                      interrupted: true,
                    });
                },
                shouldStop: () => shouldStop.value,
                onProgress: ({ count, detail }) =>
                  log(`已确认 ${count}/${limit} 次。 ${detail}`, "info"),
                onLog: log,
                sleep: (ms) =>
                  new Promise((resolve) => setTimeout(resolve, ms)),
              });
              if (["interrupted", "stopped"].includes(result.status))
                tokenStatus.value[tokenId] = "stopped";
              else if (["limit", "energy"].includes(result.status))
                tokenStatus.value[tokenId] = "completed";
              else tokenStatus.value[tokenId] = "pending";
              log(
                `怪异塔本轮已确认 ${result.count}/${result.limit} 次。 ${result.detail}`,
                tokenStatus.value[tokenId] === "completed"
                  ? "success"
                  : "warning",
              );
            } finally {
              await restorePresetFormation({
                tokenStore,
                tokenId,
                tokenName: token.name,
                tokenStatus,
                addLog,
                state: formationState,
                isConnectionIntact,
              });
            }
          },
        );
      } catch (error) {
        if (error?.interrupted) {
          tokenStatus.value[tokenId] = "stopped";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 爬怪异塔已停止`,
            type: "warning",
          });
        } else {
          console.error(error);
          tokenStatus.value[tokenId] = "failed";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 爬怪异塔失败: ${error.message}`,
            type: "error",
          });
        }
      }
    });

    await Promise.all(taskPromises);

    isRunning.value = false;
    currentRunningTokenId.value = null;
    if (tokenIds.some((id) => tokenStatus.value[id] !== "completed"))
      message.warning("批量怪异塔有提前停止的账号，请查看最后一条推关结果。");
    else message.success("批量爬怪异塔结束");
  };

  /**
   * 领取怪异塔免费道具
   */
  const batchClaimFreeEnergy = async () => {
    if (isRunning.value || selectedTokens.value.length === 0) return;
    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) {
        tokenStatus.value[tokenId] = "stopped";
        return;
      }
      tokenStatus.value[tokenId] = "running";

      const token = tokens.value.find((t) => t.id === tokenId);
      if (!token) {
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `未找到账号信息 (${tokenId})`,
          type: "error",
        });
        return;
      }
      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始领取怪异塔免费道具: ${token.name} ===`,
          type: "info",
        });

        await withManagedConnection(
          {
            tokenId,
            tokenName: token.name,
            ensureConnection,
            releaseConnectionSlot,
            connectionQueue,
            batchSettings,
            tokenStore,
            shouldStop,
            addLog,
            logOnClose: true,
          },
          async ({ check }) => {
            check();

            const freeEnergyResult = await tokenStore.sendMessageWithPromise(
              tokenId,
              "mergebox_getinfo",
              {
                actType: 1,
              },
              5000,
            );

            check();

            const freeEnergyCount = freeEnergyResult?.mergeBox?.freeEnergy || 0;
            if (freeEnergyCount > 0) {
              await tokenStore.sendMessageWithPromise(
                tokenId,
                "mergebox_claimfreeenergy",
                {
                  actType: 1,
                },
                5000,
              );
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `=== ${token.name} 成功领取免费道具${freeEnergyCount}个`,
                type: "success",
              });
            } else {
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `===  ${token.name} 暂无免费道具可领取`,
                type: "success",
              });
            }

            tokenStatus.value[tokenId] = "completed";
          },
        );
      } catch (error) {
        if (error?.interrupted) {
          tokenStatus.value[tokenId] = "stopped";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `=== ${token.name} 领取免费道具已停止`,
            type: "warning",
          });
        } else {
          console.error(error);
          tokenStatus.value[tokenId] = "failed";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `=== ${token.name} 领取免费道具失败: ${error.message || "未知错误"}`,
            type: "error",
          });
        }
      }
    });

    await Promise.all(taskPromises);

    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量领取怪异塔免费道具结束");
  };

  /**
   * 换皮闯关
   */
  const skinChallenge = async () => {
    if (isRunning.value || selectedTokens.value.length === 0) return;

    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) {
        tokenStatus.value[tokenId] = "stopped";
        return;
      }

      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      if (!token) {
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `未找到账号信息 (${tokenId})`,
          type: "error",
        });
        return;
      }

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始换皮闯关: ${token.name} ===`,
          type: "info",
        });

        await withManagedConnection(
          {
            tokenId,
            tokenName: token.name,
            ensureConnection,
            releaseConnectionSlot,
            connectionQueue,
            batchSettings,
            tokenStore,
            shouldStop,
            addLog,
            logOnClose: true,
          },
          async ({ check }) => {
            check();

            // 获取活动信息
            let res = await tokenStore.sendMessageWithPromise(
              tokenId,
              "towers_getinfo",
              { actId: getTowerActId() },
              5000,
            );

            let towerData = res.actId
              ? res
              : res.towerData && res.towerData.actId
                ? res.towerData
                : res;

            // 检查活动是否有效
            if (!towerData.actId) {
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 换皮闯关活动信息获取失败`,
                type: "warning",
              });
              tokenStatus.value[tokenId] = "failed";
              return;
            }

            const actId = String(towerData.actId);
            if (actId.length >= 6) {
              const year = `20${actId.substring(0, 2)}`;
              const month = actId.substring(2, 4);
              const day = actId.substring(4, 6);
              const startDate = new Date(`${year}-${month}-${day}T00:00:00`);
              const endDate = new Date(startDate);
              endDate.setDate(startDate.getDate() + 7);
              const now = new Date();
              if (now < startDate || now >= endDate) {
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} 换皮闯关活动已结束`,
                  type: "warning",
                });
                tokenStatus.value[tokenId] = "completed";
                return;
              }
            }

            let levelRewardMap = towerData.levelRewardMap || {};

            // 计算今日开放的BOSS
            const todayWeekDay = new Date().getDay(); // 0-6 (Sun-Sat)
            const openTowerMap = {
              5: [1], // Friday
              6: [2], // Saturday
              0: [3], // Sunday
              1: [4], // Monday
              2: [5], // Tuesday
              3: [6], // Wednesday
              4: [1, 2, 3, 4, 5, 6], // Thursday (All open)
            };
            const todayOpenTowers = openTowerMap[todayWeekDay] || [];

            // 辅助函数：判断是否已通关
            const isTowerCleared = (type, map) => {
              const key1 = `${type}008`;
              const key2 = Number(key1);
              return !!(map[key1] || map[key2]);
            };

            // 辅助函数：获取当前层数
            const getTowerLevel = (type, map) => {
              for (let i = 8; i >= 1; i--) {
                const key1 = `${type}00${i}`;
                const key2 = Number(key1);
                if (map[key1] || map[key2]) {
                  if (i === 8) return 8;
                  return i + 1;
                }
              }
              return 1;
            };

            // 筛选未通关的BOSS
            const targetTowers = todayOpenTowers.filter(
              (type) => !isTowerCleared(type, levelRewardMap),
            );

            if (todayWeekDay === 4) {
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 周四全开放，检测到需补打BOSS: ${targetTowers.length > 0 ? targetTowers.join(", ") : "无"}`,
                type: "info",
              });
            } else if (
              targetTowers.length === 0 &&
              todayOpenTowers.length > 0
            ) {
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 今日BOSS ${todayOpenTowers[0]} 已通关`,
                type: "info",
              });
            }

            if (targetTowers.length === 0) {
              tokenStatus.value[tokenId] = "completed";
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `=== ${token.name} 换皮闯关结束 (无需挑战) ===`,
                type: "success",
              });
              return;
            }

            for (const type of targetTowers) {
              if (shouldStop.value) break;

              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 开始挑战 BOSS ${type}`,
                type: "info",
              });

              let needStart = true;
              let loop = true;
              let failCount = 0;

              while (loop && !shouldStop.value) {
                check();
                if (needStart) {
                  await tokenStore.sendMessageWithPromise(
                    tokenId,
                    "towers_start",
                    { actId: getTowerActId(), towerType: type },
                    5000,
                  );
                  // 稍微等待一下
                  await new Promise((r) => setTimeout(r, 500));
                }

                const fightRes = await tokenStore.sendMessageWithPromise(
                  tokenId,
                  "towers_fight",
                  { actId: getTowerActId(), towerType: type },
                  5000,
                );
                const battleData = fightRes?.battleData;
                const curHP = battleData?.result?.accept?.ext?.curHP;

                const currentLevel = getTowerLevel(type, levelRewardMap);

                if (curHP === 0) {
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `${token.name} BOSS ${type} 第 ${currentLevel} 层挑战成功`,
                    type: "success",
                  });

                  needStart = false;
                  failCount = 0;

                  // 刷新数据
                  res = await tokenStore.sendMessageWithPromise(
                    tokenId,
                    "towers_getinfo",
                    { actId: getTowerActId() },
                    5000,
                  );
                  towerData = res.actId
                    ? res
                    : res.towerData && res.towerData.actId
                      ? res.towerData
                      : res;
                  levelRewardMap = towerData.levelRewardMap || {};

                  if (isTowerCleared(type, levelRewardMap)) {
                    loop = false;
                    addLog({
                      time: new Date().toLocaleTimeString(),
                      message: `${token.name} BOSS ${type} 全部通关`,
                      type: "success",
                    });
                  } else {
                    await new Promise((r) => setTimeout(r, 1000));
                  }
                } else {
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `${token.name} BOSS ${type} 第 ${currentLevel} 层挑战失败`,
                    type: "warning",
                  });

                  needStart = true;
                  failCount++;

                  if (failCount >= 3) {
                    addLog({
                      time: new Date().toLocaleTimeString(),
                      message: `${token.name} BOSS ${type} 连续失败3次，跳过`,
                      type: "error",
                    });
                    loop = false;
                  } else {
                    await new Promise((r) => setTimeout(r, 1000));
                  }
                }
              }
            }

            // 闯关结束后循环领取奖励
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 闯关结束，开始领取奖励`,
              type: "info",
            });
            let claimCount = 0;
            const claimActId =
              Number(actId) % 10 === 1 ? Number(actId) + 1 : Number(actId);
            try {
              while (!shouldStop.value) {
                await tokenStore.sendMessageWithPromise(
                  tokenId,
                  "activity_startactegame",
                  { actId: claimActId },
                  5000,
                );
                claimCount++;
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} 活动 ${claimActId} 领取奖励第 ${claimCount} 次`,
                  type: "success",
                });
                await new Promise((r) => setTimeout(r, 300));
              }
            } catch (e) {
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 活动 ${claimActId} 领取结束（共 ${claimCount} 次）`,
                type: claimCount > 0 ? "success" : "info",
              });
            }
            if (claimCount > 0) {
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 领取奖励 ${claimCount} 次`,
                type: "success",
              });
            }

            check();
            tokenStatus.value[tokenId] = "completed";
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `=== ${token.name} 换皮闯关结束 ===`,
              type: "success",
            });
          },
        );
      } catch (error) {
        if (error?.interrupted) {
          tokenStatus.value[tokenId] = "stopped";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 换皮闯关已停止`,
            type: "warning",
          });
        } else {
          console.error(error);
          tokenStatus.value[tokenId] = "failed";

          let errorMessage = error.message;
          if (errorMessage && errorMessage.includes("200330")) {
            errorMessage = "存在未完成的挑战，需要手动处理";
          }

          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 换皮闯关失败: ${errorMessage}`,
            type: "error",
          });
        }
      }
    });

    await Promise.all(taskPromises);
    isRunning.value = false;
    currentRunningTokenId.value = null;
  };

  /**
   * 批量使用道具
   */
  const batchUseItems = async () => {
    if (isRunning.value || selectedTokens.value.length === 0) return;
    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) {
        tokenStatus.value[tokenId] = "stopped";
        return;
      }
      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      if (!token) {
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `未找到账号信息 (${tokenId})`,
          type: "error",
        });
        return;
      }

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始使用道具: ${token.name} ===`,
          type: "info",
        });

        await withManagedConnection(
          {
            tokenId,
            tokenName: token.name,
            ensureConnection,
            releaseConnectionSlot,
            connectionQueue,
            batchSettings,
            tokenStore,
            shouldStop,
            addLog,
            logOnClose: true,
          },
          async ({ check }) => {
            check();

            // 1. 获取活动信息
            const infoRes = await tokenStore.sendMessageWithPromise(
              tokenId,
              "mergebox_getinfo",
              { actType: 1 },
              5000,
            );

            // 获取怪异塔信息以读取剩余道具数量
            const towerInfoRes = await tokenStore.sendMessageWithPromise(
              tokenId,
              "evotower_getinfo",
              {},
              5000,
            );

            if (!infoRes || !infoRes.mergeBox) {
              throw new Error("获取活动信息失败");
            }

            let costTotalCnt = infoRes.mergeBox.costTotalCnt || 0;
            let lotteryLeftCnt = towerInfoRes?.evoTower?.lotteryLeftCnt || 0;

            if (lotteryLeftCnt <= 0) {
              addLog({
                time: new Date().toLocaleTimeString(),
                message: `${token.name} 没有剩余道具可使用`,
                type: "warning",
              });
              tokenStatus.value[tokenId] = "completed";
              return;
            }

            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 开始使用道具，剩余：${lotteryLeftCnt}，已用：${costTotalCnt}`,
              type: "info",
            });

            let processedCount = 0;

            while (lotteryLeftCnt > 0 && !shouldStop.value) {
              check();
              let pos = {};
              if (costTotalCnt < 2) {
                pos = { gridX: 4, gridY: 5 };
              } else if (costTotalCnt < 102) {
                pos = { gridX: 7, gridY: 3 };
              } else {
                pos = { gridX: 6, gridY: 3 };
              }

              // 2. 使用道具
              await tokenStore.sendMessageWithPromise(
                tokenId,
                "mergebox_openbox",
                {
                  actType: 1,
                  pos,
                },
                5000,
              );

              costTotalCnt++;
              lotteryLeftCnt--;
              processedCount++;

              await new Promise((res) => setTimeout(res, 500));
            }

            check();

            // 领取累计奖励
            await tokenStore
              .sendMessageWithPromise(
                tokenId,
                "mergebox_claimcostprogress",
                { actType: 1 },
                5000,
              )
              .catch(() => {});
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `${token.name} 尝试领取累计使用奖励`,
              type: "info",
            });

            tokenStatus.value[tokenId] = "completed";
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `=== ${token.name} 使用道具结束，共使用 ${processedCount} 次 ===`,
              type: "success",
            });
          },
        );
      } catch (error) {
        if (error?.interrupted) {
          tokenStatus.value[tokenId] = "stopped";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 使用道具已停止`,
            type: "warning",
          });
        } else {
          console.error(error);
          tokenStatus.value[tokenId] = "failed";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 使用道具失败: ${error.message}`,
            type: "error",
          });
        }
      }
    });

    await Promise.all(taskPromises);
    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量使用道具结束");
  };

  /**
   * 批量合成
   */
  const batchMergeItems = async () => {
    if (isRunning.value || selectedTokens.value.length === 0) return;
    isRunning.value = true;
    shouldStop.value = false;

    selectedTokens.value.forEach((id) => {
      tokenStatus.value[id] = "waiting";
    });

    const taskPromises = selectedTokens.value.map(async (tokenId) => {
      if (shouldStop.value) {
        tokenStatus.value[tokenId] = "stopped";
        return;
      }
      tokenStatus.value[tokenId] = "running";
      const token = tokens.value.find((t) => t.id === tokenId);
      if (!token) {
        tokenStatus.value[tokenId] = "failed";
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `未找到账号信息 (${tokenId})`,
          type: "error",
        });
        return;
      }

      try {
        addLog({
          time: new Date().toLocaleTimeString(),
          message: `=== 开始一键合成: ${token.name} ===`,
          type: "info",
        });

        await withManagedConnection(
          {
            tokenId,
            tokenName: token.name,
            ensureConnection,
            releaseConnectionSlot,
            connectionQueue,
            batchSettings,
            tokenStore,
            shouldStop,
            addLog,
            logOnClose: true,
          },
          async ({ check }) => {
            check();

            let loopCount = 0;
            const MAX_LOOPS = 20;

            while (loopCount < MAX_LOOPS && !shouldStop.value) {
              check();
              loopCount++;

              // 获取当前信息
              const infoRes = await tokenStore.sendMessageWithPromise(
                tokenId,
                "mergebox_getinfo",
                { actType: 1 },
                5000,
              );

              if (!infoRes || !infoRes.mergeBox) {
                addLog({
                  time: new Date().toLocaleTimeString(),
                  message: `${token.name} 返回数据缺少 mergeBox`,
                  type: "warning",
                });
                break;
              }

              // 领取合成奖励
              if (infoRes.mergeBox.taskMap) {
                const taskMap = infoRes.mergeBox.taskMap;
                const taskClaimMap = infoRes.mergeBox.taskClaimMap || {};

                const rewardMapping = {
                  2: { name: "短裙手套", reward: "10随机红色碎片" },
                  3: { name: "拽拽菜篮", reward: "2黄金鱼竿" },
                  4: { name: "狂野菜板", reward: "2招募令" },
                  5: { name: "大胃锅", reward: "2珍珠" },
                  6: { name: "幽影茶壶", reward: "5皮肤币" },
                  7: { name: "愤怒面包机", reward: "2珍珠" },
                  8: { name: "惊讶榨汁机", reward: "1四圣宝珠碎片" },
                  9: { name: "动感电饭锅", reward: "5000白玉" },
                  10: { name: "迅捷烤炉", reward: "12珍珠" },
                  11: { name: "至尊打蛋机", reward: "15彩玉" },
                  12: { name: "完美烤炉", reward: "24珍珠" },
                };

                for (const taskId in taskMap) {
                  if (shouldStop.value) break;
                  if (taskMap[taskId] !== 0 && !taskClaimMap[taskId]) {
                    await tokenStore
                      .sendMessageWithPromise(
                        tokenId,
                        "mergebox_claimmergeprogress",
                        { actType: 1, taskId: Number.parseInt(taskId) },
                        2000,
                      )
                      .catch(() => {});

                    const idStr = String(taskId);
                    const lastTwo = Number.parseInt(idStr.slice(-2));
                    const taskInfo = rewardMapping[lastTwo];
                    const taskDesc = taskInfo
                      ? `${lastTwo}级 ${taskInfo.reward ? ` 奖励${taskInfo.reward}` : ""}`
                      : `任务${taskId}`;

                    addLog({
                      time: new Date().toLocaleTimeString(),
                      message: `${token.name} 领取合成奖励: ${taskDesc}`,
                      type: "success",
                    });
                    await new Promise((res) => setTimeout(res, 500));
                  }
                }
              }

              // 解析 gridMap
              const gridMap = infoRes.mergeBox.gridMap || {};
              const items = [];

              // 收集所有 gridConfId === 0 的物品
              for (const xStr in gridMap) {
                for (const yStr in gridMap[xStr]) {
                  const item = gridMap[xStr][yStr];
                  if (
                    isSameGameValue(item.gridConfId, 0) &&
                    item.gridItemId > 0 &&
                    !item.isLock
                  ) {
                    items.push({
                      x: Number.parseInt(xStr),
                      y: Number.parseInt(yStr),
                      id: item.gridItemId,
                    });
                  }
                }
              }

              // 按 gridItemId 分组
              const groupedItems = {};
              items.forEach((item) => {
                if (!groupedItems[item.id]) {
                  groupedItems[item.id] = [];
                }
                groupedItems[item.id].push(item);
              });

              // 检查是否有可合成项
              let hasPotentialMerge = false;
              for (const id in groupedItems) {
                if (groupedItems[id].length >= 2) {
                  hasPotentialMerge = true;
                  break;
                }
              }

              if (!hasPotentialMerge) {
                if (loopCount === 1) {
                  addLog({
                    time: new Date().toLocaleTimeString(),
                    message: `${token.name} 当前没有可合成的物品`,
                    type: "info",
                  });
                }
                break;
              }

              const isLevel8OrAbove =
                infoRes.mergeBox.taskMap &&
                infoRes.mergeBox.taskMap["251212208"] &&
                infoRes.mergeBox.taskMap["251212208"] !== 0;

              if (isLevel8OrAbove) {
                // 8级以上使用智能合成
                await tokenStore.sendMessageWithPromise(
                  tokenId,
                  "mergebox_automergeitem",
                  { actType: 1 },
                  10000,
                );
                await new Promise((res) => setTimeout(res, 1500));
              } else {
                // 8级以下手动合成
                for (const id in groupedItems) {
                  if (shouldStop.value) break;
                  const group = groupedItems[id];
                  // 两两合成
                  while (group.length >= 2) {
                    if (shouldStop.value) break;
                    const source = group.shift();
                    const target = group.shift();

                    await tokenStore
                      .sendMessageWithPromise(
                        tokenId,
                        "mergebox_mergeitem",
                        {
                          actType: 1,
                          sourcePos: { gridX: source.x, gridY: source.y },
                          targetPos: { gridX: target.x, gridY: target.y },
                        },
                        1000,
                      )
                      .catch(() => {});
                    await new Promise((res) => setTimeout(res, 300));
                  }
                }
              }

              // 继续下一轮循环
              await new Promise((res) => setTimeout(res, 500));
            }

            check();
            tokenStatus.value[tokenId] = "completed";
            addLog({
              time: new Date().toLocaleTimeString(),
              message: `=== ${token.name} 一键合成完成 ===`,
              type: "success",
            });
          },
        );
      } catch (error) {
        if (error?.interrupted) {
          tokenStatus.value[tokenId] = "stopped";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 一键合成已停止`,
            type: "warning",
          });
        } else {
          console.error(error);
          tokenStatus.value[tokenId] = "failed";
          addLog({
            time: new Date().toLocaleTimeString(),
            message: `${token.name} 一键合成失败: ${error.message}`,
            type: "error",
          });
        }
      }
    });

    await Promise.all(taskPromises);
    isRunning.value = false;
    currentRunningTokenId.value = null;
    message.success("批量一键合成结束");
  };

  return {
    climbTower,
    climbWeirdTower,
    batchClaimFreeEnergy,
    skinChallenge,
    batchUseItems,
    batchMergeItems,
  };
}

/**
 * 批量使用道具
 * @param {object} deps
 */
