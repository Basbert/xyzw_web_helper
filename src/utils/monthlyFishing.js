import { readItemCount } from "./manualBatchHelpers.js";

const FREE_TIME_KEY = "artifact:normal:lottery:time";
const FREE_COUNT = 3;
const NORMAL_ROD_ID = 1011;

function readTimestamp(value) {
  if (
    (typeof value !== "number" && typeof value !== "string") ||
    String(value).trim() === ""
  )
    return null;
  const stamp = Number(value);
  if (!Number.isSafeInteger(stamp) || stamp < 0) return null;
  return stamp >= 1e12 ? Math.floor(stamp / 1000) : stamp;
}

function statistic(stats, key) {
  return typeof stats?.get === "function" ? stats.get(key) : stats?.[key];
}

export function readMonthlyFishFreeStatus(role, nowMs = Date.now()) {
  const timestamps = [
    readTimestamp(statistic(role?.statistics, FREE_TIME_KEY)),
    readTimestamp(statistic(role?.statisticsTime, FREE_TIME_KEY)),
  ].filter((stamp) => stamp !== null);
  if (!timestamps.length) return "unknown";

  const dayStart = Math.floor((nowMs + 28800000) / 86400000) * 86400 - 28800;
  const reset = readTimestamp(role?.dailyTask?.dailyTime);
  const serverDay = Math.max(reset ?? 0, dayStart);
  // A valid timestamp in either statistics map can prove the free attempts
  // were used. Do not overwrite that evidence with a missing or older field.
  return Math.max(...timestamps) >= serverDay ? "used" : "available";
}

function isFreeLimit(error) {
  const message = error?.message || "";
  const code = Number(/^服务器错误:\s*(\d+)\b/.exec(message)?.[1]);
  return (
    [12000116, 1000020, 7900023].includes(code) ||
    /免费.{0,12}(?:已用完|已耗尽|已领取|次数不足|达到上限)/.test(message)
  );
}

const STOP = Symbol("monthly fishing stopped");

export async function runMonthlyFishing({
  target,
  readProgress,
  readRole,
  send,
  isSessionActive,
  onStatus = () => {},
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  let progress = null;
  let paidCasts = 0;
  const result = (status, detail) => ({ status, detail, progress, paidCasts });
  const check = () => {
    if (!isSessionActive()) throw STOP;
  };
  const refreshProgress = async () => {
    check();
    const count = await readProgress();
    check();
    if (!Number.isSafeInteger(count) || count < 0) return false;
    if (progress !== null && count < progress) {
      progress = count;
      throw new Error("月度进度发生重置，请重新执行");
    }
    progress = count;
    return true;
  };
  const refreshRole = async () => {
    check();
    const response = await readRole();
    check();
    if (!(response?.role || response?.data?.role))
      throw new Error("无法确认当前角色的最新资料");
    return response;
  };
  const lottery = async (number, free) => {
    check();
    await send(
      "artifact_lottery",
      { lotteryNumber: number, newFree: free, type: 1 },
      free ? 8000 : 12000,
    );
    check();
  };

  try {
    if (!Number.isSafeInteger(target) || target <= 0)
      return result("pending", "无法确认本月钓鱼目标");
    if (!(await refreshProgress()))
      return result("pending", "无法确认最新月度钓鱼进度");
    if (progress >= target) return result("completed", "月度钓鱼已达到目标");

    let roleInfo = await refreshRole();
    const freeStatus = readMonthlyFishFreeStatus(
      roleInfo.role || roleInfo.data.role,
      now(),
    );
    if (freeStatus === "available") {
      onStatus("检测到今日尚未使用免费钓鱼，先补免费次数");
      for (let i = 0; i < FREE_COUNT; i++) {
        if (progress >= target) break;
        const before = progress;
        try {
          await lottery(1, true);
        } catch (error) {
          check();
          const refreshed = await refreshProgress();
          if (!refreshed)
            return result("pending", "免费钓鱼后无法确认最新进度");
          if (!isFreeLimit(error))
            return result(
              "pending",
              `免费钓鱼结果未确认：${error.message || "请求失败"}`,
            );
          onStatus("游戏确认免费次数已用完，继续核对普通鱼竿");
          break;
        }
        await sleep(500);
        if (!(await refreshProgress()))
          return result("pending", "免费钓鱼后无法确认最新进度");
        if (progress <= before) {
          onStatus("免费钓鱼未增加月度进度，重新读取普通鱼竿");
          break;
        }
      }
      if (progress >= target) return result("completed", "月度钓鱼已达到目标");
      // Free requests may have changed the inventory or the daily counters.
      roleInfo = await refreshRole();
    } else {
      onStatus(
        freeStatus === "used"
          ? "今日免费钓鱼已使用，直接补齐普通钓鱼"
          : "免费次数未确认，按现有普通鱼竿补齐",
      );
    }

    for (;;) {
      if (progress >= target) break;
      const rods = readItemCount(roleInfo, NORMAL_ROD_ID);
      const batch = Math.min(10, target - progress, rods);
      if (batch <= 0)
        return result(
          "pending",
          `普通鱼竿不足，还需钓鱼 ${target - progress} 次`,
        );
      const before = progress;
      onStatus(`月度进度 ${before}/${target}，本批使用普通鱼竿 ${batch} 根`);
      try {
        await lottery(batch, false);
      } catch (error) {
        check();
        // Never retry a potentially consuming request with an unknown outcome.
        await refreshProgress();
        return result(
          "pending",
          `钓鱼请求未完成：${error.message || "请求失败"}`,
        );
      }
      paidCasts += batch;
      await sleep(1000);
      if (!(await refreshProgress()))
        return result("pending", "钓鱼后无法确认最新进度");
      if (progress <= before) {
        // The activity snapshot may lag just after a successful fishing response.
        await sleep(800);
        if (!(await refreshProgress()) || progress <= before)
          return result(
            "pending",
            "钓鱼回包已收到，但游戏月度进度未增加，请核对",
          );
      }
      if (progress < target) roleInfo = await refreshRole();
    }
    return result("completed", "月度钓鱼已达到目标");
  } catch (error) {
    if (error === STOP || !isSessionActive())
      return result("stopped", "账号或连接已变化，本轮已停止");
    return result("pending", error?.message || "月度钓鱼结果未确认");
  }
}
