import {
  CONFIG_BUNDLE_BASE,
  getAssetInfo,
  unpackAsset,
} from "./cocosConfigBundle.js";
import {
  BOX_POINTS,
  CONSUMPTION_TASKS,
  ORDINARY_PER_GOLD,
} from "./consumptionProgress.js";

// PackConf 108, official public snapshot 152261a3c8. The eight historical
// consumption packs checked shared these conditional reward weights.
const packWeight = 9998;
const resourceChance = 1 - 1 / ORDINARY_PER_GOLD;
export const HISTORICAL_PACK_RETURNS = {
  recruit: (resourceChance * (334 * 10 + 666 * 5)) / packWeight,
  box: (resourceChance * (83 * 10 + 141 * 5 + 606 * 2) * 50) / packWeight,
  diamond:
    (resourceChance * (42 * 1888 + 504 * 888 + 714 * 688 + 840 * 488)) /
    packWeight,
  fish: 0,
  normalFish: 0,
  diamondBoxes: 0,
};

// Historical estimates: 3840 initial points for 8000 without weekly bonuses,
// one diamond box per 500 points, average 360 bricks per diamond box.
// Fishing probabilities account for the fish-spirit guarantee by allowing
// resource drops on nine of ten casts. A resource drop yields one item.
export const RETURN_ASSUMPTIONS = {
  boxCycle: 500,
  boxReturn: 260,
  diamondPerBox: 360,
  normalFishing: {
    normalFish: 0.0926 * 0.9,
    fish: 0.0185 * 0.9,
    box: (0.2343 + 0.0234 * 10 + 0.0125 * 20 + 0.0075 * 50) * 0.9,
    castsPerGoldRod: 20,
  },
  goldenFishing: {
    fish: 0.1111 * 0.9,
    recruit: 0.1111 * 0.9,
    box: (0.0222 + 0.0222 * 10 + 0.0889 * 20 + 0.0889 * 50) * 0.9,
  },
  goldRodPrice: 600,
};

export function readPackReturns(pack) {
  const rewards = pack?.diamondPackRewardWeight;
  if (!Array.isArray(rewards) || !rewards.length) return null;
  const rates = {
    recruit: 0,
    box: 0,
    diamond: 0,
    fish: 0,
    normalFish: 0,
    diamondBoxes: 0,
  };
  let weight = 0;
  for (const reward of rewards) {
    if (
      !Number.isFinite(reward?.weight) ||
      reward.weight < 0 ||
      !Number.isFinite(reward?.value) ||
      reward.value < 0
    )
      return null;
    weight += reward.weight;
    const value = reward.weight * reward.value;
    if (reward.type === 2 && reward.itemId === 0) rates.diamond += value;
    if (reward.type !== 3) continue;
    switch (reward.itemId) {
      case 1001:
        rates.recruit += value;
        break;
      case 1011:
        rates.normalFish += value;
        break;
      case 1012:
        rates.fish += value;
        break;
      case 2005:
        rates.diamondBoxes += value;
        break;
      default:
        rates.box += value * (BOX_POINTS[reward.itemId] || 0);
    }
  }
  if (weight <= 0) return null;
  return Object.fromEntries(
    Object.entries(rates).map(([key, value]) => [
      key,
      (value * resourceChance) / weight,
    ]),
  );
}

// Each known consumption festival has a task, exchange, and consecutive drop,
// ordinary, and gold item IDs. Require matching dates and a unique pack.
export function readConsumptionEvents(config) {
  const festivals = Object.values(config?.ActFestivalConf || {});
  const packs = Object.values(config?.PackConf || {});
  const events = [];
  for (const task of festivals.filter((event) => event.actType === 4)) {
    if (
      !Number.isSafeInteger(task.start) ||
      !Number.isSafeInteger(task.end) ||
      task.start >= task.end
    )
      continue;
    const matching = festivals.filter(
      (event) => event.start === task.start && event.actGroup === task.actGroup,
    );
    const candidates = [];
    for (const exchange of matching.filter((event) => event.actType === 2)) {
      const gold = exchange.itemId;
      if (
        !Number.isSafeInteger(gold) ||
        gold <= 2 ||
        !Number.isSafeInteger(exchange.end) ||
        exchange.end < task.end
      )
        continue;
      if (
        !matching.some(
          (event) => event.actType === 6 && event.itemId === gold - 2,
        )
      )
        continue;
      const rewardPacks = packs.filter((pack) =>
        pack.packShow?.some(
          (reward) =>
            reward.type === 3 && reward.itemId === gold && reward.value === 1,
        ),
      );
      if (rewardPacks.length !== 1) continue;
      const rates = readPackReturns(rewardPacks[0]);
      if (!rates) continue;
      candidates.push({
        taskId: task.id,
        exchangeId: exchange.id,
        start: task.start,
        taskEnd: task.end,
        end: exchange.end,
        itemIds: { ordinary: gold - 1, gold },
        rates,
      });
    }
    if (candidates.length === 1) events.push(candidates[0]);
  }
  return events;
}

export function resolveConsumptionEvent(events, response, nowSeconds) {
  const data = response?.body || response?.data || response;
  const activities =
    data?.activity?.commonActivityInfo || data?.commonActivityInfo || {};
  const available = events.filter(
    (event) => event.start <= nowSeconds && nowSeconds < event.end,
  );
  const explicit = available.filter((event) =>
    Object.entries(activities).some(([id, value]) =>
      [event.taskId, event.exchangeId].some(
        (key) => String(key) === id || String(key) === String(value?.id),
      ),
    ),
  );
  if (explicit.length === 1) return explicit[0];
  return explicit.length === 0 && available.length === 1 ? available[0] : null;
}

const eventsByVersion = new Map();
export async function loadConsumptionEvents(
  tokenStore,
  tokenId,
  fetchConfig = globalThis.fetch,
) {
  const response = await tokenStore.sendMessageWithPromise(
    tokenId,
    "system_getdatabundlever",
    {},
    15000,
  );
  const version = response?.dataBundleVer;
  if (typeof version !== "string" || !/^[\w-]{1,128}$/.test(version))
    throw new Error("活动配置版本无效");
  if (!eventsByVersion.has(version)) {
    const readJson = async (url) => {
      const result = await fetchConfig(url, {
        signal: AbortSignal.timeout(30000),
      });
      if (!result.ok) throw new Error("无法读取活动配置");
      return result.json();
    };
    const loading = (async () => {
      const bundle = await readJson(
        `${CONFIG_BUNDLE_BASE}config.${version}.json`,
      );
      const asset = getAssetInfo(bundle, "config");
      const config = unpackAsset(await readJson(asset.url), "config");
      return readConsumptionEvents(config);
    })();
    eventsByVersion.set(version, loading);
    loading.catch(() => {
      if (eventsByVersion.get(version) === loading)
        eventsByVersion.delete(version);
    });
    for (const key of eventsByVersion.keys()) {
      if (key !== version) eventsByVersion.delete(key);
    }
  }
  return eventsByVersion.get(version);
}

const roundDown = (number) => Math.floor(number + 1e-8);
const rewardAt = (task, current) =>
  task.rewards
    .slice(
      0,
      task.thresholds.filter((threshold) => threshold <= current).length,
    )
    .reduce((sum, reward) => sum + reward, 0);

// Spend only inventory already available in each simulated round, then add the
// returns actually unlocked by that round. Fractions represent expectation,
// not items that can be spent; only complete item counts may be consumed.
export function estimateConsumptionReturns(
  inventory,
  tasks,
  saltBudget,
  {
    normalFishing = true,
    buyGoldRods = false,
    packReturns = HISTORICAL_PACK_RETURNS,
    taskClosed = false,
  } = {},
) {
  const keys = [
    "recruit",
    "box",
    "fish",
    "diamond",
    "normalFish",
    "diamondBoxes",
  ];
  if (
    keys.some(
      (key) => !Number.isSafeInteger(inventory[key]) || inventory[key] < 0,
    )
  )
    return null;
  const ordinary = tasks === null ? 0 : inventory.ordinary;
  const gold = tasks === null ? 0 : inventory.gold;
  if (
    !Number.isSafeInteger(ordinary) ||
    ordinary < 0 ||
    !Number.isSafeInteger(gold) ||
    gold < 0
  )
    return null;

  const available = Object.fromEntries(
    keys.map((key) => [key, inventory[key]]),
  );
  const start = CONSUMPTION_TASKS.map((task) =>
    Math.min(
      task.thresholds.at(-1),
      Math.max(0, Number(tasks?.[task.id]) || 0),
    ),
  );
  const max = taskClosed
    ? [...start]
    : CONSUMPTION_TASKS.map((task) => task.thresholds.at(-1));
  const current = [...start];
  const initialRewards = CONSUMPTION_TASKS.reduce(
    (sum, task, index) => sum + rewardAt(task, start[index]),
    0,
  );
  const returns = {
    box: { box: 0, diamond: 0 },
    fishing: { fish: 0, box: 0, recruit: 0, normalFish: 0 },
    pack: Object.fromEntries(keys.map((key) => [key, 0])),
  };
  let openedOrdinary = 0;
  let normalCasts = 0;
  let boxCycles = 0;
  let rodsPurchased = 0;
  let purchaseSpend = 0;
  let salt = Math.min(60, Math.max(0, Math.trunc(Number(saltBudget) || 0)));

  const add = (source, key, amount) => {
    available[key] += amount;
    returns[source][key] = (returns[source][key] || 0) + amount;
  };
  const openPacks = (quantity) => {
    openedOrdinary += quantity;
    for (const key of keys)
      add("pack", key, quantity * (packReturns[key] || 0));
  };
  const spend = (key, taskIndex) => {
    const used = Math.min(
      max[taskIndex] - current[taskIndex],
      roundDown(available[key]),
    );
    available[key] -= used;
    current[taskIndex] += used;
    return used;
  };

  openPacks(ordinary);
  let earned = 0;
  // With integer task progress every productive iteration advances toward the
  // finite event caps. The normal rod stock also shrinks geometrically.
  for (;;) {
    let progressed = false;
    const normal =
      normalFishing && !taskClosed ? roundDown(available.normalFish) : 0;
    if (normal) {
      available.normalFish -= normal;
      const guaranteed =
        Math.floor(
          (normalCasts + normal) /
            RETURN_ASSUMPTIONS.normalFishing.castsPerGoldRod,
        ) -
        Math.floor(
          normalCasts / RETURN_ASSUMPTIONS.normalFishing.castsPerGoldRod,
        );
      normalCasts += normal;
      add(
        "fishing",
        "normalFish",
        normal * RETURN_ASSUMPTIONS.normalFishing.normalFish,
      );
      add(
        "fishing",
        "fish",
        guaranteed + normal * RETURN_ASSUMPTIONS.normalFishing.fish,
      );
      add("fishing", "box", normal * RETURN_ASSUMPTIONS.normalFishing.box);
      progressed = true;
    }

    // Existing diamond boxes produce bricks but never generate box points.
    const diamondBoxes = taskClosed ? 0 : roundDown(available.diamondBoxes);
    if (diamondBoxes) {
      available.diamondBoxes -= diamondBoxes;
      add("box", "diamond", diamondBoxes * RETURN_ASSUMPTIONS.diamondPerBox);
      progressed = true;
    }

    if (spend("recruit", 0)) progressed = true;
    if (spend("box", 1)) {
      const totalCycles = Math.floor(
        (current[1] - start[1]) / RETURN_ASSUMPTIONS.boxCycle,
      );
      const completed = totalCycles - boxCycles;
      boxCycles = totalCycles;
      add("box", "box", completed * RETURN_ASSUMPTIONS.boxReturn);
      add("box", "diamond", completed * RETURN_ASSUMPTIONS.diamondPerBox);
      progressed = true;
    }
    const fish = spend("fish", 2);
    if (fish) {
      for (const [key, rate] of Object.entries(
        RETURN_ASSUMPTIONS.goldenFishing,
      ))
        add("fishing", key, fish * rate);
      progressed = true;
    }
    const saltUsed = Math.min(salt, max[3] - current[3]);
    salt -= saltUsed;
    current[3] += saltUsed;
    if (saltUsed) progressed = true;

    if (buyGoldRods) {
      const need = Math.max(
        0,
        Math.ceil(
          (max[2] - current[2]) * (1 - RETURN_ASSUMPTIONS.goldenFishing.fish) -
            available.fish,
        ),
      );
      const price = RETURN_ASSUMPTIONS.goldRodPrice;
      // Only use the remaining brick task allowance, and count the purchase
      // once both as spent bricks and as rods added to the fishing inventory.
      const purchased = Math.min(
        need,
        Math.floor(Math.min(available.diamond, max[4] - current[4]) / price),
      );
      if (purchased > 0) {
        available.diamond -= purchased * price;
        current[4] += purchased * price;
        available.fish += purchased;
        rodsPurchased += purchased;
        purchaseSpend += purchased * price;
        progressed = true;
      }
    }
    if (spend("diamond", 4)) progressed = true;

    const nextEarned =
      CONSUMPTION_TASKS.reduce(
        (sum, task, index) => sum + rewardAt(task, current[index]),
        0,
      ) - initialRewards;
    if (nextEarned > earned) {
      openPacks(nextEarned - earned);
      earned = nextEarned;
      progressed = true;
    }
    if (!progressed) break;
  }

  return {
    estimatedGold: gold + Math.floor(openedOrdinary / ORDINARY_PER_GOLD),
    additionalItems: earned,
    openedOrdinary,
    progress: CONSUMPTION_TASKS.map((task, index) => ({
      id: task.id,
      consumed: current[index] - start[index],
      reachableTarget:
        task.thresholds
          .filter((threshold) => threshold <= current[index])
          .at(-1) ?? 0,
      additionalItems:
        rewardAt(task, current[index]) - rewardAt(task, start[index]),
    })),
    returns,
    normalCasts,
    boxCycles,
    rodsPurchased,
    purchaseSpend,
  };
}
