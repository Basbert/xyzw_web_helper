import assert from "node:assert/strict";
import { test } from "node:test";
import {
  calculateConsumptionProgress,
  findConsumptionPlans,
  findConsumptionTasks,
  readConsumptionInventory,
} from "../src/utils/consumptionProgress.js";

const fullInventory = {
  recruit: 4000,
  box: 100000,
  fish: 1750,
  diamond: 500000,
  ordinary: 0,
  gold: 0,
};
const emptyInventory = {
  recruit: 0,
  box: 0,
  fish: 0,
  diamond: 0,
  ordinary: 0,
  gold: 0,
};
const fullTasks = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };

test("截图库存仅按黄金鱼竿与四类宝箱折算，不重复计已获得积分", () => {
  const items = Object.fromEntries(
    Object.entries({
      1011: 1512,
      1012: 437,
      2001: 1612,
      2002: 1703,
      2003: 633,
      2004: 656,
      2005: 23,
    }).map(([id, quantity]) => [id, { quantity }]),
  );
  const inventory = readConsumptionInventory({
    role: { items, boxPoint: 395, diamond: 0 },
  });
  assert.equal(inventory.box, 64102);
  assert.equal(inventory.fish, 437);
  const plan = calculateConsumptionProgress(inventory, null);
  assert.equal(plan.progress[1].reachableTarget, 60000);
  assert.equal(plan.progress[1].additionalItems, 120);
  assert.equal(plan.progress[2].reachableTarget, 375);
  assert.equal(plan.progress[2].additionalItems, 60);
  assert.equal(plan.maxAdditional, 180);
  assert.equal(plan.estimatedGold, 45);
  assert.equal(plan.remainingOrdinary, 1000);
  assert.deepEqual(
    findConsumptionPlans(plan.progress, plan.remainingOrdinary),
    [],
  );
});

test("旧搜索在满档附近漏掉的组合，从新一期满库存可以完整计算", () => {
  const plan = calculateConsumptionProgress(fullInventory, null, 60);
  assert.equal(plan.maxAdditional, 1050);
  assert.equal(plan.estimatedGold, 262);
  const combos = findConsumptionPlans(plan.progress, plan.remainingOrdinary);
  assert.equal(combos.length, 20);
  assert.equal(combos[0].reward, 1000);
  for (const combo of combos) {
    assert.equal(
      combo.reward,
      combo.steps.reduce((sum, step) => sum + step.delta, 0),
    );
    assert.ok(combo.reward >= 1000);
    assert.equal(
      new Set(combo.steps.map((step) => step.id)).size,
      combo.steps.length,
    );
    for (const step of combo.steps) {
      assert.ok(step.cost <= plan.progress[step.id - 1].available);
    }
  }
  for (let i = 1; i < combos.length; i++) {
    assert.ok(combos[i].reward >= combos[i - 1].reward);
  }
});

test("活动中途按增量档位和现有两种道具计算，不把历史奖励重复加入库存", () => {
  const plan = calculateConsumptionProgress(
    { ...emptyInventory, recruit: 60, box: 2000, ordinary: 8, gold: 244 },
    { 1: "100", 2: 2000 },
  );
  assert.equal(plan.totalObtained, 12);
  assert.equal(plan.remainingOrdinary, 16);
  assert.equal(plan.maxAdditional, 12);
  assert.equal(plan.estimatedGold, 249);
  assert.equal(plan.progress[0].options[0].cost, 60);
  assert.equal(plan.progress[0].options[0].delta, 8);
  assert.deepEqual(
    findConsumptionPlans(plan.progress, plan.remainingOrdinary),
    [],
  );
});

test("当库存正好能达到目标时不漏方案，已达目标时不生成消费建议", () => {
  const plan = calculateConsumptionProgress(
    { ...emptyInventory, recruit: 80, gold: 248 },
    fullTasks,
  );
  assert.equal(plan.remainingOrdinary, 8);
  assert.equal(findConsumptionPlans(plan.progress, 8)[0].reward, 8);
  const already = calculateConsumptionProgress(
    { ...fullInventory, gold: 250 },
    fullTasks,
    60,
  );
  assert.equal(already.remainingOrdinary, 0);
  assert.deepEqual(
    findConsumptionPlans(already.progress, already.remainingOrdinary),
    [],
  );
});

test("无活动数据时仅规划新一期，库存字段缺失时不把未知数量当成零", () => {
  const plan = calculateConsumptionProgress(
    { ...emptyInventory, ordinary: 100, gold: 200 },
    null,
    100,
  );
  assert.equal(plan.stockGold, 0);
  assert.equal(plan.stockOrdinary, 0);
  assert.equal(plan.maxAdditional, 20);
  const unknown = calculateConsumptionProgress(
    readConsumptionInventory({ role: {} }),
    fullTasks,
  );
  assert.equal(unknown.maxAdditional, null);
  assert.equal(unknown.estimatedGold, null);
  assert.equal(unknown.remainingOrdinary, null);
});

test("活动响应优先读取完整任务，兼容单一稀疏任务并拒绝多个有歧义的记录", () => {
  const wrap = (commonActivityInfo) => ({ activity: { commonActivityInfo } });
  assert.equal(
    findConsumptionTasks(
      wrap({ other: { task: { 1: 5 } }, consumption: { task: fullTasks } }),
    ),
    fullTasks,
  );
  assert.deepEqual(
    findConsumptionTasks(wrap({ consumption: { task: { 3: "25" } } })),
    { 3: "25" },
  );
  assert.equal(
    findConsumptionTasks(
      wrap({ a: { task: { 1: 5 } }, b: { task: { 2: 5 } } }),
    ),
    null,
  );
  assert.equal(findConsumptionTasks(wrap({ a: { task: { 1: [5] } } })), null);
});
