const commandLabels = {
  evotower_getinfo: "读取怪异塔状态",
  evotower_readyfight: "准备战斗",
  evotower_fight: "推关",
  evotower_claimreward: "领取章节奖励",
};

const serverErrorCode = (error) =>
  Number(/^服务器错误:\s*(\d+)\b/.exec(error?.message)?.[1]);

function describeError(error, command) {
  if (error.interrupted) return "账号或连接已变化，请重新连接后核对当前层数。";
  const code = serverErrorCode(error);
  if (code === 12200020) return "游戏提示有章节奖励未领取，请核对奖励。";
  if (code === 200400) return "游戏持续限流，稍后可从当前层继续。";
  if (command === "evotower_fight" && !error.notSent && !Number.isFinite(code))
    return "本场战斗结果未确认，请核对当前层数和小鱼干后再继续。";
  const label = commandLabels[command] || "推关";
  if (Number.isFinite(code)) return `${label}被游戏拒绝（错误码 ${code}）。`;
  if (error.notSent) return `${label}请求未发出，请检查连接后再继续。`;
  if (error.message?.startsWith("请求超时")) return `${label}超时。`;
  if (command === "evotower_getinfo") return "无法确认当前怪异塔状态。";
  return `${label}的结果未确认，请检查游戏状态。`;
}

/** Run one account's tower session. Each request has its own timeout. */
export async function runWeirdTowerClimb({
  tokenStore,
  tokenId,
  limit,
  checkSession,
  shouldStop = () => false,
  onProgress = () => {},
  onLog = () => {},
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  let count = 0;
  let command;
  const unconfirmedDailyRewards = new Set();
  const result = (status, detail) => ({ status, detail, count, limit });
  if (!Number.isSafeInteger(limit) || limit < 1)
    return result("failed", "无法确认本轮推关次数。");

  const beforeSend = () => {
    checkSession();
    if (shouldStop())
      throw Object.assign(new Error("已手动停止爬塔。"), {
        towerStopped: true,
      });
  };

  const send = async (cmd, params = {}, timeout = 5000) => {
    command = cmd;
    for (let attempt = 0; ; attempt++) {
      beforeSend();
      try {
        const response = await tokenStore.sendMessageWithPromise(
          tokenId,
          cmd,
          params,
          timeout,
          { beforeSend },
        );
        checkSession();
        return response;
      } catch (error) {
        checkSession();
        if (error.interrupted || error.towerStopped) throw error;
        const rateLimited = serverErrorCode(error) === 200400;
        const readTimedOut =
          cmd === "evotower_getinfo" && error.message?.startsWith("请求超时");
        // A coded rejection proves the write did not happen. A missing
        // acknowledgement can only be retried for the read-only command.
        if ((!rateLimited && !readTimedOut) || attempt >= (rateLimited ? 2 : 1))
          throw error;
        const delay = rateLimited ? 2000 * (attempt + 1) : 800;
        onProgress({
          count,
          limit,
          detail: rateLimited
            ? `游戏限流，等待 ${delay / 1000} 秒后重试。`
            : "塔状态查询超时，正在重新查询。",
        });
        await sleep(delay);
      }
    }
  };

  const readTower = async () => {
    const { evoTower } = (await send("evotower_getinfo")) || {};
    if (!Number.isFinite(evoTower?.energy) || evoTower.energy < 0)
      throw new Error("服务器未返回有效的怪异塔体力");
    return evoTower;
  };

  const claimChapters = async (tower) => {
    const cleared = Math.floor(Number(tower.towerId ?? 0) / 10);
    const claimed = Number(tower.rewardTowerId ?? 0);
    const pending = cleared - claimed;
    if (!Number.isSafeInteger(pending) || claimed < 0) return false;
    for (let i = 0; i < pending; i++) {
      await send("evotower_claimreward");
      onLog(`已领取第 ${claimed + i + 1} 章通关奖励`, "success");
      await sleep(300);
    }
    return pending > 0;
  };

  const claimDailyTasks = async (tower) => {
    if (!tower.taskClaimMap) return false;
    const now = new Date();
    const year = now.getFullYear().toString().slice(2);
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    const claimed = tower.taskClaimMap[`${year}${month}${day}`] ?? {};
    let receivedReward = false;
    for (const taskId of [1, 2, 3]) {
      if (claimed[taskId] || unconfirmedDailyRewards.has(taskId)) continue;
      try {
        await send("evotower_claimtask", { taskId }, 2000);
        receivedReward = true;
        onLog(`领取怪异塔每日任务奖励 ${taskId} 成功`, "success");
      } catch (error) {
        if (error.interrupted || error.towerStopped) throw error;
        const code = serverErrorCode(error);
        if (!Number.isFinite(code) || code === 200400)
          unconfirmedDailyRewards.add(taskId);
      }
      await sleep(200);
    }
    return receivedReward;
  };

  try {
    let tower = await readTower();
    if (await claimChapters(tower)) tower = await readTower();
    while (count < limit) {
      beforeSend();
      if (!tower.energy) return result("energy", "小鱼干已用完。");

      await send("evotower_readyfight");
      await send("evotower_fight", { battleNum: 1, winNum: 1 }, 10000);
      count++;
      onProgress({ count, limit, detail: "正在推关。" });
      beforeSend();
      await sleep(500);

      tower = await readTower();
      const claimedDaily = await claimDailyTasks(tower);
      const claimedChapters = await claimChapters(tower);
      if (count < limit && (claimedDaily || claimedChapters))
        tower = await readTower();
    }
    return result("limit", "已达到本次设定次数。");
  } catch (error) {
    if (error.towerStopped) return result("stopped", error.message);
    if (serverErrorCode(error) === 1500020)
      return result("energy", "游戏提示小鱼干不足。");
    if (serverErrorCode(error) === 2100010)
      return result("closed", "游戏提示怪异塔活动未开放。");
    return result(
      error.interrupted ? "interrupted" : "failed",
      describeError(error, command),
    );
  }
}
