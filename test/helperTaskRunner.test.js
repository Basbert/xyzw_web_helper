import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildTenBatchPlan,
  getClaimableBoxPoints,
  getItemQuantity,
  runBatchedGameCommand,
  runInventoryVerifiedGameCommand,
} from "../src/utils/helperTaskRunner.js";

test("buildTenBatchPlan splits totals into ten-sized batches plus remainder", () => {
  assert.deepEqual(buildTenBatchPlan(10), [10]);
  assert.deepEqual(buildTenBatchPlan(25), [10, 10, 5]);
  assert.deepEqual(buildTenBatchPlan(0), []);
});

test("runBatchedGameCommand sends batches sequentially with delay between batches", async () => {
  const events = [];
  const tokenStore = {
    async sendMessageWithPromise(tokenId, cmd, params, timeout) {
      events.push({ type: "send", tokenId, cmd, params, timeout });
      return { ok: true };
    },
  };

  await runBatchedGameCommand({
    tokenStore,
    tokenId: "token-1",
    cmd: "hero_recruit",
    total: 25,
    timeout: 1234,
    delayMs: 300,
    createParams: (amount) => ({ recruitType: 1, recruitNumber: amount }),
    sleepFn: async (ms) => {
      events.push({ type: "sleep", ms });
    },
    onProgress: (progress) => {
      events.push({ type: "progress", ...progress });
    },
  });

  assert.deepEqual(events, [
    {
      type: "send",
      tokenId: "token-1",
      cmd: "hero_recruit",
      params: { recruitType: 1, recruitNumber: 10 },
      timeout: 1234,
    },
    {
      type: "progress",
      batchIndex: 1,
      batchCount: 3,
      batchAmount: 10,
      completed: 10,
      total: 25,
    },
    { type: "sleep", ms: 300 },
    {
      type: "send",
      tokenId: "token-1",
      cmd: "hero_recruit",
      params: { recruitType: 1, recruitNumber: 10 },
      timeout: 1234,
    },
    {
      type: "progress",
      batchIndex: 2,
      batchCount: 3,
      batchAmount: 10,
      completed: 20,
      total: 25,
    },
    { type: "sleep", ms: 300 },
    {
      type: "send",
      tokenId: "token-1",
      cmd: "hero_recruit",
      params: { recruitType: 1, recruitNumber: 5 },
      timeout: 1234,
    },
    {
      type: "progress",
      batchIndex: 3,
      batchCount: 3,
      batchAmount: 5,
      completed: 25,
      total: 25,
    },
  ]);
});

test("runBatchedGameCommand propagates command failures", async () => {
  const tokenStore = {
    async sendMessageWithPromise() {
      throw new Error("请求超时");
    },
  };

  await assert.rejects(
    runBatchedGameCommand({
      tokenStore,
      tokenId: "token-1",
      cmd: "item_openbox",
      total: 10,
      createParams: (amount) => ({ itemId: 2004, number: amount }),
      sleepFn: async () => {},
    }),
    /请求超时/,
  );
});

test("runBatchedGameCommand retries rate-limited batches after backoff", async () => {
  const events = [];
  let attempts = 0;
  const tokenStore = {
    async sendMessageWithPromise(tokenId, cmd, params) {
      attempts += 1;
      events.push({ type: "send", attempts, tokenId, cmd, params });

      if (attempts === 2) {
        throw new Error("服务器错误: 400312 - 未知错误");
      }

      return { ok: true };
    },
  };

  await runBatchedGameCommand({
    tokenStore,
    tokenId: "token-1",
    cmd: "item_openbox",
    total: 20,
    delayMs: 300,
    retryDelayMs: 1000,
    maxRetries: 1,
    createParams: (amount) => ({ itemId: 2004, number: amount }),
    sleepFn: async (ms) => {
      events.push({ type: "sleep", ms });
    },
  });

  assert.deepEqual(events, [
    {
      type: "send",
      attempts: 1,
      tokenId: "token-1",
      cmd: "item_openbox",
      params: { itemId: 2004, number: 10 },
    },
    { type: "sleep", ms: 300 },
    {
      type: "send",
      attempts: 2,
      tokenId: "token-1",
      cmd: "item_openbox",
      params: { itemId: 2004, number: 10 },
    },
    { type: "sleep", ms: 1000 },
    {
      type: "send",
      attempts: 3,
      tokenId: "token-1",
      cmd: "item_openbox",
      params: { itemId: 2004, number: 10 },
    },
  ]);
});

test("getItemQuantity reads role item quantities from role info shapes", () => {
  assert.equal(
    getItemQuantity({ role: { items: { 2004: { quantity: 12 } } } }, 2004),
    12,
  );
  assert.equal(getItemQuantity({ items: { 1001: { count: 34 } } }, 1001), 34);
  assert.equal(getItemQuantity({ role: { items: {} } }, 2004), 0);
});

test("getClaimableBoxPoints reads common role info field shapes", () => {
  assert.equal(getClaimableBoxPoints({ role: { boxPoint: 1200 } }), 1200);
  assert.equal(getClaimableBoxPoints({ role: { boxPoints: "1,300" } }), 1300);
  assert.equal(
    getClaimableBoxPoints({
      data: { role: { boxPointReward: { canClaim: 1400 } } },
    }),
    1400,
  );
  assert.equal(
    getClaimableBoxPoints({
      role: { item: { box_points: { quantity: 1500 } } },
    }),
    1500,
  );
  assert.equal(getClaimableBoxPoints({ role: { items: {} } }), 0);
});

test("runInventoryVerifiedGameCommand checks inventory after the requested consume plan", async () => {
  let inventory = 25;
  const events = [];
  const tokenStore = {
    async sendMessageWithPromise(tokenId, cmd, params, timeout) {
      events.push({ type: "send", tokenId, cmd, params, timeout });
      inventory -= params.number;
      return { ok: true };
    },
  };

  const result = await runInventoryVerifiedGameCommand({
    tokenStore,
    tokenId: "token-1",
    cmd: "item_openbox",
    itemId: 2004,
    total: 20,
    timeout: 4321,
    delayMs: 300,
    createParams: (amount) => ({ itemId: 2004, number: amount }),
    queryInventory: async () => {
      events.push({ type: "query", inventory });
      return { role: { items: { 2004: { quantity: inventory } } } };
    },
    sleepFn: async (ms) => {
      events.push({ type: "sleep", ms });
    },
  });

  assert.deepEqual(result, {
    completed: 20,
    finalCount: 5,
    initialCount: 25,
  });
  assert.deepEqual(events, [
    { type: "query", inventory: 25 },
    {
      type: "send",
      tokenId: "token-1",
      cmd: "item_openbox",
      params: { itemId: 2004, number: 10 },
      timeout: 4321,
    },
    { type: "sleep", ms: 300 },
    {
      type: "send",
      tokenId: "token-1",
      cmd: "item_openbox",
      params: { itemId: 2004, number: 10 },
      timeout: 4321,
    },
    { type: "query", inventory: 5 },
  ]);
});

test("runInventoryVerifiedGameCommand sends ten consume calls before rechecking a target of one hundred", async () => {
  let inventory = 120;
  const events = [];
  const tokenStore = {
    async sendMessageWithPromise(_tokenId, _cmd, params) {
      events.push({ type: "send", amount: params.number });
      inventory -= params.number;
      return { ok: true };
    },
  };

  await runInventoryVerifiedGameCommand({
    tokenStore,
    tokenId: "token-1",
    cmd: "item_openbox",
    itemId: 2004,
    total: 100,
    createParams: (amount) => ({ itemId: 2004, number: amount }),
    queryInventory: async () => {
      events.push({ type: "query", inventory });
      return { role: { items: { 2004: { quantity: inventory } } } };
    },
    sleepFn: async () => {},
  });

  assert.deepEqual(events, [
    { type: "query", inventory: 120 },
    { type: "send", amount: 10 },
    { type: "send", amount: 10 },
    { type: "send", amount: 10 },
    { type: "send", amount: 10 },
    { type: "send", amount: 10 },
    { type: "send", amount: 10 },
    { type: "send", amount: 10 },
    { type: "send", amount: 10 },
    { type: "send", amount: 10 },
    { type: "send", amount: 10 },
    { type: "query", inventory: 20 },
  ]);
});

test("runInventoryVerifiedGameCommand sends the remaining deficit after a verification check", async () => {
  let inventory = 25;
  const events = [];
  const tokenStore = {
    async sendMessageWithPromise(_tokenId, _cmd, params) {
      events.push({ type: "send", amount: params.recruitNumber });
      inventory -=
        events.filter((event) => event.type === "send").length === 1
          ? 6
          : params.recruitNumber;
      return { ok: true };
    },
  };

  const result = await runInventoryVerifiedGameCommand({
    tokenStore,
    tokenId: "token-1",
    cmd: "hero_recruit",
    itemId: 1001,
    total: 20,
    delayMs: 300,
    createParams: (amount) => ({ recruitType: 1, recruitNumber: amount }),
    queryInventory: async () => {
      events.push({ type: "query", inventory });
      return { role: { items: { 1001: { quantity: inventory } } } };
    },
    sleepFn: async (ms) => {
      events.push({ type: "sleep", ms });
    },
  });

  assert.deepEqual(events, [
    { type: "query", inventory: 25 },
    { type: "send", amount: 10 },
    { type: "sleep", ms: 300 },
    { type: "send", amount: 10 },
    { type: "query", inventory: 9 },
    { type: "sleep", ms: 300 },
    { type: "send", amount: 4 },
    { type: "query", inventory: 5 },
  ]);
  assert.equal(result.completed, 20);
  assert.equal(result.finalCount, 5);
});

test("runInventoryVerifiedGameCommand ignores intermediate send failures and fills the final deficit", async () => {
  let inventory = 35;
  const events = [];
  let sendCount = 0;
  const tokenStore = {
    async sendMessageWithPromise(_tokenId, _cmd, params) {
      sendCount += 1;
      events.push({ type: "send", amount: params.number, sendCount });

      if (sendCount === 1) {
        throw new Error("服务器错误: 500000 - 临时失败");
      }

      inventory -= params.number;
      return { ok: true };
    },
  };

  const result = await runInventoryVerifiedGameCommand({
    tokenStore,
    tokenId: "token-1",
    cmd: "item_openbox",
    itemId: 2004,
    total: 20,
    delayMs: 300,
    maxRetries: 0,
    createParams: (amount) => ({ itemId: 2004, number: amount }),
    queryInventory: async () => {
      events.push({ type: "query", inventory });
      return { role: { items: { 2004: { quantity: inventory } } } };
    },
    sleepFn: async (ms) => {
      events.push({ type: "sleep", ms });
    },
  });

  assert.deepEqual(events, [
    { type: "query", inventory: 35 },
    { type: "send", amount: 10, sendCount: 1 },
    { type: "sleep", ms: 300 },
    { type: "send", amount: 10, sendCount: 2 },
    { type: "query", inventory: 25 },
    { type: "sleep", ms: 300 },
    { type: "send", amount: 10, sendCount: 3 },
    { type: "query", inventory: 15 },
  ]);
  assert.equal(result.completed, 20);
  assert.equal(result.finalCount, 15);
});

test("runInventoryVerifiedGameCommand does not fill when a failed intermediate call still consumed inventory", async () => {
  let inventory = 35;
  let sendCount = 0;
  const tokenStore = {
    async sendMessageWithPromise(_tokenId, _cmd, params) {
      sendCount += 1;
      inventory -= params.number;

      if (sendCount === 1) {
        throw new Error("服务器错误: 400312 - 未知错误");
      }

      return { ok: true };
    },
  };

  const result = await runInventoryVerifiedGameCommand({
    tokenStore,
    tokenId: "token-1",
    cmd: "item_openbox",
    itemId: 2004,
    total: 20,
    maxRetries: 0,
    createParams: (amount) => ({ itemId: 2004, number: amount }),
    queryInventory: async () => ({
      role: { items: { 2004: { quantity: inventory } } },
    }),
    sleepFn: async () => {},
  });

  assert.equal(sendCount, 2);
  assert.equal(result.completed, 20);
  assert.equal(result.finalCount, 15);
});

test("runInventoryVerifiedGameCommand stops when verification shows no inventory decrease", async () => {
  const inventory = 20;
  const tokenStore = {
    async sendMessageWithPromise() {
      return { ok: true };
    },
  };

  await assert.rejects(
    runInventoryVerifiedGameCommand({
      tokenStore,
      tokenId: "token-1",
      cmd: "hero_recruit",
      itemId: 1001,
      total: 10,
      createParams: (amount) => ({ recruitType: 1, recruitNumber: amount }),
      queryInventory: async () => ({
        role: { items: { 1001: { quantity: inventory } } },
      }),
      sleepFn: async () => {},
    }),
    /库存未变化/,
  );
});

test("runInventoryVerifiedGameCommand does not consume when inventory is insufficient", async () => {
  const tokenStore = {
    async sendMessageWithPromise() {
      throw new Error("不应该发送消耗命令");
    },
  };

  await assert.rejects(
    runInventoryVerifiedGameCommand({
      tokenStore,
      tokenId: "token-1",
      cmd: "item_openbox",
      itemId: 2004,
      total: 20,
      createParams: (amount) => ({ itemId: 2004, number: amount }),
      queryInventory: async () => ({
        role: { items: { 2004: { quantity: 10 } } },
      }),
    }),
    /库存不足/,
  );
});

test("自定义消耗数量每批收到回包即上报进度，并在最终核对前标记状态", async () => {
  let stock = 100;
  const actions = [];
  const result = await runInventoryVerifiedGameCommand({
    tokenStore: {
      async sendMessageWithPromise(_id, _cmd, params) {
        actions.push(`send:${params.number}`);
        stock -= params.number;
      },
    },
    tokenId: "custom",
    cmd: "item_openbox",
    itemId: 2004,
    total: 27,
    createParams: (number) => ({ itemId: 2004, number }),
    queryInventory: async () => {
      actions.push(`query:${stock}`);
      return { role: { items: { 2004: { quantity: stock } } } };
    },
    sleepFn: async () => {},
    onBatchProgress: ({ phase, completed, total }) => {
      actions.push(`${phase}:${completed}/${total}`);
    },
    onProgress: ({ completed, total }) =>
      actions.push(`verified:${completed}/${total}`),
  });
  assert.deepEqual(actions, [
    "query:100",
    "send:10",
    "running:10/27",
    "send:10",
    "running:20/27",
    "send:7",
    "running:27/27",
    "verifying:27/27",
    "query:73",
    "verified:27/27",
  ]);
  assert.equal(result.completed, 27);
});

test("宝箱在当前批次等待回包时点击停止，仅核对已消耗数量", async () => {
  let stock = 100;
  let stop = false;
  let resolveBatch;
  let notifyStarted;
  const started = new Promise((resolve) => {
    notifyStarted = resolve;
  });
  const response = new Promise((resolve) => {
    resolveBatch = resolve;
  });
  const requests = [];
  const verified = [];
  const run = runInventoryVerifiedGameCommand({
    tokenStore: {
      async sendMessageWithPromise(_id, _cmd, params, _timeout, options) {
        assert.equal(options.beforeSend(), true);
        requests.push(params.number);
        notifyStarted();
        await response;
        stock -= params.number;
      },
    },
    tokenId: "box-stop",
    cmd: "item_openbox",
    itemId: 2001,
    total: 50,
    shouldStop: () => stop,
    createParams: (number) => ({ itemId: 2001, number }),
    queryInventory: async () => ({
      role: { items: { 2001: { quantity: stock } } },
    }),
    onProgress: (progress) => verified.push(progress.completed),
    sleepFn: async () => {},
  });
  await started;
  stop = true;
  resolveBatch();
  assert.deepEqual(await run, {
    completed: 10,
    finalCount: 90,
    initialCount: 100,
    stopped: true,
  });
  assert.deepEqual(requests, [10]);
  assert.deepEqual(verified, [10]);
});

test("招募点击停止后，批次间隔和库存差额检查均不会继续发送", async () => {
  for (const when of ["delay", "verify"]) {
    let stock = 100;
    let stop = false;
    let inventoryReads = 0;
    const requests = [];
    const result = await runInventoryVerifiedGameCommand({
      tokenStore: {
        async sendMessageWithPromise(_id, _cmd, params) {
          requests.push(params.recruitNumber);
          stock -=
            when === "verify" && requests.length === 1
              ? 6
              : params.recruitNumber;
        },
      },
      tokenId: "recruit-stop",
      cmd: "hero_recruit",
      itemId: 1001,
      total: 30,
      shouldStop: () => stop,
      createParams: (recruitNumber) => ({ recruitType: 1, recruitNumber }),
      queryInventory: async () => {
        inventoryReads++;
        if (when === "verify" && inventoryReads === 2) stop = true;
        return { role: { items: { 1001: { quantity: stock } } } };
      },
      sleepFn: async () => {
        if (when === "delay") stop = true;
      },
    });
    assert.deepEqual(requests, when === "delay" ? [10] : [10, 10, 10]);
    assert.equal(result.completed, when === "delay" ? 10 : 26);
    assert.equal(result.stopped, true);
    assert.equal(inventoryReads, 2);
  }
});

test("停止时取消尚未发出的请求，并阻止已经拒绝的限流请求重试", async () => {
  for (const scenario of ["queued", "rate-limit", "initial"]) {
    let stop = false;
    let attempts = 0;
    let sent = 0;
    let inventoryReads = 0;
    const result = await runInventoryVerifiedGameCommand({
      tokenStore: {
        async sendMessageWithPromise(_id, _cmd, _params, _timeout, options) {
          attempts++;
          if (scenario === "queued") {
            stop = true;
            assert.equal(options.beforeSend(), false);
            throw Object.assign(new Error("请求在发送前已取消"), {
              notSent: true,
            });
          }
          assert.equal(options.beforeSend(), true);
          sent++;
          throw new Error("服务器错误: 400312 - 操作过快");
        },
      },
      tokenId: "stop-before-send",
      cmd: "item_openbox",
      itemId: 2001,
      total: 50,
      shouldStop: () => stop,
      createParams: (number) => ({ itemId: 2001, number }),
      queryInventory: async () => {
        inventoryReads++;
        if (scenario === "initial") stop = true;
        return { role: { items: { 2001: { quantity: 100 } } } };
      },
      sleepFn: async () => {
        stop = true;
      },
    });
    assert.deepEqual(result, {
      completed: 0,
      finalCount: 100,
      initialCount: 100,
      stopped: true,
    });
    assert.equal(attempts, scenario === "initial" ? 0 : 1);
    assert.equal(sent, scenario === "rate-limit" ? 1 : 0);
    assert.equal(inventoryReads, scenario === "initial" ? 1 : 2);
  }
});

test("停止后的库存回包不完整时无法声称已经消耗剩余库存", async () => {
  let stop = false;
  let inventoryReads = 0;
  await assert.rejects(
    runInventoryVerifiedGameCommand({
      tokenStore: {
        async sendMessageWithPromise() {
          stop = true;
        },
      },
      tokenId: "stop-unknown",
      cmd: "hero_recruit",
      itemId: 1001,
      total: 50,
      shouldStop: () => stop,
      createParams: (recruitNumber) => ({ recruitType: 1, recruitNumber }),
      queryInventory: async () =>
        ++inventoryReads === 1
          ? { role: { items: { 1001: { quantity: 100 } } } }
          : {},
      sleepFn: async () => {},
    }),
    /未返回有效库存/,
  );
});
