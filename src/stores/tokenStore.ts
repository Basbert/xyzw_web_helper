import type { ProtoMsg } from "@/utils/bonProtocol";
import { useLocalStorage } from "@vueuse/core";
import { defineStore } from "pinia";
import { computed, onScopeDispose, ref, toRaw, watch } from "vue";

import useIndexedDB from "@/hooks/useIndexedDB";
import { createAccountGameData } from "@/utils/accountGameData";
import {
  extractRoleIdFromSessionToken,
  normalizeRoleId,
} from "@/utils/accountIdentity.js";
import { g_utils } from "@/utils/bonProtocol";
import { createConnectionRecovery } from "@/utils/connectionRecovery";

import { gameLogger, tokenLogger, wsLogger } from "@/utils/logger";
import { generateRandomSeed } from "@/utils/randomSeed";
import {
  fetchTokenPayloadFromUrl,
  retryBinLoginForRole,
  scheduleAuthUserRequest,
  setAuthUserRateLimiterCallback,
  transformToken,
} from "@/utils/token";
import {
  refreshTokenFromCombUser,
  roleIndexFromServerId,
} from "@/utils/wechatForceLogout";
import { XyzwWebSocketClient } from "@/utils/xyzwWebSocket";
import { $emit, emitPlus } from "./events/index.js";

const {
  getArrayBuffer,
  getArrayBufferRecord,
  storeArrayBuffer,
  storeArrayBufferIfMissing,
  storeArrayBufferIfUnchanged,
  deleteArrayBuffer,
  deleteArrayBufferIfUnchanged,
  getAllKeys,
  clearAll,
  isReady: isIdbReady,
  error: idbError,
} = useIndexedDB();
const restoreBinIfMissing = async (
  tokenId: string,
  buffer: ArrayBuffer,
  credentialVersion: number,
  binVersion?: number,
): Promise<"stored" | "exists" | "error"> => {
  const metadata =
    binVersion !== undefined
      ? { credentialVersion, binVersion }
      : { credentialVersion };
  try {
    if (typeof storeArrayBufferIfMissing === "function") {
      return await storeArrayBufferIfMissing(tokenId, buffer, metadata);
    }
    const ok = Boolean(await storeArrayBuffer(tokenId, buffer, metadata));
    return ok ? "stored" : "error";
  } catch {
    return "error";
  }
};
const isIndexedDbUnavailable = () =>
  isIdbReady?.value === false && Boolean(idbError?.value);
const resetStaleIdbError = () => {
  if (isIdbReady?.value && idbError) {
    idbError.value = null;
  }
};
const hasIdbError = () => isIndexedDbUnavailable() || Boolean(idbError?.value);

declare interface TokenData {
  id: string;
  name: string;
  token: string; // 原始Base64 token
  wsUrl: string | null; // 可选的自定义WebSocket URL
  server: string;
  remark?: string; // 备注信息
  level?: number;
  profession?: string;
  createdAt?: string;
  lastUsed?: string;
  isActive?: boolean;
  importMethod?:
    "manual" | "bin" | "url" | "wxQrcode" | "mobile" | "wxForceLogout";
  sourceUrl?: string | null; // 当importMethod为url时，存储url链接
  avatar?: string; // 用户头像URL
  upgradedToPermanent?: boolean; // 是否升级为长期有效
  upgradedAt?: string; // 升级时间
  updatedAt?: string; // 更新时间
  lastRefreshed?: number;
  combUser?: Record<string, unknown> | null;
  serverId?: string | number | null;
  roleId?: string | number | null;
  roleIndex?: number | null;
  credentialVersion?: number;
  binVersion?: number;
}

export interface GameRoleVerification {
  readonly token: string;
  readonly roleId: string;
}

declare interface WebSocketConnection {
  status:
    "connecting" | "connected" | "disconnecting" | "disconnected" | "error";
  client: XyzwWebSocketClient | null;
  lastError: { timestamp: string; error: string; url?: string } | null;
  tokenId: string;
  wsUrl?: string;
  actualToken?: string;
  sessionId: string;
  createdAt: string;
  connectedAt?: string | null;
  lastMessageAt: string | null;
  lastMessage?: { timestamp: string; data: unknown; cmd?: string } | null;
  reconnectAttempts?: number;
  randomSeedSynced?: boolean;
  lastRandomSeedSource?: number | null;
  lastRandomSeed?: number | null;
  handshakeFailure?: "retry" | "refresh-attempted";
  credentialRecovery?: {
    version: number;
    status: "refreshing" | "refresh-unavailable" | "relogin-required";
    reason?: CredentialRefreshFailureReason;
  };
}

declare type WebCtx = Record<string, Partial<WebSocketConnection>>;

declare interface ConnectLock {
  tokenId: string;
  operation: "connect" | "disconnect";
  timestamp: number;
  sessionId: string;
}
declare type LockCtx = Record<string, Partial<ConnectLock>>;

declare interface CrossTabConnectionState {
  action: string;
  sessionId: string;
  timestamp: number;
  liveLock?: boolean;
}

const getErrorMessage = (error: unknown, fallback = "未知错误") =>
  error instanceof Error ? error.message : String(error || fallback);

const isTokenExpiredReason = (reason: unknown) =>
  typeof reason === "string" &&
  /^token\s+(?:(?:is|has)\s+)?expired[.!。]?$/i.test(reason.trim());

type CredentialRefreshFailureReason =
  "login-expired" | "unavailable" | "role-unconfirmed";

const roleUnconfirmedMessage =
  "已取得新凭据，但游戏连接未能确认是原角色，已保留原账号和设置。";

const getCredentialRefreshFailureReason = (
  error: unknown,
): CredentialRefreshFailureReason | undefined => {
  if (typeof error !== "object" || error === null) return;
  const requestError = error as {
    loginErrorReason?: unknown;
    loginEndpoint?: string;
    status?: number;
    response?: { status?: number };
  };
  if (isTokenExpiredReason(requestError.loginErrorReason))
    return requestError.loginEndpoint === "authuser"
      ? "login-expired"
      : "unavailable";
  const status = requestError.status ?? requestError.response?.status;
  if (status === 401 || status === 403 || status === 404 || status === 410)
    return "unavailable";
};

// Login rejection is a connection-level message, independent of game requests.
const isConnectionTokenRejection = (message: ProtoMsg) => {
  if (
    !isTokenExpiredReason(message.error) ||
    (message.resp != null && message.resp !== 0)
  )
    return false;
  const command = message.cmd;
  return (
    !command ||
    (typeof command === "string" && command.toLowerCase().startsWith("_sys/"))
  );
};

const gameWebSocketUrl = (token: string) =>
  `wss://xxz-xyzw.hortorgames.com/agent?p=${encodeURIComponent(token)}&e=x&lang=chinese`;

class ConnectionLeaseTimeoutError extends Error {
  constructor() {
    super("等待跨标签页连接协调超时");
  }
}

// 分组接口定义
declare interface TokenGroup {
  id: string;
  name: string;
  color: string; // 分组颜色，用于UI显示
  tokenIds: string[]; // 属于该分组的token ID列表
  createdAt?: string;
  updatedAt?: string;
}

let isVueUseGameTokensStorage = false;
export const gameTokens = useLocalStorage<TokenData[]>("gameTokens", [], {
  flush: "sync",
  listenToStorageChanges: false,
  serializer: {
    read: (value: string) => {
      isVueUseGameTokensStorage = true;
      return value ? JSON.parse(value) : [];
    },
    write: (value: TokenData[]) => {
      isVueUseGameTokensStorage = true;
      return JSON.stringify(value);
    },
  },
  onError: () => {
    isVueUseGameTokensStorage = true;
  },
});
const readRawGameTokensJson = (): string | null => {
  if (typeof localStorage === "undefined" || !localStorage?.getItem) {
    return null;
  }
  try {
    return localStorage.getItem("gameTokens");
  } catch {
    return null;
  }
};
const storageBackedGameTokens =
  isVueUseGameTokensStorage || readRawGameTokensJson() !== null;
let lastKnownPersistedGameTokensJson: string | null = readRawGameTokensJson();
let localGameTokensWriteDepth = 0;
const withLocalGameTokensWrite = <T>(fn: () => T): T => {
  localGameTokensWriteDepth += 1;
  try {
    return fn();
  } finally {
    localGameTokensWriteDepth -= 1;
  }
};
const gameTokensSyncListeners = new Set<() => void>();
const notifyGameTokensSynced = () => {
  gameTokensSyncListeners.forEach((listener) => {
    try {
      listener();
    } catch {
      // Isolate per-store cross-tab reconciliation callbacks.
    }
  });
};

const syncGameTokensFromStorage = (): boolean => {
  const raw = readRawGameTokensJson();
  if (!raw) {
    if (storageBackedGameTokens && gameTokens.value.length > 0) {
      lastKnownPersistedGameTokensJson = null;
      withLocalGameTokensWrite(() => {
        gameTokens.value = [];
      });
      notifyGameTokensSynced();
      return true;
    }
    return false;
  }
  // For real storage-backed stores, always reconcile memory against the live
  // localStorage payload even if raw === lastKnown, so a late storage event
  // that reverted in-memory state can never write stale tokens back to disk.
  if (!storageBackedGameTokens && raw === lastKnownPersistedGameTokensJson) {
    return false;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return false;
    let currentJson = "";
    try {
      currentJson = JSON.stringify(gameTokens.value);
    } catch {
      currentJson = "";
    }
    lastKnownPersistedGameTokensJson = raw;
    if (currentJson !== raw) {
      withLocalGameTokensWrite(() => {
        gameTokens.value = parsed;
      });
      notifyGameTokensSynced();
      return true;
    }
    return false;
  } catch {
    return false;
  }
};

if (
  storageBackedGameTokens &&
  typeof window !== "undefined" &&
  typeof window.addEventListener === "function"
) {
  window.addEventListener(
    "storage",
    (event: StorageEvent) => {
      // VueUse's write() dispatches a synchronous same-tab StorageEvent when
      // storage instanceof Storage. Ignore synthetic same-tab echoes here so
      // in-flight local commits/rollbacks are never torn down mid-operation.
      if (localGameTokensWriteDepth > 0) {
        return;
      }
      if (
        event?.storageArea &&
        typeof localStorage !== "undefined" &&
        event.storageArea !== localStorage
      ) {
        return;
      }
      if (event?.key != null && event.key !== "gameTokens") {
        return;
      }
      // Read live localStorage rather than trusting a possibly stale
      // event.newValue from an earlier cross-tab write, then reconcile local
      // connections for any accounts removed by another tab.
      syncGameTokensFromStorage();
      notifyGameTokensSynced();
    },
    { passive: true },
  );
}

const verifyGameTokensStorageWritable = (): {
  ok: boolean;
  error?: unknown;
} => {
  if (typeof localStorage === "undefined" || !localStorage?.setItem) {
    return { ok: true };
  }
  const shouldPersist =
    storageBackedGameTokens || readRawGameTokensJson() !== null;
  if (!shouldPersist) {
    return { ok: true };
  }
  try {
    // Re-writing the unchanged current JSON probes localStorage writability
    // without triggering cross-tab storage events (oldValue === newValue).
    const currentRaw =
      localStorage.getItem("gameTokens") ?? JSON.stringify(gameTokens.value);
    localStorage.setItem("gameTokens", currentRaw);
    const verified = localStorage.getItem("gameTokens");
    if (verified !== currentRaw) {
      return {
        ok: false,
        error: new Error("本地存储不可写，写入校验不一致"),
      };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
};

const persistGameTokensToStorage = (): { ok: boolean; error?: unknown } => {
  if (typeof localStorage === "undefined" || !localStorage?.setItem) {
    return { ok: true };
  }
  const shouldPersist =
    storageBackedGameTokens || readRawGameTokensJson() !== null;
  if (!shouldPersist) {
    return { ok: true };
  }
  try {
    const serialized = JSON.stringify(gameTokens.value);
    if (localStorage.getItem("gameTokens") !== serialized) {
      localStorage.setItem("gameTokens", serialized);
    }
    const verified = localStorage.getItem("gameTokens");
    if (verified !== serialized) {
      return {
        ok: false,
        error: new Error("保存账号列表到本地存储失败，写入校验不一致"),
      };
    }
    lastKnownPersistedGameTokensJson = serialized;
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
};

export const hasTokens = computed(() => gameTokens.value.length > 0);
export const selectedTokenId = useLocalStorage("selectedTokenId", "");
export const selectedToken = computed(() => {
  return gameTokens.value?.find((token) => token.id === selectedTokenId.value);
});

// 跨标签页连接协调
const activeConnections = useLocalStorage<
  Record<string, CrossTabConnectionState>
>("activeConnections", {}, { flush: "sync" });

// Token分组管理
export const tokenGroups = useLocalStorage<TokenGroup[]>("tokenGroups", []);

/**
 * 重构后的Token管理存储
 * 以名称-token列表形式管理多个游戏角色
 */
export const useTokenStore = defineStore("tokens", () => {
  const wsConnections = ref<WebCtx>({}); // WebSocket连接状态
  const connectionLocks = ref<LockCtx>({}); // 连接操作锁，防止竞态条件

  // 游戏数据存储
  const createInitialGameData = () => ({
    roleInfo: null,
    legionInfo: null,
    commonActivityInfo: null, // 消耗活动进度
    bossTowerInfo: null, //宝库
    evoTowerInfo: null, //怪异塔
    presetTeam: null,
    battleVersion: null as number | null, // 战斗版本号
    weeklyQuizPhase: "",
    lastUpdated: null as string | null,
  });
  const accountGameData = createAccountGameData(
    selectedTokenId,
    createInitialGameData,
  );
  const gameData = accountGameData.gameData;

  // 获取当前选中token的角色信息
  const selectedTokenRoleInfo = computed(() => {
    return gameData.value.roleInfo;
  });

  const readStatisticsValue = (stats: any, key: string) => {
    if (!stats) return undefined;
    try {
      if (typeof stats.get === "function") {
        return stats.get(key);
      }
      if (Object.prototype.hasOwnProperty.call(stats, key)) {
        return stats[key];
      }
    } catch (error) {
      gameLogger.warn("读取统计数据失败:", error);
    }
    return undefined;
  };

  const extractLastLoginTimestamp = (payload: any) => {
    if (!payload) return null;

    const candidateSources = [
      payload?.role?.statistics,
      payload?.statistics,
      payload?.role?.statisticsTime,
      payload?.statisticsTime,
    ];

    const candidateKeys = [
      "last:login:time",
      "lastLoginTime",
      "last_login_time",
    ];

    for (const stats of candidateSources) {
      if (!stats) continue;
      for (const key of candidateKeys) {
        const value = readStatisticsValue(stats, key);
        if (value !== undefined && value !== null) {
          const numeric = Number(value);
          if (!Number.isNaN(numeric) && numeric > 0) {
            return numeric;
          }
        }
      }
    }
    return null;
  };

  const syncRandomSeedFromStatistics = (
    tokenId: string,
    rolePayload: any,
    client: XyzwWebSocketClient | null,
  ) => {
    if (!client) return;
    const connection = wsConnections.value[tokenId];
    if (!connection || connection.status !== "connected") {
      return;
    }

    const lastLoginTime = extractLastLoginTimestamp(rolePayload);
    if (!lastLoginTime) {
      return;
    }

    if (
      connection.randomSeedSynced &&
      connection.lastRandomSeedSource === lastLoginTime
    ) {
      return;
    }

    const randomSeed = generateRandomSeed(lastLoginTime);

    try {
      client.send("system_custom", {
        key: "randomSeed",
        value: randomSeed,
      });
      connection.randomSeedSynced = true;
      connection.lastRandomSeedSource = lastLoginTime;
      connection.lastRandomSeed = randomSeed;
      wsLogger.info(`同步 randomSeed [${tokenId}]`, {
        lastLoginTime,
        randomSeed,
      });
    } catch (error) {
      wsLogger.error(`发送 randomSeed 失败 [${tokenId}]`, error);
    }
  };

  // Token管理
  const applyAddToken = (
    tokenData: Partial<TokenData> & Pick<TokenData, "name" | "token">,
  ):
    | { ok: true; token: TokenData }
    | { ok: false; reason: "storage_write_failed"; error?: unknown } => {
    syncGameTokensFromStorage();
    const previousTokens = [...gameTokens.value];
    const id =
      tokenData.id ||
      `token_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const newToken: TokenData = {
      id,
      name: tokenData.name,
      token: tokenData.token, // 保存原始Base64 token
      wsUrl: tokenData.wsUrl || null, // 可选的自定义WebSocket URL
      server: tokenData.server || "",
      remark: tokenData.remark || "", // 备注信息
      level: tokenData.level || 1,
      profession: tokenData.profession || "",
      createdAt: new Date().toISOString(),
      lastUsed: new Date().toISOString(),
      isActive: true,
      // URL获取相关信息
      sourceUrl: tokenData.sourceUrl || null, // Token来源URL（用于刷新）
      importMethod: tokenData.importMethod || "manual", // 导入方式：manual 或 url
      avatar: tokenData.avatar || "", // 用户头像
      combUser: tokenData.combUser || null,
      serverId: tokenData.serverId ?? null,
      roleId: tokenData.roleId ?? null,
      roleIndex: tokenData.roleIndex ?? null,
    };

    withLocalGameTokensWrite(() => {
      gameTokens.value.push(newToken);
    });
    const persisted = persistGameTokensToStorage();
    if (!persisted.ok) {
      withLocalGameTokensWrite(() => {
        gameTokens.value = previousTokens;
      });
      return {
        ok: false,
        reason: "storage_write_failed",
        error: persisted.error,
      };
    }
    return { ok: true, token: newToken };
  };

  /**
   * Persist a token record under its existing byte-derived identity.
   * @param {Partial<TokenData> & Pick<TokenData, "name" | "token">} tokenData Imported credential and role metadata.
   * @returns {TokenData} Stored token record.
   */
  const addToken = (
    tokenData: Partial<TokenData> & Pick<TokenData, "name" | "token">,
  ) => {
    const result = applyAddToken(tokenData);
    if (!result.ok) {
      throw new Error("保存账号列表到本地存储失败（可能存储空间不足）");
    }
    return result.token;
  };

  const CREDENTIAL_UPDATE_KEYS = new Set([
    "token",
    "combUser",
    "importMethod",
    "sourceUrl",
    "lastRefreshed",
    "serverId",
    "roleIndex",
  ]);
  const CRED_VERSION_KEY_PREFIX = "xyzw_cred_ver_";
  const BIN_VERSION_KEY_PREFIX = "xyzw_bin_ver_";
  const STORE_WRITE_LOCK_NAME = "xyzw-gameTokens";
  const STORE_WRITE_LOCK_WAIT_MS = 10000;
  const hasCrossTabWebLocks = () =>
    typeof navigator !== "undefined" &&
    Boolean(navigator.locks) &&
    typeof navigator.locks.request === "function";
  let credentialVersionSeed = 0;
  let binVersionSeed = 0;
  let selectRequestSeq = 0;
  const tokenCredentialVersions = new Map<string, number>();
  const tokenBinVersions = new Map<string, number>();
  const pendingBinRestoreBackups = new Map<
    string,
    {
      buffer: ArrayBuffer;
      binVersion: number;
      roleId: string | null;
      name: string;
      expectedToken: string;
      pausedForRoleVerification?: boolean;
    }
  >();
  let storeWriteQueue: Promise<unknown> = Promise.resolve();
  const inFlightBattleVersion = new Map<
    string,
    { client: unknown; socket: unknown; promise: Promise<number | null> }
  >();

  const readPersistedTokenState = (
    tokenId: string,
  ): { hasList: boolean; token: TokenData | null } => {
    if (typeof localStorage === "undefined" || !localStorage?.getItem) {
      return { hasList: false, token: null };
    }
    try {
      const raw = localStorage.getItem("gameTokens");
      if (!raw) return { hasList: false, token: null };
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return { hasList: false, token: null };
      const token =
        parsed.find((entry): entry is TokenData =>
          Boolean(entry && typeof entry === "object" && entry.id === tokenId),
        ) || null;
      return { hasList: true, token };
    } catch {
      return { hasList: false, token: null };
    }
  };

  const getCredentialVersion = (tokenId: string): number => {
    let version = tokenCredentialVersions.get(tokenId) || 0;
    const inMem = gameTokens.value.find((t) => t.id === tokenId);
    if (
      typeof inMem?.credentialVersion === "number" &&
      Number.isFinite(inMem.credentialVersion)
    ) {
      version = Math.max(version, inMem.credentialVersion);
    }
    const { token: persisted } = readPersistedTokenState(tokenId);
    if (
      typeof persisted?.credentialVersion === "number" &&
      Number.isFinite(persisted.credentialVersion)
    ) {
      version = Math.max(version, persisted.credentialVersion);
    }
    if (typeof localStorage !== "undefined" && localStorage?.getItem) {
      try {
        const rawVer = localStorage.getItem(
          `${CRED_VERSION_KEY_PREFIX}${tokenId}`,
        );
        const numeric = Number(rawVer);
        if (Number.isFinite(numeric) && numeric > 0) {
          version = Math.max(version, numeric);
        }
      } catch {
        // Ignore storage read errors.
      }
    }
    return version;
  };

  const bumpCredentialVersion = (tokenId: string) => {
    const current = getCredentialVersion(tokenId);
    const next = Math.max(current, credentialVersionSeed) + 1;
    credentialVersionSeed = next;
    tokenCredentialVersions.set(tokenId, next);
    if (typeof localStorage !== "undefined" && localStorage?.setItem) {
      try {
        localStorage.setItem(
          `${CRED_VERSION_KEY_PREFIX}${tokenId}`,
          String(next),
        );
      } catch {
        // Ignore storage write errors.
      }
    }
    return next;
  };

  const getBinVersion = (tokenId: string): number => {
    let version = tokenBinVersions.get(tokenId) || 0;
    const inMem = gameTokens.value.find((t) => t.id === tokenId);
    if (
      typeof inMem?.binVersion === "number" &&
      Number.isFinite(inMem.binVersion)
    ) {
      version = Math.max(version, inMem.binVersion);
    }
    const { token: persisted } = readPersistedTokenState(tokenId);
    if (
      typeof persisted?.binVersion === "number" &&
      Number.isFinite(persisted.binVersion)
    ) {
      version = Math.max(version, persisted.binVersion);
    }
    if (typeof localStorage !== "undefined" && localStorage?.getItem) {
      try {
        const rawVer = localStorage.getItem(
          `${BIN_VERSION_KEY_PREFIX}${tokenId}`,
        );
        const numeric = Number(rawVer);
        if (Number.isFinite(numeric) && numeric > 0) {
          version = Math.max(version, numeric);
        }
      } catch {
        // Ignore storage read errors.
      }
    }
    return version;
  };

  const bumpBinVersion = (tokenId: string) => {
    const current = getBinVersion(tokenId);
    const next = Math.max(current, binVersionSeed) + 1;
    binVersionSeed = next;
    tokenBinVersions.set(tokenId, next);
    if (typeof localStorage !== "undefined" && localStorage?.setItem) {
      try {
        localStorage.setItem(
          `${BIN_VERSION_KEY_PREFIX}${tokenId}`,
          String(next),
        );
      } catch {
        // Ignore storage write errors.
      }
    }
    return next;
  };

  const readStoredBinVersionRaw = (tokenId: string): string | null => {
    if (typeof localStorage === "undefined" || !localStorage?.getItem) {
      return null;
    }
    try {
      return localStorage.getItem(`${BIN_VERSION_KEY_PREFIX}${tokenId}`);
    } catch {
      return null;
    }
  };

  const restoreBinVersionState = (
    tokenId: string,
    previousMemVersion: number | undefined,
    previousSeed: number,
    previousStoredRaw: string | null,
  ) => {
    binVersionSeed = previousSeed;
    if (previousMemVersion === undefined) {
      tokenBinVersions.delete(tokenId);
    } else {
      tokenBinVersions.set(tokenId, previousMemVersion);
    }
    if (typeof localStorage !== "undefined") {
      try {
        const key = `${BIN_VERSION_KEY_PREFIX}${tokenId}`;
        if (previousStoredRaw === null) {
          localStorage.removeItem?.(key);
        } else {
          localStorage.setItem?.(key, previousStoredRaw);
        }
      } catch {
        // Ignore best-effort rollback errors on secondary version key.
      }
    }
  };

  const runWithStoreWriteLock = <T>(task: () => Promise<T>): Promise<T> => {
    const previous = storeWriteQueue;
    const next = previous.then(task, task);
    storeWriteQueue = next.then(
      () => {},
      () => {},
    );
    return next;
  };

  const withStoreWriteLease = async <T>(
    operation: (isActive: () => boolean) => Promise<T>,
    waitTimeoutMs = STORE_WRITE_LOCK_WAIT_MS,
  ): Promise<T> => {
    return runWithStoreWriteLock(async () => {
      if (typeof navigator === "undefined" || !navigator.locks?.request) {
        return operation(() => true);
      }
      let granted = false;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const abort = new AbortController();

      return await new Promise<T>((resolve, reject) => {
        let settled = false;
        const finishResolve = (value: T) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        };
        const finishReject = (error: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        };

        timer = setTimeout(() => {
          if (granted) return;
          timedOut = true;
          abort.abort();
          finishReject(new Error("等待跨标签页凭据提交锁超时"));
        }, waitTimeoutMs);

        Promise.resolve()
          .then(
            () =>
              navigator.locks.request(
                STORE_WRITE_LOCK_NAME,
                { signal: abort.signal },
                async () => {
                  if (timedOut) {
                    throw new Error("等待跨标签页凭据提交锁超时");
                  }
                  // Stop lock-wait timer immediately upon lock grant so slow I/O
                  // or post-commit BIN cleanup never falsely reports a wait timeout.
                  granted = true;
                  clearTimeout(timer);
                  return await operation(() => !timedOut);
                },
              ) as Promise<T>,
          )
          .then(finishResolve, (error) => {
            if (timedOut) {
              finishReject(new Error("等待跨标签页凭据提交锁超时"));
              return;
            }
            finishReject(error);
          });
      });
    });
  };

  interface CredentialBinStorage {
    getArrayBuffer?: (key: string) => Promise<ArrayBuffer | null>;
    getArrayBufferRecord?: (key: string) => Promise<{
      data: ArrayBuffer;
      updatedAtMs: number | null;
      credentialVersion: number | null;
      binVersion: number | null;
      binWriteToken: string | null;
    } | null>;
    storeArrayBuffer?: (
      key: string,
      data: ArrayBuffer,
      metadata?: Record<string, any>,
    ) => Promise<boolean>;
    storeArrayBufferIfMissing?: (
      key: string,
      data: ArrayBuffer,
      metadata?: Record<string, any>,
    ) => Promise<"stored" | "exists" | "error">;
    storeArrayBufferIfUnchanged?: (
      key: string,
      data: ArrayBuffer,
      expected?: Record<string, any>,
      metadata?: Record<string, any>,
    ) => Promise<"stored" | "changed" | "missing" | "error">;
    deleteArrayBuffer?: (key: string) => Promise<boolean>;
    deleteArrayBufferIfUnchanged?: (
      key: string,
      expected?: Record<string, any>,
    ) => Promise<"deleted" | "changed" | "missing" | "error">;
  }

  interface CommitCredentialOptions {
    updates: Partial<TokenData>;
    expectedVersion?: number;
    expectedToken?: string;
    expectedCreatedAt?: string;
    binData?: ArrayBuffer | null;
    expectedBinData?: ArrayBuffer;
    verifiedRole?: GameRoleVerification;
    binStorage?: CredentialBinStorage;
    deleteOldBinKey?: string | null;
    deleteOldBinWriteToken?: string | null;
    closeActiveConnection?: boolean;
    lockWaitTimeoutMs?: number;
  }

  interface CommitRoleUpsertOptions {
    role: Partial<TokenData> &
      Pick<TokenData, "name" | "token"> & {
        verifiedRole?: GameRoleVerification;
      };
    needsBin?: boolean;
    hasValidCombUser?: boolean;
    findExisting?: (
      tokens: TokenData[],
      selectedId: string,
    ) => TokenData | null;
    binStorage?: CredentialBinStorage;
    lockWaitTimeoutMs?: number;
  }

  const readStoredCredentialVersionRaw = (tokenId: string): string | null => {
    if (typeof localStorage === "undefined" || !localStorage?.getItem) {
      return null;
    }
    try {
      return localStorage.getItem(`${CRED_VERSION_KEY_PREFIX}${tokenId}`);
    } catch {
      return null;
    }
  };

  const restoreCredentialVersionState = (
    tokenId: string,
    previousMemVersion: number | undefined,
    previousSeed: number,
    previousStoredRaw: string | null,
  ) => {
    credentialVersionSeed = previousSeed;
    if (previousMemVersion === undefined) {
      tokenCredentialVersions.delete(tokenId);
    } else {
      tokenCredentialVersions.set(tokenId, previousMemVersion);
    }
    if (typeof localStorage !== "undefined") {
      try {
        const key = `${CRED_VERSION_KEY_PREFIX}${tokenId}`;
        if (previousStoredRaw === null) {
          localStorage.removeItem?.(key);
        } else {
          localStorage.setItem?.(key, previousStoredRaw);
        }
      } catch {
        // Ignore best-effort rollback errors on secondary version key.
      }
    }
  };

  const findMatchingTokenInList = (
    tokens: TokenData[],
    role: Partial<TokenData>,
    selectedId: string,
  ): TokenData | null => {
    if (role.id) {
      const byId = tokens.find((token) => token.id === role.id);
      if (byId) return byId;
    }
    const targetRoleId = normalizeRoleId(role.roleId);
    if (!targetRoleId) return null;
    const sameRoleTokens = tokens.filter(
      (token) => normalizeRoleId(token.roleId) === targetRoleId,
    );
    if (sameRoleTokens.length === 0) return null;
    if (sameRoleTokens.length === 1) return sameRoleTokens[0] || null;
    const selectedMatch = sameRoleTokens.find(
      (token) => selectedId && token.id === selectedId,
    );
    if (selectedMatch) return selectedMatch;
    const serverMatch = sameRoleTokens.find(
      (token) => role.server && token.server === role.server,
    );
    return serverMatch || sameRoleTokens[0] || null;
  };

  const verifiedGameRoles = new WeakSet<GameRoleVerification>();
  const incomingRoleId = (token: string, verified?: GameRoleVerification) =>
    verified?.token === token && verifiedGameRoles.has(verified)
      ? verified.roleId
      : extractRoleIdFromSessionToken(token);

  const applyTokenUpdate = (
    tokenId: string,
    updates: Partial<TokenData>,
    options: { bumpBin?: boolean; verifiedRole?: GameRoleVerification } = {},
  ):
    | { ok: true; token: TokenData; binRestorePaused?: boolean }
    | {
        ok: false;
        reason: "token_missing" | "storage_write_failed" | "role_mismatch";
        error?: unknown;
      } => {
    syncGameTokensFromStorage();
    const index = gameTokens.value.findIndex((token) => token.id === tokenId);
    const existing = gameTokens.value[index];
    if (index === -1 || !existing) {
      return { ok: false, reason: "token_missing" };
    }

    const tokenChanged =
      typeof updates.token === "string" && updates.token !== existing.token;
    const existingBackupBeforeUpdate = pendingBinRestoreBackups.get(tokenId);
    const targetRoleId =
      normalizeRoleId(existing.roleId) ||
      existingBackupBeforeUpdate?.roleId ||
      null;
    const parsedIncomingRoleId = tokenChanged
      ? incomingRoleId(updates.token!, options.verifiedRole)
      : null;
    const explicitIncomingRoleId = normalizeRoleId(updates.roleId);
    if (tokenChanged && targetRoleId) {
      if (
        (parsedIncomingRoleId && parsedIncomingRoleId !== targetRoleId) ||
        (explicitIncomingRoleId &&
          explicitIncomingRoleId !== targetRoleId &&
          !options.bumpBin)
      ) {
        return { ok: false, reason: "role_mismatch" };
      }
    }

    const previousExisting = { ...existing };
    const previousMemVersion = tokenCredentialVersions.get(tokenId);
    const previousSeed = credentialVersionSeed;
    const previousStoredVer = readStoredCredentialVersionRaw(tokenId);
    const previousMemBinVersion = tokenBinVersions.get(tokenId);
    const previousBinSeed = binVersionSeed;
    const previousStoredBinVer = readStoredBinVersionRaw(tokenId);

    const touchesCredential = Object.keys(updates).some((key) =>
      CREDENTIAL_UPDATE_KEYS.has(key),
    );
    const nextCredentialVersion = touchesCredential
      ? bumpCredentialVersion(tokenId)
      : existing.credentialVersion;
    const nextBinVersion = options.bumpBin
      ? bumpBinVersion(tokenId)
      : existing.binVersion;
    const nextToken: TokenData = {
      ...existing,
      ...updates,
      ...(nextCredentialVersion !== undefined
        ? { credentialVersion: nextCredentialVersion }
        : {}),
      ...(nextBinVersion !== undefined ? { binVersion: nextBinVersion } : {}),
      updatedAt: new Date().toISOString(),
    };
    withLocalGameTokensWrite(() => {
      gameTokens.value[index] = nextToken;
    });

    const persisted = persistGameTokensToStorage();
    if (!persisted.ok) {
      withLocalGameTokensWrite(() => {
        gameTokens.value[index] = previousExisting;
      });
      restoreCredentialVersionState(
        tokenId,
        previousMemVersion,
        previousSeed,
        previousStoredVer,
      );
      restoreBinVersionState(
        tokenId,
        previousMemBinVersion,
        previousBinSeed,
        previousStoredBinVer,
      );
      return {
        ok: false,
        reason: "storage_write_failed",
        error: persisted.error,
      };
    }
    let binRestorePaused = false;
    if (options.bumpBin) {
      pendingBinRestoreBackups.delete(tokenId);
    } else {
      const existingBackup = pendingBinRestoreBackups.get(tokenId);
      if (existingBackup) {
        const nextRoleId = normalizeRoleId(nextToken.roleId);
        if (
          existingBackup.roleId &&
          nextRoleId &&
          nextRoleId !== existingBackup.roleId
        ) {
          pendingBinRestoreBackups.delete(tokenId);
        } else if (tokenChanged) {
          const confirmedRoleId =
            parsedIncomingRoleId || explicitIncomingRoleId;
          if (
            existingBackup.roleId &&
            confirmedRoleId &&
            confirmedRoleId === existingBackup.roleId
          ) {
            existingBackup.pausedForRoleVerification = false;
            existingBackup.expectedToken = nextToken.token;
          } else {
            existingBackup.pausedForRoleVerification = true;
            binRestorePaused = true;
          }
        } else if (
          existingBackup.roleId &&
          explicitIncomingRoleId &&
          explicitIncomingRoleId === existingBackup.roleId &&
          nextToken.token === existingBackup.expectedToken
        ) {
          existingBackup.pausedForRoleVerification = false;
        }
      }
    }
    return {
      ok: true,
      token: nextToken,
      ...(binRestorePaused ? { binRestorePaused: true } : {}),
    };
  };

  const executeCredentialUpdateLocked = async (
    tokenId: string,
    options: CommitCredentialOptions,
    isActive: () => boolean,
  ) => {
    const checkCommitValidity = () => {
      if (!isActive()) {
        return { ok: false as const, stale: true, reason: "stale" as const };
      }
      syncGameTokensFromStorage();
      const latest = gameTokens.value.find((t) => t.id === tokenId);
      if (!latest) {
        return {
          ok: false as const,
          stale: false,
          reason: "token_missing" as const,
        };
      }
      if (
        typeof options.updates.token === "string" &&
        options.updates.token !== latest.token
      ) {
        const targetRoleId =
          normalizeRoleId(latest.roleId) ||
          pendingBinRestoreBackups.get(tokenId)?.roleId ||
          null;
        const parsedIncomingRoleId = incomingRoleId(
          options.updates.token,
          options.verifiedRole,
        );
        const explicitIncomingRoleId = normalizeRoleId(options.updates.roleId);
        if (
          targetRoleId &&
          ((parsedIncomingRoleId && parsedIncomingRoleId !== targetRoleId) ||
            (explicitIncomingRoleId &&
              explicitIncomingRoleId !== targetRoleId &&
              !options.binData))
        ) {
          return {
            ok: false as const,
            stale: false,
            reason: "role_mismatch" as const,
            message: "新 Token 对应的角色与当前账号不一致，请单独导入为新账号",
          };
        }
      }
      if (options.expectedVersion !== undefined) {
        const { hasList, token: persisted } = readPersistedTokenState(tokenId);
        if (hasList && !persisted) {
          return {
            ok: false as const,
            stale: true,
            reason: "token_missing" as const,
          };
        }
        const versionMismatch =
          getCredentialVersion(tokenId) !== options.expectedVersion;
        const tokenMismatch =
          options.expectedToken !== undefined &&
          (latest.token !== options.expectedToken ||
            (persisted !== null && persisted.token !== options.expectedToken));
        const createdAtMismatch =
          Boolean(options.expectedCreatedAt) &&
          (latest.createdAt !== options.expectedCreatedAt ||
            (persisted !== null &&
              persisted.createdAt !== options.expectedCreatedAt));
        if (versionMismatch || tokenMismatch || createdAtMismatch) {
          return {
            ok: false as const,
            stale: true,
            reason: "stale" as const,
          };
        }
      }
      return { ok: true as const };
    };

    const initialCheck = checkCommitValidity();
    if (!initialCheck.ok) {
      return {
        committed: false as const,
        stale: initialCheck.stale,
        reason: initialCheck.reason,
        ...("message" in initialCheck && initialCheck.message
          ? { message: initialCheck.message }
          : {}),
      };
    }

    const storage: CredentialBinStorage = options.binStorage ?? {
      getArrayBuffer,
      getArrayBufferRecord,
      storeArrayBuffer,
      storeArrayBufferIfMissing,
      storeArrayBufferIfUnchanged,
      deleteArrayBuffer,
      deleteArrayBufferIfUnchanged,
    };
    const startCredVersion = getCredentialVersion(tokenId);
    const startBinVersion = getBinVersion(tokenId);
    let binWritten = false;
    let writtenBinToken: string | null = null;
    let hadPreviousRecord = false;
    let previousBin: ArrayBuffer | null = null;
    let previousBinCredVersion: number | null = null;
    let previousBinVer: number | null = null;
    let previousBinWriteToken: string | null = null;

    const rollbackBin = async (): Promise<boolean> => {
      if (!binWritten) return true;
      syncGameTokensFromStorage();
      const { hasList, token: persisted } = readPersistedTokenState(tokenId);
      const stillExistsInMem = gameTokens.value.some((t) => t.id === tokenId);
      const stillExists = stillExistsInMem && (!hasList || persisted !== null);
      const binVersionAdvanced = getBinVersion(tokenId) !== startBinVersion;
      const versionAdvanced =
        getCredentialVersion(tokenId) !== startCredVersion ||
        binVersionAdvanced;
      try {
        if (!stillExists || !previousBin) {
          if (
            writtenBinToken &&
            typeof storage.deleteArrayBufferIfUnchanged === "function"
          ) {
            const deleteStatus = await storage.deleteArrayBufferIfUnchanged(
              tokenId,
              { expectedBinWriteToken: writtenBinToken },
            );
            return (
              deleteStatus === "deleted" ||
              deleteStatus === "missing" ||
              deleteStatus === "changed"
            );
          }
          if (!hasCrossTabWebLocks() && versionAdvanced) {
            return true;
          }
          if (typeof storage.deleteArrayBuffer === "function") {
            const deleted = await storage.deleteArrayBuffer(tokenId);
            return deleted !== false;
          }
          return false;
        }
        if (!hasCrossTabWebLocks() && binVersionAdvanced) {
          return true;
        }
        const restoreMeta = {
          credentialVersion: previousBinCredVersion ?? startCredVersion,
          binVersion: previousBinVer ?? startBinVersion,
        };
        if (
          writtenBinToken &&
          typeof storage.storeArrayBufferIfUnchanged === "function"
        ) {
          const replaceStatus = await storage.storeArrayBufferIfUnchanged(
            tokenId,
            previousBin,
            { expectedBinWriteToken: writtenBinToken },
            restoreMeta,
          );
          return (
            replaceStatus === "stored" ||
            replaceStatus === "changed" ||
            replaceStatus === "missing"
          );
        }
        if (!hasCrossTabWebLocks() && versionAdvanced) {
          return true;
        }
        if (typeof storage.storeArrayBuffer === "function") {
          const restored = await storage.storeArrayBuffer(
            tokenId,
            previousBin,
            restoreMeta,
          );
          return Boolean(restored);
        }
        return false;
      } catch (rollbackError) {
        wsLogger.error(`回滚旧 BIN 凭据失败 [${tokenId}]:`, rollbackError);
        return false;
      }
    };

    if (options.binData) {
      if (
        (typeof storage.getArrayBuffer !== "function" &&
          typeof storage.getArrayBufferRecord !== "function") ||
        typeof storage.storeArrayBuffer !== "function" ||
        (options.expectedBinData &&
          typeof storage.storeArrayBufferIfUnchanged !== "function")
      ) {
        return {
          committed: false as const,
          stale: false,
          reason: "bin_write_failed" as const,
          binRolledBack: true,
        };
      }
      if (typeof storage.getArrayBufferRecord === "function") {
        const previousRecord = await storage.getArrayBufferRecord(tokenId);
        hadPreviousRecord = Boolean(previousRecord);
        previousBin = previousRecord?.data ?? null;
        previousBinCredVersion = previousRecord?.credentialVersion ?? null;
        previousBinVer = previousRecord?.binVersion ?? null;
        previousBinWriteToken = previousRecord?.binWriteToken ?? null;
      } else if (typeof storage.getArrayBuffer === "function") {
        previousBin = await storage.getArrayBuffer(tokenId);
        hadPreviousRecord = Boolean(previousBin);
      }
      const beforeWriteCheck = checkCommitValidity();
      if (options.expectedBinData && !hadPreviousRecord) {
        return {
          committed: false as const,
          stale: true,
          reason: "stale" as const,
        };
      }
      if (!beforeWriteCheck.ok) {
        return {
          committed: false as const,
          stale: beforeWriteCheck.stale,
          reason: beforeWriteCheck.reason,
          binRolledBack: true,
          ...("message" in beforeWriteCheck && beforeWriteCheck.message
            ? { message: beforeWriteCheck.message }
            : {}),
        };
      }
      const nextCredVersion =
        Math.max(getCredentialVersion(tokenId), credentialVersionSeed) + 1;
      const nextBinVersion =
        Math.max(getBinVersion(tokenId), binVersionSeed) + 1;
      writtenBinToken = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      const nextMeta = {
        credentialVersion: nextCredVersion,
        binVersion: nextBinVersion,
        binWriteToken: writtenBinToken,
      };
      let saved = false;
      if (
        (options.expectedBinData || !hasCrossTabWebLocks()) &&
        hadPreviousRecord &&
        typeof storage.storeArrayBufferIfUnchanged === "function"
      ) {
        const casStatus = await storage.storeArrayBufferIfUnchanged(
          tokenId,
          options.binData,
          {
            expectedBinWriteToken: previousBinWriteToken,
            ...(options.expectedBinData
              ? { expectedData: options.expectedBinData }
              : {}),
            ...(options.expectedVersion !== undefined
              ? {
                  maxExpectedCredentialVersion: startCredVersion,
                  maxExpectedBinVersion: startBinVersion,
                }
              : {}),
          },
          nextMeta,
        );
        if (casStatus === "changed" || casStatus === "missing") {
          return {
            committed: false as const,
            stale: true,
            reason: "stale" as const,
            binRolledBack: true,
          };
        }
        saved = casStatus === "stored";
      } else if (
        !hasCrossTabWebLocks() &&
        !hadPreviousRecord &&
        typeof storage.storeArrayBufferIfMissing === "function"
      ) {
        const casStatus = await storage.storeArrayBufferIfMissing(
          tokenId,
          options.binData,
          nextMeta,
        );
        if (casStatus === "exists") {
          return {
            committed: false as const,
            stale: true,
            reason: "stale" as const,
            binRolledBack: true,
          };
        }
        saved = casStatus === "stored";
      } else {
        saved = await storage.storeArrayBuffer(
          tokenId,
          options.binData,
          nextMeta,
        );
      }
      if (!saved) {
        return {
          committed: false as const,
          stale: false,
          reason: "bin_write_failed" as const,
          binRolledBack: true,
        };
      }
      binWritten = true;

      // Re-verify credential version right before committing token metadata
      // in case a concurrent write updated or deleted the token during IndexedDB I/O.
      const afterWriteCheck = checkCommitValidity();
      if (!afterWriteCheck.ok) {
        const binRolledBack = await rollbackBin();
        return {
          committed: false as const,
          stale: afterWriteCheck.stale,
          reason: afterWriteCheck.reason,
          binRolledBack,
          ...("message" in afterWriteCheck && afterWriteCheck.message
            ? { message: afterWriteCheck.message }
            : {}),
        };
      }
    }

    const applyResult = applyTokenUpdate(tokenId, options.updates, {
      bumpBin: binWritten,
      verifiedRole: options.verifiedRole,
    });
    if (!applyResult.ok) {
      const binRolledBack = await rollbackBin();
      return {
        committed: false as const,
        stale: false,
        reason: applyResult.reason,
        binRolledBack,
        ...(applyResult.reason === "role_mismatch"
          ? {
              message:
                "新 Token 对应的角色与当前账号不一致，请单独导入为新账号",
            }
          : {}),
        ...(applyResult.reason === "storage_write_failed"
          ? { error: applyResult.error }
          : {}),
      };
    }

    if (options.deleteOldBinKey && options.deleteOldBinKey !== tokenId) {
      try {
        if (
          options.deleteOldBinWriteToken !== undefined &&
          typeof storage.deleteArrayBufferIfUnchanged === "function"
        ) {
          await storage.deleteArrayBufferIfUnchanged(options.deleteOldBinKey, {
            expectedBinWriteToken: options.deleteOldBinWriteToken,
          });
        } else if (typeof storage.deleteArrayBuffer === "function") {
          await storage.deleteArrayBuffer(options.deleteOldBinKey);
        }
      } catch (cleanupError) {
        wsLogger.warn(
          `清理旧 BIN 键失败 [${options.deleteOldBinKey}]:`,
          cleanupError,
        );
      }
    }

    if (binWritten) {
      pendingBinRestoreBackups.delete(tokenId);
    }

    if (options.closeActiveConnection) {
      const status = getWebSocketStatus(tokenId);
      if (status !== "disconnected") {
        closeWebSocketConnection(tokenId);
      } else if (shouldKeepRecovering(tokenId)) {
        connectionRecovery.schedule(tokenId, { reset: true, immediate: true });
      }
    }

    return {
      committed: true as const,
      stale: false,
      reason: null,
      token: applyResult.token,
      ...(applyResult.binRestorePaused ? { binRestorePaused: true } : {}),
    };
  };

  /**
   * Atomically serialize BIN writes and whole-list token persistence across
   * tabs (store-wide Web Lock + sync-from-storage merge + persistent
   * credentialVersion), re-checking version before and after async IndexedDB
   * writes.
   */
  const commitCredentialUpdate = async (
    tokenId: string,
    options: CommitCredentialOptions,
  ) => {
    return withStoreWriteLease(
      (isActive) => executeCredentialUpdateLocked(tokenId, options, isActive),
      options.lockWaitTimeoutMs,
    );
  };

  /**
   * Atomically match an imported role against the latest persisted account list
   * and either update it in place or append a new account within a single
   * store-wide cross-tab Web Lock.
   */
  const commitRoleUpsert = async (options: CommitRoleUpsertOptions) => {
    return withStoreWriteLease(async (isActive) => {
      syncGameTokensFromStorage();
      const { verifiedRole, ...role } = options.role;
      const needsBin = Boolean(options.needsBin);
      const storage: CredentialBinStorage = options.binStorage ?? {
        getArrayBuffer,
        getArrayBufferRecord,
        storeArrayBuffer,
        storeArrayBufferIfMissing,
        storeArrayBufferIfUnchanged,
        deleteArrayBuffer,
        deleteArrayBufferIfUnchanged,
      };
      const existing = options.findExisting
        ? options.findExisting(gameTokens.value, selectedTokenId.value)
        : findMatchingTokenInList(
            gameTokens.value,
            role,
            selectedTokenId.value,
          );
      if (verifiedRole) {
        const observed = incomingRoleId(role.token, verifiedRole);
        const existingRoleId = normalizeRoleId(existing?.roleId);
        if (
          !observed ||
          observed !== normalizeRoleId(role.roleId) ||
          (existingRoleId && observed !== existingRoleId)
        ) {
          return {
            committed: false as const,
            stale: false,
            status: existing ? ("updated" as const) : ("added" as const),
            reason: "role_mismatch" as const,
            message: "确认的游戏角色与当前账号不一致，已保留原凭据",
          };
        }
      }

      if (existing) {
        let freshBin: ArrayBuffer | null = null;
        let tempBinKey: string | null = null;
        let tempBinWriteToken: string | null | undefined;

        if (needsBin) {
          if (
            !role.id ||
            (typeof storage.getArrayBuffer !== "function" &&
              typeof storage.getArrayBufferRecord !== "function") ||
            typeof storage.storeArrayBuffer !== "function"
          ) {
            return {
              committed: false,
              stale: false,
              status: "updated" as const,
              reason: "bin_storage_unavailable" as const,
            };
          }
          if (typeof storage.getArrayBufferRecord === "function") {
            const tempRecord = await storage.getArrayBufferRecord(role.id);
            freshBin = tempRecord?.data ?? null;
            tempBinWriteToken = tempRecord?.binWriteToken ?? null;
          } else if (typeof storage.getArrayBuffer === "function") {
            freshBin = await storage.getArrayBuffer(role.id);
          }
          if (
            !freshBin ||
            (freshBin instanceof ArrayBuffer && freshBin.byteLength === 0)
          ) {
            return {
              committed: false,
              stale: false,
              status: "updated" as const,
              reason: "bin_missing" as const,
            };
          }
          if (existing.id !== role.id) {
            tempBinKey = role.id;
          }
        }

        const updates: Partial<TokenData> = {
          token: role.token,
          name: existing.name || role.name,
          server: role.server || existing.server,
          roleId: role.roleId ?? existing.roleId,
          serverId: role.serverId ?? existing.serverId,
          roleIndex: role.roleIndex ?? existing.roleIndex,
          wsUrl: role.wsUrl || existing.wsUrl,
          importMethod: role.importMethod || existing.importMethod,
          combUser: options.hasValidCombUser ? (role.combUser ?? null) : null,
          lastRefreshed: Date.now(),
          upgradedToPermanent: true,
        };

        const commit = await executeCredentialUpdateLocked(
          existing.id,
          {
            updates,
            verifiedRole,
            binData: needsBin ? freshBin : null,
            binStorage: storage,
            deleteOldBinKey: tempBinKey,
            deleteOldBinWriteToken: tempBinWriteToken,
            closeActiveConnection: true,
          },
          isActive,
        );
        return {
          ...commit,
          status: "updated" as const,
          tokenId: existing.id,
        };
      }

      if (needsBin) {
        if (!role.id || typeof storage.getArrayBuffer !== "function") {
          return {
            committed: false,
            stale: false,
            status: "added" as const,
            reason: "bin_storage_unavailable" as const,
          };
        }
        const freshBin = await storage.getArrayBuffer(role.id);
        if (
          !freshBin ||
          (freshBin instanceof ArrayBuffer && freshBin.byteLength === 0)
        ) {
          return {
            committed: false,
            stale: false,
            status: "added" as const,
            reason: "bin_missing" as const,
          };
        }
      }

      const added = applyAddToken({ ...role });
      if (!added.ok) {
        return {
          committed: false,
          stale: false,
          status: "added" as const,
          reason: added.reason,
          error: added.error,
        };
      }
      return {
        committed: true,
        stale: false,
        reason: null,
        status: "added" as const,
        tokenId: added.token.id,
        token: added.token,
      };
    }, options.lockWaitTimeoutMs);
  };

  const commitNewToken = async (
    tokenData: Partial<TokenData> & Pick<TokenData, "name" | "token">,
  ) => {
    return withStoreWriteLease(async () => {
      syncGameTokensFromStorage();
      if (tokenData.id) {
        const existing = gameTokens.value.find(
          (token) => token.id === tokenData.id,
        );
        if (existing) {
          const updated = applyTokenUpdate(existing.id, tokenData);
          if (!updated.ok) {
            throw new Error("保存账号列表到本地存储失败（可能存储空间不足）");
          }
          return updated.token;
        }
      }
      const created = applyAddToken(tokenData);
      if (!created.ok) {
        throw new Error("保存账号列表到本地存储失败（可能存储空间不足）");
      }
      return created.token;
    });
  };

  const reorderTokens = async (orderedIds: string[]) => {
    return withStoreWriteLease(async () => {
      syncGameTokensFromStorage();
      const previousTokens = [...gameTokens.value];
      const byId = new Map(gameTokens.value.map((token) => [token.id, token]));
      const reordered: TokenData[] = [];
      for (const id of orderedIds) {
        const found = byId.get(id);
        if (found) {
          reordered.push(found);
          byId.delete(id);
        }
      }
      for (const remaining of byId.values()) {
        reordered.push(remaining);
      }
      withLocalGameTokensWrite(() => {
        gameTokens.value = reordered;
      });
      const persisted = persistGameTokensToStorage();
      if (!persisted.ok) {
        withLocalGameTokensWrite(() => {
          gameTokens.value = previousTokens;
        });
        throw new Error("保存账号顺序失败：浏览器本地存储空间不足或不可写");
      }
      return reordered;
    });
  };

  /**
   * Merge token metadata without replacing unrelated stored fields.
   * @param {string} tokenId Existing token identity.
   * @param {Partial<TokenData>} updates Fields to merge.
   * @returns {boolean} Whether the token was found and updated.
   */
  const updateToken = (tokenId: string, updates: Partial<TokenData>) => {
    return applyTokenUpdate(tokenId, updates).ok;
  };

  const commitMetadataUpdate = async (
    tokenId: string,
    updates: Partial<TokenData>,
    options: { lockWaitTimeoutMs?: number } = {},
  ): Promise<boolean> => {
    try {
      return await withStoreWriteLease(async () => {
        syncGameTokensFromStorage();
        return applyTokenUpdate(tokenId, updates).ok;
      }, options.lockWaitTimeoutMs);
    } catch (error) {
      wsLogger.warn(`更新账号元信息等待锁失败 [${tokenId}]:`, error);
      return false;
    }
  };

  // A newly imported token can change, but the game role ID remains stable.
  const resolveActualTokenString = (rawToken: string): string => {
    const parsed = parseBase64Token(rawToken);
    return parsed.success ? parsed.data.actualToken : rawToken;
  };

  const rememberRoleId = (
    tokenId: string,
    role: any,
    sourceActualToken?: string | null,
  ) => {
    const roleId = role?.roleId;
    const identity = normalizeRoleId(roleId);
    if (!identity) return;
    syncGameTokensFromStorage();
    const token = gameTokens.value.find((item) => item.id === tokenId);
    if (!token) return;
    // Ignore responses arriving from an outdated WebSocket whose token no longer
    // matches the account's current token (e.g., right after editing Token).
    if (
      sourceActualToken &&
      resolveActualTokenString(token.token) !== sourceActualToken
    ) {
      return;
    }
    const backup = pendingBinRestoreBackups.get(tokenId);
    if (backup) {
      if (backup.roleId && identity !== backup.roleId) {
        pendingBinRestoreBackups.delete(tokenId);
      } else if (backup.roleId && identity === backup.roleId) {
        backup.pausedForRoleVerification = false;
        backup.expectedToken = token.token;
      } else if (
        !backup.roleId &&
        !backup.pausedForRoleVerification &&
        token.token === backup.expectedToken
      ) {
        backup.roleId = identity;
      }
      // When backup.roleId is null AND pausedForRoleVerification is true, we never
      // knew which role the old BIN belonged to, so any server roleId from the new
      // token cannot prove a match -> keep paused until replaced or deleted.
    }
    if (normalizeRoleId(token.roleId) !== identity) {
      commitMetadataUpdate(tokenId, { roleId }).catch((error) => {
        wsLogger.warn(`保存角色 ID 失败 [${tokenId}]:`, error);
      });
    }
  };

  interface TokenDeletionResult {
    ok: boolean;
    listCleared: boolean;
    binCleared: boolean;
    retryable: boolean;
    reason:
      | "storage_write_failed"
      | "bin_delete_failed"
      | "bin_restore_failed"
      | "lock_timeout"
      | null;
    skipped?: boolean;
    message?: string;
  }

  interface RemoveTokenOptions {
    shouldDelete?: (latestToken: TokenData) => boolean;
    lockWaitTimeoutMs?: number;
  }

  const listLocalStorageKeys = (): string[] => {
    if (typeof localStorage === "undefined") return [];
    const keys = new Set<string>();
    try {
      Object.keys(localStorage).forEach((key) => keys.add(key));
    } catch {
      // Ignore non-enumerable storage proxies.
    }
    try {
      const len = Number(localStorage.length || 0);
      for (let i = 0; i < len; i += 1) {
        const key = localStorage.key?.(i);
        if (typeof key === "string") {
          keys.add(key);
        }
      }
    } catch {
      // Ignore storage implementations without key().
    }
    return Array.from(keys);
  };

  const readLiveActiveConnections = (): Record<
    string,
    CrossTabConnectionState
  > => {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem("activeConnections");
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return { ...parsed };
          }
        } catch {
          // Fall back to in-memory copy when stored JSON is malformed.
        }
      }
    }
    return { ...(activeConnections.value || {}) };
  };

  const snapshotLiveActiveConnectionJson = (tokenId: string): string | null => {
    const entry = readLiveActiveConnections()[tokenId];
    if (!entry) return null;
    try {
      return JSON.stringify(entry);
    } catch {
      return null;
    }
  };

  const writeActiveConnections = (
    next: Record<string, CrossTabConnectionState>,
  ) => {
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.setItem("activeConnections", JSON.stringify(next));
      } catch {
        // Ignore storage write errors on advisory activeConnections map.
      }
    }
    activeConnections.value = next;
  };

  const pruneActiveConnections = (
    shouldDeleteEntry: (
      tokenId: string,
      entry: CrossTabConnectionState,
    ) => boolean,
  ) => {
    const live = readLiveActiveConnections();
    let changed = false;
    Object.keys(live).forEach((id) => {
      const entry = live[id];
      if (entry && shouldDeleteEntry(id, entry)) {
        delete live[id];
        changed = true;
      }
    });
    if (changed) {
      writeActiveConnections(live);
    }
  };

  const removeOwnOrStaleWsLease = (
    tokenId: string,
    capturedRaw: string | null,
    capturedActiveJson: string | null = null,
  ) => {
    // If this tab already opened a brand-new local connection for tokenId
    // after lock release, never remove its active lease.
    if (wsConnections.value[tokenId]) {
      return;
    }

    const matchesOwnedOrCapturedActive = (
      entry: CrossTabConnectionState | undefined,
    ) => {
      if (!entry) return false;
      if (capturedActiveJson !== null) {
        try {
          if (JSON.stringify(entry) === capturedActiveJson) {
            return true;
          }
        } catch {
          // Ignore non-serializable entries.
        }
      }
      return (
        entry.sessionId === currentSessionId &&
        (entry.action === "disconnected" || entry.action === "disconnecting")
      );
    };

    pruneActiveConnections(
      (id, entry) => id === tokenId && matchesOwnedOrCapturedActive(entry),
    );

    Object.keys(connectionLocks.value).forEach((lockKey) => {
      if (
        lockKey.startsWith(`${tokenId}_`) &&
        connectionLocks.value[lockKey]?.sessionId === currentSessionId
      ) {
        delete connectionLocks.value[lockKey];
      }
    });
    if (typeof localStorage !== "undefined") {
      const key = `ws_connection_${tokenId}`;
      const currentRaw = localStorage.getItem(key);
      if (currentRaw === null) return;
      if (capturedRaw !== null && currentRaw === capturedRaw) {
        localStorage.removeItem(key);
        return;
      }
      try {
        const parsed = JSON.parse(currentRaw);
        if (
          parsed?.sessionId === currentSessionId &&
          (parsed?.action === "disconnected" ||
            parsed?.action === "disconnecting")
        ) {
          localStorage.removeItem(key);
        }
      } catch {
        // Leave non-JSON or unrecognized foreign entries untouched.
      }
    }
  };

  /**
   * Remove token metadata, its active connection and associated persisted BIN data.
   * Acquires the store-wide write lock before mutating selection or closing connections
   * so lock-wait timeouts or skipped predicates leave live state intact.
   * @param {string} tokenId Token to remove.
   * @param {RemoveTokenOptions} [options] Optional lock-time predicate and wait timeout.
   * @returns {Promise<TokenDeletionResult>} Structured deletion outcome across localStorage and IndexedDB.
   */
  const removeToken = async (
    tokenId: string,
    options: RemoveTokenOptions = {},
  ): Promise<TokenDeletionResult> => {
    let hadOpenConnection = false;
    let capturedConnection: Partial<WebSocketConnection> | undefined;
    let capturedWsLease: string | null = null;
    let capturedActiveJson: string | null = null;
    let deletionOutcome: TokenDeletionResult;
    try {
      deletionOutcome = await withStoreWriteLease<TokenDeletionResult>(
        async () => {
          syncGameTokensFromStorage();
          const latestToken = gameTokens.value.find(
            (token) => token.id === tokenId,
          );
          if (!latestToken) {
            return {
              ok: true,
              listCleared: true,
              binCleared: true,
              retryable: false,
              reason: null,
              skipped: true,
            };
          }
          if (options.shouldDelete && !options.shouldDelete(latestToken)) {
            return {
              ok: true,
              listCleared: false,
              binCleared: false,
              retryable: false,
              reason: null,
              skipped: true,
            };
          }

          const startCredentialVersion = getCredentialVersion(tokenId);
          const startBinVersion = getBinVersion(tokenId);
          const previousMemVersion = tokenCredentialVersions.get(tokenId);
          const previousSeed = credentialVersionSeed;
          const previousStoredVer = readStoredCredentialVersionRaw(tokenId);
          const previousMemBinVersion = tokenBinVersions.get(tokenId);
          const previousBinSeed = binVersionSeed;
          const previousStoredBinVer = readStoredBinVersionRaw(tokenId);

          // Probe localStorage writability with the unchanged list BEFORE
          // touching IndexedDB or broadcasting any removal to other tabs.
          const storageProbe = verifyGameTokensStorageWritable();
          if (!storageProbe.ok) {
            return {
              ok: false,
              listCleared: false,
              binCleared: false,
              retryable: true,
              reason: "storage_write_failed",
              message:
                "删除失败：写入浏览器本地存储失败，已保留原账号与 BIN 凭据，请重试",
            };
          }

          // Backup and delete BIN in IndexedDB BEFORE publishing the removed
          // list to localStorage so an IndexedDB failure never sends a premature
          // cross-tab removal event that tears down other tabs' live state.
          resetStaleIdbError();
          let previousBin: ArrayBuffer | null = null;
          let previousBinUpdatedAtMs: number | null | undefined;
          let previousBinCredentialVersion: number | null = null;
          let previousBinVersion: number | null = null;
          let previousBinWriteToken: string | null | undefined;
          let backupThrew = false;
          try {
            if (typeof getArrayBufferRecord === "function") {
              const record = await getArrayBufferRecord(tokenId);
              if (record) {
                previousBin = record.data;
                previousBinUpdatedAtMs = record.updatedAtMs;
                previousBinCredentialVersion = record.credentialVersion;
                previousBinVersion = record.binVersion;
                previousBinWriteToken = record.binWriteToken;
              }
            } else {
              previousBin = await getArrayBuffer(tokenId);
            }
          } catch {
            backupThrew = true;
            previousBin = null;
          }

          if (backupThrew || hasIdbError()) {
            return {
              ok: false,
              listCleared: false,
              binCleared: false,
              retryable: true,
              reason: "bin_delete_failed",
              message:
                "删除失败：清理本地 BIN 凭据失败，已保留原账号以便关闭其他标签页后重试",
            };
          }

          // If the BIN currently in IndexedDB already carries a credential/BIN version
          // newer than the committed account record (an in-flight re-login in another tab
          // that wrote NEW_BIN before persisting gameTokens), skip cleanup immediately so
          // we never treat the uncommitted NEW_BIN as the expected version to delete.
          const binHasNewerUncommittedVersion =
            (previousBinCredentialVersion !== null &&
              previousBinCredentialVersion > startCredentialVersion) ||
            (previousBinVersion !== null &&
              previousBinVersion > startBinVersion);
          if (options.shouldDelete && binHasNewerUncommittedVersion) {
            return {
              ok: true,
              listCleared: false,
              binCleared: false,
              retryable: false,
              reason: null,
              skipped: true,
            };
          }

          // Re-verify predicate AND versions BEFORE deleting BIN in case another tab
          // refreshed lastUsed, upgraded, or re-logged in while reading BIN.
          syncGameTokensFromStorage();
          const latestBeforeBinDelete = gameTokens.value.find(
            (token) => token.id === tokenId,
          );
          if (!latestBeforeBinDelete) {
            return {
              ok: true,
              listCleared: true,
              binCleared: true,
              retryable: false,
              reason: null,
              skipped: true,
            };
          }
          if (
            options.shouldDelete &&
            (!options.shouldDelete(latestBeforeBinDelete) ||
              getCredentialVersion(tokenId) !== startCredentialVersion ||
              getBinVersion(tokenId) !== startBinVersion)
          ) {
            return {
              ok: true,
              listCleared: false,
              binCleared: false,
              retryable: false,
              reason: null,
              skipped: true,
            };
          }

          let binCleared = true;
          let binChangedConcurrently = false;
          let deletedPreviousBin = false;
          if (
            options.shouldDelete &&
            typeof deleteArrayBufferIfUnchanged === "function"
          ) {
            try {
              const condResult = await deleteArrayBufferIfUnchanged(
                tokenId,
                previousBin === null
                  ? {
                      expectedData: null,
                      maxExpectedCredentialVersion: startCredentialVersion,
                      maxExpectedBinVersion: startBinVersion,
                    }
                  : {
                      expectedData: previousBin,
                      expectedUpdatedAtMs: previousBinUpdatedAtMs,
                      expectedCredentialVersion:
                        previousBinCredentialVersion ?? startCredentialVersion,
                      maxExpectedCredentialVersion: startCredentialVersion,
                      expectedBinVersion: previousBinVersion ?? startBinVersion,
                      maxExpectedBinVersion: startBinVersion,
                      expectedBinWriteToken: previousBinWriteToken,
                    },
              );
              if (condResult === "changed") {
                binChangedConcurrently = true;
              } else if (condResult === "error") {
                binCleared = false;
              } else if (condResult === "deleted") {
                deletedPreviousBin = true;
              }
            } catch (idbError) {
              wsLogger.error(
                `条件删除账号 BIN 凭据失败 [${tokenId}]:`,
                idbError,
              );
              binCleared = false;
            }
          } else if (options.shouldDelete && previousBin === null) {
            // Legacy IDB fallback without deleteArrayBufferIfUnchanged: expired
            // account had no BIN when snapshotted, so never run unconditional delete.
            binCleared = true;
          } else if (options.shouldDelete && !hasCrossTabWebLocks()) {
            // Without cross-tab Web Locks OR atomic IndexedDB conditional delete,
            // refuse non-atomic BIN deletion during expiry cleanup to protect concurrent re-logins.
            return {
              ok: true,
              listCleared: false,
              binCleared: false,
              retryable: false,
              reason: null,
              skipped: true,
            };
          } else {
            try {
              const deleted = await deleteArrayBuffer(tokenId);
              if (deleted === false) {
                binCleared = false;
              } else {
                deletedPreviousBin = Boolean(previousBin);
              }
            } catch (idbError) {
              wsLogger.error(`删除账号 BIN 凭据失败 [${tokenId}]:`, idbError);
              binCleared = false;
            }
          }

          if (binChangedConcurrently) {
            return {
              ok: true,
              listCleared: false,
              binCleared: false,
              retryable: false,
              reason: null,
              skipped: true,
            };
          }

          if (!binCleared) {
            return {
              ok: false,
              listCleared: false,
              binCleared: false,
              retryable: true,
              reason: "bin_delete_failed",
              message:
                "删除失败：清理本地 BIN 凭据失败，已保留原账号以便关闭其他标签页后重试",
            };
          }

          // Re-sync AND re-check predicate AFTER deleteArrayBuffer so an account
          // selected/refreshed by another tab mid-delete is never deleted (and its
          // BIN is restored before skipping).
          syncGameTokensFromStorage();
          const latestAfterBinDelete = gameTokens.value.find(
            (token) => token.id === tokenId,
          );
          if (!latestAfterBinDelete) {
            return {
              ok: true,
              listCleared: true,
              binCleared: true,
              retryable: false,
              reason: null,
              skipped: true,
            };
          }
          if (
            options.shouldDelete &&
            (!options.shouldDelete(latestAfterBinDelete) ||
              getCredentialVersion(tokenId) !== startCredentialVersion ||
              getBinVersion(tokenId) !== startBinVersion)
          ) {
            let binRestored = true;
            const binReplaced = getBinVersion(tokenId) !== startBinVersion;
            if (deletedPreviousBin && previousBin && !binReplaced) {
              const restoreStatus = await restoreBinIfMissing(
                tokenId,
                previousBin,
                getCredentialVersion(tokenId),
                startBinVersion,
              );
              if (restoreStatus === "error") {
                binRestored = false;
                wsLogger.warn(
                  `恢复已重新激活账号的 BIN 凭据返回失败 [${tokenId}]`,
                );
                pendingBinRestoreBackups.set(tokenId, {
                  buffer: previousBin,
                  binVersion: startBinVersion,
                  roleId: normalizeRoleId(latestAfterBinDelete.roleId),
                  name: latestAfterBinDelete.name || tokenId,
                  expectedToken: latestAfterBinDelete.token,
                });
              }
            }
            if (!binRestored) {
              return {
                ok: false,
                listCleared: false,
                binCleared: true,
                retryable: true,
                reason: "bin_restore_failed",
                skipped: true,
                message: `账号「${latestAfterBinDelete.name || tokenId}」已重新启用并保留记录，但写回本地 BIN 凭据失败（已在当前页面保留临时备份，可重试清理或重新导入该账号）`,
              };
            }
            return {
              ok: true,
              listCleared: false,
              binCleared: false,
              retryable: false,
              reason: null,
              skipped: true,
            };
          }

          const latestBeforeRemove = [...gameTokens.value];
          bumpCredentialVersion(tokenId);
          bumpBinVersion(tokenId);
          withLocalGameTokensWrite(() => {
            gameTokens.value = gameTokens.value.filter(
              (token) => token.id !== tokenId,
            );
          });
          const persisted = persistGameTokensToStorage();
          if (!persisted.ok) {
            withLocalGameTokensWrite(() => {
              gameTokens.value = latestBeforeRemove;
            });
            restoreCredentialVersionState(
              tokenId,
              previousMemVersion,
              previousSeed,
              previousStoredVer,
            );
            restoreBinVersionState(
              tokenId,
              previousMemBinVersion,
              previousBinSeed,
              previousStoredBinVer,
            );
            let binRestored = true;
            if (
              deletedPreviousBin &&
              previousBin &&
              getBinVersion(tokenId) === startBinVersion
            ) {
              const restoreStatus = await restoreBinIfMissing(
                tokenId,
                previousBin,
                getCredentialVersion(tokenId),
                startBinVersion,
              );
              if (restoreStatus === "error") {
                binRestored = false;
                pendingBinRestoreBackups.set(tokenId, {
                  buffer: previousBin,
                  binVersion: startBinVersion,
                  roleId: normalizeRoleId(latestAfterBinDelete.roleId),
                  name: latestAfterBinDelete.name || tokenId,
                  expectedToken: latestAfterBinDelete.token,
                });
              }
            }
            return {
              ok: false,
              listCleared: false,
              binCleared: !binRestored,
              retryable: true,
              reason: "storage_write_failed",
              message: binRestored
                ? "删除失败：写入浏览器本地存储失败，已保留原账号与 BIN 凭据，请重试"
                : "删除失败：写入浏览器本地存储失败，且恢复原账号 BIN 凭据失败，请重试删除或重新登录",
            };
          }

          pendingBinRestoreBackups.delete(tokenId);

          capturedConnection = wsConnections.value[tokenId];
          hadOpenConnection = Boolean(capturedConnection);
          if (typeof localStorage !== "undefined") {
            const rawLease = localStorage.getItem(`ws_connection_${tokenId}`);
            if (hadOpenConnection) {
              capturedWsLease = rawLease;
            } else if (rawLease !== null) {
              localStorage.removeItem(`ws_connection_${tokenId}`);
            }
          }
          if (hadOpenConnection) {
            capturedActiveJson = snapshotLiveActiveConnectionJson(tokenId);
          } else {
            pruneActiveConnections((id) => id === tokenId);
            Object.keys(connectionLocks.value).forEach((lockKey) => {
              if (lockKey.startsWith(`${tokenId}_`)) {
                delete connectionLocks.value[lockKey];
              }
            });
          }

          if (selectedTokenId.value === tokenId) {
            selectedTokenId.value = "";
          }
          inFlightBattleVersion.delete(tokenId);
          desiredConnections.delete(tokenId);
          connectionRecovery.cancel(tokenId);
          accountGameData.remove(tokenId);
          cleanupInvalidTokens();
          return {
            ok: true,
            listCleared: true,
            binCleared: true,
            retryable: false,
            reason: null,
          };
        },
        options.lockWaitTimeoutMs,
      );
    } catch (error) {
      const msg = getErrorMessage(error, "等待跨标签页锁超时");
      wsLogger.warn(`删除账号等待锁失败 [${tokenId}]:`, error);
      return {
        ok: false,
        listCleared: false,
        binCleared: false,
        retryable: true,
        reason: "lock_timeout",
        message: msg.includes("超时")
          ? "删除失败：等待其他标签页完成账号保存超时，请稍后重试"
          : `删除失败：${msg}`,
      };
    }

    if (!deletionOutcome.ok || deletionOutcome.skipped) {
      if (deletionOutcome.listCleared && wsConnections.value[tokenId]) {
        await closeWebSocketConnectionAsync(tokenId);
        removeOwnOrStaleWsLease(tokenId, null, null);
      }
      return deletionOutcome;
    }

    // 在释放整表写锁后关闭对应WebSocket连接，避免嵌套连接锁死锁
    if (hadOpenConnection) {
      if (wsConnections.value[tokenId]) {
        await closeWebSocketConnectionAsync(tokenId, false, capturedConnection);
      }
      removeOwnOrStaleWsLease(tokenId, capturedWsLease, capturedActiveJson);
    }

    return deletionOutcome;
  };

  const clearChatCache = () => {
    $emit.emit?.("chat:clear");
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem?.("xyzw_chat_msg_list");
    }
  };

  const selectToken = async (
    tokenId: string,
    forceReconnect = false,
    options: { lockWaitTimeoutMs?: number } = {},
  ): Promise<TokenData | null> => {
    const requestSeq = ++selectRequestSeq;
    let selectedAccount: TokenData | null = null;
    try {
      selectedAccount = await withStoreWriteLease<TokenData | null>(
        async () => {
          syncGameTokensFromStorage();
          const current = gameTokens.value.find((t) => t.id === tokenId);
          if (!current) {
            return null;
          }
          const updated = applyTokenUpdate(tokenId, {
            lastUsed: new Date().toISOString(),
          });
          if (!updated.ok || !updated.token) {
            return null;
          }
          return updated.token;
        },
        options.lockWaitTimeoutMs,
      );
    } catch (error) {
      wsLogger.warn(`选择Token等待锁失败 [${tokenId}]:`, error);
      return null;
    }

    if (!selectedAccount || requestSeq !== selectRequestSeq) {
      return null;
    }

    // 检查是否已经是当前选中的token
    const isAlreadySelected = selectedTokenId.value === tokenId;
    const existingConnection = wsConnections.value[tokenId];
    const isConnected = existingConnection?.status === "connected";
    const isConnecting = existingConnection?.status === "connecting";

    tokenLogger.debug(`选择Token: ${tokenId}`, {
      isAlreadySelected,
      isConnected,
      isConnecting,
      forceReconnect,
    });

    // 更新选中状态（仅在锁内确认账号存在且 lastUsed 已写入后执行）
    selectedTokenId.value = tokenId;
    if (!isAlreadySelected) {
      clearChatCache();
    }

    // 避免点击断开链接
    if (isConnected) {
      return selectedAccount;
    }
    // 智能连接判断
    const shouldCreateConnection =
      forceReconnect || // 强制重连
      !isAlreadySelected || // 首次选择此token
      !existingConnection || // 没有现有连接
      existingConnection.status === "disconnected" || // 连接已断开
      existingConnection.status === "error"; // 连接出错

    if (shouldCreateConnection) {
      if (isAlreadySelected && !forceReconnect) {
        wsLogger.info(`Token已选中但无连接，创建新连接: ${tokenId}`);
      } else if (!isAlreadySelected) {
        wsLogger.info(`切换到新Token，创建连接: ${tokenId}`);
      } else if (forceReconnect) {
        wsLogger.info(`强制重连Token: ${tokenId}`);
      }

      // 创建WebSocket连接（使用锁内确认的最新凭据）
      createWebSocketConnection(
        tokenId,
        selectedAccount.token,
        selectedAccount.wsUrl,
      );
    } else {
      if (isConnected) {
        wsLogger.debug(`Token已连接，跳过连接创建: ${tokenId}`);
      } else if (isConnecting) {
        wsLogger.debug(`Token连接中，跳过连接创建: ${tokenId}`);
      } else {
        wsLogger.debug(`Token已选中且有连接，跳过连接创建: ${tokenId}`);
      }
    }

    return selectedAccount;
  };

  // Token刷新尝试记录
  const tokenRefreshAttempts = ref<Record<string, number>>({});

  type CredentialRefreshOutcome =
    | {
        status: "refreshed";
        method: "url" | "combUser" | "bin";
        token: TokenData | null;
      }
    | { status: "stale" }
    | { status: "unsupported" }
    | { status: "cooldown" }
    | {
        status: "failed";
        message: string;
        reason?: CredentialRefreshFailureReason;
      };

  const executeCredentialRefresh = async (
    tokenId: string,
    options: { respectCooldown?: boolean } = {},
  ): Promise<CredentialRefreshOutcome> => {
    if (options.respectCooldown) {
      const lastAttempt = tokenRefreshAttempts.value[tokenId] || 0;
      const now = Date.now();
      if (now - lastAttempt < 10000) {
        wsLogger.warn(`Token刷新过于频繁，跳过 [${tokenId}]`);
        return { status: "cooldown" };
      }
      tokenRefreshAttempts.value[tokenId] = now;
    }

    const gameToken = gameTokens.value.find((t) => t.id === tokenId);
    if (!gameToken) {
      return { status: "failed", message: "账号不存在" };
    }

    const startVersion = getCredentialVersion(tokenId);
    const startToken = gameToken.token;
    const startCreatedAt = gameToken.createdAt;
    const refreshInput = {
      name: gameToken.name,
      server: gameToken.server,
      importMethod: gameToken.importMethod,
      sourceUrl: gameToken.sourceUrl,
      combUser: gameToken.combUser,
      serverId: gameToken.serverId,
      roleIndex: gameToken.roleIndex,
      roleId: gameToken.roleId,
    };
    const expectedRoleId = normalizeRoleId(refreshInput.roleId);
    const isRefreshStillCurrent = () => {
      const latest = gameTokens.value.find((t) => t.id === tokenId);
      if (!latest) return false;
      if (getCredentialVersion(tokenId) !== startVersion) return false;
      if (latest.token !== startToken) return false;
      if (expectedRoleId && expectedRoleId !== normalizeRoleId(latest.roleId))
        return false;
      if (startCreatedAt && latest.createdAt !== startCreatedAt) return false;
      const { hasList, token: persisted } = readPersistedTokenState(tokenId);
      if (hasList && !persisted) return false;
      if (persisted) {
        if (persisted.token !== startToken) return false;
        if (
          expectedRoleId &&
          expectedRoleId !== normalizeRoleId(persisted.roleId)
        )
          return false;
        if (startCreatedAt && persisted.createdAt !== startCreatedAt)
          return false;
      }
      return true;
    };

    wsLogger.info(`尝试刷新Token [${tokenId}]`);

    try {
      let method: "url" | "combUser" | "bin" | null = null;
      let updates: Partial<TokenData> | null = null;
      let binData: ArrayBuffer | null = null;
      let expectedBinData: ArrayBuffer | undefined;
      let verifiedRole: GameRoleVerification | undefined;
      let deleteOldBinKey: string | null = null;
      let deleteOldBinWriteToken: string | null | undefined;
      const verifyRefreshRole = async (token: string) => {
        const status = getWebSocketStatus(tokenId);
        if (
          !isRefreshStillCurrent() ||
          status === "connected" ||
          status === "connecting" ||
          checkCrossTabConnection(tokenId) ||
          (options.respectCooldown && !shouldKeepRecovering(tokenId))
        )
          return undefined;
        const observed = await verifyGameRole(token);
        return observed?.roleId === expectedRoleId ? observed : undefined;
      };

      if (refreshInput.importMethod === "url" && refreshInput.sourceUrl) {
        const data = await scheduleAuthUserRequest(async () => {
          return await fetchTokenPayloadFromUrl(refreshInput.sourceUrl!, {
            timeoutMs: 10000,
          });
        });
        if (!isRefreshStillCurrent()) {
          return { status: "stale" };
        }
        const token =
          typeof data?.token === "string" && data.token.trim()
            ? data.token
            : null;
        if (!token) {
          return { status: "failed", message: "返回数据中未找到有效的 token" };
        }
        method = "url";
        updates = {
          token,
          ...(typeof data.server === "string" && data.server.trim()
            ? { server: data.server }
            : {}),
          lastRefreshed: Date.now(),
        };
      } else if (
        refreshInput.combUser ||
        refreshInput.importMethod === "wxForceLogout"
      ) {
        if (!refreshInput.combUser) {
          wsLogger.error(`Token刷新失败: 未保存 combUser [${tokenId}]`);
          return {
            status: "failed",
            reason: "unavailable",
            message: "该账号未保存 combUser，无法自动刷新",
          };
        }
        const refreshed = await refreshTokenFromCombUser(
          refreshInput.combUser as Parameters<
            typeof refreshTokenFromCombUser
          >[0],
          {
            serverId: refreshInput.serverId ?? undefined,
            roleIndex: refreshInput.roleIndex ?? undefined,
            roleId: refreshInput.roleId ?? undefined,
          },
        );
        if (!isRefreshStillCurrent()) {
          return { status: "stale" };
        }
        const claimed = extractRoleIdFromSessionToken(refreshed.token);
        if (expectedRoleId && claimed && claimed !== expectedRoleId) {
          verifiedRole = await verifyRefreshRole(refreshed.token);
          if (!isRefreshStillCurrent()) return { status: "stale" };
          if (!verifiedRole) {
            return {
              status: "failed",
              reason: "role-unconfirmed",
              message: roleUnconfirmedMessage,
            };
          }
        }
        method = "combUser";
        updates = {
          token: refreshed.token,
          serverId: refreshed.role.serverId,
          roleId: refreshed.role.roleId,
          roleIndex: roleIndexFromServerId(refreshed.role.serverId),
          lastRefreshed: Date.now(),
        };
      } else if (
        refreshInput.importMethod === "bin" ||
        refreshInput.importMethod === "wxQrcode" ||
        refreshInput.importMethod === "mobile"
      ) {
        let userToken: ArrayBuffer | null = await getArrayBuffer(tokenId);
        let usedOldKey = false;

        if (!userToken && refreshInput.name) {
          if (typeof getArrayBufferRecord === "function") {
            const legacyRecord = await getArrayBufferRecord(refreshInput.name);
            if (legacyRecord?.data) {
              userToken = legacyRecord.data;
              deleteOldBinWriteToken = legacyRecord.binWriteToken;
              usedOldKey = true;
            }
          } else {
            const tokenByName = await getArrayBuffer(refreshInput.name);
            if (tokenByName) {
              userToken = tokenByName;
              usedOldKey = true;
            }
          }
        }

        if (!userToken) {
          if (hasIdbError()) {
            return {
              status: "failed",
              message: "暂时无法读取该账号的本地 BIN 凭据",
            };
          }
          wsLogger.error(`Token刷新失败: 未找到BIN数据 [${tokenId}]`);
          return {
            status: "failed",
            reason: "unavailable",
            message: "未找到该账号的本地 BIN 凭据",
          };
        }

        let token = await transformToken(userToken);
        if (!isRefreshStillCurrent()) {
          return { status: "stale" };
        }
        const authenticatedRoleId = extractRoleIdFromSessionToken(token);
        if (usedOldKey) {
          if (
            !expectedRoleId ||
            !authenticatedRoleId ||
            authenticatedRoleId !== expectedRoleId
          ) {
            wsLogger.error(
              `旧名称 BIN 角色身份核验失败 [${tokenId}] expected=${expectedRoleId ?? "unknown"} actual=${authenticatedRoleId ?? "unknown"}`,
            );
            return {
              status: "failed",
              reason: "unavailable",
              message:
                "旧名称 BIN 与当前账号角色身份不一致或无法确认，已保留原数据",
            };
          }
        } else if (
          expectedRoleId &&
          authenticatedRoleId &&
          authenticatedRoleId !== expectedRoleId
        ) {
          verifiedRole = await verifyRefreshRole(token);
          if (!isRefreshStillCurrent()) return { status: "stale" };
          if (!verifiedRole) {
            // The first exchange returned a credential. A rejection while looking
            // up or retrying a different server selector is not proof it expired.
            const recovered = await retryBinLoginForRole(
              userToken,
              expectedRoleId,
              isRefreshStillCurrent,
            ).catch((error) => {
              if (getCredentialRefreshFailureReason(error)) return null;
              throw error;
            });
            if (!isRefreshStillCurrent()) return { status: "stale" };
            if (!recovered) {
              return {
                status: "failed",
                reason: "role-unconfirmed",
                message: roleUnconfirmedMessage,
              };
            }
            token = recovered.token;
            binData = recovered.bin;
            expectedBinData = userToken;
          }
        }
        method = "bin";
        updates = { token, lastRefreshed: Date.now() };
        if (usedOldKey) {
          binData = userToken;
          deleteOldBinKey = refreshInput.name;
        }
      } else {
        return { status: "unsupported" };
      }

      const commit = await commitCredentialUpdate(tokenId, {
        expectedVersion: startVersion,
        expectedToken: startToken,
        expectedCreatedAt: startCreatedAt,
        updates: updates!,
        binData,
        expectedBinData,
        verifiedRole,
        deleteOldBinKey,
        deleteOldBinWriteToken,
      });

      if (commit.stale) {
        wsLogger.info(
          `Token刷新结果已过期（账号凭据已更新），忽略旧结果 [${tokenId}]`,
        );
        return { status: "stale" };
      }
      if (!commit.committed) {
        if (commit.binRolledBack === false) {
          return {
            status: "failed",
            reason: "unavailable",
            message:
              commit.reason === "storage_write_failed"
                ? "保存账号列表到本地存储失败，且恢复旧 BIN 凭据失败，请在账号管理检查凭据"
                : "更新账号凭据失败，且恢复旧 BIN 凭据失败，请在账号管理检查凭据",
          };
        }
        return {
          status: "failed",
          reason:
            commit.reason === "role_mismatch"
              ? "role-unconfirmed"
              : "unavailable",
          message:
            commit.reason === "role_mismatch"
              ? roleUnconfirmedMessage
              : commit.reason === "bin_write_failed"
                ? "保存本地 BIN 凭据失败，已保留原凭据"
                : commit.reason === "storage_write_failed"
                  ? "保存账号列表到本地存储失败（可能存储空间不足），已保留原凭据"
                  : "更新账号凭据失败",
        };
      }
      return {
        status: "refreshed",
        method: method!,
        token: commit.token ?? null,
      };
    } catch (error) {
      const message = getErrorMessage(error, "Token刷新失败");
      wsLogger.error(`Token刷新过程出错 [${tokenId}]:`, message);
      if (!isRefreshStillCurrent()) {
        return { status: "stale" };
      }
      return {
        status: "failed",
        message,
        reason: getCredentialRefreshFailureReason(error),
      };
    }
  };

  // 手动刷新入口（与自动刷新、扫码导入共用同一凭据版本校验与串行锁）
  const refreshTokenManually = async (tokenId: string) => {
    const outcome = await executeCredentialRefresh(tokenId, {
      respectCooldown: false,
    });
    if (outcome.status === "refreshed" && shouldKeepRecovering(tokenId)) {
      connectionRecovery.schedule(tokenId, { reset: true, immediate: true });
    }
    return outcome;
  };

  const automaticCredentialRefreshes = new Map<
    string,
    {
      version: number;
      token: string;
      request: Promise<CredentialRefreshOutcome>;
    }
  >();

  // The watchdog can replace the socket while refresh is still pending.
  const refreshConnectionCredential = (
    tokenId: string,
    version: number,
    token: string,
  ) => {
    const pending = automaticCredentialRefreshes.get(tokenId);
    if (pending?.version === version && pending.token === token)
      return pending.request;

    const request = executeCredentialRefresh(tokenId, {
      respectCooldown: true,
    }).finally(() => {
      if (automaticCredentialRefreshes.get(tokenId)?.request === request)
        automaticCredentialRefreshes.delete(tokenId);
    });
    automaticCredentialRefreshes.set(tokenId, { version, token, request });
    return request;
  };

  // 游戏消息处理
  const handleGameMessage = async (
    tokenId: string,
    message: ProtoMsg,
    client: any,
  ) => {
    try {
      if (!message) {
        gameLogger.warn(`消息处理跳过 [${tokenId}]: 无效消息`);
        return;
      }
      if (message.error) {
        gameLogger.warn(`消息处理跳过 [${tokenId}]:`, message.error);
        return;
      }

      const cmd = message.cmd?.toLowerCase();
      const body = message.getData() as
        { role?: { roleId?: string | number; headImg?: string } } | undefined;

      if (cmd === "role_getroleinforesp") {
        syncRandomSeedFromStatistics(tokenId, body, client);
        const connForClient =
          wsConnections.value[tokenId] &&
          toRaw(wsConnections.value[tokenId].client) === toRaw(client)
            ? wsConnections.value[tokenId]
            : null;
        rememberRoleId(tokenId, body?.role, connForClient?.actualToken ?? null);

        // 更新头像
        if (body?.role?.headImg) {
          const headImg = body.role.headImg;
          const token = gameTokens.value.find((t) => t.id === tokenId);
          if (token && token.avatar !== headImg) {
            commitMetadataUpdate(tokenId, { avatar: headImg }).catch(
              (error) => {
                wsLogger.warn(`保存头像失败 [${tokenId}]:`, error);
              },
            );
            wsLogger.debug(`更新头像 [${tokenId}]: ${headImg}`);
          }
        }
      }

      emitPlus(cmd, {
        tokenId,
        isSelectedAccount: tokenId === selectedTokenId.value,
        body,
        message,
        client,
        gameData: accountGameData.forToken(tokenId),
      });

      gameLogger.gameMessage(tokenId, cmd, !!body);
    } catch (error) {
      gameLogger.error(`处理消息失败 [${tokenId}]:`, error);
    }
  };

  // 验证token有效性
  const validateToken = (token: any) => {
    if (!token) return false;
    if (typeof token !== "string") return false;
    if (token.trim().length === 0) return false;
    // 简单检查：token应该至少有一定长度
    if (token.trim().length < 10) return false;
    return true;
  };

  // Base64解析功能（增强版）
  const parseBase64Token = (base64String: string) => {
    try {
      // 输入验证
      if (!base64String || typeof base64String !== "string") {
        throw new Error("Token字符串无效");
      }

      // 移除可能的前缀和空格
      const cleanBase64 = base64String.replace(/^data:.*base64,/, "").trim();

      if (cleanBase64.length === 0) {
        throw new Error("Token字符串为空");
      }

      // 解码base64
      let decoded;
      try {
        decoded = atob(cleanBase64);
      } catch (decodeError) {
        // 如果不是有效的Base64，作为纯文本token处理
        decoded = base64String.trim();
      }

      // 尝试解析为JSON
      let tokenData;
      try {
        tokenData = JSON.parse(decoded);
      } catch {
        // 不是JSON格式，作为纯token处理
        tokenData = { token: decoded };
      }

      // 提取实际token
      const actualToken = tokenData.token || tokenData.gameToken || decoded;

      // 验证token有效性
      if (!validateToken(actualToken)) {
        throw new Error("提取的Token无效");
      }

      return {
        success: true,
        data: {
          ...tokenData,
          actualToken, // 添加提取出的实际token
        },
      };
    } catch (error) {
      return {
        success: false,
        error: `解析失败：${getErrorMessage(error)}`,
      };
    }
  };

  // In a disputed login, read the character of this exact session before saving it.
  const verifyGameRole = async (token: string) => {
    const client = new XyzwWebSocketClient({
      url: gameWebSocketUrl(resolveActualTokenString(token)),
      utils: g_utils,
      heartbeatMs: 5000,
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const id = await new Promise<string | null>((resolve) => {
        timeout = setTimeout(() => resolve(null), 8000);
        client.onConnect = async () => {
          try {
            const body = (await client.getRoleInfo()) as
              { role?: { roleId?: string | number } } | undefined;
            resolve(normalizeRoleId(body?.role?.roleId));
          } catch {
            resolve(null);
          }
        };
        client.onDisconnect = () => resolve(null);
        client.onError = () => resolve(null);
        client.setMessageListener((message: ProtoMsg) => {
          if (isConnectionTokenRejection(message)) resolve(null);
        });
        client.init();
      });
      if (!id) return undefined;
      const verified = Object.freeze({ token, roleId: id });
      verifiedGameRoles.add(verified);
      return verified;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timeout);
      client.disconnect();
    }
  };

  const loginSelectedGameRole = async (
    bin: ArrayBuffer,
    roleId: string | number,
  ) => {
    const token = await transformToken(bin);
    const expected = normalizeRoleId(roleId);
    const claimed = extractRoleIdFromSessionToken(token);
    if (!expected || !claimed || claimed === expected) return { token };

    const verifiedRole = await verifyGameRole(token);
    if (!verifiedRole) {
      throw new Error("已换到登录凭据，暂时没能核实实际角色，请稍后重试");
    }
    if (verifiedRole.roleId !== expected) {
      throw new Error(
        "游戏实际登录的角色与所选角色不一致，请核对区服和角色序号",
      );
    }
    return { token, verifiedRole };
  };

  const importBase64Token = (
    name: string,
    base64String: string,
    additionalInfo = {},
  ) => {
    const parseResult = parseBase64Token(base64String);

    if (!parseResult.success) {
      return {
        success: false,
        error: parseResult.error,
        message: `Token "${name}" 导入失败: ${parseResult.error}`,
      };
    }

    const tokenData = {
      name,
      token: parseResult.data.actualToken, // 使用验证过的实际token
      ...additionalInfo,
      ...parseResult.data, // 解析出的数据覆盖手动输入
    };

    try {
      const newToken = addToken(tokenData);

      // 添加更多验证信息到成功消息
      const tokenInfo = parseResult.data.actualToken;
      const displayToken =
        tokenInfo.length > 20
          ? `${tokenInfo.substring(0, 10)}...${tokenInfo.substring(tokenInfo.length - 6)}`
          : tokenInfo;

      return {
        success: true,
        token: newToken,
        tokenName: name,
        message: `Token "${name}" 导入成功`,
        details: `实际Token: ${displayToken}`,
      };
    } catch (error) {
      const messageText = getErrorMessage(error);
      return {
        success: false,
        error: messageText,
        message: `Token "${name}" 添加失败: ${messageText}`,
      };
    }
  };

  const commitImportBase64Token = async (
    name: string,
    base64String: string,
    additionalInfo = {},
  ) => {
    return withStoreWriteLease(async () =>
      importBase64Token(name, base64String, additionalInfo),
    );
  };

  // 连接管理辅助函数
  const generateSessionId = () =>
    `session_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const currentSessionId = generateSessionId();
  const crossTabLeaseRevision = ref(0);
  const liveConnectionLocks = new Map<string, () => void>();
  const persistedLeaseTokenIds = new Set<string>();
  const LIVE_CONNECTION_LOCK_PREFIX = "xyzw-ws-live:";

  const hasLiveLockSupport = () =>
    typeof navigator !== "undefined" &&
    typeof navigator.locks?.request === "function" &&
    typeof navigator.locks?.query === "function";

  const isLiveLockLease = (
    state: Partial<CrossTabConnectionState> | null | undefined,
  ) =>
    Boolean(
      hasLiveLockSupport() &&
      state &&
      state.liveLock === true &&
      (state.action === "connecting" || state.action === "connected"),
    );

  const liveConnectionLockName = (tokenId: string, sessionId: string) =>
    `${LIVE_CONNECTION_LOCK_PREFIX}${tokenId}:${sessionId}`;

  const releaseLiveConnectionLock = (tokenId: string) => {
    const release = liveConnectionLocks.get(tokenId);
    if (release) {
      liveConnectionLocks.delete(tokenId);
      try {
        release();
      } catch {
        // Ignore release errors during teardown.
      }
    }
  };

  const releaseAllLiveConnectionLocks = () => {
    for (const tokenId of Array.from(liveConnectionLocks.keys())) {
      releaseLiveConnectionLock(tokenId);
    }
  };

  const acquireLiveConnectionLock = async (
    tokenId: string,
  ): Promise<boolean> => {
    if (!hasLiveLockSupport()) return false;
    if (liveConnectionLocks.has(tokenId)) return true;
    try {
      let releaseLock: (() => void) | null = null;
      let resolveEntered: (() => void) | null = null;
      const entered = new Promise<void>((resolve) => {
        resolveEntered = resolve;
      });
      const lockPromise = navigator.locks.request(
        liveConnectionLockName(tokenId, currentSessionId),
        () =>
          new Promise<void>((resolve) => {
            releaseLock = resolve;
            resolveEntered?.();
          }),
      );
      lockPromise.catch(() => {
        if (releaseLock) {
          if (liveConnectionLocks.get(tokenId) === releaseLock) {
            liveConnectionLocks.delete(tokenId);
          }
        }
        resolveEntered?.();
      });
      await entered;
      if (releaseLock) {
        liveConnectionLocks.set(tokenId, releaseLock);
        return true;
      }
      return false;
    } catch (error) {
      wsLogger.warn(`获取活跃连接锁失败 [${tokenId}]:`, error);
      return false;
    }
  };

  // 获取连接锁
  const acquireConnectionLock = async (
    tokenId: string,
    operation: ConnectLock["operation"] = "connect",
  ) => {
    const lockKey = `${tokenId}_${operation}`;
    const connect = connectionLocks.value;
    if (connect[lockKey]) {
      wsLogger.debug(`等待连接锁释放: ${tokenId} (${operation})`);
      // 等待现有操作完成，最多等待10秒
      let attempts = 0;
      while (connect[lockKey] && attempts < 100) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        attempts++;
      }
      if (connect[lockKey]) {
        wsLogger.warn(`连接锁等待超时: ${tokenId} (${operation})`);
        return false;
      }
    }
    connect[lockKey] = {
      tokenId,
      operation,
      timestamp: Date.now(),
      sessionId: currentSessionId,
    };
    wsLogger.connectionLock(tokenId, operation, true);
    return true;
  };

  // 释放连接锁
  const releaseConnectionLock = (tokenId: string, operation = "connect") => {
    const lockKey = `${tokenId}_${operation}`;
    if (connectionLocks.value[lockKey]) {
      delete connectionLocks.value[lockKey];
      wsLogger.connectionLock(tokenId, operation, false);
    }
  };

  // 更新跨标签页连接状态
  const updateCrossTabConnectionState = (
    tokenId: string,
    action: string,
    sessionId: string = currentSessionId,
  ) => {
    const key = `ws_connection_${tokenId}`;
    if (action === "disconnected" && sessionId === currentSessionId) {
      releaseLiveConnectionLock(tokenId);
      persistedLeaseTokenIds.delete(tokenId);
    }
    try {
      const previous = JSON.parse(localStorage.getItem(key) || "null");
      if (
        ["disconnecting", "disconnected"].includes(action) &&
        previous &&
        previous.sessionId !== sessionId
      )
        return;
      const state: CrossTabConnectionState = {
        action,
        sessionId,
        timestamp: Date.now(),
        ...(sessionId === currentSessionId &&
        (action === "connecting" || action === "connected") &&
        liveConnectionLocks.has(tokenId)
          ? { liveLock: true }
          : {}),
      };
      localStorage.setItem(key, JSON.stringify(state));
      if (
        sessionId === currentSessionId &&
        (action === "connecting" || action === "connected")
      ) {
        persistedLeaseTokenIds.add(tokenId);
      }
      if (activeConnections.value) {
        writeActiveConnections({
          ...readLiveActiveConnections(),
          [tokenId]: state,
        });
      }
      crossTabLeaseRevision.value += 1;
    } catch (error) {
      wsLogger.warn("更新跨标签页连接状态失败", error);
    }
  };

  // 检查是否有其他标签页的活跃连接
  const checkCrossTabConnection = (tokenId: string) => {
    // 订阅响应式版本，确保跨标签页释放或僵尸租约清理后视图即时刷新
    void crossTabLeaseRevision.value;
    const storageKey = `ws_connection_${tokenId}`;
    try {
      const stored = localStorage.getItem(storageKey);
      if (stored) {
        const state = JSON.parse(stored);
        const isDifferentSession = state.sessionId !== currentSessionId;
        const isActiveAction =
          state.action === "connecting" || state.action === "connected";
        // For leases backed by a browser-managed live Web Lock, liveness is
        // determined via navigator.locks.query() (in reconcileStaleCrossTabLeases)
        // instead of the 120s heartbeat timeout so throttled background tabs are
        // never hijacked automatically.
        const isAlive = isLiveLockLease(state)
          ? true
          : Date.now() - state.timestamp < 120000;

        if (isAlive && isDifferentSession && isActiveAction) {
          wsLogger.debug(`检测到其他标签页的活跃连接: ${tokenId}`);
          return state;
        }
      }
    } catch (error) {
      wsLogger.warn("检查跨标签页连接状态失败:", error);
    }
    return null;
  };
  const isConnectionActiveInAnotherTab = (tokenId: string) =>
    Boolean(checkCrossTabConnection(tokenId));

  /**
   * 核查本地残留的跨标签页连接租约：若声明持有浏览器活跃 Web Lock 的旧会话
   * 已不在 navigator.locks.query().held 中（刷新、关闭、崩溃后浏览器自动释放），
   * 则立即清理僵尸租约并唤醒等待中的恢复任务，避免误报「在其他网页登录」。
   */
  const reconcileStaleCrossTabLeases = async (
    targetTokenId?: string,
  ): Promise<boolean> => {
    if (!hasLiveLockSupport() || typeof localStorage === "undefined") {
      return false;
    }
    // Snapshot candidate leases BEFORE awaiting navigator.locks.query() so a
    // brand-new live lease acquired during the query can never be misclassified
    // as dead against a stale locks snapshot.
    const keys = targetTokenId
      ? [`ws_connection_${targetTokenId}`]
      : listLocalStorageKeys().filter((key) =>
          key.startsWith("ws_connection_"),
        );
    const candidates: Array<{
      key: string;
      id: string;
      raw: string;
      sessionId: string;
    }> = [];
    for (const key of keys) {
      try {
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const state = JSON.parse(raw) as Partial<CrossTabConnectionState>;
        if (
          !state?.sessionId ||
          state.sessionId === currentSessionId ||
          (state.action !== "connecting" && state.action !== "connected") ||
          state.liveLock !== true
        ) {
          continue;
        }
        candidates.push({
          key,
          id: key.replace("ws_connection_", ""),
          raw,
          sessionId: state.sessionId,
        });
      } catch {
        // Ignore malformed lease entries.
      }
    }
    if (candidates.length === 0) {
      return false;
    }

    let snapshot: { held?: Array<{ name?: string }> };
    try {
      snapshot = await navigator.locks.query();
    } catch (error) {
      wsLogger.warn("查询活跃连接锁状态失败:", error);
      return false;
    }
    const heldNames = new Set(
      (snapshot?.held || [])
        .map((entry) => entry?.name)
        .filter((name): name is string => typeof name === "string"),
    );

    const clearedIds = new Set<string>();
    for (const candidate of candidates) {
      if (
        heldNames.has(liveConnectionLockName(candidate.id, candidate.sessionId))
      ) {
        continue;
      }
      try {
        // Only remove if the exact pre-query lease is still present.
        if (localStorage.getItem(candidate.key) === candidate.raw) {
          localStorage.removeItem(candidate.key);
          clearedIds.add(candidate.id);
        }
      } catch {
        // Ignore storage errors during cleanup.
      }
    }

    if (clearedIds.size > 0) {
      pruneActiveConnections((id) => clearedIds.has(id));
      crossTabLeaseRevision.value += 1;
      for (const id of clearedIds) {
        if (shouldKeepRecovering(id)) {
          connectionRecovery.schedule(id, { reset: true, immediate: true });
        }
      }
      return true;
    }
    return false;
  };

  // A background tab can hold a Web Lock indefinitely. Stop waiting and
  // invalidate any callback that resumes after the deadline.
  const withConnectionLease = async <T>(
    tokenId: string,
    operation: (isActive: () => boolean) => T | Promise<T>,
  ): Promise<T> => {
    if (typeof navigator === "undefined" || !navigator.locks?.request) {
      return operation(() => true);
    }
    let active = true;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = new AbortController();
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        active = false;
        timedOut = true;
        reject(new ConnectionLeaseTimeoutError());
        abort.abort();
      }, 10000);
    });
    try {
      return await Promise.race([
        navigator.locks.request(
          `xyzw-websocket:${tokenId}`,
          { signal: abort.signal },
          () => {
            if (!active) throw new ConnectionLeaseTimeoutError();
            return operation(() => active);
          },
        ),
        deadline,
      ]);
    } catch (error) {
      if (timedOut) throw new ConnectionLeaseTimeoutError();
      throw error;
    } finally {
      active = false;
      clearTimeout(timer);
    }
  };

  let monitorTimer: ReturnType<typeof setInterval> | null = null;
  let storageListener: ((event: StorageEvent) => void) | null = null;
  let tokenStoreInitialized = false;

  // Only the currently selected account is restored after an unexpected close.
  const desiredConnections = new Set<string>();
  const connectionGeneration = new Map<string, number>();
  const connectionRecoveryStatus = ref<Record<string, string>>({});
  const getCredentialRecoveryEntry = (tokenId: string) => {
    const recovery = wsConnections.value[tokenId]?.credentialRecovery;
    return recovery && recovery.version === getCredentialVersion(tokenId)
      ? recovery
      : undefined;
  };
  const getConnectionCredentialRecovery = (tokenId: string) =>
    getCredentialRecoveryEntry(tokenId)?.status;
  const getConnectionCredentialRecoveryDetail = (tokenId: string) =>
    getCredentialRecoveryEntry(tokenId)?.reason === "role-unconfirmed"
      ? roleUnconfirmedMessage
      : undefined;
  const shouldKeepRecovering = (tokenId: string) => {
    const status = wsConnections.value[tokenId]?.status;
    const credentialRecovery = getConnectionCredentialRecovery(tokenId);
    return (
      desiredConnections.has(tokenId) &&
      selectedTokenId.value === tokenId &&
      gameTokens.value.some((token) => token.id === tokenId) &&
      status !== "connected" &&
      status !== "disconnecting" &&
      (!credentialRecovery || credentialRecovery === "refreshing")
    );
  };
  const connectionRecovery = createConnectionRecovery({
    shouldKeepTrying: shouldKeepRecovering,
    canRecover: (tokenId: string) => {
      const connection = wsConnections.value[tokenId];
      return (
        shouldKeepRecovering(tokenId) &&
        (typeof navigator === "undefined" || navigator.onLine !== false) &&
        !["connected", "connecting", "disconnecting"].includes(
          connection?.status || "",
        ) &&
        !checkCrossTabConnection(tokenId)
      );
    },
    reconnect: (tokenId: string) => {
      syncGameTokensFromStorage();
      const token = gameTokens.value.find((entry) => entry.id === tokenId);
      if (!token) return null;
      return createWebSocketConnection(tokenId, token.token, token.wsUrl, true);
    },
    onState: (tokenId: string, state: string) => {
      if (state === "stopped") delete connectionRecoveryStatus.value[tokenId];
      else connectionRecoveryStatus.value[tokenId] = state;
    },
  });

  const reconcileRemovedAccountConnections = () => {
    const validIds = new Set(gameTokens.value.map((token) => token.id));
    if (selectedTokenId.value && !validIds.has(selectedTokenId.value)) {
      selectedTokenId.value = "";
    }
    const trackedIds = new Set<string>([
      ...Object.keys(wsConnections.value),
      ...Array.from(desiredConnections),
      ...Object.keys(connectionRecoveryStatus.value),
    ]);
    const removedIds = new Set<string>();
    for (const tokenId of trackedIds) {
      if (validIds.has(tokenId)) continue;
      removedIds.add(tokenId);
      inFlightBattleVersion.delete(tokenId);
      connectionGeneration.set(
        tokenId,
        (connectionGeneration.get(tokenId) || 0) + 1,
      );
      desiredConnections.delete(tokenId);
      connectionRecovery.cancel(tokenId);
      releaseLiveConnectionLock(tokenId);
      accountGameData.remove(tokenId);
      const conn = wsConnections.value[tokenId];
      if (conn) {
        conn.status = "disconnecting";
        try {
          conn.client?.disconnect?.();
        } catch (error) {
          wsLogger.warn(`跨标签页断开已删除账号连接失败 [${tokenId}]:`, error);
        }
        delete wsConnections.value[tokenId];
      }
      Object.keys(connectionLocks.value).forEach((lockKey) => {
        if (lockKey.startsWith(`${tokenId}_`)) {
          delete connectionLocks.value[lockKey];
        }
      });
    }
    if (removedIds.size > 0) {
      pruneActiveConnections((id) => removedIds.has(id));
    }
  };
  gameTokensSyncListeners.add(reconcileRemovedAccountConnections);
  watch(
    selectedTokenId,
    (current, previous) => {
      if (previous && current !== previous) {
        connectionGeneration.set(
          previous,
          (connectionGeneration.get(previous) || 0) + 1,
        );
        connectionRecovery.cancel(previous);
      }
    },
    { flush: "sync" },
  );

  let foregroundGeneration = 0;
  const invalidateForeground = () => {
    foregroundGeneration++;
  };
  const checkSelectedConnectionHealth = () => {
    const id = selectedTokenId.value;
    const connection = wsConnections.value[id];
    if (!connection?.client?.socket || connection.status !== "connected")
      return;
    const generation = connectionGeneration.get(id);
    const foreground = foregroundGeneration;
    toRaw(connection.client).checkLiveness(
      () =>
        foreground === foregroundGeneration &&
        generation === connectionGeneration.get(id) &&
        id === selectedTokenId.value &&
        desiredConnections.has(id) &&
        wsConnections.value[id] === connection &&
        connection.status === "connected" &&
        (typeof document === "undefined" ||
          document.visibilityState === "visible") &&
        (typeof navigator === "undefined" || navigator.onLine !== false),
    );
  };
  const restoreSelectedConnection = () => {
    const tokenId = selectedTokenId.value;
    if (!tokenId || !desiredConnections.has(tokenId)) return;
    const connection = wsConnections.value[tokenId];
    if (connection?.status === "connected") {
      try {
        connection.client?.sendHeartbeat();
        checkSelectedConnectionHealth();
      } catch (error) {
        wsLogger.warn("恢复页面时检查连接失败", error);
      }
    } else {
      connectionRecovery.schedule(tokenId, { reset: true, immediate: true });
    }
  };
  const handleVisibilityChange = () => {
    if (document.visibilityState === "visible") {
      reconcileStaleCrossTabLeases().catch(() => {});
      restoreSelectedConnection();
    } else invalidateForeground();
  };
  // A page kept in the browser's back/forward cache keeps its store too.
  const handlePageHide = () => {
    releaseAllLiveConnectionLocks();
    const ownTokenIds = new Set<string>([
      ...Object.keys(wsConnections.value),
      ...desiredConnections,
    ]);
    for (const lock of Object.values(connectionLocks.value)) {
      if (lock.tokenId) ownTokenIds.add(lock.tokenId);
    }
    if (typeof localStorage !== "undefined") {
      for (const key of listLocalStorageKeys()) {
        if (!key.startsWith("ws_connection_")) continue;
        try {
          const raw = localStorage.getItem(key);
          if (!raw) continue;
          const parsed = JSON.parse(raw) as Partial<CrossTabConnectionState>;
          if (
            parsed?.sessionId === currentSessionId &&
            (parsed.action === "connecting" || parsed.action === "connected")
          ) {
            ownTokenIds.add(key.replace("ws_connection_", ""));
          }
        } catch {
          // Ignore malformed lease entries during page unload.
        }
      }
    }
    for (const tokenId of ownTokenIds) {
      connectionGeneration.set(
        tokenId,
        (connectionGeneration.get(tokenId) || 0) + 1,
      );
      connectionRecovery.cancel(tokenId);
      const conn = wsConnections.value[tokenId];
      if (conn) {
        if (conn.status === "connecting")
          releaseConnectionLock(tokenId, "connect");
        conn.status = "disconnected";
        try {
          conn.client?.disconnect?.();
        } catch {
          // Ignore transport teardown errors during page unload.
        }
      }
      updateCrossTabConnectionState(tokenId, "disconnected");
    }
  };
  const handlePageShow = (event: PageTransitionEvent) => {
    if (event.persisted) handleVisibilityChange();
  };
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }
  if (typeof window !== "undefined" && window.addEventListener) {
    window.addEventListener("online", restoreSelectedConnection);
    window.addEventListener("offline", invalidateForeground);
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("pageshow", handlePageShow);
  }
  onScopeDispose(() => {
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
    if (typeof window !== "undefined" && window.removeEventListener) {
      window.removeEventListener("online", restoreSelectedConnection);
      window.removeEventListener("offline", invalidateForeground);
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("pageshow", handlePageShow);
      if (storageListener) {
        window.removeEventListener("storage", storageListener);
        storageListener = null;
      }
    }
    releaseAllLiveConnectionLocks();
    connectionMonitor.stopMonitoring();
    connectionRecovery.dispose();
    gameTokensSyncListeners.delete(reconcileRemovedAccountConnections);
    tokenStoreInitialized = false;
    rateLimiterCallbackRegistered = false;
  });

  // WebSocket连接管理（重构版 - 防重连）
  const createWebSocketConnection = async (
    tokenId: string,
    base64Token: string,
    customWsUrl: string | null = null,
    fromRecovery = false,
    forceTakeover = false,
  ) => {
    wsLogger.info(`开始创建连接: ${tokenId}`);
    const generation = connectionGeneration.get(tokenId) || 0;
    if (!fromRecovery && selectedTokenId.value === tokenId) {
      desiredConnections.add(tokenId);
    }

    // Another caller may already be creating or using this account's client.
    // Returning no client also prevents batch tasks from claiming ownership.
    const hasLiveClient = () =>
      Boolean(
        wsConnections.value[tokenId]?.client &&
        ["connected", "connecting"].includes(
          wsConnections.value[tokenId]?.status || "",
        ),
      );
    if (hasLiveClient()) return null;

    // 1. 获取连接锁，防止竞态条件
    const lockAcquired = await acquireConnectionLock(tokenId, "connect");
    if (!lockAcquired) {
      wsLogger.error(`无法获取连接锁: ${tokenId}`);
      return null;
    }

    try {
      // A previous request can finish while this caller waits for the lock.
      if (hasLiveClient()) {
        releaseConnectionLock(tokenId, "connect");
        return null;
      }
      if (
        fromRecovery &&
        (!desiredConnections.has(tokenId) || selectedTokenId.value !== tokenId)
      ) {
        releaseConnectionLock(tokenId, "connect");
        return null;
      }
      // Atomically claim the per-account lease across upgraded tabs. Keep the
      // existing fallback for browsers without Web Locks; those cannot offer
      // the same cross-tab guarantee.
      let previousConnection: Partial<WebSocketConnection> | undefined;
      const claimConnection = async (isActive: () => boolean) => {
        if (
          !isActive() ||
          (connectionGeneration.get(tokenId) || 0) !== generation
        )
          return false;
        if (!forceTakeover && checkCrossTabConnection(tokenId)) {
          await reconcileStaleCrossTabLeases(tokenId);
          if (
            !isActive() ||
            (connectionGeneration.get(tokenId) || 0) !== generation
          )
            return false;
          if (checkCrossTabConnection(tokenId)) return false;
        }
        previousConnection = wsConnections.value[tokenId];
        if (previousConnection) {
          wsLogger.debug(`优雅关闭现有连接: ${tokenId}`);
          await closeWebSocketConnectionAsync(
            tokenId,
            true,
            previousConnection,
          );
        }
        if (!isActive()) {
          if (
            (connectionGeneration.get(tokenId) || 0) === generation &&
            shouldKeepRecovering(tokenId)
          ) {
            connectionRecovery.schedule(tokenId, {
              reset: true,
              immediate: true,
            });
          }
          return false;
        }
        if (
          (connectionGeneration.get(tokenId) || 0) !== generation ||
          (fromRecovery &&
            (!desiredConnections.has(tokenId) ||
              selectedTokenId.value !== tokenId))
        )
          return false;
        if (!forceTakeover && checkCrossTabConnection(tokenId)) {
          await reconcileStaleCrossTabLeases(tokenId);
          if (
            !isActive() ||
            (connectionGeneration.get(tokenId) || 0) !== generation
          )
            return false;
          if (checkCrossTabConnection(tokenId)) return false;
        }
        await acquireLiveConnectionLock(tokenId);
        if (
          !isActive() ||
          (connectionGeneration.get(tokenId) || 0) !== generation ||
          (!forceTakeover && checkCrossTabConnection(tokenId))
        ) {
          releaseLiveConnectionLock(tokenId);
          return false;
        }
        updateCrossTabConnectionState(tokenId, "connecting");
        return true;
      };
      const claimed = await withConnectionLease(tokenId, claimConnection);
      if (
        !claimed ||
        (connectionGeneration.get(tokenId) || 0) !== generation ||
        (fromRecovery &&
          (!desiredConnections.has(tokenId) ||
            selectedTokenId.value !== tokenId))
      ) {
        if (claimed) updateCrossTabConnectionState(tokenId, "disconnected");
        wsLogger.debug(
          `跳过创建，其他标签页已有连接或本次恢复已取消: ${tokenId}`,
        );
        releaseConnectionLock(tokenId, "connect");
        if (
          !fromRecovery &&
          (connectionGeneration.get(tokenId) || 0) === generation &&
          checkCrossTabConnection(tokenId) &&
          shouldKeepRecovering(tokenId)
        ) {
          setupCrossTabListener();
          connectionRecovery.schedule(tokenId);
        }
        return null;
      }

      // 5. 解析token
      const parseResult = parseBase64Token(base64Token);
      let actualToken;
      if (parseResult.success) {
        actualToken = parseResult.data.actualToken;
      } else {
        if (validateToken(base64Token)) {
          actualToken = base64Token;
        } else {
          throw new Error(`Token无效: ${parseResult.error}`);
        }
      }
      // 6. 构建WebSocket URL
      const baseWsUrl = gameWebSocketUrl(actualToken);

      const wsUrl = customWsUrl || baseWsUrl;
      const safeWsUrl = wsUrl.split("?")[0];
      const previousHandshakeFailure =
        fromRecovery &&
        previousConnection?.client?.url === wsUrl &&
        previousConnection.actualToken === actualToken
          ? previousConnection.handshakeFailure
          : undefined;
      const credentialVersion = getCredentialVersion(tokenId);

      // 7. 创建新的WebSocket客户端（增强版）
      const wsClient = new XyzwWebSocketClient({
        url: wsUrl,
        utils: g_utils,
        heartbeatMs: 5000,
      });

      // 8. 设置连接状态（带会话ID）
      wsConnections.value[tokenId] = {
        client: wsClient,
        status: "connecting",
        tokenId,
        wsUrl: safeWsUrl,
        actualToken,
        sessionId: currentSessionId,
        connectedAt: null,
        lastMessage: null,
        lastError: null,
        reconnectAttempts: 0,
        randomSeedSynced: false,
        lastRandomSeedSource: null,
        lastRandomSeed: null,
      };

      // Capture the reactive record: an older client's callbacks must not update its replacement.
      const connection = wsConnections.value[tokenId];
      const isCurrentConnection = () =>
        Boolean(connection && wsConnections.value[tokenId] === connection);
      const usingCurrentCredential = () => {
        syncGameTokensFromStorage();
        const latest = gameTokens.value.find((item) => item.id === tokenId);
        return (
          latest?.token === base64Token &&
          (latest.wsUrl ?? null) === customWsUrl &&
          getCredentialVersion(tokenId) === credentialVersion
        );
      };
      const recoverConnectionCredential = async (
        confirmedRejection: boolean,
      ) => {
        if (connection.credentialRecovery) return;
        const matches = usingCurrentCredential();
        if (!isCurrentConnection()) return;
        const refreshGeneration = connectionGeneration.get(tokenId);

        if (confirmedRejection) {
          connection.status = "error";
          connection.lastError = {
            timestamp: new Date().toISOString(),
            error: "服务端拒绝了当前登录凭据",
          };
          if (matches) {
            connection.credentialRecovery = {
              version: credentialVersion,
              status: "refreshing",
            };
          }
          try {
            wsClient.cancelPendingCommands?.("登录校验未通过");
            wsClient.disconnect();
          } catch (error) {
            wsLogger.warn(`关闭登录校验失败的连接 [${tokenId}]`, error);
          }
          releaseConnectionLock(tokenId, "connect");
          updateCrossTabConnectionState(tokenId, "disconnected");
        }

        if (!matches) {
          connectionRecovery.schedule(tokenId, {
            reset: true,
            immediate: true,
          });
          return;
        }
        // Keep the ordinary reconnect watchdog if the credential source hangs.
        connectionRecovery.schedule(tokenId, { delayMs: 15000 });
        const outcome = await refreshConnectionCredential(
          tokenId,
          credentialVersion,
          base64Token,
        );
        if (!isCurrentConnection() || connection.status === "disconnecting")
          return;

        const reason = outcome.status === "failed" ? outcome.reason : undefined;
        const refreshUnavailable =
          outcome.status === "unsupported" ||
          reason === "unavailable" ||
          reason === "role-unconfirmed";
        // A handshake alone cannot identify an authentication failure.
        if (
          !confirmedRejection &&
          (refreshUnavailable || outcome.status === "refreshed")
        )
          connection.handshakeFailure = "refresh-attempted";

        if (confirmedRejection) delete connection.credentialRecovery;
        const recoveryStatus =
          reason === "login-expired"
            ? "relogin-required"
            : confirmedRejection && refreshUnavailable
              ? "refresh-unavailable"
              : undefined;
        if (
          recoveryStatus &&
          refreshGeneration === connectionGeneration.get(tokenId) &&
          usingCurrentCredential() &&
          isCurrentConnection()
        ) {
          connection.credentialRecovery = {
            version: credentialVersion,
            status: recoveryStatus,
            reason,
          };
          connection.status = "disconnected";
          connectionRecovery.cancel(tokenId);
          return;
        }
        if (
          refreshGeneration === connectionGeneration.get(tokenId) &&
          (outcome.status === "refreshed" || outcome.status === "stale")
        ) {
          connectionRecovery.schedule(tokenId, {
            reset: true,
            immediate: true,
          });
        }
      };
      (
        wsClient as XyzwWebSocketClient & {
          beforeSend?: (() => boolean) | null;
        }
      ).beforeSend = () =>
        isCurrentConnection() && ensureActiveSendLease(tokenId);
      let established = false;
      let discardingStale = false;
      const isStaleAttempt = () =>
        !established &&
        ((connectionGeneration.get(tokenId) || 0) !== generation ||
          (fromRecovery &&
            (!desiredConnections.has(tokenId) ||
              selectedTokenId.value !== tokenId)));
      const discardStaleConnection = () => {
        if (discardingStale) return;
        discardingStale = true;
        releaseConnectionLock(tokenId, "connect");
        closeWebSocketConnectionAsync(tokenId, true, connection).then(() => {
          if (!wsConnections.value[tokenId] && shouldKeepRecovering(tokenId))
            connectionRecovery.schedule(tokenId, {
              reset: true,
              immediate: true,
            });
        });
      };

      // 9. 设置事件监听（增强版）
      wsClient.onConnect = () => {
        const finishHandshake = () => {
          if (!isCurrentConnection() || connection?.status !== "connecting")
            return;
          if (isStaleAttempt() || discardingStale) {
            discardStaleConnection();
            return;
          }
          // A different tab may have taken over while this handshake was
          // frozen. Do not overwrite its lease or send initialization commands.
          let ownsLease = false;
          try {
            const owner = JSON.parse(
              localStorage.getItem(`ws_connection_${tokenId}`) || "null",
            );
            ownsLease =
              owner?.sessionId === currentSessionId &&
              owner.action === "connecting";
          } catch (error) {
            wsLogger.warn("无法核验跨标签页连接归属", error);
          }
          if (!ownsLease) {
            discardStaleConnection();
            return;
          }
          established = true;
          wsLogger.wsConnect(tokenId);
          if (wsConnections.value[tokenId]) {
            wsConnections.value[tokenId].status = "connected";
            wsConnections.value[tokenId].connectedAt = new Date().toISOString();
            wsConnections.value[tokenId].reconnectAttempts = 0;
            wsConnections.value[tokenId].randomSeedSynced = false;
            wsConnections.value[tokenId].lastRandomSeedSource = null;
            wsConnections.value[tokenId].lastRandomSeed = null;
          }
          updateCrossTabConnectionState(tokenId, "connected");
          if (desiredConnections.has(tokenId)) {
            connectionMonitor.startMonitoring();
            connectionRecovery.markConnected(tokenId);
          }
          releaseConnectionLock(tokenId, "connect");
          if (
            tokenId === selectedToken.value?.id ||
            tokenId === selectedTokenId.value
          ) {
            clearChatCache();
          }
          try {
            wsClient.send("role_getroleinfo");
          } catch (error) {
            wsLogger.warn(`初始化角色信息请求失败 [${tokenId}]`, error);
          }
        };
        // Serialize the final lease check/write with claims from other new tabs.
        withConnectionLease(tokenId, (isActive) => {
          if (isActive()) finishHandshake();
        }).catch(() => {
          if (isCurrentConnection()) discardStaleConnection();
        });
      };

      wsClient.onHeartbeat = () => {
        if (!isCurrentConnection() || connection?.status !== "connected")
          return;
        try {
          const key = `ws_connection_${tokenId}`;
          const owner = JSON.parse(localStorage.getItem(key) || "null");
          if (
            owner?.sessionId &&
            owner.sessionId !== currentSessionId &&
            (owner.action === "connecting" || owner.action === "connected") &&
            (isLiveLockLease(owner) || Date.now() - owner.timestamp < 120000)
          ) {
            // A suspended page can miss a storage event while another tab
            // takes over. Relinquish the stale client without rewriting its lease.
            relinquishSupersededConnection(tokenId, connection);
            return;
          }
          if (
            owner?.sessionId === currentSessionId &&
            owner.action === "connected" &&
            Date.now() - owner.timestamp >= 10000
          )
            updateCrossTabConnectionState(tokenId, "connected");
        } catch (error) {
          wsLogger.warn("续期跨标签页连接状态失败", error);
        }
      };

      wsClient.onDisconnect = async (event: {
        code?: number;
        reason?: string;
      }) => {
        if (!isCurrentConnection()) return;
        if (isStaleAttempt() || discardingStale) {
          discardStaleConnection();
          return;
        }
        const reason = event.code === 1006 ? "异常断开" : event.reason || "";
        wsLogger.wsDisconnect(tokenId, reason);
        releaseConnectionLock(tokenId, "connect");
        if (wsConnections.value[tokenId]) {
          const conn = wsConnections.value[tokenId];
          if (conn.status === "disconnected" || conn.credentialRecovery) return;
          const wasDisconnecting = conn.status === "disconnecting";
          conn.status = "disconnected";
          conn.randomSeedSynced = false;
          updateCrossTabConnectionState(tokenId, "disconnected");

          if (wasDisconnecting) return;
          if (
            isTokenExpiredReason(event.reason) &&
            !checkCrossTabConnection(tokenId)
          ) {
            await recoverConnectionCredential(true);
            return;
          }

          // 1006 does not expose why the handshake failed. Retry the same
          // credential first. The refresh outcome decides if it can be tried again.
          if (event.code === 1006 && !conn.connectedAt) {
            conn.handshakeFailure = previousHandshakeFailure ?? "retry";
            if (
              previousHandshakeFailure === "retry" &&
              shouldKeepRecovering(tokenId) &&
              (typeof navigator === "undefined" ||
                navigator.onLine !== false) &&
              !checkCrossTabConnection(tokenId)
            ) {
              await recoverConnectionCredential(false);
              return;
            }
          }
          connectionRecovery.schedule(tokenId);
        }
      };

      wsClient.onError = (error: unknown) => {
        if (!isCurrentConnection()) return;
        if (isStaleAttempt() || discardingStale) {
          discardStaleConnection();
          return;
        }
        wsLogger.wsError(tokenId, error);
        if (wsConnections.value[tokenId]) {
          wsConnections.value[tokenId].status = "error";
          wsConnections.value[tokenId].lastError = {
            timestamp: new Date().toISOString(),
            error: getErrorMessage(error),
            url: safeWsUrl,
          };
        }
        releaseConnectionLock(tokenId, "connect");
      };

      // 10. 设置消息监听
      wsClient.setMessageListener((message: ProtoMsg) => {
        if (!isCurrentConnection()) return;
        if (isStaleAttempt() || discardingStale) {
          discardStaleConnection();
          return;
        }
        const cmd = message?.cmd || "unknown";
        wsLogger.wsMessage(tokenId, cmd, true);

        if (wsConnections.value[tokenId]) {
          wsConnections.value[tokenId].lastMessage = {
            timestamp: new Date().toISOString(),
            data: message,
            cmd: message?.cmd,
          };
          if (
            message &&
            isConnectionTokenRejection(message) &&
            ["connected", "connecting"].includes(connection.status || "") &&
            ensureActiveSendLease(tokenId)
          ) {
            return recoverConnectionCredential(true);
          }
          return handleGameMessage(tokenId, message, wsClient);
        }
      });

      // 11. 初始化连接
      wsClient.init();

      wsLogger.verbose(`WebSocket客户端创建成功: ${tokenId}`);
      return wsClient;
    } catch (error) {
      wsLogger.error(`创建连接失败 [${tokenId}]:`, error);
      updateCrossTabConnectionState(tokenId, "disconnected");
      releaseConnectionLock(tokenId, "connect");
      if (
        error instanceof ConnectionLeaseTimeoutError &&
        !fromRecovery &&
        (connectionGeneration.get(tokenId) || 0) === generation &&
        shouldKeepRecovering(tokenId)
      ) {
        connectionRecovery.schedule(tokenId);
      }
      return null;
    }
  };

  /**
   * Close the current transport before replacing its connection record.
   * @param {string} tokenId Account connection to close.
   * @returns {Promise<void>} Resolves after transport closure or the five-second limit.
   */
  const closeWebSocketConnectionAsync = async (
    tokenId: string,
    preserveRecovery = false,
    expectedConnection?: Partial<WebSocketConnection>,
    expectedSocket?: unknown,
  ) => {
    const cancelRecovery = () => {
      connectionGeneration.set(
        tokenId,
        (connectionGeneration.get(tokenId) || 0) + 1,
      );
      desiredConnections.delete(tokenId);
      connectionRecovery.cancel(tokenId);
    };
    if (!preserveRecovery && !expectedConnection) cancelRecovery();
    const lockAcquired = await acquireConnectionLock(tokenId, "disconnect");
    if (!lockAcquired) {
      wsLogger.warn(`无法获取断开连接锁: ${tokenId}`);
      return;
    }

    try {
      const connection = wsConnections.value[tokenId];
      if (
        expectedConnection &&
        (toRaw(connection) !== toRaw(expectedConnection) ||
          (expectedSocket !== undefined &&
            toRaw(connection?.client?.socket ?? null) !==
              toRaw(expectedSocket)))
      )
        return;
      if (!preserveRecovery && expectedConnection) cancelRecovery();
      if (connection && connection.client) {
        wsLogger.debug(`开始优雅关闭连接: ${tokenId}`);

        connection.status = "disconnecting";
        updateCrossTabConnectionState(tokenId, "disconnecting");

        // disconnect() clears client.socket immediately, before the native close event.
        const socket = connection.client.socket;
        connection.client.disconnect();

        // 等待连接完全关闭
        await new Promise<void>((resolve) => {
          let pollTimer: ReturnType<typeof setTimeout> | undefined;
          const finish = () => {
            clearTimeout(timeoutTimer);
            clearTimeout(pollTimer);
            resolve();
          };
          const timeoutTimer = setTimeout(finish, 5000);
          const checkDisconnected = () => {
            if (!socket || socket.readyState === WebSocket.CLOSED) {
              finish();
            } else {
              pollTimer = setTimeout(checkDisconnected, 100);
            }
          };
          checkDisconnected();
        });

        if (wsConnections.value[tokenId] === connection) {
          delete wsConnections.value[tokenId];
          inFlightBattleVersion.delete(tokenId);
          updateCrossTabConnectionState(tokenId, "disconnected");
        }
        wsLogger.info(`连接已优雅关闭: ${tokenId}`);
      }
    } catch (error) {
      wsLogger.error(`关闭连接失败 [${tokenId}]:`, error);
    } finally {
      releaseConnectionLock(tokenId, "disconnect");
    }
  };

  // 同步版本的关闭连接（保持向后兼容）
  const closeWebSocketConnection = (tokenId: string) => {
    closeWebSocketConnectionAsync(tokenId).catch((error) => {
      wsLogger.error(`关闭连接异步操作失败 [${tokenId}]:`, error);
    });
  };

  // A batch task may close only the transport it created, even after waiting
  // for another disconnect to finish.
  const closeWebSocketConnectionIfCurrent = (
    tokenId: string,
    expectedClient: XyzwWebSocketClient,
    expectedSocket: unknown,
  ) => {
    const connection = wsConnections.value[tokenId];
    if (
      !connection ||
      toRaw(connection.client) !== toRaw(expectedClient) ||
      toRaw(connection.client?.socket ?? null) !== toRaw(expectedSocket)
    )
      return;
    closeWebSocketConnectionAsync(
      tokenId,
      false,
      connection,
      expectedSocket,
    ).catch((error) => {
      wsLogger.error(`关闭连接异步操作失败 [${tokenId}]:`, error);
    });
  };

  const getWebSocketStatus = (tokenId: string) => {
    return wsConnections.value[tokenId]?.status || "disconnected";
  };

  // 获取WebSocket客户端
  const getWebSocketClient = (tokenId: string) => {
    return wsConnections.value[tokenId]?.client || null;
  };

  // 设置消息监听器
  const setMessageListener = (listener: any) => {
    if (selectedToken.value) {
      const connection = wsConnections.value[selectedToken.value.id];
      if (connection && connection.client) {
        connection.client.setMessageListener(listener);
      }
    }
  };

  // 设置是否显示消息
  const setShowMsg = (show: any) => {
    if (selectedToken.value) {
      const connection = wsConnections.value[selectedToken.value.id];
      if (connection && connection.client) {
        connection.client.setShowMsg(show);
      }
    }
  };

  // 同步取消已失权连接中尚未发出的命令并优雅关闭旧连接，防止旧页在收到 storage 通知前继续发包
  const relinquishSupersededConnection = (
    tokenId: string,
    connection: Partial<WebSocketConnection> | undefined,
    reason = `该账号已被其他标签页接管，已停止发送命令 [${tokenId}]`,
  ) => {
    if (!connection) return;
    releaseLiveConnectionLock(tokenId);
    persistedLeaseTokenIds.delete(tokenId);
    const client = connection.client as
      | (XyzwWebSocketClient & {
          cancelPendingCommands?: (message?: string) => void;
        })
      | null
      | undefined;
    if (typeof client?.cancelPendingCommands === "function") {
      client.cancelPendingCommands(reason);
    }
    if (connection.status !== "disconnecting") {
      connection.status = "disconnecting";
      closeWebSocketConnectionAsync(tokenId, false, connection).catch(
        (error) => {
          wsLogger.error(`关闭失效连接失败 [${tokenId}]:`, error);
        },
      );
    }
  };

  // 发送前实时核对 localStorage 中的当前跨标签页租约，若已被接管或失效则立即停发并释放旧连接
  const ensureActiveSendLease = (tokenId: string): boolean => {
    if (typeof localStorage === "undefined" || !localStorage?.getItem) {
      return true;
    }
    const connection = wsConnections.value[tokenId];
    if (!connection || connection.sessionId !== currentSessionId) {
      return true;
    }
    let leaseLost = false;
    try {
      const raw = localStorage.getItem(`ws_connection_${tokenId}`);
      if (!raw) {
        leaseLost = persistedLeaseTokenIds.has(tokenId);
      } else {
        const state = JSON.parse(raw) as Partial<CrossTabConnectionState>;
        leaseLost =
          state?.sessionId !== currentSessionId ||
          (state.action !== "connecting" && state.action !== "connected");
      }
    } catch {
      leaseLost = false;
    }
    if (!leaseLost) {
      return true;
    }
    wsLogger.info(
      `发送前检测到连接已失去跨标签页租约，取消待发命令并断开旧连接: ${tokenId}`,
    );
    relinquishSupersededConnection(tokenId, connection);
    return false;
  };

  // 发送消息到WebSocket
  const sendMessage = (
    tokenId: string,
    cmd: string,
    params = {},
    options = {},
  ) => {
    const connection = wsConnections.value[tokenId];
    if (!connection || connection.status !== "connected") {
      wsLogger.error(`WebSocket未连接，无法发送消息 [${tokenId}]`);
      return false;
    }
    if (!ensureActiveSendLease(tokenId)) {
      return false;
    }

    try {
      const client = connection.client;
      if (!client) {
        wsLogger.error(`WebSocket客户端不存在 [${tokenId}]`);
        return false;
      }

      client.send(cmd, params, options);
      wsLogger.wsMessage(tokenId, cmd, false);

      return true;
    } catch (error) {
      wsLogger.error(`发送失败 [${tokenId}] ${cmd}:`, getErrorMessage(error));
      return false;
    }
  };

  // Promise版发送消息
  /**
   * Attach the current battle version where required and await a protocol response.
   * @param {string} tokenId Account connection to use.
   * @param {string} cmd Registered protocol command.
   * @param {object} params Command body supplied by the caller.
   * @param {number} timeout Request timeout in milliseconds.
   * @param {object} [options] Optional send controls forwarded to client.sendWithPromise.
   * @param {Function} [options.beforeSend] Optional per-request dequeue validator run right before wire send.
   * @returns {Promise<unknown>} Server response; rejects for connection or command errors.
   */
  const sendMessageWithPromise = async (
    tokenId: string,
    cmd: string,
    params = {},
    timeout = 5000,
    options?: { beforeSend?: (task?: unknown) => boolean | void },
  ) => {
    const connection = wsConnections.value[tokenId];
    if (!connection || connection.status !== "connected") {
      return Promise.reject(new Error(`WebSocket未连接 [${tokenId}]`));
    }
    if (
      typeof ensureActiveSendLease === "function" &&
      !ensureActiveSendLease(tokenId)
    ) {
      return Promise.reject(
        Object.assign(
          new Error(`该账号已被其他标签页接管，已停止发送命令 [${tokenId}]`),
          { notSent: true },
        ),
      );
    }

    const client = connection.client;
    if (!client) {
      return Promise.reject(new Error(`WebSocket客户端不存在 [${tokenId}]`));
    }

    // 为战斗相关命令自动注入 battleVersion
    const battleCommands = [
      "fight_startareaarena",
      "fight_startpvp",
      "fight_starttower",
      "fight_startboss",
      "fight_startlegionboss",
      "fight_startdungeon",
      "fight_level",
    ];
    if (battleCommands.includes(cmd)) {
      const battleVersion =
        accountGameData.forToken(tokenId).value.battleVersion;
      params = { battleVersion, ...params };
      wsLogger.info(
        `⚔️ [战斗命令] 注入 battleVersion: ${battleVersion} [${cmd}]`,
      );
    }

    const hasOptions = Boolean(
      options && typeof options === "object" && Object.keys(options).length > 0,
    );
    try {
      const result = await (hasOptions
        ? (
            client as XyzwWebSocketClient & {
              sendWithPromise: (
                c: string,
                p: unknown,
                t: number,
                o?: unknown,
              ) => Promise<unknown>;
            }
          ).sendWithPromise(cmd, params, timeout, options)
        : client.sendWithPromise(cmd, params, timeout));

      // 特殊日志：fight_starttower 响应
      if (cmd === "fight_starttower") {
        wsLogger.info(`🗼 [咸将塔] 收到爬塔响应 [${tokenId}]:`, result);
      }

      return result;
    } catch (error) {
      // 特殊日志：fight_starttower 错误
      if (cmd === "fight_starttower") {
        wsLogger.error(
          `🗼 [咸将塔] 爬塔请求失败 [${tokenId}]:`,
          getErrorMessage(error),
        );
      }
      return Promise.reject(error);
    }
  };

  // 发送心跳消息
  const sendHeartbeat = (tokenId: string) => {
    return sendMessage(tokenId, "heart_beat");
  };

  // 发送获取角色信息请求（异步处理）
  const sendGetRoleInfo = async (
    tokenId: string,
    params = {},
    retryCount = 0,
  ) => {
    try {
      const sentActualToken = wsConnections.value[tokenId]?.actualToken ?? null;
      // 增加超时时间到15秒，并添加重试机制
      const timeout = 15000;
      const roleInfo = (await sendMessageWithPromise(
        tokenId,
        "role_getroleinfo",
        params,
        timeout,
      )) as { role?: unknown } | undefined;

      // 手动更新游戏数据（因为响应可能不会自动触发消息处理）
      if (roleInfo) {
        rememberRoleId(tokenId, roleInfo.role, sentActualToken);
        const accountData = accountGameData.forToken(tokenId);
        accountData.value.roleInfo = roleInfo;
        accountData.value.lastUpdated = new Date().toISOString();
        gameLogger.verbose("角色信息已通过 Promise 更新");
      }

      return roleInfo;
    } catch (error) {
      gameLogger.error(
        `获取角色信息失败 [${tokenId}]:`,
        getErrorMessage(error),
      );

      // 重试机制：最多重试2次，每次间隔1秒
      if (retryCount < 2) {
        gameLogger.info(
          `正在重试获取角色信息 [${tokenId}]，重试次数: ${retryCount + 1}`,
        );
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return sendGetRoleInfo(tokenId, params, retryCount + 1);
      }

      throw error;
    }
  };

  // 发送获取数据版本请求
  const sendGetDataBundleVersion = (tokenId: string, params = {}) => {
    return sendMessageWithPromise(tokenId, "system_getdatabundlever", params);
  };

  // 发送签到请求
  const sendSignIn = (tokenId: string) => {
    return sendMessageWithPromise(tokenId, "system_signinreward");
  };

  // 发送领取日常任务奖励
  const sendClaimDailyReward = (tokenId: string, rewardId = 0) => {
    return sendMessageWithPromise(tokenId, "task_claimdailyreward", {
      rewardId,
    });
  };

  // 发送获取队伍信息
  const sendGetTeamInfo = (tokenId: string, params = {}) => {
    return sendMessageWithPromise(tokenId, "presetteam_getinfo", params);
  };

  //发送消息到世界
  const sendMessageToWorld = (tokenId: string, message: string) => {
    return sendMessageWithPromise(tokenId, "system_sendchatmessage", {
      channel: 1,
      emojiId: 0,
      extra: null,
      msg: message,
      msgType: 1,
    });
  };
  //发送消息到俱乐部
  const sendMessageToLegion = (tokenId: string, message: string) => {
    return sendMessageWithPromise(tokenId, "system_sendchatmessage", {
      channel: 2,
      emojiId: 0,
      extra: null,
      msg: message,
      msgType: 1,
    });
  };

  // 发送自定义游戏消息
  const sendGameMessage = (
    tokenId: string,
    cmd: string,
    params = {},
    options: { usePromise?: boolean; timeout?: number } & Record<
      string,
      unknown
    > = {},
  ) => {
    if (options.usePromise) {
      return sendMessageWithPromise(tokenId, cmd, params, options.timeout);
    } else {
      return sendMessage(tokenId, cmd, params, options);
    }
  };

  // 获取当前塔层数
  const getCurrentTowerLevel = () => {
    try {
      // 从游戏数据中获取塔信息
      const roleInfo = gameData.value.roleInfo;
      if (!roleInfo || !roleInfo.role) {
        gameLogger.warn("角色信息不存在");
        return null;
      }

      const tower = roleInfo.role.tower;
      if (!tower) {
        gameLogger.warn("塔信息不存在");
        return null;
      }

      // 可能的塔层数字段（根据实际数据结构调整）
      const level =
        tower.level || tower.currentLevel || tower.floor || tower.stage;

      // 当前塔层数
      return level;
    } catch (error) {
      gameLogger.error("获取塔层数失败:", error);
      return null;
    }
  };

  // 获取详细塔信息
  const getTowerInfo = () => {
    try {
      const roleInfo = gameData.value.roleInfo;
      if (!roleInfo || !roleInfo.role) {
        return null;
      }

      return roleInfo.role.tower || null;
    } catch (error) {
      gameLogger.error("获取塔信息失败:", error);
      return null;
    }
  };

  // 工具方法
  const exportTokens = () => {
    return {
      tokens: gameTokens.value,
      exportedAt: new Date().toISOString(),
      version: "2.0",
    };
  };

  const importTokens = (data: any) => {
    try {
      if (data.tokens && Array.isArray(data.tokens)) {
        syncGameTokensFromStorage();
        const previousTokens = [...gameTokens.value];
        const previousIds = previousTokens.map((token) => token.id);
        withLocalGameTokensWrite(() => {
          gameTokens.value = data.tokens;
        });
        const persisted = persistGameTokensToStorage();
        if (!persisted.ok) {
          withLocalGameTokensWrite(() => {
            gameTokens.value = previousTokens;
          });
          return {
            success: false,
            message: "导入失败：浏览器本地存储空间不足或不可写",
          };
        }
        previousIds.forEach((id) => {
          bumpCredentialVersion(id);
          bumpBinVersion(id);
        });
        data.tokens.forEach((token: any) => {
          if (token?.id) {
            bumpCredentialVersion(token.id);
            bumpBinVersion(token.id);
          }
        });
        pendingBinRestoreBackups.clear();
        cleanupInvalidTokens();
        notifyGameTokensSynced();
        return {
          success: true,
          message: `成功导入 ${data.tokens.length} 个Token`,
        };
      } else {
        return { success: false, message: "导入数据格式错误" };
      }
    } catch (error) {
      return { success: false, message: `导入失败：${getErrorMessage(error)}` };
    }
  };

  const commitImportTokens = async (data: any) => {
    return withStoreWriteLease(async () => importTokens(data));
  };

  const clearAllTokens = async (
    options: { lockWaitTimeoutMs?: number } = {},
  ): Promise<TokenDeletionResult> => {
    let tokenIdsToCleanup: string[] = [];
    let openConnectionIds: string[] = [];
    const capturedOpenConnections = new Map<
      string,
      Partial<WebSocketConnection>
    >();
    const capturedWsLeases = new Map<string, string | null>();
    const capturedActiveJsons = new Map<string, string | null>();
    let clearOutcome: TokenDeletionResult;

    try {
      clearOutcome = await withStoreWriteLease<TokenDeletionResult>(
        async () => {
          syncGameTokensFromStorage();
          const previousTokens = [...gameTokens.value];
          const previousGroups = tokenGroups.value.map((group) => ({
            ...group,
            tokenIds: [...group.tokenIds],
          }));
          const previousSeed = credentialVersionSeed;
          const previousBinSeed = binVersionSeed;
          const previousVersionSnapshots = new Map<
            string,
            {
              mem: number | undefined;
              stored: string | null;
              binMem: number | undefined;
              binStored: string | null;
            }
          >();

          tokenIdsToCleanup = Array.from(
            new Set([
              ...Object.keys(wsConnections.value),
              ...previousTokens.map((token) => token.id),
            ]),
          );

          // Probe localStorage writability with the unchanged list BEFORE
          // clearing IndexedDB or publishing any removal to other tabs.
          const storageProbe = verifyGameTokensStorageWritable();
          if (!storageProbe.ok) {
            return {
              ok: false,
              listCleared: false,
              binCleared: false,
              retryable: true,
              reason: "storage_write_failed",
              message:
                "清除失败：写入浏览器本地存储失败，已保留原有账号与 BIN 凭据，请重试",
            };
          }

          // Enumerate and backup EVERY IndexedDB record (committed accounts AND
          // pending-import BINs) before clearing, aborting immediately if backup
          // or DB open fails so pending BINs are never lost on rollback.
          resetStaleIdbError();
          const backedUpBins = new Map<
            string,
            {
              data: ArrayBuffer;
              credentialVersion: number | null;
              binVersion: number | null;
              binWriteToken: string | null;
            }
          >();
          const hasGetAllKeys = typeof getAllKeys === "function";
          let existingIdbKeys: string[] = [];
          if (hasGetAllKeys) {
            try {
              existingIdbKeys = await getAllKeys();
            } catch (keyError) {
              wsLogger.error("枚举本地 BIN 凭据失败:", keyError);
              return {
                ok: false,
                listCleared: false,
                binCleared: false,
                retryable: true,
                reason: "bin_delete_failed",
                message:
                  "清除失败：读取本地 BIN 凭据失败，已保留原有账号与待导入凭据，请关闭其他标签页后重试",
              };
            }
            if (hasIdbError()) {
              return {
                ok: false,
                listCleared: false,
                binCleared: false,
                retryable: true,
                reason: "bin_delete_failed",
                message:
                  "清除失败：读取本地 BIN 凭据失败，已保留原有账号与待导入凭据，请关闭其他标签页后重试",
              };
            }
          }

          const existingKeySet = new Set(existingIdbKeys);
          const keysToBackup = hasGetAllKeys
            ? Array.from(existingKeySet)
            : previousTokens.map((token) => token.id);

          if (keysToBackup.length > 0) {
            let backupFailed = false;
            await Promise.all(
              keysToBackup.map(async (key) => {
                try {
                  if (typeof getArrayBufferRecord === "function") {
                    const rec = await getArrayBufferRecord(key);
                    if (rec?.data) {
                      backedUpBins.set(key, {
                        data: rec.data,
                        credentialVersion: rec.credentialVersion,
                        binVersion: rec.binVersion,
                        binWriteToken: rec.binWriteToken,
                      });
                    } else if (hasGetAllKeys && existingKeySet.has(key)) {
                      backupFailed = true;
                    }
                  } else {
                    const buf = await getArrayBuffer(key);
                    if (buf) {
                      backedUpBins.set(key, {
                        data: buf,
                        credentialVersion: null,
                        binVersion: null,
                        binWriteToken: null,
                      });
                    } else if (hasGetAllKeys && existingKeySet.has(key)) {
                      backupFailed = true;
                    }
                  }
                } catch {
                  backupFailed = true;
                }
              }),
            );
            if (backupFailed || hasIdbError()) {
              return {
                ok: false,
                listCleared: false,
                binCleared: false,
                retryable: true,
                reason: "bin_delete_failed",
                message:
                  "清除失败：备份本地 BIN 凭据失败，已保留原有账号与待导入凭据，请关闭其他标签页后重试",
              };
            }
          }

          // Delete the exact backed-up keys when enumerated via getAllKeys (or
          // clearAll when getAllKeys is unavailable), BEFORE publishing [] to
          // localStorage, so backup and deletion cover the exact same record set.
          let binCleared = true;
          try {
            if (hasGetAllKeys) {
              const keysToDelete =
                typeof deleteArrayBufferIfUnchanged === "function"
                  ? Array.from(
                      new Set([
                        ...keysToBackup,
                        ...previousTokens.map((token) => token.id),
                      ]),
                    )
                  : keysToBackup;
              if (keysToDelete.length > 0) {
                resetStaleIdbError();
                const results = await Promise.all(
                  keysToDelete.map(async (key) => {
                    const snap = backedUpBins.get(key);
                    if (typeof deleteArrayBufferIfUnchanged === "function") {
                      const condStatus = await deleteArrayBufferIfUnchanged(
                        key,
                        snap
                          ? {
                              expectedBinWriteToken: snap.binWriteToken,
                              expectedData: snap.data,
                            }
                          : { expectedData: null },
                      );
                      return (
                        condStatus === "deleted" || condStatus === "missing"
                      );
                    }
                    return (await deleteArrayBuffer(key)) !== false;
                  }),
                );
                if (results.includes(false) || hasIdbError()) {
                  binCleared = false;
                }
              }
            } else {
              resetStaleIdbError();
              const cleared = await clearAll();
              if (cleared === false || hasIdbError()) {
                binCleared = false;
              }
            }
          } catch (idbError) {
            wsLogger.error("清空 IndexedDB BIN 凭据失败:", idbError);
            binCleared = false;
          }

          const restoreBackedUpBins = async () => {
            let allBinsRestored = true;
            await Promise.all(
              Array.from(backedUpBins.entries()).map(async ([key, snap]) => {
                try {
                  const status = await restoreBinIfMissing(
                    key,
                    snap.data,
                    snap.credentialVersion ?? getCredentialVersion(key),
                    snap.binVersion ?? getBinVersion(key),
                  );
                  if (status === "error") allBinsRestored = false;
                } catch {
                  allBinsRestored = false;
                }
              }),
            );
            return allBinsRestored;
          };

          if (!binCleared) {
            // If partial per-key deletion happened, restore all backed-up BINs concurrently.
            const allBinsRestored = await restoreBackedUpBins();
            return {
              ok: false,
              listCleared: false,
              binCleared: !allBinsRestored,
              retryable: true,
              reason: "bin_delete_failed",
              message: allBinsRestored
                ? "清除失败：清空本地 BIN 凭据失败，已保留原有账号与待导入凭据，请关闭其他标签页后重试"
                : "清除失败：清空本地 BIN 凭据失败且恢复部分凭据失败，请关闭其他标签页后重试清除",
            };
          }

          syncGameTokensFromStorage();
          const latestBeforeClear = [...gameTokens.value];
          tokenIdsToCleanup = Array.from(
            new Set([
              ...tokenIdsToCleanup,
              ...latestBeforeClear.map((token) => token.id),
            ]),
          );

          tokenIdsToCleanup.forEach((tokenId) => {
            previousVersionSnapshots.set(tokenId, {
              mem: tokenCredentialVersions.get(tokenId),
              stored: readStoredCredentialVersionRaw(tokenId),
              binMem: tokenBinVersions.get(tokenId),
              binStored: readStoredBinVersionRaw(tokenId),
            });
            bumpCredentialVersion(tokenId);
            bumpBinVersion(tokenId);
          });
          const restoreAllVersions = () => {
            previousVersionSnapshots.forEach((snap, tokenId) => {
              restoreCredentialVersionState(
                tokenId,
                snap.mem,
                previousSeed,
                snap.stored,
              );
              restoreBinVersionState(
                tokenId,
                snap.binMem,
                previousBinSeed,
                snap.binStored,
              );
            });
          };

          withLocalGameTokensWrite(() => {
            gameTokens.value = [];
          });
          const persisted = persistGameTokensToStorage();
          if (!persisted.ok) {
            withLocalGameTokensWrite(() => {
              gameTokens.value = latestBeforeClear;
            });
            tokenGroups.value = previousGroups;
            restoreAllVersions();
            const allBinsRestored = await restoreBackedUpBins();
            return {
              ok: false,
              listCleared: false,
              binCleared: !allBinsRestored,
              retryable: true,
              reason: "storage_write_failed",
              message: allBinsRestored
                ? "清除失败：写入浏览器本地存储失败，已保留原有账号与 BIN 凭据，请重试"
                : "清除失败：写入浏览器本地存储失败，且恢复原账号 BIN 凭据失败，请重试清除或重新登录",
            };
          }

          selectedTokenId.value = "";
          desiredConnections.clear();
          inFlightBattleVersion.clear();
          Object.keys(connectionRecoveryStatus.value).forEach((tokenId) => {
            connectionRecovery.cancel(tokenId);
          });
          tokenIdsToCleanup.forEach((tokenId) => {
            connectionRecovery.cancel(tokenId);
          });
          openConnectionIds = Object.keys(wsConnections.value);
          openConnectionIds.forEach((id) => {
            if (wsConnections.value[id]) {
              capturedOpenConnections.set(id, wsConnections.value[id]);
            }
          });
          const openConnectionSet = new Set(openConnectionIds);

          // Snapshot and clear non-open ws_connection_* keys INSIDE the lock so
          // post-lock cleanup never scans or wipes a brand-new account's lease
          // created by another tab while old local sockets finish closing.
          if (typeof localStorage !== "undefined") {
            const leaseKeys = new Set<string>(
              tokenIdsToCleanup.map((id) => `ws_connection_${id}`),
            );
            listLocalStorageKeys().forEach((key) => {
              if (key.startsWith("ws_connection_")) {
                leaseKeys.add(key);
              }
            });
            leaseKeys.forEach((key) => {
              const id = key.replace("ws_connection_", "");
              const raw = localStorage.getItem(key);
              if (openConnectionSet.has(id)) {
                capturedWsLeases.set(id, raw);
              } else if (raw !== null) {
                localStorage.removeItem(key);
              }
            });
          }
          openConnectionIds.forEach((id) => {
            capturedActiveJsons.set(id, snapshotLiveActiveConnectionJson(id));
          });
          pruneActiveConnections((id) => !openConnectionSet.has(id));
          Object.keys(connectionLocks.value).forEach((lockKey) => {
            const belongsToOpen = openConnectionIds.some((id) =>
              lockKey.startsWith(`${id}_`),
            );
            if (!belongsToOpen) {
              delete connectionLocks.value[lockKey];
            }
          });

          tokenGroups.value = [];
          accountGameData.clear();
          pendingBinRestoreBackups.clear();
          return {
            ok: true,
            listCleared: true,
            binCleared: true,
            retryable: false,
            reason: null,
          };
        },
        options.lockWaitTimeoutMs,
      );
    } catch (error) {
      const msg = getErrorMessage(error, "等待跨标签页锁超时");
      wsLogger.warn("清除所有账号等待锁失败:", error);
      return {
        ok: false,
        listCleared: false,
        binCleared: false,
        retryable: true,
        reason: "lock_timeout",
        message: msg.includes("超时")
          ? "清除失败：等待其他标签页完成账号保存超时，请稍后重试"
          : `清除失败：${msg}`,
      };
    }

    if (openConnectionIds.length > 0) {
      await Promise.all(
        openConnectionIds.map((tokenId) =>
          closeWebSocketConnectionAsync(
            tokenId,
            false,
            capturedOpenConnections.get(tokenId),
          ),
        ),
      );
    }

    if (!clearOutcome.ok) {
      if (clearOutcome.listCleared) {
        openConnectionIds.forEach((tokenId) => {
          removeOwnOrStaleWsLease(
            tokenId,
            capturedWsLeases.get(tokenId) ?? null,
            capturedActiveJsons.get(tokenId) ?? null,
          );
        });
      }
      return clearOutcome;
    }

    openConnectionIds.forEach((tokenId) => {
      removeOwnOrStaleWsLease(
        tokenId,
        capturedWsLeases.get(tokenId) ?? null,
        capturedActiveJsons.get(tokenId) ?? null,
      );
    });

    return clearOutcome;
  };

  const isTokenExpired = (token: TokenData, cutoffMs: number): boolean => {
    // 这些账号保留在本地，无论服务端签发的 Token 是否到期。
    if (
      token.importMethod === "url" ||
      token.importMethod === "bin" ||
      token.importMethod === "wxQrcode" ||
      token.importMethod === "mobile" ||
      token.importMethod === "wxForceLogout" ||
      token.upgradedToPermanent
    ) {
      return false;
    }
    // 未升级的手动导入记录在 24 小时未使用后可被本地清理。
    const lastUsedMs = new Date(
      token.lastUsed || token.createdAt || 0,
    ).getTime();
    return Number.isFinite(lastUsedMs) && lastUsedMs <= cutoffMs;
  };

  interface ExpiredCleanupFailure {
    tokenId: string;
    reason: TokenDeletionResult["reason"];
    retryable: boolean;
    binCleared: boolean;
    message: string;
  }

  interface ExpiredCleanupResult {
    ok: boolean;
    cleanedCount: number;
    skippedCount: number;
    restoredBinCount: number;
    failures: ExpiredCleanupFailure[];
    message: string;
  }

  const lastExpiredCleanupResult = ref<ExpiredCleanupResult | null>(null);

  const retryPendingBinRestores = async (
    options: { lockWaitTimeoutMs?: number } = {},
  ): Promise<{
    ok: boolean;
    restoredIds: string[];
    pausedIds: string[];
    failures: ExpiredCleanupFailure[];
  }> => {
    if (pendingBinRestoreBackups.size === 0) {
      return { ok: true, restoredIds: [], pausedIds: [], failures: [] };
    }
    try {
      return await withStoreWriteLease(async () => {
        syncGameTokensFromStorage();
        const restoredIds: string[] = [];
        const pausedIds: string[] = [];
        const failures: ExpiredCleanupFailure[] = [];
        const entries = Array.from(pendingBinRestoreBackups.entries());
        await Promise.all(
          entries.map(async ([tokenId, backup]) => {
            const latest = gameTokens.value.find((t) => t.id === tokenId);
            const latestRoleId = normalizeRoleId(latest?.roleId);
            const roleChanged = Boolean(
              backup.roleId && latestRoleId && latestRoleId !== backup.roleId,
            );
            if (
              !latest ||
              roleChanged ||
              getBinVersion(tokenId) !== backup.binVersion
            ) {
              pendingBinRestoreBackups.delete(tokenId);
              return;
            }
            // Cross-tab token edit without replacing BIN: verify the latest token
            // belongs to the same role before allowing automatic BIN restoration.
            if (latest.token !== backup.expectedToken) {
              const parsedLatestRoleId = extractRoleIdFromSessionToken(
                latest.token,
              );
              if (
                backup.roleId &&
                parsedLatestRoleId &&
                parsedLatestRoleId !== backup.roleId
              ) {
                pendingBinRestoreBackups.delete(tokenId);
                return;
              }
              if (
                backup.roleId &&
                parsedLatestRoleId &&
                parsedLatestRoleId === backup.roleId
              ) {
                backup.expectedToken = latest.token;
                backup.pausedForRoleVerification = false;
              } else {
                backup.pausedForRoleVerification = true;
                pausedIds.push(tokenId);
                return;
              }
            }
            if (backup.pausedForRoleVerification) {
              pausedIds.push(tokenId);
              return;
            }
            const restoreStatus = await restoreBinIfMissing(
              tokenId,
              backup.buffer,
              getCredentialVersion(tokenId),
              backup.binVersion,
            );
            if (restoreStatus === "stored") {
              pendingBinRestoreBackups.delete(tokenId);
              restoredIds.push(tokenId);
            } else if (restoreStatus === "exists") {
              syncGameTokensFromStorage();
              const latestAfter = gameTokens.value.find(
                (t) => t.id === tokenId,
              );
              const latestAfterRoleId = normalizeRoleId(latestAfter?.roleId);
              const afterRoleChanged = Boolean(
                backup.roleId &&
                latestAfterRoleId &&
                latestAfterRoleId !== backup.roleId,
              );
              if (
                !latestAfter ||
                afterRoleChanged ||
                getBinVersion(tokenId) !== backup.binVersion
              ) {
                pendingBinRestoreBackups.delete(tokenId);
              }
            } else {
              failures.push({
                tokenId,
                reason: "bin_restore_failed",
                retryable: true,
                binCleared: true,
                message: `账号「${latest.name || backup.name || tokenId}」的本地 BIN 凭据仍未恢复，请关闭其他标签页后重试或重新导入该账号`,
              });
            }
          }),
        );
        return {
          ok: failures.length === 0,
          restoredIds,
          pausedIds,
          failures,
        };
      }, options.lockWaitTimeoutMs);
    } catch (error) {
      const msg = getErrorMessage(error, "等待跨标签页锁超时");
      return {
        ok: false,
        restoredIds: [],
        pausedIds: [],
        failures: Array.from(pendingBinRestoreBackups.entries()).map(
          ([tokenId, backup]) => ({
            tokenId,
            reason: "lock_timeout",
            retryable: true,
            binCleared: true,
            message: `恢复账号「${backup.name || tokenId}」BIN 凭据等待锁失败：${msg}`,
          }),
        ),
      };
    }
  };

  const cleanExpiredTokensDetailed = async (
    options: { lockWaitTimeoutMs?: number } = {},
  ): Promise<ExpiredCleanupResult> => {
    const retryResult = await retryPendingBinRestores(options);
    const failures: ExpiredCleanupFailure[] = [...retryResult.failures];
    const restoredBinCount = retryResult.restoredIds.length;

    syncGameTokensFromStorage();
    const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;

    // 仅先筛选候选 ID；进入整表写锁后会按最新持久化记录重新判断是否仍过期
    const candidateIds = gameTokens.value
      .filter((token) => isTokenExpired(token, cutoffMs))
      .map((token) => token.id);

    let cleanedCount = 0;
    let skippedCount = 0;

    // 逐个在锁内复核过期条件后删除，防止删除另一标签页刚重登或升级的账号
    for (const tokenId of candidateIds) {
      const outcome = await removeToken(tokenId, {
        shouldDelete: (latestToken) => isTokenExpired(latestToken, cutoffMs),
        lockWaitTimeoutMs: options.lockWaitTimeoutMs,
      });
      if (outcome.ok) {
        if (outcome.skipped) {
          skippedCount += 1;
        } else {
          cleanedCount += 1;
        }
      } else {
        failures.push({
          tokenId,
          reason: outcome.reason,
          retryable: outcome.retryable,
          binCleared: outcome.binCleared,
          message:
            outcome.message || `清理过期账号 [${tokenId}] 失败，请稍后重试`,
        });
      }
    }

    const ok = failures.length === 0;
    const message = ok
      ? restoredBinCount > 0
        ? `已清理 ${cleanedCount} 个过期Token，并恢复 ${restoredBinCount} 个账号的本地BIN凭据`
        : `已清理 ${cleanedCount} 个过期Token`
      : failures.map((item) => item.message).join("；");
    const result: ExpiredCleanupResult = {
      ok,
      cleanedCount,
      skippedCount,
      restoredBinCount,
      failures,
      message,
    };
    lastExpiredCleanupResult.value = result;
    return result;
  };

  const cleanExpiredTokens = async (
    options: { lockWaitTimeoutMs?: number } = {},
  ) => {
    const result = await cleanExpiredTokensDetailed(options);
    if (!result.ok) {
      wsLogger.error("清理过期Token存在失败项:", result.failures);
    }
    return result.cleanedCount;
  };

  // 将现有token升级为长期有效（与清理/导入共用整表写锁）
  const upgradeTokenToPermanent = async (
    tokenId: string,
    options: { lockWaitTimeoutMs?: number } = {},
  ): Promise<boolean> => {
    try {
      return await withStoreWriteLease(async () => {
        syncGameTokensFromStorage();
        const token = gameTokens.value.find((t) => t.id === tokenId);
        if (
          token &&
          !token.upgradedToPermanent &&
          token.importMethod !== "url" &&
          token.importMethod !== "bin" &&
          token.importMethod !== "wxQrcode" &&
          token.importMethod !== "mobile" &&
          token.importMethod !== "wxForceLogout"
        ) {
          return applyTokenUpdate(tokenId, {
            upgradedToPermanent: true,
            upgradedAt: new Date().toISOString(),
          }).ok;
        }
        return false;
      }, options.lockWaitTimeoutMs);
    } catch (error) {
      wsLogger.warn(`升级长期有效等待锁失败 [${tokenId}]:`, error);
      return false;
    }
  };

  // 连接唯一性验证和监控
  const validateConnectionUniqueness = (tokenId: string) => {
    const connections = Object.values(wsConnections.value).filter(
      (conn) =>
        conn.tokenId === tokenId &&
        (conn.status === "connecting" || conn.status === "connected"),
    );

    if (connections.length > 1) {
      wsLogger.warn(
        `检测到重复连接: ${tokenId}, 连接数: ${connections.length}`,
      );
      // 保留最新的连接，关闭旧连接
      const sortedConnections = connections.sort(
        (a, b) =>
          new Date(b.connectedAt || 0).getTime() -
          new Date(a.connectedAt || 0).getTime(),
      );

      for (let i = 1; i < sortedConnections.length; i++) {
        const oldConnection = sortedConnections[i];
        wsLogger.debug(`关闭重复连接: ${tokenId}`);
        if (oldConnection?.tokenId) {
          closeWebSocketConnectionAsync(oldConnection.tokenId);
        }
      }

      return false; // 检测到重复连接
    }

    return true; // 连接唯一
  };

  // 连接监控和清理
  const connectionMonitor = {
    // 定期检查连接状态
    startMonitoring: () => {
      if (monitorTimer !== null) return;
      monitorTimer = setInterval(() => {
        const now = Date.now();

        checkSelectedConnectionHealth();

        // 清理过期的连接锁（超过10分钟）
        Object.entries(connectionLocks.value).forEach(([tokenId, lock]) => {
          if (now - (lock.timestamp || 0) > 600000) {
            delete connectionLocks.value[tokenId];
            wsLogger.debug(`清理过期连接锁: ${tokenId}`);
          }
        });

        // 核查已关闭/崩溃标签页遗留的活跃锁租约
        reconcileStaleCrossTabLeases().catch(() => {});

        // 清理过期的跨标签页状态（超过5分钟；持有活跃 Web Lock 的租约交由 reconcileStaleCrossTabLeases 按锁存活性清理）
        pruneActiveConnections((tokenId, state) => {
          let liveParsed: Partial<CrossTabConnectionState> | null = null;
          if (typeof localStorage !== "undefined") {
            try {
              const raw = localStorage.getItem(`ws_connection_${tokenId}`);
              if (raw) {
                liveParsed = JSON.parse(raw);
              }
            } catch {
              // Ignore malformed ws_connection_* entries.
            }
          }
          if (
            isLiveLockLease(state) &&
            isLiveLockLease(liveParsed) &&
            liveParsed?.sessionId === state.sessionId
          ) {
            return false;
          }
          if (now - state.timestamp > 300000) {
            wsLogger.debug(`清理过期跨标签页状态: ${tokenId}`);
            if (typeof localStorage !== "undefined") {
              try {
                if (
                  liveParsed &&
                  // An idle fallback lease is claimable after 120 s, but its
                  // owner still needs this marker until a tab actually claims it.
                  liveParsed.action !== "connecting" &&
                  liveParsed.action !== "connected" &&
                  now - (Number(liveParsed.timestamp) || 0) > 300000
                ) {
                  localStorage.removeItem(`ws_connection_${tokenId}`);
                }
              } catch {
                // Ignore storage errors during cleanup.
              }
            }
            return true;
          }
          return false;
        });
      }, 10000); // 每10秒检查一次
    },

    stopMonitoring: () => {
      if (monitorTimer !== null) {
        clearInterval(monitorTimer);
        monitorTimer = null;
      }
    },

    // 获取连接统计信息
    getStats: () => {
      const duplicateTokens: string[] = [];
      const stats = {
        totalConnections: Object.keys(wsConnections.value).length,
        connectedCount: 0,
        connectingCount: 0,
        disconnectingCount: 0,
        disconnectedCount: 0,
        errorCount: 0,
        duplicateTokens,
        activeLocks: Object.keys(connectionLocks.value).length,
        crossTabStates: Object.keys(activeConnections.value).length,
      };
      const statusCountMap: Record<
        WebSocketConnection["status"],
        keyof typeof stats
      > = {
        connected: "connectedCount",
        connecting: "connectingCount",
        disconnecting: "disconnectingCount",
        disconnected: "disconnectedCount",
        error: "errorCount",
      };

      // 统计连接状态
      const tokenCounts = new Map<string, number>();
      Object.values(wsConnections.value).forEach((connection) => {
        if (connection.status && connection.status in statusCountMap) {
          const statField = statusCountMap[connection.status];
          if (typeof stats[statField] === "number") {
            (stats[statField] as number)++;
          }
        }

        if (!connection.tokenId) return;
        // 检测重复token
        const count = tokenCounts.get(connection.tokenId) || 0;
        tokenCounts.set(connection.tokenId, count + 1);

        if (count > 0) {
          stats.duplicateTokens.push(connection.tokenId);
        }
      });

      return stats;
    },

    // 强制清理所有连接
    forceCleanup: async () => {
      wsLogger.info("开始强制清理所有连接...");

      const cleanupPromises = Object.keys(wsConnections.value).map((tokenId) =>
        closeWebSocketConnectionAsync(tokenId),
      );

      await Promise.all(cleanupPromises);

      // 清理所有锁和状态
      releaseAllLiveConnectionLocks();
      persistedLeaseTokenIds.clear();
      connectionLocks.value = {};
      writeActiveConnections({});
      desiredConnections.clear();
      Object.keys(connectionRecoveryStatus.value).forEach((id) => {
        connectionRecovery.cancel(id);
      });

      // 清理localStorage中的跨标签页状态
      if (typeof localStorage !== "undefined") {
        Object.keys(localStorage).forEach((key) => {
          if (key.startsWith("ws_connection_")) {
            localStorage.removeItem(key);
          }
        });
      }

      wsLogger.info("强制清理完成");
    },
  };

  // 监听localStorage变化（跨标签页通信）
  const setupCrossTabListener = () => {
    if (
      storageListener ||
      typeof window === "undefined" ||
      !window.addEventListener
    ) {
      return;
    }
    storageListener = (event: StorageEvent) => {
      if (event.key === "gameTokens" || event.key === null) {
        if (localGameTokensWriteDepth > 0) {
          return;
        }
        if (
          event?.storageArea &&
          typeof localStorage !== "undefined" &&
          event.storageArea !== localStorage
        ) {
          return;
        }
        syncGameTokensFromStorage();
        reconcileRemovedAccountConnections();
        return;
      }
      if (event.key?.startsWith("ws_connection_")) {
        if (
          event?.storageArea &&
          typeof localStorage !== "undefined" &&
          event.storageArea !== localStorage
        ) {
          return;
        }
        const tokenId = event.key.replace("ws_connection_", "");
        crossTabLeaseRevision.value += 1;

        // Re-read the live persisted lease rather than trusting event.newValue,
        // so a late/out-of-order storage event from a superseded tab can never
        // disconnect a connection that this tab already took over.
        let liveRaw: string | null = event.newValue ?? null;
        if (typeof localStorage !== "undefined" && localStorage?.getItem) {
          try {
            liveRaw = localStorage.getItem(event.key);
          } catch {
            liveRaw = event.newValue ?? null;
          }
        }
        wsLogger.debug(`检测到跨标签页连接状态变化: ${tokenId}`, liveRaw);

        // Wake a waiting selected account as soon as the live lease is cleared.
        if (!liveRaw) {
          if (shouldKeepRecovering(tokenId)) {
            connectionRecovery.schedule(tokenId, {
              reset: true,
              immediate: true,
            });
          }
          return;
        }

        // 仅依据当前持久化租约确认持有者变更后再处理断连或唤醒恢复
        try {
          const liveState = JSON.parse(liveRaw);
          const localConnection = wsConnections.value[tokenId];

          if (
            liveState.action === "disconnected" &&
            liveState.sessionId !== currentSessionId &&
            shouldKeepRecovering(tokenId)
          ) {
            connectionRecovery.schedule(tokenId, {
              reset: true,
              immediate: true,
            });
          }

          if (
            (liveState.action === "connecting" ||
              liveState.action === "connected") &&
            liveState.sessionId !== currentSessionId &&
            (isLiveLockLease(liveState) ||
              Date.now() - (Number(liveState.timestamp) || 0) < 120000) &&
            (localConnection?.status === "connected" ||
              localConnection?.status === "connecting")
          ) {
            wsLogger.info(
              `检测到其他标签页已接管同一token，关闭本地连接: ${tokenId}`,
            );
            relinquishSupersededConnection(tokenId, localConnection);
          }
        } catch (error) {
          wsLogger.warn("解析跨标签页状态失败:", error);
        }
      }
    };
    window.addEventListener("storage", storageListener);
  };

  let rateLimiterCallbackRegistered = false;
  const registerRateLimiterCallback = () => {
    if (rateLimiterCallbackRegistered) return;
    rateLimiterCallbackRegistered = true;
    setAuthUserRateLimiterCallback((waitTimeMs: number, queueSize: number) => {
      const waitSeconds = Math.ceil(waitTimeMs / 1000);
      $emit.emit("token:refresh:waiting", {
        waitTimeMs,
        waitSeconds,
        queueSize,
        timestamp: Date.now(),
      });
    });
  };

  // Listen for other tabs and keep connection monitoring active without altering stored accounts.
  const initConnectionCoordination = () => {
    connectionMonitor.startMonitoring();
    setupCrossTabListener();
    registerRateLimiterCallback();
    reconcileStaleCrossTabLeases().catch(() => {});
  };

  /**
   * 玩家主动在当前标签页接管该账号连接（在同一跨标签页连接锁内直接覆写租约并建立连接，
   * 避免释放锁期间被第三标签页抢占；仍在运行的原标签页收到 storage 通知后会立刻断开旧连接）。
   */
  const takeOverCrossTabConnection = async (tokenId: string) => {
    syncGameTokensFromStorage();
    const token = gameTokens.value.find((entry) => entry.id === tokenId);
    if (!token) return null;
    return createWebSocketConnection(
      tokenId,
      token.token,
      token.wsUrl,
      false,
      true,
    );
  };

  // 初始化
  const initTokenStore = () => {
    if (tokenStoreInitialized) return;
    tokenStoreInitialized = true;

    // 清理过期token（无跨标签页 Web Locks 时跳过自动后台清理，避免与他页重登竞态）
    if (hasCrossTabWebLocks()) {
      cleanExpiredTokens().catch((error) => {
        wsLogger.warn("初始化清理过期Token失败:", error);
      });
    } else {
      tokenLogger.debug("当前环境无跨标签页 Web Locks，跳过启动自动过期清理");
    }
    // 启动连接监控、跨标签页协调与限流通知
    initConnectionCoordination();

    tokenLogger.info("Token Store 初始化完成，连接监控已启动");
  };
  const hasValidBattleVersion = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value > 0;

  const setBattleVersion = (
    version: number | null,
    tokenId: string | null = selectedTokenId.value,
  ) => {
    if (!tokenId) return;
    const accountData = accountGameData.forToken(tokenId);
    accountData.value.battleVersion = version;
    accountData.value.lastUpdated = new Date().toISOString();
  };

  const getBattleVersion = () => {
    return gameData.value.battleVersion;
  };

  /**
   * Ensure battleVersion is initialized at most once per active socket,
   * deduplicating concurrent callers across pages and rejecting responses from
   * replaced sockets.
   */
  const ensureBattleVersion = async (
    tokenId: string,
    options: { allowDuringRestored?: boolean } = {},
  ): Promise<number | null> => {
    if (!tokenId) return null;
    const connection = wsConnections.value[tokenId];
    if (
      !connection ||
      connection.status !== "connected" ||
      !connection.client
    ) {
      return null;
    }

    const existingVersion =
      accountGameData.forToken(tokenId).value.battleVersion;
    if (hasValidBattleVersion(existingVersion)) {
      return existingVersion;
    }

    if (
      !options.allowDuringRestored &&
      connectionRecoveryStatus.value[tokenId] === "restored"
    ) {
      return null;
    }

    const rawClient = toRaw(connection.client);
    const rawSocket = toRaw(connection.client.socket ?? null);
    const inFlight = inFlightBattleVersion.get(tokenId);
    if (
      inFlight &&
      inFlight.client === rawClient &&
      inFlight.socket === rawSocket
    ) {
      return inFlight.promise;
    }

    const entry: {
      client: unknown;
      socket: unknown;
      promise: Promise<number | null>;
    } = {
      client: rawClient,
      socket: rawSocket,
      promise: Promise.resolve(null),
    };
    entry.promise = (async () => {
      try {
        const response = (await sendMessageWithPromise(
          tokenId,
          "fight_startlevel",
        )) as { battleData?: { version?: unknown } } | null;
        const version = response?.battleData?.version;
        const latestConn = wsConnections.value[tokenId];
        const latestClient = latestConn?.client;
        const stillSameSocket =
          latestConn?.status === "connected" &&
          Boolean(latestClient) &&
          toRaw(latestClient) === rawClient &&
          toRaw(latestClient?.socket ?? null) === rawSocket;
        if (stillSameSocket && hasValidBattleVersion(version)) {
          setBattleVersion(version, tokenId);
          return version;
        }
        return null;
      } catch {
        return null;
      } finally {
        if (inFlightBattleVersion.get(tokenId) === entry) {
          inFlightBattleVersion.delete(tokenId);
        }
      }
    })();

    inFlightBattleVersion.set(tokenId, entry);
    return entry.promise;
  };

  // =====================
  // Token分组管理方法
  // =====================

  /**
   * 创建新的分组
   */
  const createTokenGroup = (name: string, color: string = "#1677ff") => {
    const group: TokenGroup = {
      id: `group_${Date.now()}${Math.random().toString(36).slice(2)}`,
      name,
      color,
      tokenIds: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    tokenGroups.value.push(group);
    return group;
  };

  /**
   * 删除分组
   */
  const deleteTokenGroup = (groupId: string) => {
    const index = tokenGroups.value.findIndex((g) => g.id === groupId);
    if (index !== -1) {
      tokenGroups.value.splice(index, 1);
    }
  };

  /**
   * 更新分组信息
   */
  const updateTokenGroup = (groupId: string, updates: Partial<TokenGroup>) => {
    const group = tokenGroups.value.find((g) => g.id === groupId);
    if (group) {
      Object.assign(group, updates, {
        updatedAt: new Date().toISOString(),
      });
    }
  };

  /**
   * 添加token到分组
   */
  const addTokenToGroup = (groupId: string, tokenId: string) => {
    const group = tokenGroups.value.find((g) => g.id === groupId);
    if (group && !group.tokenIds.includes(tokenId)) {
      group.tokenIds.push(tokenId);
      group.updatedAt = new Date().toISOString();
    }
  };

  /**
   * 从分组移除token
   */
  const removeTokenFromGroup = (groupId: string, tokenId: string) => {
    const group = tokenGroups.value.find((g) => g.id === groupId);
    if (group) {
      const index = group.tokenIds.indexOf(tokenId);
      if (index !== -1) {
        group.tokenIds.splice(index, 1);
        group.updatedAt = new Date().toISOString();
      }
    }
  };

  /**
   * 获取token所属的分组
   */
  const getTokenGroups = (tokenId: string): TokenGroup[] => {
    return tokenGroups.value.filter((g) => g.tokenIds.includes(tokenId));
  };

  /**
   * 获取分组中的所有token ID
   */
  const getGroupTokenIds = (groupId: string): string[] => {
    const group = tokenGroups.value.find((g) => g.id === groupId);
    return group ? group.tokenIds : [];
  };

  /**
   * 获取分组中有效的（存在于gameTokens中的）token ID
   */
  const getValidGroupTokenIds = (groupId: string): string[] => {
    const tokenIds = getGroupTokenIds(groupId);
    const validTokenIds = gameTokens.value.map((t) => t.id);
    return tokenIds.filter((id) => validTokenIds.includes(id));
  };

  /**
   * 移除不存在的token从所有分组
   */
  const cleanupInvalidTokens = () => {
    const validTokenIds = new Set(gameTokens.value.map((t) => t.id));
    tokenGroups.value.forEach((group) => {
      group.tokenIds = group.tokenIds.filter((id) => validTokenIds.has(id));
    });
  };

  return {
    // 状态
    gameTokens,
    selectedTokenId,
    wsConnections,
    connectionRecoveryStatus,
    gameData,
    getAccountGameData: (tokenId: string) => accountGameData.forToken(tokenId),

    // 计算属性
    hasTokens,
    selectedToken,
    selectedTokenRoleInfo,

    // Token管理方法
    addToken,
    commitNewToken,
    commitRoleUpsert,
    loginSelectedGameRole,
    updateToken,
    commitMetadataUpdate,
    commitCredentialUpdate,
    getCredentialVersion,
    syncGameTokensFromStorage,
    reorderTokens,
    refreshTokenManually,
    removeToken,
    selectToken,

    // Base64解析方法
    parseBase64Token,
    importBase64Token,
    commitImportBase64Token,

    // WebSocket方法
    createWebSocketConnection,
    closeWebSocketConnection,
    closeWebSocketConnectionIfCurrent,
    getWebSocketStatus,
    getConnectionCredentialRecovery,
    getConnectionCredentialRecoveryDetail,
    isConnectionActiveInAnotherTab,
    reconcileStaleCrossTabLeases,
    takeOverCrossTabConnection,
    getWebSocketClient,
    sendMessage,
    sendMessageWithPromise,
    setMessageListener,
    setShowMsg,
    sendHeartbeat,
    sendGetRoleInfo,
    sendGetDataBundleVersion,
    sendSignIn,
    sendClaimDailyReward,
    sendGetTeamInfo,
    sendGameMessage,

    // 工具方法
    exportTokens,
    importTokens,
    commitImportTokens,
    clearAllTokens,
    cleanExpiredTokens,
    cleanExpiredTokensDetailed,
    retryPendingBinRestores,
    lastExpiredCleanupResult,
    getPendingBinRestoreIds: () => Array.from(pendingBinRestoreBackups.keys()),
    getPausedBinRestoreIds: () =>
      Array.from(pendingBinRestoreBackups.entries())
        .filter(([, backup]) => Boolean(backup.pausedForRoleVerification))
        .map(([id]) => id),
    upgradeTokenToPermanent,
    initConnectionCoordination,
    initTokenStore,

    //游戏内发送消息方法
    sendMessageToLegion,
    sendMessageToWorld,

    // 塔信息方法
    getCurrentTowerLevel,
    getTowerInfo,

    // battleVersion
    setBattleVersion,
    getBattleVersion,
    ensureBattleVersion,

    // 调试工具方法
    validateToken,
    debugToken: (tokenString: string) => parseBase64Token(tokenString),

    // 连接管理增强功能
    validateConnectionUniqueness,
    connectionMonitor,
    currentSessionId: () => currentSessionId,

    // Token分组管理方法
    tokenGroups,
    createTokenGroup,
    deleteTokenGroup,
    updateTokenGroup,
    addTokenToGroup,
    removeTokenFromGroup,
    getTokenGroups,
    getGroupTokenIds,
    getValidGroupTokenIds,
    cleanupInvalidTokens,

    // 开发者工具
    devTools: {
      getConnectionStats: () => connectionMonitor.getStats(),
      forceCleanup: () => connectionMonitor.forceCleanup(),
      showConnectionLocks: () => Object.keys(connectionLocks.value),
      showCrossTabStates: () => Object.keys(activeConnections.value),
      testDuplicateConnection: (tokenId: string) => {
        // 降噪
        const token = gameTokens.value.find((t) => t.id === tokenId);
        if (token) {
          // 故意创建第二个连接进行测试
          createWebSocketConnection(`${tokenId}_test`, token.token);
        }
      },
    },
  };
});
