import { readItemCount } from "./manualBatchHelpers.js";

// Existing consumption-event schedule. Each threshold is cumulative.
export const GOLD_TARGET = 250;
export const ORDINARY_PER_GOLD = 4;
export const BOX_POINTS = { 2001: 1, 2002: 10, 2003: 20, 2004: 50 };

const repeatRewards = (values) =>
  values.flatMap((value) => Array.from({ length: 5 }, () => value));
export const CONSUMPTION_TASKS = [
  {
    id: 1,
    name: "招募",
    unit: "次",
    thresholds: [
      80, 160, 240, 320, 400, 560, 720, 880, 1040, 1200, 1440, 1680, 1920, 2160,
      2400, 2720, 3040, 3360, 3680, 4000,
    ],
    rewards: repeatRewards([8, 16, 24, 32]),
  },
  {
    id: 2,
    name: "宝箱",
    unit: "积分",
    thresholds: [
      2000, 4000, 6000, 8000, 10000, 14000, 18000, 22000, 26000, 30000, 36000,
      42000, 48000, 54000, 60000, 68000, 76000, 84000, 92000, 100000,
    ],
    rewards: repeatRewards([4, 8, 12, 16]),
  },
  {
    id: 3,
    name: "高级捕获",
    unit: "次",
    thresholds: [
      25, 50, 75, 125, 175, 225, 300, 375, 450, 525, 625, 725, 825, 925, 1050,
      1175, 1300, 1450, 1600, 1750,
    ],
    rewards: [
      4, 4, 4, 8, 8, 8, 12, 12, 12, 12, 16, 16, 16, 16, 20, 20, 20, 24, 24, 24,
    ],
  },
  {
    id: 4,
    name: "收获盐罐",
    unit: "次",
    thresholds: Array.from({ length: 20 }, (_, index) => (index + 1) * 3),
    rewards: Array.from({ length: 20 }, () => 1),
  },
  {
    id: 5,
    name: "金砖",
    unit: "金砖",
    thresholds: [
      10000, 20000, 30000, 40000, 50000, 70000, 90000, 110000, 130000, 150000,
      180000, 210000, 240000, 270000, 300000, 340000, 380000, 420000, 460000,
      500000,
    ],
    rewards: repeatRewards([3, 6, 9, 12]),
  },
];

function count(value) {
  if (
    (typeof value !== "number" && typeof value !== "string") ||
    String(value).trim() === ""
  )
    return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function itemCount(roleInfo, itemId) {
  try {
    return readItemCount(roleInfo, itemId);
  } catch {
    return null;
  }
}

export function readConsumptionInventory(roleInfo, itemIds = null) {
  const boxCounts = Object.entries(BOX_POINTS).map(([id, points]) => {
    const quantity = itemCount(roleInfo, id);
    return quantity === null ? null : quantity * points;
  });
  return {
    recruit: itemCount(roleInfo, 1001),
    box: boxCounts.includes(null)
      ? null
      : boxCounts.reduce((sum, value) => sum + value, 0),
    fish: itemCount(roleInfo, 1012),
    normalFish: itemCount(roleInfo, 1011),
    diamondBoxes: itemCount(roleInfo, 2005),
    diamond: count((roleInfo?.role || roleInfo?.data?.role)?.diamond),
    ordinary: itemIds ? itemCount(roleInfo, itemIds.ordinary) : null,
    gold: itemIds ? itemCount(roleInfo, itemIds.gold) : null,
  };
}

// Prefer the complete five-task record. If multiple activity records match, do
// not pick an arbitrary one. Older responses may omit tasks with zero progress.
export function findConsumptionTasks(response, expectedId = null) {
  const data = response?.body || response?.data || response;
  const activities =
    data?.activity?.commonActivityInfo || data?.commonActivityInfo;
  if (!activities || typeof activities !== "object") return null;
  const candidates = Object.entries(activities)
    .filter(
      ([id, activity]) =>
        expectedId === null ||
        String(expectedId) === id ||
        String(expectedId) === String(activity?.id),
    )
    .map(([, activity]) => activity?.task)
    .filter((task) => {
      if (!task || typeof task !== "object" || Array.isArray(task))
        return false;
      const entries = Object.entries(task);
      return (
        (entries.length > 0 || expectedId !== null) &&
        entries.every(
          ([id, value]) =>
            CONSUMPTION_TASKS.some((config) => String(config.id) === id) &&
            count(value) !== null,
        )
      );
    });
  const complete = candidates.filter(
    (task) => Object.keys(task).length === CONSUMPTION_TASKS.length,
  );
  if (complete.length === 1) return complete[0];
  if (complete.length === 0 && candidates.length === 1) return candidates[0];
  return null;
}

function taskProgress(task, current, available, taskClosed) {
  const { id, name, unit, thresholds, rewards } = task;
  const completed = thresholds.filter(
    (threshold) => threshold <= current,
  ).length;
  const obtainedItems = rewards
    .slice(0, completed)
    .reduce((sum, value) => sum + value, 0);
  const options = [];
  let delta = 0;
  for (let index = completed; index < thresholds.length; index++) {
    const threshold = thresholds[index];
    const cost = threshold - current;
    if (taskClosed || available === null || cost > available) break;
    delta += rewards[index];
    options.push({ id, name, unit, threshold, cost, delta });
  }
  const maxOption = options.at(-1);
  return {
    id,
    name,
    unit,
    current,
    available,
    obtainedItems,
    nextTarget: thresholds[completed] ?? thresholds.at(-1),
    isCompleted: completed === thresholds.length,
    reachableTarget: maxOption?.threshold ?? thresholds[completed - 1] ?? 0,
    additionalItems: available === null ? null : (maxOption?.delta ?? 0),
    options,
  };
}

export function calculateConsumptionProgress(
  inventory,
  tasks,
  saltBudget = 0,
  taskClosed = false,
) {
  const active = tasks !== null;
  const budgets = [
    inventory.recruit,
    inventory.box,
    inventory.fish,
    Math.min(60, count(saltBudget) ?? 0),
    inventory.diamond,
  ];
  const progress = CONSUMPTION_TASKS.map((task, index) =>
    taskProgress(
      task,
      count(tasks?.[task.id]) ?? 0,
      budgets[index],
      taskClosed,
    ),
  );
  const stockOrdinary = active ? inventory.ordinary : 0;
  const stockGold = active ? inventory.gold : 0;
  const inventoryReady =
    budgets.every((budget) => budget !== null) &&
    stockOrdinary !== null &&
    stockGold !== null;
  const totalObtained = progress.reduce(
    (sum, task) => sum + task.obtainedItems,
    0,
  );
  const remainingOrdinary =
    stockOrdinary === null || stockGold === null
      ? null
      : Math.max(
          0,
          (GOLD_TARGET - stockGold) * ORDINARY_PER_GOLD - stockOrdinary,
        );
  const maxAdditional = inventoryReady
    ? progress.reduce((sum, task) => sum + task.additionalItems, 0)
    : null;
  const estimatedGold = inventoryReady
    ? stockGold +
      Math.floor((stockOrdinary + maxAdditional) / ORDINARY_PER_GOLD)
    : null;
  return {
    active,
    progress,
    stockOrdinary,
    stockGold,
    totalObtained,
    remainingOrdinary,
    maxAdditional,
    estimatedGold,
  };
}

// Keep the best few paths for each exact reward amount, accounting for all
// groups. Future choices depend only on the accumulated reward, not the path.
// Compare the fraction of each stock used instead of adding unlike units.
export function findConsumptionPlans(progress, target, limit = 20) {
  if (
    target === null ||
    target <= 0 ||
    progress.some((task) => task.available === null)
  )
    return [];
  if (progress.reduce((sum, task) => sum + task.additionalItems, 0) < target)
    return [];

  const perReward = 3;
  let states = new Map([[0, [{ steps: [], score: 0 }]]]);
  for (const task of progress) {
    const next = new Map();
    for (const [reward, plans] of states) {
      for (const option of [null, ...task.options]) {
        const total = reward + (option?.delta ?? 0);
        const candidates = next.get(total) || [];
        for (const plan of plans) {
          const score =
            plan.score + (option ? option.cost / task.available : 0);
          if (
            candidates.length >= perReward &&
            score >= candidates.at(-1).score
          )
            continue;
          candidates.push({
            steps: option ? [...plan.steps, option] : plan.steps,
            score,
          });
          candidates.sort((a, b) => a.score - b.score);
          if (candidates.length > perReward) candidates.pop();
        }
        next.set(total, candidates);
      }
    }
    states = next;
  }
  return [...states.keys()]
    .filter((reward) => reward >= target)
    .sort((a, b) => a - b)
    .flatMap((reward) =>
      states.get(reward).map((plan) => ({ ...plan, reward })),
    )
    .slice(0, limit);
}
