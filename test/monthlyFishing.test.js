import assert from "node:assert/strict";
import { test } from "node:test";
import {
  readMonthlyFishFreeStatus,
  runMonthlyFishing,
} from "../src/utils/monthlyFishing.js";

const now = Date.parse("2026-12-31T14:00:00Z");
const day = Math.floor(Date.parse("2026-12-30T16:00:00Z") / 1000);
const key = "artifact:normal:lottery:time";

function fixture({
  progress = 290,
  rods = 50,
  stats = { [key]: day + 100 },
  times = { [key]: 0 },
  freeError,
  noProgress = false,
  target = 320,
} = {}) {
  const calls = [];
  const statuses = [];
  const readRole = async () => {
    calls.push("role_getroleinfo");
    return {
      role: {
        statistics: stats,
        statisticsTime: times,
        dailyTask: { dailyTime: day },
        items: { 1011: { quantity: rods } },
      },
    };
  };
  const readProgress = async () => {
    calls.push("activity_get");
    return progress;
  };
  const send = async (cmd, params) => {
    calls.push({ cmd, params });
    if (params.newFree && freeError) throw new Error(freeError);
    if (!params.newFree) rods -= params.lotteryNumber;
    if (!noProgress) progress += params.lotteryNumber;
  };
  return {
    calls,
    statuses,
    run: () =>
      runMonthlyFishing({
        target,
        readProgress,
        readRole,
        send,
        isSessionActive: () => true,
        now: () => now,
        sleep: async () => {},
        onStatus: (value) => statuses.push(value),
      }),
    lottery: () =>
      calls
        .filter((call) => call.cmd === "artifact_lottery")
        .map((call) => call.params),
  };
}

test("用户复现：statistics 标记今日免费已经用完，statisticsTime 为空或旧值，直接完成普通钓鱼", async () => {
  const f = fixture();
  const result = await f.run();
  assert.equal(result.status, "completed");
  assert.equal(result.progress, 320);
  assert.deepEqual(
    f.lottery(),
    Array.from({ length: 3 }, () => ({
      lotteryNumber: 10,
      newFree: false,
      type: 1,
    })),
  );
  assert.ok(f.statuses.some((line) => line.includes("今日免费钓鱼已使用")));
  assert.equal(f.calls[0], "activity_get");
  assert.equal(f.calls[1], "role_getroleinfo");
});

test("任一统计时间为今日即可确认已用过；跨时区取北京时间或服务器日界", () => {
  assert.equal(
    readMonthlyFishFreeStatus(
      { statistics: { [key]: day + 100 }, statisticsTime: { [key]: 0 } },
      now,
    ),
    "used",
  );
  assert.equal(
    readMonthlyFishFreeStatus(
      {
        statistics: { [key]: 0 },
        statisticsTime: { [key]: String(day + 100) },
      },
      now,
    ),
    "used",
  );
  assert.equal(
    readMonthlyFishFreeStatus(
      { statistics: { [key]: day - 1 }, statisticsTime: { [key]: 0 } },
      now,
    ),
    "available",
  );
  assert.equal(
    readMonthlyFishFreeStatus(
      { statistics: { [key]: (day + 100) * 1000 } },
      now,
    ),
    "used",
  );
  assert.equal(
    readMonthlyFishFreeStatus(
      { statistics: { [key]: 3 }, dailyTask: { dailyTime: day } },
      now,
    ),
    "available",
  );
  assert.equal(readMonthlyFishFreeStatus({}, now), "unknown");
});

test("免费次数确实可用，只补到月度目标，免费后继续按服务器进度使用普通鱼竿", async () => {
  const f = fixture({ progress: 315, stats: { [key]: 0 } });
  assert.equal((await f.run()).progress, 320);
  assert.deepEqual(f.lottery(), [
    { lotteryNumber: 1, newFree: true, type: 1 },
    { lotteryNumber: 1, newFree: true, type: 1 },
    { lotteryNumber: 1, newFree: true, type: 1 },
    { lotteryNumber: 2, newFree: false, type: 1 },
  ]);
  const last = fixture({ progress: 319, stats: { [key]: 0 } });
  assert.equal((await last.run()).status, "completed");
  assert.deepEqual(last.lottery(), [
    { lotteryNumber: 1, newFree: true, type: 1 },
  ]);
});

test("服务器明确拒绝免费次数时重新查询进度，仍可使用现有普通鱼竿", async () => {
  const f = fixture({
    progress: 310,
    stats: { [key]: 0 },
    freeError: "服务器错误: 12000116 - 今日已领取免费奖励",
  });
  assert.equal((await f.run()).status, "completed");
  assert.deepEqual(f.lottery(), [
    { lotteryNumber: 1, newFree: true, type: 1 },
    { lotteryNumber: 10, newFree: false, type: 1 },
  ]);
  assert.ok(f.statuses.some((line) => line.includes("免费次数已用完")));
});

test("免费请求超时和付费请求后进度无法确认时，不重复消费", async () => {
  const f = fixture({ stats: { [key]: 0 }, freeError: "请求超时" });
  assert.equal((await f.run()).status, "pending");
  assert.equal(f.lottery().length, 1);
  assert.equal(f.calls.at(-1), "activity_get");
  const unchanged = fixture({ noProgress: true });
  const result = await unchanged.run();
  assert.equal(result.status, "pending");
  assert.match(result.detail, /未增加/);
  assert.equal(unchanged.lottery().length, 1);
});

test("未知免费状态不盲发免费请求，鱼竿不足按库存补齐并报告差额", async () => {
  const f = fixture({ progress: 310, rods: 3, stats: {}, times: {} });
  const result = await f.run();
  assert.equal(result.status, "pending");
  assert.equal(result.progress, 313);
  assert.match(result.detail, /7 次/);
  assert.deepEqual(f.lottery(), [
    { lotteryNumber: 3, newFree: false, type: 1 },
  ]);
});

test("最新服务器进度已经达标时不消耗鱼竿", async () => {
  const f = fixture({ progress: 320 });
  assert.equal((await f.run()).status, "completed");
  assert.deepEqual(f.calls, ["activity_get"]);
});
