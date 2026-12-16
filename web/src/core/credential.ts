/**
 * 凭据存储（纯 TS，零框架依赖）。
 *
 * 职责单一：只做「读 / 写 / 清空」，不理解配对流程，也不发请求。
 * 换存储介质（IndexedDB / Keychain）时只改这一个文件。
 *
 * ## v2（multi-device，docs/MULTI-DEVICE.md §5）
 *
 * 一台手机可配多台 PC。`devices[]` 是**真相源**（每台 PC 各一条凭据），
 * `activePairId` 选出「当前控制目标」，顶层的 `pairId/refreshToken/pairToken/
 * pairTokenExpiresAt` 是**当前设备的投影**——保留平铺字段是为了让既有 app.ts
 * 里大量按 `creds.pairId` / `creds.refreshToken` 取数的路径无需改动（MD3 再把
 * 「切设备」接进来）。
 *
 * v1 → v2 在 load 时**一次性迁移**：老用户只有 `pairId/refreshToken` 时，
 * 包成单元素 `devices`，`activePairId = 原 pairId`。坏数据不覆盖原 v1（留
 * 一份 .migrated-backup），视同无凭据走重新配对。
 */
import { idbDelete, idbGet, idbSet } from "./idb.ts";

/** 一台已配对 PC 的凭据（云端 /pair/list 的每个 pair 对应一条）。 */
export interface PairCredential {
  pairId: string;
  /** 冗余存储，切换 UI 展示用（权威在云端）。 */
  device: { deviceId: string; name: string };
  /** 每 pair 独立的长期刷新凭据（approve 各签一个）。 */
  refreshToken: string;
  /** 12h 短期凭据，惰性刷新。 */
  pairToken?: string;
  pairTokenExpiresAt?: number;
  /** 本地最近一次确认在线（展示用，非权威）。 */
  lastSeenAt?: number;
}

export interface StoredCredentials {
  /**
   * 认领者标识：手机自己生成并持久化。
   *
   * L1 起手机不再登录，这是「同一台手机」的唯一稳定标识——云端 /pair/list
   * 就是按它分组（pair.user_id 是设备主人、每台 PC 各一个，不能用）。
   * 丢了就当作新手机（会被要求重新配对）。
   */
  claimantId?: string;
  /** 当前控制目标（= 顶层投影来自哪条 device）。 */
  activePairId?: string;
  /** 已配对的全部 PC（真相源）。 */
  devices: PairCredential[];
  // ── 当前设备投影（与 activePairId 指向的 device 保持一致）────────────
  pairId?: string;
  refreshToken?: string;
  pairToken?: string;
  pairTokenExpiresAt?: number;
}

const KEY = "pcp.credentials.v2";
const V1_KEY = "pcp.credentials.v1";
const MIGRATED_BACKUP_KEY = "pcp.credentials.v1.migrated-backup";

export class CredentialStore {
  #storage: Storage;

  constructor(storage: Storage) {
    this.#storage = storage;
  }

  /**
   * localStorage 被系统清掉时从 IndexedDB 自愈。
   *
   * iOS 清存储时 localStorage 先死、IndexedDB 后死（配额大、被视为更重要）。
   * backup 里还有凭据时写回 localStorage，后续逻辑无感继续，不用重新扫码。
   */
  async restoreFromBackup(): Promise<boolean> {
    if (typeof indexedDB === "undefined") return false;
    if (this.#storage.getItem(KEY)) return false;
    try {
      const backup = await idbGet<StoredCredentials>(KEY);
      if (backup && typeof backup === "object" && (backup.refreshToken || backup.pairToken)) {
        this.#storage.setItem(KEY, JSON.stringify(backup));
        return true;
      }
    } catch {
      /* IndexedDB 不可用就算了 */
    }
    return false;
  }

  /** 读当前凭据；v1 数据在首次读取时迁移到 v2。 */
  load(): StoredCredentials {
    const empty: StoredCredentials = { devices: [] };
    const raw = this.#storage.getItem(KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as StoredCredentials;
        if (typeof parsed === "object" && parsed !== null && Array.isArray(parsed.devices)) {
          return normalize(parsed);
        }
      } catch {
        // 坏 v2 数据 → 视同无凭据（不覆盖原文，见下）
      }
    }
    // 无 v2 → 尝试从 v1 迁移
    return this.#migrateV1();
  }

  /** 整块写入（调用方负责已构造好完整对象）。 */
  save(next: StoredCredentials): StoredCredentials {
    const cleaned = normalize(next);
    this.#storage.setItem(KEY, JSON.stringify(cleaned));
    if (typeof indexedDB !== "undefined") {
      void idbSet(KEY, cleaned).catch(() => {});
    }
    return cleaned;
  }

  /** 只改顶层字段（当前设备 / claimantId / activePairId），并同步回 devices 里对应条目。 */
  patch(update: Partial<Omit<StoredCredentials, "devices">>): StoredCredentials {
    const next = normalize(this.load());
    Object.assign(next, update);
    // 把改动同步进 devices 中 activePairId 对应的条目（真相源）
    const dev = next.devices.find((d) => d.pairId === next.activePairId);
    if (dev) {
      if (update.refreshToken !== undefined) dev.refreshToken = update.refreshToken;
      if (update.pairToken !== undefined) dev.pairToken = update.pairToken;
      if (update.pairTokenExpiresAt !== undefined) dev.pairTokenExpiresAt = update.pairTokenExpiresAt;
    }
    return this.save(next);
  }

  clear(): void {
    this.#storage.removeItem(KEY);
    if (typeof indexedDB !== "undefined") {
      void idbDelete(KEY).catch(() => {});
    }
  }

  /** pairToken 是否可用（留 60s 余量，避免边界上刚过期）。 */
  hasFreshPairToken(creds: StoredCredentials, now = Date.now()): boolean {
    if (!creds.pairToken) return false;
    if (!creds.pairTokenExpiresAt) return true;
    return creds.pairTokenExpiresAt - 60_000 > now;
  }

  // ── multi-device 写入口（MD3 切设备会用）────────────────────────

  /** 新增或更新一台已配对 PC 的凭据。
   *  已存在时只刷新设备名/deviceId（来自云端），**不覆盖**本地已有的
   *  refreshToken——云端 /pair/list 不返回 token，本地凭据是权威的。 */
  upsertDevice(dev: PairCredential): StoredCredentials {
    const next = normalize(this.load());
    const idx = next.devices.findIndex((d) => d.pairId === dev.pairId);
    if (idx >= 0) {
      const cur = next.devices[idx]!;
      next.devices[idx] = {
        ...cur,
        // 云端不返回 token：只有本地没有时才用传入的，避免把 refreshToken 冲成空
        refreshToken: cur.refreshToken || dev.refreshToken,
        device: { deviceId: dev.device.deviceId || cur.device.deviceId, name: dev.device.name || cur.device.name },
      };
    } else {
      next.devices.push({ ...dev });
    }
    if (!next.activePairId) next.activePairId = dev.pairId;
    return this.save(projectActive(next));
  }

  /** 移除一台 PC 的凭据；若移除的是当前目标，active 清空（回 need-pair）。 */
  removeDevice(pairId: string): StoredCredentials {
    const next = normalize(this.load());
    next.devices = next.devices.filter((d) => d.pairId !== pairId);
    if (next.activePairId === pairId) {
      next.activePairId = next.devices[0]?.pairId;
    }
    return this.save(projectActive(next));
  }

  /** 切换当前控制目标（MD3 的 switchDevice 用它落盘）。 */
  setActiveDevice(pairId: string): StoredCredentials {
    const next = normalize(this.load());
    if (!next.devices.some((d) => d.pairId === pairId)) return next; // 未知设备：不动
    next.activePairId = pairId;
    return this.save(projectActive(next));
  }

  // ── 内部 ──────────────────────────────────────────────────────

  /** 读 v1，成功则迁移并写 v2、删 v1；失败返回空。 */
  #migrateV1(): StoredCredentials {
    const raw = this.#storage.getItem(V1_KEY);
    if (!raw) return { devices: [] };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // 坏数据：留备份，视同无凭据
      this.#backupV1(raw);
      return { devices: [] };
    }
    if (typeof parsed !== "object" || parsed === null) {
      this.#backupV1(raw);
      return { devices: [] };
    }
    const v1 = parsed as Record<string, unknown>;
    if (!v1.refreshToken || !v1.pairId) {
      // 无有效配对信息，直接清掉 v1
      this.#storage.removeItem(V1_KEY);
      if (typeof indexedDB !== "undefined") void idbDelete(V1_KEY).catch(() => {});
      return { devices: [] };
    }
    const devices: PairCredential[] = [
      {
        pairId: String(v1.pairId),
        device: { deviceId: "", name: "PC" },
        refreshToken: String(v1.refreshToken),
        pairToken: v1.pairToken ? String(v1.pairToken) : undefined,
        pairTokenExpiresAt: v1.pairTokenExpiresAt ? Number(v1.pairTokenExpiresAt) : undefined,
      },
    ];
    const next: StoredCredentials = {
      claimantId: v1.claimantId ? String(v1.claimantId) : undefined,
      activePairId: String(v1.pairId),
      devices,
    };
    this.save(next);
    // v1 已迁移，删掉避免下次再走迁移路径；再留一份 .migrated-backup 兜底
    this.#backupV1(raw);
    this.#storage.removeItem(V1_KEY);
    if (typeof indexedDB !== "undefined") void idbDelete(V1_KEY).catch(() => {});
    // 返回落盘后已投影的版本（next 本身没算顶层投影）
    return this.load();
  }

  #backupV1(raw: string): void {
    // 只写一次，避免每次 load 都覆盖
    if (this.#storage.getItem(MIGRATED_BACKUP_KEY)) return;
    this.#storage.setItem(MIGRATED_BACKUP_KEY, raw);
  }
}

/** 归一化：确保 devices 是数组；顶层投影与 active 设备一致。
 *
 * 投影缺失/失效（例如 v2 刚写入未带投影、unpair 清了当前设备凭据）时，
 * 一律从 active device 重算（projectActive）——投影是派生值，devices 才是真相源。 */
function normalize(input: StoredCredentials): StoredCredentials {
  // 无 refreshToken 的条目无效（claim 后批准前不算已配对；/pair/list 的新增条目
  // 本地还没 token）→ 清掉，避免投影/列表里出现「有名字但无法用」的幽灵设备
  const devices = (Array.isArray(input.devices) ? input.devices : []).filter((d) => d.refreshToken);
  const next: StoredCredentials = {
    ...input,
    devices,
    activePairId: input.activePairId ?? devices[0]?.pairId,
  };
  if (next.refreshToken && next.pairId && devices.some((d) => d.pairId === next.pairId)) {
    // 投影有效：把刷新过的短期凭据同步回真相源
    const dev = devices.find((d) => d.pairId === next.pairId)!;
    if (next.pairToken) dev.pairToken = next.pairToken;
    if (next.pairTokenExpiresAt) dev.pairTokenExpiresAt = next.pairTokenExpiresAt;
    return next;
  }
  return projectActive(next);
}

/** 从 active device 重算顶层投影字段。 */
function projectActive(next: StoredCredentials): StoredCredentials {
  const dev = next.devices.find((d) => d.pairId === next.activePairId);
  if (!dev) {
    next.pairId = undefined;
    next.refreshToken = undefined;
    next.pairToken = undefined;
    next.pairTokenExpiresAt = undefined;
    return next;
  }
  next.pairId = dev.pairId;
  next.refreshToken = dev.refreshToken;
  next.pairToken = dev.pairToken;
  next.pairTokenExpiresAt = dev.pairTokenExpiresAt;
  return next;
}
