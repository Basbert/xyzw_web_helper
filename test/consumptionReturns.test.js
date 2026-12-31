import assert from "node:assert/strict";
import { test } from "node:test";
import {
  calculateConsumptionProgress,
  findConsumptionTasks,
  readConsumptionInventory,
} from "../src/utils/consumptionProgress.js";
import {
  estimateConsumptionReturns,
  HISTORICAL_PACK_RETURNS,
  readConsumptionEvents,
  readPackReturns,
  resolveConsumptionEvent,
} from "../src/utils/consumptionReturns.js";

const empty = {
  recruit: 0,
  box: 0,
  fish: 0,
  diamond: 0,
  normalFish: 0,
  diamondBoxes: 0,
  ordinary: 0,
  gold: 0,
};
const noPack = {
  recruit: 0,
  box: 0,
  diamond: 0,
  fish: 0,
  normalFish: 0,
  diamondBoxes: 0,
};
const freshTasks = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };

test("按截图库存模拟返箱、普通和高级钓鱼以及道具回馈，逐轮解锁新档位", () => {
  const inventory = {
    ...empty,
    box: 64102,
    normalFish: 1512,
    fish: 437,
    diamondBoxes: 23,
  };
  const direct = calculateConsumptionProgress(inventory, null);
  const recycled = estimateConsumptionReturns(inventory, null, 0);
  assert.equal(direct.estimatedGold, 45);
  assert.equal(recycled.estimatedGold, 83);
  assert.equal(recycled.additionalItems, 333);
  assert.equal(recycled.progress[1].reachableTarget, 100000);
  assert.equal(recycled.progress[2].reachableTarget, 525);
  assert.equal(recycled.normalCasts, 1649);
  assert.equal(recycled.returns.box.box, 52000);
  assert.equal(recycled.returns.box.diamond, 80280);
  const buy = estimateConsumptionReturns(inventory, null, 0, {
    buyGoldRods: true,
  });
  assert.equal(buy.estimatedGold, 97);
  assert.equal(buy.rodsPurchased * 600, buy.purchaseSpend);
  assert.ok(buy.purchaseSpend <= buy.progress[4].consumed);
});

test("从零资源不能借用未来奖励，也不重复计入已有任务进度", () => {
  const noStock = estimateConsumptionReturns(
    empty,
    { 1: 4000, 2: 100000, 3: 1750, 4: 60, 5: 500000 },
    60,
  );
  assert.equal(noStock.additionalItems, 0);
  assert.equal(noStock.openedOrdinary, 0);
  assert.equal(noStock.estimatedGold, 0);
  assert.equal(noStock.returns.box.diamond, 0);
  const partial = estimateConsumptionReturns(
    { ...empty, ordinary: 4, gold: 10 },
    { 1: 80 },
    0,
    { packReturns: noPack },
  );
  assert.equal(partial.openedOrdinary, 4);
  assert.equal(partial.additionalItems, 0);
  assert.equal(partial.estimatedGold, 11);
});

test("只处理新开宝箱积分完整循环，返箱能够继续开箱，钻石箱无积分", () => {
  const plan = estimateConsumptionReturns(
    { ...empty, box: 500, diamondBoxes: 1 },
    null,
    0,
    { packReturns: noPack },
  );
  assert.equal(plan.progress[1].consumed, 760);
  assert.equal(plan.boxCycles, 1);
  assert.equal(plan.returns.box.box, 260);
  assert.equal(plan.returns.box.diamond, 720);
  assert.equal(plan.progress[4].consumed, 720);
  const partial = estimateConsumptionReturns(
    { ...empty, box: 499 },
    { 2: 10000 },
    0,
    { packReturns: noPack },
  );
  assert.equal(partial.boxCycles, 0);
  assert.equal(partial.returns.box.box, 0);
});

test("金砖购买金鱼竿同时推进两个任务，只扣一次资金且不超过金砖档位额度", () => {
  const plan = estimateConsumptionReturns(
    { ...empty, diamond: 1200 },
    { 5: 498800 },
    0,
    { buyGoldRods: true, packReturns: noPack },
  );
  assert.equal(plan.rodsPurchased, 2);
  assert.equal(plan.purchaseSpend, 1200);
  assert.equal(plan.progress[4].consumed, 1200);
  assert.equal(plan.progress[2].consumed, 2);
  assert.equal(plan.progress[4].reachableTarget, 500000);
});

test("返还计划不突破活动上限，悬赏结束时仅估算已持有道具", () => {
  const inventory = {
    ...empty,
    recruit: 4000,
    box: 100000,
    fish: 1750,
    diamond: 500000,
    ordinary: 8,
    gold: 3,
  };
  const full = estimateConsumptionReturns(inventory, null, 60);
  assert.equal(full.additionalItems, 1050);
  assert.equal(full.estimatedGold, 262);
  assert.equal(full.progress[2].consumed, 1750);
  const closed = estimateConsumptionReturns(inventory, freshTasks, 60, {
    taskClosed: true,
    buyGoldRods: true,
  });
  assert.equal(closed.additionalItems, 0);
  assert.equal(closed.estimatedGold, 5);
  assert.equal(closed.rodsPurchased, 0);
  assert.equal(
    calculateConsumptionProgress(inventory, freshTasks, 60, true).estimatedGold,
    5,
  );
});

test("本期配置按时间、任务、兑换和礼包确认新道具编号，忽略旧一期库存", () => {
  const task = { id: 202, actType: 4, start: 100, end: 200, actGroup: 0 };
  const exchange = {
    id: 201,
    actType: 2,
    start: 100,
    end: 220,
    actGroup: 0,
    itemId: 5302,
  };
  const drop = {
    id: 200,
    actType: 6,
    start: 100,
    end: 200,
    actGroup: 0,
    itemId: 5300,
  };
  const pack = {
    packShow: [{ type: 3, itemId: 5302, value: 1 }],
    diamondPackRewardWeight: [
      { type: 3, itemId: 1001, weight: 1, value: 10 },
      { type: 3, itemId: 2004, weight: 1, value: 2 },
      { type: 2, itemId: 0, weight: 1, value: 400 },
    ],
  };
  const config = {
    ActFestivalConf: { task, exchange, drop },
    PackConf: { pack },
  };
  const events = readConsumptionEvents(config);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].itemIds, { ordinary: 5301, gold: 5302 });
  assert.equal(events[0].rates.recruit, 2.5);
  assert.equal(events[0].rates.box, 25);
  assert.equal(events[0].rates.diamond, 100);
  const response = {
    activity: { commonActivityInfo: { 202: { task: { 1: 80 } } } },
  };
  const event = resolveConsumptionEvent(events, response, 150);
  assert.equal(event.taskId, 202);
  assert.deepEqual(findConsumptionTasks(response, event.taskId), { 1: 80 });
  assert.deepEqual(
    findConsumptionTasks(
      { activity: { commonActivityInfo: { 202: { task: {} } } } },
      202,
    ),
    {},
  );
  const role = {
    role: {
      diamond: 0,
      items: {
        5261: { quantity: 700 },
        5262: { quantity: 150 },
        5301: { quantity: 8 },
        5302: { quantity: 2 },
      },
    },
  };
  const inventory = readConsumptionInventory(role, event.itemIds);
  assert.equal(inventory.ordinary, 8);
  assert.equal(inventory.gold, 2);
  assert.equal(readConsumptionInventory(role).ordinary, null);
  assert.equal(resolveConsumptionEvent(events, response, 220), null);
  assert.equal(
    readConsumptionEvents({ ...config, PackConf: { pack, duplicate: pack } })
      .length,
    0,
  );
});

test("按官方历史礼包权重计算均值，未确认配置不臆造奖励", () => {
  const pack = {
    diamondPackRewardWeight: [
      { type: 3, itemId: 1001, weight: 334, value: 10 },
      { type: 3, itemId: 1001, weight: 666, value: 5 },
      { type: 3, itemId: 2004, weight: 83, value: 10 },
      { type: 3, itemId: 2004, weight: 141, value: 5 },
      { type: 3, itemId: 2004, weight: 606, value: 2 },
      { type: 2, itemId: 0, weight: 42, value: 1888 },
      { type: 2, itemId: 0, weight: 504, value: 888 },
      { type: 2, itemId: 0, weight: 714, value: 688 },
      { type: 2, itemId: 0, weight: 840, value: 488 },
      { type: 3, itemId: 1013, weight: 6068, value: 1 },
    ],
  };
  const rates = readPackReturns(pack);
  for (const key of ["recruit", "box", "diamond"]) {
    assert.ok(Math.abs(rates[key] - HISTORICAL_PACK_RETURNS[key]) < 0.00001);
  }
  assert.equal(
    readPackReturns({ diamondPackRewardWeight: [{ weight: -1, value: 1 }] }),
    null,
  );
});
