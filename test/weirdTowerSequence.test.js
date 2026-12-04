import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { runWeirdTowerClimb } from "../src/utils/weirdTowerClimb.js";

const component = await readFile(
  new URL("../src/components/Tower/WeirdTowerStatus.vue", import.meta.url),
  "utf8",
);
const script = component.match(/<script setup[^>]*>([\s\S]*?)<\/script>/)?.[1];
assert.ok(script);
const source = ts.createSourceFile(
  "WeirdTowerStatus.js",
  script,
  ts.ScriptTarget.Latest,
  true,
);
const names = new Set([
  "createSessionCheck",
  "startTowerClimb",
  "stopClimbing",
]);
const declarationsFor = (realFollowups) =>
  source.statements
    .filter(
      (statement) =>
        ts.isVariableStatement(statement) &&
        statement.declarationList.declarations.some(
          (item) =>
            names.has(item.name.getText(source)) ||
            (realFollowups &&
              ["startUseItems", "autoMergeItems"].includes(
                item.name.getText(source),
              )),
        ),
    )
    .map((statement) => statement.getText(source))
    .join("\n");

function fixture({
  ready = async () => {},
  tokenSwitch = false,
  realFollowups = false,
  serverEnergy = 1,
  limit = 1,
  requestTime = 0,
  onSend = () => {},
  initialFloor = 0,
} = {}) {
  const calls = [];
  const messages = [];
  let clock = 0;
  let nextTimer = 0;
  const timeouts = new Map();
  const advance = (ms) => {
    clock += ms;
    for (const [id, { callback, at }] of timeouts) {
      if (at <= clock) {
        timeouts.delete(id);
        callback();
      }
    }
  };
  const tower = {
    energy: serverEnergy,
    lotteryLeftCnt: 2,
    towerId: initialFloor,
    rewardTowerId: Math.floor(initialFloor / 10),
  };
  const tokenStore = {
    selectedToken: { id: "A" },
    wsConnections: { A: { client: {} } },
    getWebSocketStatus: () => "connected",
    async sendMessageWithPromise(id, cmd) {
      calls.push([cmd, id]);
      advance(requestTime);
      await onSend(cmd, tokenStore);
      if (cmd === "evotower_readyfight") {
        await ready();
        if (tokenSwitch) tokenStore.selectedToken = { id: "B" };
      }
      if (cmd === "mergebox_getinfo")
        return { mergeBox: { freeEnergy: 0, costTotalCnt: 0, gridMap: {} } };
      if (cmd === "evotower_getinfo") return { evoTower: { ...tower } };
      if (cmd === "evotower_fight") {
        tower.energy--;
        tower.towerId++;
      }
      if (cmd === "evotower_claimreward") tower.rewardTowerId++;
      return {};
    },
  };
  const ref = (value) => ({ value });
  const context = {
    tokenStore,
    componentDisposed: false,
    stopFlag: false,
    stopItemFlag: false,
    stopMergeFlag: false,
    isClimbing: ref(false),
    isClimbSequence: ref(false),
    isUsingItems: ref(false),
    isMerging: ref(false),
    climbProgress: ref(null),
    itemTimeout: ref(null),
    mergeTimeout: ref(null),
    maxClimbInput: ref(limit),
    isWeirdTowerActivityOpen: ref(true),
    towerEnergy: ref(1),
    evoTowerInfo: ref({ evoTower: {} }),
    normalizeWeirdTowerMaxClimb: (value) => value,
    runWeirdTowerClimb,
    isSameGameValue: (a, b) => a === b,
    getTowerInfo: async () => {},
    startUseItems: async ({ tokenId, checkSession }) => {
      checkSession();
      calls.push(["use", tokenId]);
    },
    autoMergeItems: async ({ tokenId, checkSession }) => {
      checkSession();
      calls.push(["merge", tokenId]);
    },
    message: new Proxy({}, { get: () => (text) => messages.push(text) }),
    setTimeout: (callback, ms) => {
      const id = ++nextTimer;
      if (ms === 60000) timeouts.set(id, { callback, at: clock + ms });
      else {
        advance(ms);
        callback();
      }
      return id;
    },
    clearTimeout: (id) => timeouts.delete(id),
  };
  context.canClimb = {
    get value() {
      return !context.isClimbSequence.value;
    },
  };
  vm.createContext(context);
  vm.runInContext(
    `${declarationsFor(realFollowups)}\nglobalThis.api = { startTowerClimb, stopClimbing };`,
    context,
  );
  return { context, calls, messages, elapsed: () => clock, ...context.api };
}

test("climb then use items then merge, once and on the same account", async () => {
  const f = fixture();
  await f.startTowerClimb();
  assert.deepEqual(
    f.calls.filter(([cmd]) => ["evotower_fight", "use", "merge"].includes(cmd)),
    [
      ["evotower_fight", "A"],
      ["use", "A"],
      ["merge", "A"],
    ],
  );
  assert.equal(f.context.isClimbSequence.value, false);
});

test("batches of 100 and 500 fights keep progressing well past one minute", async () => {
  for (const limit of [100, 500]) {
    const f = fixture({ limit, serverEnergy: 501, requestTime: 600 });
    await f.startTowerClimb();
    assert.ok(f.elapsed() > 60000);
    assert.equal(
      f.calls.filter(([cmd]) => cmd === "evotower_fight").length,
      limit,
    );
    assert.equal(f.context.climbProgress.value.count, limit);
    assert.match(f.context.climbProgress.value.detail, /达到本次设定次数/);
  }
});

test("running out of energy shows the actual count and stopping reason", async () => {
  const f = fixture({ limit: 100, serverEnergy: 2 });
  await f.startTowerClimb();
  assert.equal(f.context.climbProgress.value.count, 2);
  assert.equal(f.context.climbProgress.value.limit, 100);
  assert.match(f.context.climbProgress.value.detail, /小鱼干已用完/);
});

test("a chapter reward is claimed before the next fight is prepared", async () => {
  const f = fixture({ limit: 2, serverEnergy: 3, initialFloor: 9 });
  await f.startTowerClimb();
  assert.deepEqual(
    f.calls
      .map(([cmd]) => cmd)
      .filter((cmd) =>
        [
          "evotower_readyfight",
          "evotower_fight",
          "evotower_claimreward",
        ].includes(cmd),
      ),
    [
      "evotower_readyfight",
      "evotower_fight",
      "evotower_claimreward",
      "evotower_readyfight",
      "evotower_fight",
    ],
  );
});

test("a read timeout and explicit fight rate limit can recover within the same run", async () => {
  let reads = 0;
  let fights = 0;
  const f = fixture({
    onSend: (command) => {
      if (command === "evotower_getinfo" && ++reads === 1)
        throw new Error("请求超时: evotower_getinfo (5000ms)");
      if (command === "evotower_fight" && ++fights === 1)
        throw new Error("服务器错误: 200400 - 操作太快，请稍后再试");
    },
  });
  await f.startTowerClimb();
  assert.equal(fights, 2);
  assert.equal(
    f.calls.filter(([cmd]) => cmd === "evotower_readyfight").length,
    1,
  );
  assert.equal(f.context.climbProgress.value.count, 1);
  assert.ok(f.elapsed() >= 2800);
});

test("a fight without an acknowledgement stops the sequence without repeating it", async () => {
  const f = fixture({
    limit: 100,
    serverEnergy: 2,
    onSend: (command) => {
      if (command === "evotower_fight")
        throw new Error("请求超时: evotower_fight (10000ms)");
    },
  });
  await f.startTowerClimb();
  assert.equal(f.calls.filter(([cmd]) => cmd === "evotower_fight").length, 1);
  assert.equal(f.context.climbProgress.value.count, 0);
  assert.match(f.context.climbProgress.value.detail, /本场战斗结果未确认/);
});

test("persistent rate limiting stops once the short backoff budget is exhausted", async () => {
  const f = fixture({
    limit: 500,
    onSend: (command) => {
      if (command === "evotower_readyfight")
        throw new Error("服务器错误: 200400 - 操作太快，请稍后再试");
    },
  });
  await f.startTowerClimb();
  assert.equal(
    f.calls.filter(([cmd]) => cmd === "evotower_readyfight").length,
    3,
  );
  assert.equal(
    f.calls.some(([cmd]) => cmd === "evotower_fight"),
    false,
  );
  assert.match(f.context.climbProgress.value.detail, /持续限流/);
});

test("actual follow-ups use server items before checking for merges", async () => {
  const f = fixture({ realFollowups: true });
  await f.startTowerClimb();
  const commands = f.calls.map(([cmd]) => cmd);
  assert.equal(commands.filter((cmd) => cmd === "mergebox_openbox").length, 2);
  assert.ok(
    commands.indexOf("evotower_fight") < commands.indexOf("mergebox_openbox"),
  );
  assert.ok(
    commands.lastIndexOf("mergebox_getinfo") >
      commands.lastIndexOf("mergebox_openbox"),
  );
});

test("when climbing fails the two follow-up operations are still attempted", async () => {
  const f = fixture({
    ready: async () => {
      throw new Error("fight failed");
    },
  });
  await f.startTowerClimb();
  assert.deepEqual(
    f.calls.filter(([cmd]) => ["use", "merge"].includes(cmd)),
    [
      ["use", "A"],
      ["merge", "A"],
    ],
  );
});

test("missing server energy does not trigger a fight, but still attempts both follow-ups", async () => {
  const f = fixture({ serverEnergy: null });
  await f.startTowerClimb();
  assert.equal(
    f.calls.some(([cmd]) => cmd === "evotower_fight"),
    false,
  );
  assert.deepEqual(
    f.calls.filter(([cmd]) => ["use", "merge"].includes(cmd)),
    [
      ["use", "A"],
      ["merge", "A"],
    ],
  );
});

test("stopping the climb avoids the next fight and still performs both follow-ups", async () => {
  let release;
  let entered;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const f = fixture({
    ready: async () => {
      entered();
      await gate;
    },
  });
  const pending = f.startTowerClimb();
  await started;
  f.stopClimbing();
  release();
  await pending;
  assert.equal(
    f.calls.some(([cmd]) => cmd === "evotower_fight"),
    false,
  );
  assert.deepEqual(
    f.calls.filter(([cmd]) => ["use", "merge"].includes(cmd)),
    [
      ["use", "A"],
      ["merge", "A"],
    ],
  );
});

test("switching account before follow-ups prevents actions on the newly selected account", async () => {
  const f = fixture({ tokenSwitch: true });
  await f.startTowerClimb();
  assert.equal(
    f.calls.some(([cmd]) => ["evotower_fight", "use", "merge"].includes(cmd)),
    false,
  );
  assert.match(f.context.climbProgress.value.detail, /账号或连接已变化/);
});

test("a new socket on the same client is still a different session", async () => {
  const f = fixture({
    onSend: (command, tokenStore) => {
      if (command === "evotower_readyfight")
        tokenStore.wsConnections.A.client.socket = {};
    },
  });
  await f.startTowerClimb();
  assert.equal(
    f.calls.some(([cmd]) => cmd === "evotower_fight"),
    false,
  );
  assert.match(f.context.climbProgress.value.detail, /账号或连接已变化/);
});

test("a second click cannot start an overlapping sequence", async () => {
  let release;
  let entered;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const f = fixture({
    ready: async () => {
      entered();
      await gate;
    },
  });
  const first = f.startTowerClimb();
  await started;
  await f.startTowerClimb();
  release();
  await first;
  assert.equal(f.calls.filter(([cmd]) => cmd === "use").length, 1);
  assert.equal(f.calls.filter(([cmd]) => cmd === "merge").length, 1);
});
