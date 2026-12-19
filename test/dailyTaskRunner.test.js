import assert from "node:assert/strict";
import { test } from "node:test";
import { reactive } from "vue";
import * as accountConnection from "../src/utils/accountConnection.js";
import * as accountIdentity from "../src/utils/accountIdentity.js";
import * as arena from "../src/utils/daily/arena.js";
import * as dream from "../src/utils/daily/dream.js";
import * as settingsHelpers from "../src/utils/dailyTaskSettings.js";
import * as stateHelpers from "../src/utils/dailyTaskState.js";
import * as weeklyQuiz from "../src/utils/weeklyQuiz.js";
import { loadModule } from "./helpers/loadModule.js";

const { DailyTaskRunner } = await loadModule(
  new URL("../src/utils/dailyTaskRunner.js", import.meta.url),
  {
    "@/utils/dailyTaskState": stateHelpers,
    "@/utils/dailyTaskSettings": settingsHelpers,
    "./accountConnection.js": accountConnection,
    "./accountIdentity.js": accountIdentity,
    "./daily/arena.js": arena,
    "./daily/dream.js": dream,
    "./weeklyQuiz.js": weeklyQuiz,
  },
);
const definitions = [
  [1, 1, 1],
  [2, 2, 1],
  [3, 3, 3],
  [4, 4, 2],
  [5, 5, 5],
  [6, 6, 3],
  [7, 7, 3],
  [8, 13, 1],
  [9, 12, 1],
  [10, 14, 1],
].map(([id, completeCondition, completeValue]) => ({
  id,
  completeCondition,
  completeValue,
}));
const config = {
  tasks: definitions,
  dailyRewards: [
    { id: 1, limit: 20 },
    { id: 2, limit: 40 },
  ],
  weeklyRewards: [
    { id: 1, limit: 100 },
    { id: 2, limit: 200 },
  ],
};
const settings = {
  arenaFormation: 1,
  bossFormation: 1,
  payRecruit: true,
  claimHangUp: false,
  openBox: true,
  arenaEnable: false,
  startBottle: false,
  claimBottle: false,
  claimEmail: false,
  blackMarketPurchase: true,
  bossTimes: 0,
  freeGachaEnable: false,
};

test("每日执行读取损坏设置时拒绝执行而不使用默认付费选项", async () => {
  const previous = globalThis.localStorage;
  const store = {
    getItem: (key) => (key === "daily-settings:account-a" ? "{" : null),
    setItem() {},
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: store,
  });
  try {
    const f = fixture();
    await assert.rejects(
      f.runner().run("account-a"),
      /设置.*损坏|设置.*无法读取/,
    );
    assert.equal(f.calls.length, 0);
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: previous,
      });
  }
});
function fixture(progress = {}) {
  const calls = [];
  let connected = true;
  let readFailure = false;
  const role = {
    dailyTask: {
      dailyTime: 1700000000,
      complete: {
        ...Object.fromEntries(
          definitions.map((d) => [d.completeCondition, -1]),
        ),
        ...progress,
      },
      dailyPoint: 0,
      dailyReward: {},
      weekPoint: 0,
      weekReward: {},
    },
    statistics: {
      "artifact:normal:lottery:time": 1700000010,
      "genie:sweep:buy": 3,
    },
    statisticsTime: {
      "genie:sweep:buy": 1700000010,
      "legion:sign:in": 1700000010,
      ...Object.fromEntries(
        [1, 2, 3, 4, 5].map((id) => [`genie:daily:free:${id}`, 1700000010]),
      ),
    },
  };
  const store = {
    gameTokens: [{ id: "account-a", name: "Test account" }],
    selectedToken: { id: "account-a" },
    wsConnections: { "account-a": { client: {} } },
    getWebSocketStatus: () => (connected ? "connected" : "disconnected"),
    async sendGetRoleInfo() {
      calls.push({ cmd: "role_getroleinfo" });
      if (readFailure) throw new Error("Cannot read server state");
      return { role: structuredClone(role) };
    },
    async sendMessageWithPromise(id, cmd, params) {
      calls.push({ cmd, params });
      if (cmd === "presetteam_getinfo")
        return { presetTeamInfo: { useTeamId: 1 } };
      if (cmd === "arena_getareatarget") return { roleList: [{ roleId: 123 }] };
      if (cmd === "fight_startareaarena") role.dailyTask.complete[13] = 1;
      if (cmd === "system_buygold") role.dailyTask.complete[6]++;
      if (cmd === "item_openbox") role.dailyTask.complete[7] += params.number;
      if (cmd === "hero_recruit")
        role.dailyTask.complete[4] += params.recruitNumber;
      if (cmd === "task_claimdailypoint") {
        const definition = definitions.find((d) => d.id === params.taskId);
        role.dailyTask.complete[definition.completeCondition] = -1;
        role.dailyTask.dailyPoint += 5;
      }
      if (cmd === "task_claimdailyreward")
        role.dailyTask.dailyReward[params.rewardId] = true;
      if (cmd === "task_claimweekreward")
        role.dailyTask.weekReward[params.rewardId] = true;
      return {};
    },
  };
  const runner = (overrides = {}) =>
    new DailyTaskRunner(
      store,
      { commandDelay: 0, taskDelay: 0 },
      {
        loadConfig: async () => config,
        sleep: async () => {},
        getCurrentHour: () => 10,
        ...overrides,
      },
    );
  return {
    role,
    calls,
    store,
    runner,
    disconnect: () => {
      connected = false;
    },
    reconnect: () => {
      connected = true;
    },
    failReads: () => {
      readFailure = true;
    },
  };
}

function bottleFixture(progress, running = false) {
  const f = fixture({ 14: progress });
  const now = 1700000100;
  f.store.wsConnections["account-a"].client.serverTime = now * 1000;
  f.role.bottleHelpers = { helperStopTime: running ? now + 3600 : 0 };
  const send = f.store.sendMessageWithPromise;
  f.store.sendMessageWithPromise = async (id, cmd, params) => {
    const result = await send(id, cmd, params);
    if (cmd === "bottlehelper_stop") f.role.bottleHelpers.helperStopTime = 0;
    if (cmd === "bottlehelper_start")
      f.role.bottleHelpers.helperStopTime = now + 3600;
    if (cmd === "bottlehelper_claim") f.role.dailyTask.complete[14] = 1;
    return result;
  };
  f.bottleCommands = () =>
    f.calls
      .map(({ cmd }) => cmd)
      .filter((cmd) => cmd.startsWith("bottlehelper_"));
  return f;
}

test("a stopped salt jar starts even when the harvest goal is already reached or claimed", async () => {
  for (const progress of [1, -1]) {
    const f = bottleFixture(progress);
    const runSettings = { ...settings, startBottle: true, claimBottle: true };
    await f.runner().run("account-a", {}, runSettings);
    await f.runner().run("account-a", {}, runSettings);
    assert.deepEqual(f.bottleCommands(), ["bottlehelper_start"]);
    assert.equal(f.role.dailyTask.complete[14], -1);
  }
});

test("legacy settings with harvesting disabled still default to starting the stopped salt jar", async () => {
  const f = bottleFixture(0);
  const { startBottle: _startBottle, ...legacySettings } = settings;
  const result = await f.runner().run("account-a", {}, legacySettings);
  assert.deepEqual(f.bottleCommands(), ["bottlehelper_start"]);
  assert.equal(f.role.dailyTask.complete[14], 0);
  assert.ok(
    result.followUps.some(
      ({ name, detail }) =>
        name === "收获盐罐" && detail.includes("自动收获已关闭，盐罐正在计时"),
    ),
  );
  assert.equal(
    result.followUps.some(({ name }) => name === "检查盐罐计时"),
    false,
  );
});

test("with automatic start only, a running salt jar keeps its existing timer", async () => {
  const f = bottleFixture(0, true);
  await f.runner().run("account-a", {}, { ...settings, startBottle: true });
  assert.deepEqual(f.bottleCommands(), []);
  assert.equal(f.role.dailyTask.complete[14], 0);
});

test("with harvesting only, the salt reward can be collected without any timer commands", async () => {
  const f = bottleFixture(0);
  await f.runner().run("account-a", {}, { ...settings, claimBottle: true });
  assert.deepEqual(f.bottleCommands(), ["bottlehelper_claim"]);
  assert.equal(f.role.dailyTask.complete[14], -1);
});

test("automatic salt startup happens before a later daily task can stop the run", async () => {
  const f = bottleFixture(0);
  f.role.dailyTask.complete[6] = 2;
  const send = f.store.sendMessageWithPromise;
  f.store.sendMessageWithPromise = async (...args) => {
    if (args[1] === "system_buygold") throw new Error("请求超时");
    return send(...args);
  };
  await assert.rejects(
    f.runner().run("account-a", {}, { ...settings, startBottle: true }),
    /请求超时/,
  );
  assert.deepEqual(f.bottleCommands(), ["bottlehelper_start"]);
});

test("a running salt jar with a completed goal is left alone, and the disabled setting is respected", async () => {
  for (const [running, enabled] of [
    [true, true],
    [false, false],
  ]) {
    const f = bottleFixture(-1, running);
    const result = await f
      .runner()
      .run(
        "account-a",
        {},
        { ...settings, startBottle: enabled, claimBottle: enabled },
      );
    assert.deepEqual(f.bottleCommands(), []);
    assert.equal(
      result.followUps.some(({ name }) => name === "检查盐罐计时"),
      false,
    );
  }
});

test("an explicitly zero salt jar timer can be started even before the server clock is available", async () => {
  const f = bottleFixture(-1);
  f.store.wsConnections["account-a"].client.serverTime = null;
  await f
    .runner()
    .run(
      "account-a",
      {},
      { ...settings, startBottle: true, claimBottle: true },
    );
  assert.deepEqual(f.bottleCommands(), ["bottlehelper_start"]);
});

test("a pending harvest still restarts and claims in the original order", async () => {
  const f = bottleFixture(0, true);
  const result = await f
    .runner()
    .run(
      "account-a",
      {},
      { ...settings, startBottle: true, claimBottle: true },
    );
  assert.deepEqual(f.bottleCommands(), [
    "bottlehelper_stop",
    "bottlehelper_start",
    "bottlehelper_claim",
  ]);
  assert.equal(f.role.dailyTask.complete[14], -1);
  assert.equal(
    result.followUps.some(({ name }) => name === "检查盐罐计时"),
    false,
  );
});

test("a start acknowledgement without a running timer remains in the final follow-up list", async () => {
  const f = bottleFixture(-1);
  const send = f.store.sendMessageWithPromise;
  f.store.sendMessageWithPromise = async (...args) => {
    const result = await send(...args);
    if (args[1] === "bottlehelper_start")
      f.role.bottleHelpers.helperStopTime = 0;
    return result;
  };
  const result = await f
    .runner()
    .run(
      "account-a",
      {},
      { ...settings, startBottle: true, claimBottle: true },
    );
  assert.deepEqual(f.bottleCommands(), ["bottlehelper_start"]);
  assert.ok(
    result.followUps.some(
      ({ name, detail }) =>
        name === "检查盐罐计时" && detail.includes("计时已停止"),
    ),
  );
  assert.ok(result.incomplete > 0);
});

test("an unknown bottle state for a completed harvest is reported without blind writes", async () => {
  const f = bottleFixture(-1);
  delete f.role.bottleHelpers;
  const result = await f
    .runner()
    .run(
      "account-a",
      {},
      { ...settings, startBottle: true, claimBottle: true },
    );
  assert.deepEqual(f.bottleCommands(), []);
  assert.ok(
    result.followUps.some(
      ({ name, detail }) =>
        name === "检查盐罐计时" && detail.includes("未提供完整"),
    ),
  );
});

test("a lost start acknowledgement on an initially stopped salt jar only retries after verification", async () => {
  for (const applied of [true, false]) {
    const f = bottleFixture(-1);
    const send = f.store.sendMessageWithPromise;
    let attempts = 0;
    f.store.sendMessageWithPromise = async (...args) => {
      const result = await send(...args);
      if (args[1] === "bottlehelper_start" && ++attempts === 1) {
        if (!applied) f.role.bottleHelpers.helperStopTime = 0;
        throw new Error("请求超时");
      }
      return result;
    };
    await assert.rejects(
      f
        .runner()
        .run(
          "account-a",
          {},
          { ...settings, startBottle: true, claimBottle: true },
        ),
      /请求超时/,
    );
    assert.equal(attempts, applied ? 1 : 2);
    assert.ok(
      f.role.bottleHelpers.helperStopTime >
        f.store.wsConnections["account-a"].client.serverTime / 1000,
    );
  }
});

test("completed-but-unclaimed tasks only claim their configured task IDs", async () => {
  const f = fixture({ 6: 3, 7: 20, 12: 1 });
  await f.runner().run("account-a", {}, settings);
  assert.equal(
    f.calls.filter((c) =>
      ["system_buygold", "item_openbox", "store_purchase"].includes(c.cmd),
    ).length,
    0,
  );
  assert.deepEqual(
    f.calls
      .filter((c) => c.cmd === "task_claimdailypoint")
      .map((c) => c.params.taskId),
    [6, 7, 9],
  );
});

test("partial progress skips completed actions and preserves the original box batch", async () => {
  const f = fixture({ 6: 2, 7: 2 });
  const result = await f.runner().run("account-a", {}, settings);
  assert.equal(f.calls.filter((c) => c.cmd === "system_buygold").length, 1);
  assert.equal(f.calls.find((c) => c.cmd === "item_openbox").params.number, 10);
  assert.equal(result.deferred, 0);
});

test("a new runner skips claimed actions using new server data, without local progress", async () => {
  const f = fixture({ 6: 2 });
  await f.runner().run("account-a", {}, settings);
  f.calls.length = 0;
  await f.runner().run("account-a", {}, settings);
  assert.equal(
    f.calls.filter(
      (c) => c.cmd === "system_buygold" || c.cmd === "task_claimdailypoint",
    ).length,
    0,
  );
  assert.ok(f.calls.some((c) => c.cmd === "role_getroleinfo"));
});

test("an untouched arena daily task runs three fights once, not once per click", async () => {
  const f = fixture({ 13: 0 });
  const arenaSettings = { ...settings, arenaEnable: true };
  await f.runner().run("account-a", {}, arenaSettings);
  assert.equal(
    f.calls.filter((call) => call.cmd === "fight_startareaarena").length,
    3,
  );
  assert.equal(f.role.dailyTask.complete[13], -1);

  await f.runner().run("account-a", {}, arenaSettings);
  assert.equal(
    f.calls.filter((call) => call.cmd === "fight_startareaarena").length,
    3,
  );
});

test("reconnected daily run obtains a missing battle version and shares it between arena and the daily boss", async () => {
  const f = fixture({ 13: 0 });
  const accountData = { value: { battleVersion: null } };
  f.store.getAccountGameData = () => accountData;
  f.store.ensureBattleVersion = async (id, options) => {
    assert.equal(id, "account-a");
    if (!options?.allowDuringRestored) return null;
    f.calls.push({ cmd: "fight_startlevel" });
    accountData.value.battleVersion = 42;
    return 42;
  };

  await f.runner().run("account-a", {}, { ...settings, arenaEnable: true });

  const combat = f.calls
    .map(({ cmd }) => cmd)
    .filter((cmd) =>
      ["fight_startlevel", "fight_startareaarena", "fight_startboss"].includes(
        cmd,
      ),
    );
  assert.deepEqual(combat, [
    "fight_startlevel",
    "fight_startareaarena",
    "fight_startareaarena",
    "fight_startareaarena",
    "fight_startboss",
    "fight_startboss",
    "fight_startboss",
  ]);
});

test("a missing battle version defers combat with one request per run and can be retried on the next run", async () => {
  const f = fixture({ 13: 0 });
  const accountData = { value: { battleVersion: null } };
  const logs = [];
  let versionRequests = 0;
  let availableVersion = null;
  f.store.getAccountGameData = () => accountData;
  f.store.ensureBattleVersion = async () => {
    versionRequests++;
    accountData.value.battleVersion = availableVersion;
    return availableVersion;
  };
  const runner = f.runner();
  const combatSettings = { ...settings, arenaEnable: true, bossTimes: 2 };

  const result = await runner.run(
    "account-a",
    { onLog: ({ message }) => logs.push(message) },
    combatSettings,
  );
  assert.equal(versionRequests, 1);
  assert.ok(result.incomplete > 0);
  for (const name of ["竞技场战斗", "每日咸王挑战", "军团BOSS"]) {
    const matching = result.followUps.filter((item) => item.name === name);
    assert.equal(matching.length, 1);
    assert.match(matching[0].detail, /未取得战斗版本号/);
  }
  assert.equal(
    logs.filter((message) => message.includes("未能从服务器确认战斗版本号"))
      .length,
    1,
  );
  assert.equal(
    f.calls.some(({ cmd }) => cmd.startsWith("fight_")),
    false,
  );

  availableVersion = 42;
  await runner.run("account-a", {}, combatSettings);
  assert.equal(versionRequests, 2);
  assert.equal(
    f.calls.filter(({ cmd }) => cmd === "fight_startareaarena").length,
    3,
  );
  assert.equal(
    f.calls.filter(({ cmd }) => cmd === "fight_startboss").length,
    3,
  );
});

test("arena fights are not guessed when the daily goal is already complete", async () => {
  const f = fixture({ 13: 1 });
  const logs = [];
  await f
    .runner()
    .run(
      "account-a",
      { onLog: (entry) => logs.push(entry.message) },
      { ...settings, arenaEnable: true },
    );
  assert.equal(
    f.calls.filter((call) => call.cmd === "fight_startareaarena").length,
    0,
  );
  assert.ok(logs.some((message) => message.includes("无法确认剩余免费次数")));
});

test("arena task is rechecked just before fighting", async () => {
  const f = fixture({ 13: 0 });
  const read = f.store.sendGetRoleInfo;
  let reads = 0;
  f.store.sendGetRoleInfo = async (...args) => {
    if (++reads === 2) f.role.dailyTask.complete[13] = 1;
    return read(...args);
  };
  await f.runner().run("account-a", {}, { ...settings, arenaEnable: true });
  assert.equal(
    f.calls.filter((call) => call.cmd === "fight_startareaarena").length,
    0,
  );
});

test("a partially completed arena sequence is reported as incomplete", async () => {
  const f = fixture({ 13: 0 });
  const send = f.store.sendMessageWithPromise;
  let targetsRequested = 0;
  f.store.sendMessageWithPromise = async (...args) => {
    if (args[1] === "arena_getareatarget" && ++targetsRequested === 2)
      return { roleList: [] };
    return send(...args);
  };
  const logs = [];
  const result = await f
    .runner()
    .run(
      "account-a",
      { onLog: (entry) => logs.push(entry.message) },
      { ...settings, arenaEnable: true },
    );
  assert.equal(
    f.calls.filter((call) => call.cmd === "fight_startareaarena").length,
    1,
  );
  assert.equal(f.role.dailyTask.complete[13], -1);
  assert.ok(result.incomplete > 0);
  assert.ok(logs.some((message) => message.includes("未确认完成三场竞技场")));
  assert.ok(
    result.followUps.some(
      ({ name, detail }) =>
        name === "核对竞技场剩余次数" && detail.includes("1/3"),
    ),
  );
});

test("an arena server error after the first fight is reported as incomplete", async () => {
  const f = fixture({ 13: 0 });
  const send = f.store.sendMessageWithPromise;
  let fights = 0;
  f.store.sendMessageWithPromise = async (...args) => {
    if (args[1] === "fight_startareaarena" && ++fights === 2)
      throw new Error("服务器错误: 400010 - 竞技场挑战失败");
    return send(...args);
  };
  const result = await f
    .runner()
    .run("account-a", {}, { ...settings, arenaEnable: true });
  assert.equal(result.failed, 1);
  assert.equal(f.role.dailyTask.complete[13], -1);
  assert.ok(result.incomplete > 0);
});

test("arena fights are skipped at 22:00", async () => {
  const f = fixture({ 13: 0 });
  const runner = f.runner();
  runner.getCurrentHour = () => 22;
  const result = await runner.run(
    "account-a",
    {},
    { ...settings, arenaEnable: true },
  );
  assert.equal(
    f.calls.filter((call) => call.cmd === "fight_startareaarena").length,
    0,
  );
  assert.equal(result.remainingTasks, 1);
});

test("an interrupted arena sequence does not replay completed fights", async () => {
  const f = fixture({ 13: 0 });
  const send = f.store.sendMessageWithPromise;
  let interrupted = false;
  f.store.sendMessageWithPromise = async (...args) => {
    const result = await send(...args);
    if (args[1] === "fight_startareaarena" && !interrupted) {
      interrupted = true;
      f.disconnect();
    }
    return result;
  };
  const arenaSettings = { ...settings, arenaEnable: true };
  await assert.rejects(
    f.runner().run("account-a", {}, arenaSettings),
    /WebSocket 已断开/,
  );
  f.reconnect();
  await f.runner().run("account-a", {}, arenaSettings);
  assert.equal(
    f.calls.filter((call) => call.cmd === "fight_startareaarena").length,
    1,
  );
});

test("a successful write followed by disconnect does not cause replay on reconnect", async () => {
  const f = fixture({ 6: 2 });
  const send = f.store.sendMessageWithPromise;
  let interrupted = false;
  f.store.sendMessageWithPromise = async (...args) => {
    const result = await send(...args);
    if (args[1] === "system_buygold" && !interrupted) {
      interrupted = true;
      f.disconnect();
    }
    return result;
  };
  await assert.rejects(
    f.runner().run("account-a", {}, settings),
    /WebSocket 已断开/,
  );
  f.reconnect();
  await f.runner().run("account-a", {}, settings);
  assert.equal(f.calls.filter((c) => c.cmd === "system_buygold").length, 1);
  assert.equal(
    f.calls.filter((c) => c.cmd === "task_claimdailypoint").length,
    1,
  );
});

test("a transport failure before execution leaves the server deficit available on retry", async () => {
  const f = fixture({ 6: 2 });
  const send = f.store.sendMessageWithPromise;
  let failed = false;
  f.store.sendMessageWithPromise = async (...args) => {
    if (args[1] === "system_buygold" && !failed) {
      failed = true;
      throw new Error("Network timeout");
    }
    return send(...args);
  };
  await assert.rejects(
    f.runner().run("account-a", {}, settings),
    /Network timeout/,
  );
  await f.runner().run("account-a", {}, settings);
  assert.equal(f.calls.filter((c) => c.cmd === "system_buygold").length, 1);
});

test("failed phase verification prevents all reward claims", async () => {
  const f = fixture({ 6: 2 });
  const send = f.store.sendMessageWithPromise;
  f.store.sendMessageWithPromise = async (...args) => {
    const result = await send(...args);
    if (args[1] === "system_buygold") f.failReads();
    return result;
  };
  await assert.rejects(
    f.runner().run("account-a", {}, settings),
    /Cannot read server state/,
  );
  assert.equal(f.calls.filter((c) => c.cmd === "system_buygold").length, 1);
  assert.equal(
    f.calls.filter((c) => c.cmd === "task_claimdailypoint").length,
    0,
  );
});

test("server day rollover stops the old run instead of assuming its tasks are complete", async () => {
  const f = fixture({ 6: 2 });
  const send = f.store.sendMessageWithPromise;
  f.store.sendMessageWithPromise = async (...args) => {
    const result = await send(...args);
    if (args[1] === "system_buygold") f.role.dailyTask.dailyTime++;
    return result;
  };
  await assert.rejects(
    f.runner().run("account-a", {}, settings),
    /服务器每日任务已重置/,
  );
  assert.equal(
    f.calls.filter((c) => c.cmd === "task_claimdailypoint").length,
    0,
  );
});

test("point rewards only include server-confirmed eligible unclaimed IDs", async () => {
  const f = fixture();
  f.role.dailyTask.dailyPoint = 40;
  f.role.dailyTask.dailyReward[1] = true;
  f.role.dailyTask.weekPoint = 150;
  await f.runner().run("account-a", {}, settings);
  assert.deepEqual(
    f.calls
      .filter((c) => c.cmd === "task_claimdailyreward")
      .map((c) => c.params.rewardId),
    [2],
  );
  assert.deepEqual(
    f.calls
      .filter((c) => c.cmd === "task_claimweekreward")
      .map((c) => c.params.rewardId),
    [1],
  );
});

test("stopping and missing server task data produce no game writes", async () => {
  const f = fixture();
  await assert.rejects(
    f.runner().run("account-a", { shouldStop: () => true }, settings),
    /任务已停止/,
  );
  assert.equal(f.calls.length, 0);
  delete f.role.dailyTask.complete;
  await assert.rejects(f.runner().run("account-a", {}, settings), /列表不完整/);
  assert.equal(f.calls.filter((c) => c.cmd !== "role_getroleinfo").length, 0);
});

test("a command acknowledgement without changed server progress is not completion", async () => {
  const f = fixture({ 6: 2 });
  const send = f.store.sendMessageWithPromise;
  f.store.sendMessageWithPromise = async (...args) => {
    const result = await send(...args);
    if (args[1] === "system_buygold") f.role.dailyTask.complete[6] = 2;
    return result;
  };
  const result = await f.runner().run("account-a", {}, settings);
  assert.equal(result.deferred, 1);
  assert.equal(
    f.calls.filter((c) => c.cmd === "task_claimdailypoint").length,
    0,
  );
});

test("lost acknowledgement after server execution is resolved by a fresh list on retry", async () => {
  const f = fixture({ 6: 2 });
  const send = f.store.sendMessageWithPromise;
  let failed = false;
  f.store.sendMessageWithPromise = async (...args) => {
    const result = await send(...args);
    if (args[1] === "system_buygold" && !failed) {
      failed = true;
      throw new Error("Acknowledgement lost");
    }
    return result;
  };
  await assert.rejects(f.runner().run("account-a", {}, settings), (error) => {
    assert.match(error.message, /Acknowledgement lost/);
    assert.ok(
      error.dailyFollowUps.some(
        ({ name, detail }) => name === "点金" && detail.includes("结果未确认"),
      ),
    );
    assert.ok(
      error.dailyFollowUps.some(({ name }) => name === "核对任务进度和领奖"),
    );
    return true;
  });
  await f.runner().run("account-a", {}, settings);
  assert.equal(f.calls.filter((c) => c.cmd === "system_buygold").length, 1);
});

test("a role response arriving after disconnect is discarded before game operations", async () => {
  const f = fixture({ 6: 2 });
  const read = f.store.sendGetRoleInfo;
  f.store.sendGetRoleInfo = async () => {
    const response = await read();
    f.disconnect();
    return response;
  };
  await assert.rejects(
    f.runner().run("account-a", {}, settings),
    /WebSocket 已断开/,
  );
  assert.equal(f.calls.filter((c) => c.cmd !== "role_getroleinfo").length, 0);
});

test("different accounts are judged by their own server response", async () => {
  const a = fixture();
  const b = fixture({ 6: 2 });
  b.store.wsConnections["account-b"] = { client: {} };
  await Promise.all([
    a.runner().run("account-a", {}, settings),
    b.runner().run("account-b", {}, settings),
  ]);
  assert.equal(a.calls.filter((c) => c.cmd === "system_buygold").length, 0);
  assert.equal(b.calls.filter((c) => c.cmd === "system_buygold").length, 1);
});

test("two entry points cannot execute the same account concurrently", async () => {
  const f = fixture();
  const original = f.store.sendGetRoleInfo;
  let release;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  let entered;
  const reading = new Promise((resolve) => {
    entered = resolve;
  });
  f.store.sendGetRoleInfo = async () => {
    entered();
    await blocked;
    return original();
  };
  const first = f.runner().run("account-a", {}, settings);
  await reading;
  await assert.rejects(f.runner().run("account-a", {}, settings), /正在执行中/);
  release();
  await first;
});

test("used free recruitment is not repeated when only one server recruitment remains", async () => {
  const f = fixture({ 4: 1 });
  f.role.statistics["recruit:one:free"] = f.role.dailyTask.dailyTime + 10;
  await f.runner().run("account-a", {}, settings);
  const recruitment = f.calls.filter((call) => call.cmd === "hero_recruit");
  assert.equal(recruitment.length, 1);
  assert.equal(recruitment[0].params.recruitType, 1);
  assert.equal(recruitment[0].params.recruitNumber, 1);
});

test("disabled actions remain visibly unfinished according to the server", async () => {
  const f = fixture({ 5: 2 });
  const result = await f.runner().run("account-a", {}, settings);
  assert.equal(result.remainingTasks, 1);
  assert.equal(result.unclaimedTasks, 0);
  const [pending] = result.followUps;
  assert.equal(pending.name, "领取挂机奖励");
  assert.match(pending.detail, /2\/5.*自动执行已关闭/);
  assert.equal(
    f.calls.filter((call) => call.cmd === "system_claimhangupreward").length,
    0,
  );
});

test("claimed tasks do not cause one role query per skipped reward", async () => {
  const f = fixture();
  await f.runner().run("account-a", {}, settings);
  assert.equal(f.calls.filter((c) => c.cmd === "role_getroleinfo").length, 3);
});

test("server-claimed sign-in, cards and free gacha are not requested again", async () => {
  const f = fixture();
  const stamp = f.role.dailyTask.dailyTime + 10;
  f.role.signInReward = { 1: stamp };
  f.role.cardTime = {
    1: { lastClaimTime: stamp },
    4003: { lastClaimTime: stamp },
  };
  f.role.statistics["gacha:free"] = stamp;
  await f.runner().run("account-a", {}, { ...settings, freeGachaEnable: true });
  for (const cmd of [
    "system_signinreward",
    "card_claimreward",
    "gacha_drawreward",
  ])
    assert.equal(f.calls.filter((c) => c.cmd === cmd).length, 0);
  assert.equal(
    f.calls.filter((c) => c.cmd === "collection_claimfreereward").length,
    1,
  );
});

test("legacy fragments are claimed once when enabled and skipped when disabled", async () => {
  const enabled = fixture();
  await enabled
    .runner()
    .run("account-a", {}, { ...settings, claimLegacy: true });
  assert.equal(
    enabled.calls.filter((call) => call.cmd === "legacy_claimhangup").length,
    1,
  );

  const disabled = fixture();
  await disabled
    .runner()
    .run("account-a", {}, { ...settings, claimLegacy: false });
  assert.equal(
    disabled.calls.filter((call) => call.cmd === "legacy_claimhangup").length,
    0,
  );
});

test("batch settings default legacy claims on and preserve an explicit off switch", async () => {
  const previousStorage = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: storage,
  });
  try {
    const f = fixture();
    assert.equal(f.runner().loadSettings("account-a").claimLegacy, true);

    // Settings saved before the legacy toggle existed must use the default.
    storage.setItem("daily-settings:account-a", JSON.stringify(settings));
    await f.runner().run("account-a");
    assert.equal(
      f.calls.filter((call) => call.cmd === "legacy_claimhangup").length,
      1,
    );

    storage.setItem(
      "daily-settings:account-a",
      JSON.stringify({ ...settings, claimLegacy: false }),
    );
    f.calls.length = 0;
    await f.runner().run("account-a");
    assert.equal(
      f.calls.filter((call) => call.cmd === "legacy_claimhangup").length,
      0,
    );
  } finally {
    if (previousStorage)
      Object.defineProperty(globalThis, "localStorage", previousStorage);
    else delete globalThis.localStorage;
  }
});

test("a legacy claim business error leaves other daily tasks running", async () => {
  const f = fixture({ 6: 2 });
  const send = f.store.sendMessageWithPromise;
  f.store.sendMessageWithPromise = async (...args) => {
    if (args[1] === "legacy_claimhangup")
      throw new Error("服务器错误: 400010 - 暂无可领取残卷");
    return send(...args);
  };
  const result = await f
    .runner()
    .run("account-a", {}, { ...settings, claimLegacy: true });
  assert.equal(f.role.dailyTask.complete[6], -1);
  assert.equal(result.failed, 1);
});

test("a failed formation query never triggers a forced switch", async () => {
  const f = fixture();
  const send = f.store.sendMessageWithPromise;
  f.store.sendMessageWithPromise = async (...args) => {
    if (args[1] === "presetteam_getinfo") throw new Error("Network timeout");
    return send(...args);
  };
  await assert.rejects(
    f.runner().run("account-a", {}, settings),
    /Network timeout/,
  );
  assert.equal(
    f.calls.filter((c) => c.cmd === "presetteam_saveteam").length,
    0,
  );
});

test("unchanged formations are not queried again just to restore them", async () => {
  const f = fixture();
  await f.runner().run("account-a", {}, settings);
  assert.equal(f.calls.filter((c) => c.cmd === "presetteam_getinfo").length, 1);
  assert.equal(
    f.calls.filter((c) => c.cmd === "presetteam_saveteam").length,
    0,
  );
});

for (const scenario of ["reconnected", "aba", "reconnected-during-restore"]) {
  test(`formation restoration remains bound to the original connection: ${scenario}`, async () => {
    const f = fixture({ 13: 0 });
    let formation = 1;
    let stopped = false;
    let queries = 0;
    const send = f.store.sendMessageWithPromise;
    f.store.sendMessageWithPromise = async (...args) => {
      const [id, cmd, params] = args;
      if (cmd === "presetteam_getinfo") {
        f.calls.push({ cmd, params });
        queries++;
        if (scenario === "reconnected-during-restore" && queries === 2)
          f.store.wsConnections[id] = { client: {} };
        return { presetTeamInfo: { useTeamId: formation } };
      }
      if (cmd === "presetteam_saveteam") {
        f.calls.push({ cmd, params });
        formation = params.teamId;
        if (formation === 2) {
          stopped = true;
          if (scenario === "reconnected")
            f.store.wsConnections[id] = { client: {} };
          if (scenario === "aba") {
            f.store.selectedToken = { id: "account-b" };
            f.store.selectedToken = { id };
          }
        }
        return {};
      }
      return send(...args);
    };
    await assert.rejects(
      f.runner().run(
        "account-a",
        { shouldStop: () => stopped },
        {
          ...settings,
          arenaEnable: true,
          arenaFormation: 2,
        },
      ),
      /停止/,
    );
    const saves = f.calls
      .filter((c) => c.cmd === "presetteam_saveteam")
      .map((c) => c.params.teamId);
    assert.deepEqual(saves, scenario === "aba" ? [2, 1] : [2]);
    assert.equal(queries, scenario === "reconnected" ? 1 : 2);
  });
}

test("hang-up resumes from the server deficit and never substitutes share commands", async () => {
  const f = fixture({ 5: 3 });
  const send = f.store.sendMessageWithPromise;
  f.store.sendMessageWithPromise = async (...args) => {
    const result = await send(...args);
    if (args[1] === "system_claimhangupreward") f.role.dailyTask.complete[5]++;
    return result;
  };
  const progress = [];
  await f
    .runner()
    .run(
      "account-a",
      { onProgress: (value) => progress.push(value) },
      { ...settings, claimHangUp: true },
    );
  assert.equal(
    f.calls.filter((c) => c.cmd === "system_claimhangupreward").length,
    2,
  );
  assert.equal(
    f.calls.filter((c) => c.cmd === "system_mysharecallback").length,
    0,
  );
  assert.equal(f.role.dailyTask.complete[5], -1);
  assert.deepEqual(progress, [90, 100]);
  f.calls.length = 0;
  await f.runner().run("account-a", {}, { ...settings, claimHangUp: true });
  assert.equal(
    f.calls.filter((c) => c.cmd === "system_claimhangupreward").length,
    0,
  );
});

test("three unfinished gold operations do not query role info between actions", async () => {
  const f = fixture({ 6: 0 });
  await f.runner().run("account-a", {}, settings);
  const gold = f.calls
    .map((c, i) => (c.cmd === "system_buygold" ? i : -1))
    .filter((i) => i >= 0);
  assert.equal(gold.length, 3);
  assert.equal(
    f.calls
      .slice(gold[0] + 1, gold[2])
      .filter((c) => c.cmd === "role_getroleinfo").length,
    0,
  );
  assert.equal(f.calls.filter((c) => c.cmd === "role_getroleinfo").length, 4);
});

test("rate limits stop once without retries, polling or subsequent writes", async () => {
  const f = fixture({ 6: 2 });
  const send = f.store.sendMessageWithPromise;
  let attempts = 0;
  f.store.sendMessageWithPromise = async (...args) => {
    if (args[1] === "system_buygold") {
      attempts++;
      throw new Error("200400 操作太快");
    }
    return send(...args);
  };
  await assert.rejects(f.runner().run("account-a", {}, settings), /200400/);
  assert.equal(attempts, 1);
  assert.equal(f.calls.filter((c) => c.cmd === "role_getroleinfo").length, 1);
  assert.equal(
    f.calls.filter((c) => c.cmd === "task_claimdailypoint").length,
    0,
  );
});

test("a failed initial query is not retried and does not start game operations", async () => {
  const f = fixture();
  let reads = 0;
  f.store.sendGetRoleInfo = async (id, params, retryCount) => {
    assert.equal(retryCount, 2);
    reads++;
    throw new Error("200400 操作太快");
  };
  await assert.rejects(f.runner().run("account-a", {}, settings), /200400/);
  assert.equal(reads, 1);
  assert.equal(f.calls.length, 0);
});

test("free and paid recruitment together never exceed the initial server deficit", async () => {
  const f = fixture({ 4: 0 });
  await f.runner().run("account-a", {}, settings);
  const calls = f.calls.filter((c) => c.cmd === "hero_recruit");
  assert.equal(calls.length, 2);
  assert.equal(
    calls.reduce((total, c) => total + c.params.recruitNumber, 0),
    2,
  );
});

test("optional rewards already handled by the server stay off the follow-up list", async () => {
  const f = fixture({ 6: 2 });
  const send = f.store.sendMessageWithPromise;
  f.store.sendMessageWithPromise = async (...args) => {
    if (args[1] === "card_claimreward")
      throw new Error("服务器错误: 1400010 - 没有购买月卡");
    if (args[1] === "discount_claimreward")
      throw new Error("服务器错误: 1000020 - 今天已经领取过奖励了");
    return send(...args);
  };
  const result = await f.runner().run("account-a", {}, settings);
  assert.equal(f.role.dailyTask.complete[6], -1);
  assert.equal(result.failed, 0);
  assert.equal(result.followUps.length, 0);
});

test("box business error 400122 fails only that task and leaves it pending on the server", async () => {
  const f = fixture({ 7: 0 });
  const send = f.store.sendMessageWithPromise;
  let boxRequests = 0;
  f.store.sendMessageWithPromise = async (...args) => {
    if (args[1] === "item_openbox") {
      boxRequests++;
      assert.equal(args[2].itemId, 2001);
      assert.equal(args[2].number, 10);
      throw new Error("服务器错误: 400122 - 未知错误");
    }
    return send(...args);
  };
  const result = await f.runner().run("account-a", {}, settings);
  assert.equal(boxRequests, 1);
  assert.ok(f.calls.some((c) => c.cmd === "presetteam_getinfo"));
  assert.equal(f.role.dailyTask.complete[7], 0);
  assert.equal(result.failed, 1);
  assert.equal(result.remainingTasks, 1);
  assert.equal(result.incomplete, 1);
  assert.equal(
    f.calls.filter(
      (c) => c.cmd === "task_claimdailypoint" && c.params.taskId === 7,
    ).length,
    0,
  );
});

test("logs update execution immediately and only confirm completion from server checkpoints", async () => {
  const f = fixture({ 6: 2 });
  const logs = [];
  const send = f.store.sendMessageWithPromise;
  f.store.sendMessageWithPromise = async (...args) => {
    if (args[1] === "system_buygold") {
      assert.ok(logs.some((log) => log.includes("执行中: 免费点金")));
      assert.ok(!logs.some((log) => log.includes("点金: 3/3")));
    }
    return send(...args);
  };
  await f
    .runner()
    .run("account-a", { onLog: (log) => logs.push(log.message) }, settings);
  const initial = logs.findIndex((log) => log.includes("点金: 2/3 · 未完成"));
  const claimable = logs.findIndex((log) =>
    log.includes("点金: 3/3 · 已完成，待领奖"),
  );
  const claimed = logs.findIndex((log) =>
    log.includes("点金: 3/3 · 已完成并领奖"),
  );
  assert.ok(initial >= 0 && claimable > initial && claimed > claimable);
  assert.ok(logs.some((log) => log.includes("请求成功，待服务器确认任务状态")));
  assert.ok(logs.some((log) => log.includes("本轮步骤处理进度:")));
  assert.equal(f.calls.filter((c) => c.cmd === "role_getroleinfo").length, 4);
});

test("already completed actions omitted from the plan still appear as skipped in logs", async () => {
  const f = fixture();
  const logs = [];
  await f
    .runner()
    .run("account-a", { onLog: (log) => logs.push(log.message) }, settings);
  assert.equal(
    logs.filter((log) => log === "点金: 3/3 · 已完成并领奖，跳过").length,
    1,
  );
  assert.ok(!logs.some((log) => log.includes("执行中: 免费点金")));
  assert.equal(f.calls.filter((c) => c.cmd === "role_getroleinfo").length, 3);
});

test("a reward acknowledgement without a server claim remains pending in the final result", async () => {
  const f = fixture();
  f.role.dailyTask.dailyPoint = 40;
  f.role.dailyTask.weekPoint = 100;
  const send = f.store.sendMessageWithPromise;
  f.store.sendMessageWithPromise = async (...args) => {
    if (["task_claimdailyreward", "task_claimweekreward"].includes(args[1]))
      return {};
    return send(...args);
  };
  const result = await f.runner().run("account-a", {}, settings);
  assert.equal(result.remainingRewards, 3);
  assert.equal(result.incomplete, 3);
  assert.deepEqual(
    Array.from(result.followUps, ({ name }) => name),
    ["领取日常 20 分奖励", "领取日常 40 分奖励", "领取周常 100 分奖励"],
  );
});

test("a rejected point reward leaves only that tier pending and lets the later tiers claim", async () => {
  const f = fixture();
  f.role.dailyTask.dailyPoint = 40;
  f.role.dailyTask.weekPoint = 100;
  const send = f.store.sendMessageWithPromise;
  const attempted = [];
  f.store.sendMessageWithPromise = async (...args) => {
    const [, cmd, params] = args;
    if (cmd === "task_claimdailyreward" || cmd === "task_claimweekreward") {
      attempted.push([cmd, params.rewardId]);
      if (cmd === "task_claimdailyreward" && params.rewardId === 1)
        throw new Error("服务器错误: 700010 - 任务未达成完成条件");
    }
    return send(...args);
  };
  const result = await f.runner().run("account-a", {}, settings);
  assert.deepEqual(attempted, [
    ["task_claimdailyreward", 1],
    ["task_claimdailyreward", 2],
    ["task_claimweekreward", 1],
  ]);
  assert.equal(result.remainingRewards, 1);
  assert.equal(result.incomplete, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.followUps.length, 1);
  assert.equal(result.followUps[0].name, "领取日常 20 分奖励");
  assert.match(result.followUps[0].detail, /700010/);
});

test("a confirmed claim removes an earlier rejection from the follow-up list", async () => {
  const f = fixture({ 6: 3 });
  const send = f.store.sendMessageWithPromise;
  f.store.sendMessageWithPromise = async (...args) => {
    const response = await send(...args);
    if (args[1] === "task_claimdailypoint")
      throw new Error("服务器错误: 700020 - 已经领取过这个任务");
    return response;
  };
  const result = await f.runner().run("account-a", {}, settings);
  assert.equal(result.failed, 0);
  assert.equal(result.incomplete, 0);
  assert.equal(result.followUps.length, 0);
});

test("pending counts include distinct supplemental failures without counting a failed daily goal twice", async () => {
  const f = fixture({ 6: 2 });
  const send = f.store.sendMessageWithPromise;
  f.store.sendMessageWithPromise = async (...args) => {
    if (args[1] === "system_buygold")
      throw new Error("服务器错误: 400010 - 物品不足");
    if (args[1] === "discount_claimreward")
      throw new Error("服务器错误: 400010 - 物品不足");
    return send(...args);
  };
  const result = await f.runner().run("account-a", {}, settings);
  assert.equal(result.failed, 2);
  assert.equal(result.remainingTasks, 1);
  assert.equal(result.incomplete, 2);
  assert.deepEqual(
    Array.from(result.followUps, ({ name }) => name),
    ["点金", "领取每日礼包"],
  );
});

test("an unconfirmed restoration remains visible after otherwise completed tasks", async () => {
  const f = fixture();
  const send = f.store.sendMessageWithPromise;
  let formation = 1;
  f.store.sendMessageWithPromise = async (...args) => {
    const [, cmd, params] = args;
    if (cmd === "presetteam_getinfo")
      return { presetTeamInfo: { useTeamId: formation } };
    if (cmd === "presetteam_saveteam") {
      if (params.teamId === 1) throw new Error("Network timeout");
      formation = params.teamId;
      return {};
    }
    return send(...args);
  };
  const result = await f.runner().run(
    "account-a",
    {},
    {
      ...settings,
      bossFormation: 2,
    },
  );
  assert.equal(result.incomplete, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.followUps[0].name, "恢复初始阵容");
  assert.match(result.followUps[0].detail, /阵容 1/);
});

test("a running account keeps its initial options when the settings form changes", async () => {
  const f = fixture();
  const form = reactive({ ...settings, claimEmail: true });
  const runner = f.runner();
  let resume;
  const serverWait = new Promise((resolve) => {
    resume = resolve;
  });
  runner.loadConfig = async () => {
    await serverWait;
    return config;
  };

  const run = runner.run("account-a", {}, form);
  form.claimEmail = false;
  resume();
  await run;

  assert.equal(form.claimEmail, false);
  assert.equal(
    f.calls.filter((call) => call.cmd === "mail_claimallattachment").length,
    1,
  );
});

test("梦境开放日完成梦境后执行可选购买步骤", async () => {
  const f = fixture();
  f.role.dailyTask.dailyTime = Date.parse("2026-11-11T00:00:00+08:00") / 1000;
  let purchases = 0;
  const runner = f.runner({
    runDreamShopPurchases: async ({ tokenId, checkActive }) => {
      checkActive();
      assert.equal(tokenId, "account-a");
      assert.ok(f.calls.some((call) => call.cmd === "dungeon_selecthero"));
      purchases++;
      return { status: "completed" };
    },
  });
  await runner.run("account-a", {}, { ...settings, dreamShopPurchase: true });
  assert.equal(purchases, 1);
});

test("关闭梦境购买或非开放日时不执行购买", async () => {
  for (const [day, enabled] of [
    ["2026-11-11", false],
    ["2026-11-10", true],
  ]) {
    const f = fixture();
    f.role.dailyTask.dailyTime = Date.parse(`${day}T00:00:00+08:00`) / 1000;
    let purchases = 0;
    await f
      .runner({
        runDreamShopPurchases: async () => {
          purchases++;
        },
      })
      .run("account-a", {}, { ...settings, dreamShopPurchase: enabled });
    assert.equal(purchases, 0);
  }
});

test("梦境执行被服务器拒绝时不购买并记录待处理", async () => {
  const f = fixture();
  f.role.dailyTask.dailyTime = Date.parse("2026-11-11T00:00:00+08:00") / 1000;
  const originalSend = f.store.sendMessageWithPromise;
  f.store.sendMessageWithPromise = async (id, cmd, params) => {
    if (cmd === "dungeon_selecthero") throw new Error("服务器错误: 42 - 失败");
    return originalSend(id, cmd, params);
  };
  let purchases = 0;
  const result = await f
    .runner({
      runDreamShopPurchases: async () => {
        purchases++;
      },
    })
    .run("account-a", {}, { ...settings, dreamShopPurchase: true });
  assert.equal(purchases, 0);
  assert.ok(result.failed > 0);
  assert.ok(result.incomplete > 0);
});

test("梦境商店未确认完成时一键每日不报告全部完成", async () => {
  const f = fixture();
  f.role.dailyTask.dailyTime = Date.parse("2026-11-11T00:00:00+08:00") / 1000;
  const result = await f
    .runner({
      runDreamShopPurchases: async () => ({
        status: "skipped",
        message: "无法确认商店",
      }),
    })
    .run("account-a", {}, { ...settings, dreamShopPurchase: true });
  assert.ok(result.incomplete > 0);
  assert.ok(result.deferred > 0);
});

test("本期梦境已完成时跳过重新选择阵容并仍检查商店", async () => {
  const f = fixture();
  const day = Date.parse("2026-11-12T00:00:00+08:00") / 1000;
  f.role.dailyTask.dailyTime = day;
  f.role.dungeon = { id: -1, beginTime: day - 86400 };
  let purchases = 0;
  await f
    .runner({
      runDreamShopPurchases: async () => {
        purchases++;
        return { status: "completed" };
      },
    })
    .run("account-a", {}, { ...settings, dreamShopPurchase: true });
  assert.equal(purchases, 1);
  assert.equal(
    f.calls.filter((call) => call.cmd === "dungeon_selecthero").length,
    0,
  );
});

test("上一期已完成的梦境不能让新一期跳过梦境步骤", async () => {
  const f = fixture();
  const day = Date.parse("2026-11-11T00:00:00+08:00") / 1000;
  f.role.dailyTask.dailyTime = day;
  f.role.dungeon = { id: -1, beginTime: day - 3 * 86400 };
  let purchases = 0;
  await f
    .runner({
      runDreamShopPurchases: async () => {
        purchases++;
        return { status: "completed" };
      },
    })
    .run("account-a", {}, { ...settings, dreamShopPurchase: true });
  assert.equal(purchases, 1);
  assert.equal(
    f.calls.filter((call) => call.cmd === "dungeon_selecthero").length,
    1,
  );
});

test("梦境购买成功且身份日期经服务器再次确认后记录，即使购买零件", async () => {
  const f = fixture();
  f.role.roleId = 123;
  f.role.dailyTask.dailyTime = Date.parse("2026-11-11T00:00:00+08:00") / 1000;
  const marked = [];
  const runner = f.runner({
    runDreamShopPurchases: async () => ({ status: "completed", purchases: [] }),
    onDreamShopChecked: (data) => marked.push(data),
  });
  await runner.run("account-a", {}, { ...settings, dreamShopPurchase: true });
  assert.equal(marked.length, 1);
  assert.equal(marked[0].tokenId, "account-a");
  assert.equal(marked[0].roleId, "123");
  assert.equal(marked[0].taskDay, f.role.dailyTask.dailyTime);
});

test("梦境购买未完成或无服务端角色 ID 时不记录提醒", async () => {
  for (const [status, roleId] of [
    ["skipped", 123],
    ["completed", undefined],
  ]) {
    const f = fixture();
    f.role.roleId = roleId;
    f.role.dailyTask.dailyTime = Date.parse("2026-11-11T00:00:00+08:00") / 1000;
    let marked = false;
    await f
      .runner({
        runDreamShopPurchases: async () => ({ status }),
        onDreamShopChecked: () => {
          marked = true;
        },
      })
      .run("account-a", {}, { ...settings, dreamShopPurchase: true });
    assert.equal(marked, false);
  }
});

test("购买期间服务器日常日期变更时不记录，停止后续任务", async () => {
  const f = fixture();
  f.role.roleId = 123;
  f.role.dailyTask.dailyTime = Date.parse("2026-11-11T00:00:00+08:00") / 1000;
  let marked = false;
  await assert.rejects(
    f
      .runner({
        runDreamShopPurchases: async () => {
          f.role.dailyTask.dailyTime += 86400;
          return { status: "completed" };
        },
        onDreamShopChecked: () => {
          marked = true;
        },
      })
      .run("account-a", {}, { ...settings, dreamShopPurchase: true }),
    /重置/,
  );
  assert.equal(marked, false);
});

test("购买后角色身份变化时不记录且停止后续任务", async () => {
  const f = fixture();
  f.role.roleId = 123;
  f.role.dailyTask.dailyTime = Date.parse("2026-11-11T00:00:00+08:00") / 1000;
  let marked = false;
  await assert.rejects(
    f
      .runner({
        runDreamShopPurchases: async () => {
          f.role.roleId = 456;
          return { status: "completed" };
        },
        onDreamShopChecked: () => {
          marked = true;
        },
      })
      .run("account-a", {}, { ...settings, dreamShopPurchase: true }),
    /角色已变化/,
  );
  assert.equal(marked, false);
});

test("提醒存储故障不影响已完成的梦境购买", async () => {
  const f = fixture();
  f.role.roleId = 123;
  f.role.dailyTask.dailyTime = Date.parse("2026-11-11T00:00:00+08:00") / 1000;
  const messages = [];
  const result = await f
    .runner({
      runDreamShopPurchases: async () => ({ status: "completed" }),
      onDreamShopChecked: () => {
        throw new Error("storage denied");
      },
    })
    .run(
      "account-a",
      { onLog: (entry) => messages.push(entry.message) },
      { ...settings, dreamShopPurchase: true },
    );
  assert.equal(result.failed, 0);
  assert.ok(messages.some((line) => line.includes("提醒状态未能保存")));
});

test("一键每日默认核对本周答题，关闭开关后跳过", async () => {
  const f = fixture();
  const day = Date.parse("2026-11-16T00:00:00+08:00") / 1000;
  f.role.dailyTask.dailyTime = day;
  f.role.study = {
    beginTime: day + 60,
    maxCorrectNum: 10,
    taskComplete: { 1: "claimed" },
  };
  const account = { value: {} };
  const client = f.store.wsConnections["account-a"].client;
  f.store.getAccountGameData = () => account;
  f.store.getWebSocketClient = () => client;

  const runner = f.runner({
    loadConfig: async () => ({
      ...config,
      weeklyQuiz: { target: 10, rewardIds: [1] },
    }),
  });
  const log = [];
  const callbacks = { onLog: ({ message }) => log.push(message) };
  await runner.run("account-a", callbacks, settings);
  assert.ok(
    log.some((message) => message.includes("本周咸鱼大冲关已答满并领奖")),
  );
  assert.equal(
    f.calls.some(({ cmd }) => cmd.startsWith("study_")),
    false,
  );

  log.length = 0;
  await runner.run("account-a", callbacks, {
    ...settings,
    weeklyQuizEnabled: false,
  });
  assert.equal(
    log.some((message) => message.includes("咸鱼大冲关")),
    false,
  );
});

test("the daily runner stops before another write if its account connection was replaced", async () => {
  const f = fixture({ 6: 0 });
  const send = f.store.sendMessageWithPromise;
  f.store.sendMessageWithPromise = async (...args) => {
    const response = await send(...args);
    if (args[1] === "system_buygold")
      f.store.wsConnections["account-a"] = { client: {} };
    return response;
  };

  await assert.rejects(f.runner().run("account-a", {}, settings), {
    interrupted: true,
  });
  assert.equal(f.calls.filter(({ cmd }) => cmd === "system_buygold").length, 1);
  assert.equal(
    f.calls.some(({ cmd }) => cmd === "task_claimdailypoint"),
    false,
  );
});
