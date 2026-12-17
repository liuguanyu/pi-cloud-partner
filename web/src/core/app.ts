/**
 * 组合根（纯 TS）：**唯一**同时知道 transport / storage / store 的地方。
 *
 * 其他模块都不知道彼此：
 *   api.ts    不知道 store
 *   sse.ts    不知道 task 语义
 *   store.ts  不发请求
 *   views     只调这里暴露的方法
 *
 * 换 UI 框架、换存储介质、甚至把 SSE 换成 WebSocket，都只需改这一层的接线。
 */
import { ApiClient, ApiError, type PairView, type TaskInput } from "./api.ts";
import { CredentialStore, type StoredCredentials } from "./credential.ts";
import { browserFingerprint } from "./fingerprint.ts";
import { SseClient, type SseStatus } from "./sse.ts";
import { isTerminal, TaskStore, type AppView } from "./store.ts";
import { Up, type Capacity, type UiRequestPayload } from "@wire";

/**
 * 阶段。注意**没有 need-token**：L1 起手机不需要登录，
 * 授权由 PC 侧 approve 完成（设备主人身份由云端在批准时代签）。
 */
export type Phase =
  | "booting"
  | "need-pair"
  | "waiting-approval"
  | "ready"
  | "error";

export interface AppState {
  phase: Phase;
  /** 首次同步是否完成。未完成时 UI 不应断言"离线"，否则首屏会闪错误状态。 */
  primed: boolean;
  error?: string;
  view: AppView;
  sseStatus: SseStatus;
  workspaces: string[];
  /** 白名单下可选的目录（含 git 标记） */
  dirs: Array<{ path: string; name: string; depth: number; isGit: boolean }>;
  /** bridge 上 pi 的可用模型（provider/model-id），供新建任务选择 */
  models: string[];
  defaultModel?: string;
  bridgeOnline: boolean;
  /** 每次检测到「回放补不全」就 +1，供页面据此从磁盘重拉历史 */
  gapTick: number;
  capacity?: Capacity;
  pairs: PairView[];
  credentials: StoredCredentials;
  /** 各设备的 bridge 在线位（pairId → bool），来自 /pair/list（spec §6.2，展示用非权威） */
  deviceOnline: Record<string, boolean>;
  /** 各设备的审批策略（pairId → mode），来自 /pair/list（yolo 配置展示） */
  deviceApprovalMode: Record<string, string>;
}

export interface AppControllerOptions {
  baseUrl?: string;
  storage: Storage;
  now?: () => number;
}

const APPROVAL_POLL_MS = 2_000;
const APPROVAL_POLL_LIMIT_MS = 5 * 60_000;
/**
 * 历史请求的重试节奏（毫秒）。第 n 次重试等这么久；数组长度 = 最多重试次数。
 * 参考：SSE 帧正常 1 秒内到；4s 足够判断"这帧丢了"。
 */
const HISTORY_RETRY_DELAYS = [4_000, 8_000, 15_000];

const TASKS_REFRESH_MS = 30_000;
const MODEL_QUERY_TIMEOUT_MS = 15_000;

/** /model 查询返回的是给人看的文本，只认缩进行的 provider/model-id。 */
function parseModelOptions(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const match = line.trim().match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.:/-]+)(?:\s+←.*)?$/);
    if (match?.[1] && !out.includes(match[1])) out.push(match[1]);
  }
  return out;
}

export class AppController {
  readonly store: TaskStore;
  readonly #api: ApiClient;
  readonly #creds: CredentialStore;
  readonly #now: () => number;

  /**
   * per-task 续传游标（仅页面生命周期内有效）。
   *
   * **不要持久化**：游标的前提是"客户端仍然持有对应状态"。
   * 刷新页面后 store 是空的，带着旧游标去连反而会让云端一条都不回放，
   * 表现为"刷新后历史全没了"。所以刷新时游标必须丢失，
   * 由云端「无游标 → 回放整个 ring」兜底。
   */
  #cursors: Record<string, number> = {};
  #bootId = "";

  #sse: SseClient | null = null;
  #phase: Phase = "booting";
  #primed = false;
  #error: string | undefined;
  #sseStatus: SseStatus = "idle";
  #workspaces: string[] = [];
  #dirs: Array<{ path: string; name: string; depth: number; isGit: boolean }> = [];
  #models: string[] = [];
  #defaultModel: string | undefined;
  /** /model 查询的 SSE 应答等待器；同一时刻只允许一个查询 */
  #modelWaiter: { resolve: (text: string) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  #bridgeOnline = false;
  /** 回放缺口计数：SSE 断太久时 ring 已经滚掉中间帧，必须从磁盘重拉 */
  #gapTick = 0;
  #capacity: Capacity | undefined;
  #pairs: PairView[] = [];
  #deviceOnline: Record<string, boolean> = {};
  #deviceApprovalMode: Record<string, string> = {};
  /** 设备被撤销后自动切台的防重入标志（§7.3） */
  #reconnectingDevice = false;
  #listeners = new Set<() => void>();
  #pollTimer: ReturnType<typeof setTimeout> | null = null;
  #tasksTimer: ReturnType<typeof setInterval> | null = null;
  /** 过期审批清扫：等审批时没有帧进来，只能自己定时扫 */
  #approvalTimer: ReturnType<typeof setInterval> | null = null;
  /** #recoverCredentials 的重入锁：401 会连发，只处理一次 */
  #recovering = false;
  /** 历史请求的重试定时器（taskId → timer） */
  #historyRetries = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(opts: AppControllerOptions) {
    this.#api = new ApiClient({ baseUrl: opts.baseUrl ?? "" });
    this.#creds = new CredentialStore(opts.storage);
    this.#now = opts.now ?? (() => Date.now());
    this.store = new TaskStore();
    this.store.subscribe(() => this.#notify());
  }

  // ── 状态订阅 ────────────────────────────────────────────────

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  state(): AppState {
    const state: AppState = {
      phase: this.#phase,
      primed: this.#primed,
      view: this.store.snapshot(),
      sseStatus: this.#sseStatus,
      workspaces: this.#workspaces,
      dirs: this.#dirs,
      models: this.#models,
      defaultModel: this.#defaultModel,
      bridgeOnline: this.#bridgeOnline,
      gapTick: this.#gapTick,
      pairs: this.#pairs,
      credentials: this.#creds.load(),
      deviceOnline: this.#deviceOnline,
      deviceApprovalMode: this.#deviceApprovalMode,
    };
    if (this.#error) state.error = this.#error;
    if (this.#capacity) state.capacity = this.#capacity;
    return state;
  }

  #notify(): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch {
        /* ignore */
      }
    }
  }

  /** 认领者标识：持久化，保证弱网重试不会把自己当成"另一台手机"。 */
  #claimantId(): string {
    const existing = this.#creds.load().claimantId;
    if (existing) return existing;
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    const id = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    this.#creds.patch({ claimantId: id });
    return id;
  }

  #setPhase(phase: Phase, error?: string): void {
    this.#phase = phase;
    this.#error = error;
    this.#notify();
  }

  // ── 启动 ────────────────────────────────────────────────────

  async bootstrap(): Promise<void> {
    this.#setPhase("booting");
    // localStorage 可能被 iOS 清掉：先尝试从 IndexedDB 自愈，
    // 成功的话用户完全无感（不用重新扫码）
    const restored = await this.#creds.restoreFromBackup();
    if (restored) {
      console.warn("[pcp] 凭据已从 IndexedDB 备份恢复");
    }
    const creds = this.#creds.load();
    if (!creds.pairId || !creds.refreshToken) {
      this.#setPhase("need-pair");
      return;
    }
    await this.#ensureReady();
  }

  /** 断开当前配对（清掉当前设备凭据与本地缓存，回到配对页）。
   *  v2 下只移除当前设备；若还有其它已配对 PC，active 自动落到它（MD4 接入设备切换 UI）。 */
  async unpair(): Promise<void> {
    this.#stopSse();
    this.#stopApprovalPolling();
    const current = this.#creds.load().pairId;
    if (current) this.#creds.removeDevice(current);
    this.store.reset();
    this.#pairs = [];
    this.#deviceOnline = {};
    this.#workspaces = [];
    this.#dirs = [];
    this.#defaultModel = undefined;
    this.#setPhase("need-pair");
  }

  /**
   * 切换当前控制目标（spec §7.2，MD3）。
   * 游标保留（切回可 resume）；失败回滚 activePairId 并移除该设备。
   */
  async switchDevice(pairId: string): Promise<void> {
    const creds = this.#creds.load();
    const target = creds.devices.find((d) => d.pairId === pairId);
    if (!target || !target.refreshToken) return; // 未知/无凭据设备：拒绝
    const previous = creds.activePairId;
    this.#stopSse();
    this.store.reset(); // 清掉旧设备的任务/审批/能力信息，避免 UI 串台
    this.#pairs = [];
    this.#workspaces = [];
    this.#dirs = [];
    this.#defaultModel = undefined;
    this.#creds.setActiveDevice(pairId);
    this.#setPhase("booting");
    try {
      await this.#ensureReady();
    } catch {
      // 回滚（§7.2-7）：换 token 失败等
      if (previous && previous !== pairId) {
        this.#creds.setActiveDevice(previous);
        this.#setPhase("booting");
        void this.#ensureReady();
      } else {
        this.#setPhase("need-pair");
      }
    }
  }

  /** 撤销某台设备的 pair（默认当前设备）。成功后移除本地凭据；还有别的设备则切过去。 */
  async revokePair(pairId?: string): Promise<void> {
    const creds = this.#creds.load();
    const target = pairId ?? creds.pairId;
    if (!target) return;
    const dev = creds.devices.find((d) => d.pairId === target);
    try {
      if (dev?.refreshToken) await this.#api.revokePair(dev.refreshToken, target, "user requested");
    } finally {
      this.#creds.removeDevice(target);
      const next = this.#creds.load();
      if (next.pairId && next.refreshToken && next.pairId !== target) {
        // 移除了当前设备：自动切到剩余设备（spec §7.3），重新就绪
        this.#stopSse();
        this.store.reset();
        this.#pairs = [];
        this.#workspaces = [];
        this.#dirs = [];
        this.#setPhase("booting");
        await this.#ensureReady();
      } else {
        this.#stopSse();
        this.store.reset();
        this.#setPhase("need-pair");
      }
    }
  }

  /**
   * 切换「自己控制的某台设备」的审批策略（yolo 等）。
   * 鉴权 = 该设备的 pairToken（云端校验，只能改自己控制的机器）。
   * 云端落库 + 实时下发 bridge；bridge 离线时也会落库，重连随 welcome 同步。
   */
  async deviceApproval(pairId: string, mode: string): Promise<void> {
    const creds = this.#creds.load();
    const dev = creds.devices.find((d) => d.pairId === pairId);
    if (!dev || !dev.refreshToken) throw new Error("设备未配对");
    // 当前设备用现成 pairToken；其他设备用它的 refreshToken 现换
    let pairToken: string | undefined;
    if (pairId === creds.pairId && this.#creds.hasFreshPairToken(creds)) {
      pairToken = creds.pairToken;
    }
    if (!pairToken) {
      const session = await this.#api.session(dev.refreshToken, pairId);
      pairToken = session.pairToken;
      if (pairId === creds.pairId) {
        this.#creds.patch({ pairToken: session.pairToken, pairTokenExpiresAt: session.expiresAt });
      }
    }
    const res = await this.#api.deviceApproval(pairToken, pairId, mode);
    // 本地同步展示位（云端已落库，下次 /pair/list 也会带回，这里先即时更新）
    this.#deviceApprovalMode[pairId] = res.mode;
    this.#notify();
  }

  // ── 配对 ────────────────────────────────────────────────────

  async claim(code: string, deviceName: string): Promise<void> {
    try {
      // 环境指纹（不依赖本地存储）：同机重配对时云端可免人工批准
      const fingerprint = await browserFingerprint();
      const result = await this.#api.claim(
        code.trim().toUpperCase(),
        deviceName || "phone",
        this.#claimantId(),
        fingerprint,
      );
      this.#creds.upsertDevice({
        pairId: result.pairId,
        device: { deviceId: "", name: "PC" }, // 暂用占位名；批准后用 pairCurrent 回填真实设备名
        refreshToken: result.refreshToken,
      });
      if (result.status === "active") {
        // 同机重配对被云端自动批准（指纹命中）：不用等 PC 点批准，直接就绪
        this.#setPhase("booting");
        await this.#ensureReady();
        return;
      }
      this.#setPhase("waiting-approval");
      this.#startApprovalPolling();
    } catch (error) {
      this.#setPhase("need-pair", describe(error));
    }
  }

  /** 轮询等待 PC 上的人点批准。批准不是云端做的，所以我们只能等。 */
  #startApprovalPolling(): void {
    this.#stopApprovalPolling();
    const began = this.#now();
    const tick = async (): Promise<void> => {
      const { refreshToken, pairId } = this.#creds.load();
      if (!refreshToken || !pairId) return;
      try {
        const { pairs } = await this.#api.pairCurrent(refreshToken);
        this.#pairs = pairs;
        const mine = pairs.find((p) => p.pairId === pairId);
        if (mine?.status === "active") {
          this.#stopApprovalPolling();
          // 回填真实 PC 设备名（claim 时只知道手机名）
          if (mine.device?.name) {
            this.#creds.upsertDevice({
              ...this.#creds.load().devices.find((d) => d.pairId === pairId)!,
              device: { deviceId: mine.device!.deviceId, name: mine.device!.name },
            });
          }
          // 刚配对的是新设备时切过去（spec §8.2）；重配同设备无副作用（幂等）
          this.#creds.setActiveDevice(pairId);
          await this.#ensureReady();
          return;
        }
        if (mine && (mine.status === "rejected" || mine.status === "revoked" || mine.status === "expired")) {
          this.#stopApprovalPolling();
          this.#creds.removeDevice(pairId);
          this.#setPhase("need-pair", `配对${mine.status === "rejected" ? "被拒绝" : "已失效"}，请重新生成配对码`);
          return;
        }
      } catch (error) {
        if (error instanceof ApiError && error.isAuthFailure) {
          this.#stopApprovalPolling();
          this.#creds.removeDevice(pairId);
          this.#setPhase("need-pair", "配对凭据已失效，请重新配对");
          return;
        }
      }
      if (this.#now() - began > APPROVAL_POLL_LIMIT_MS) {
        this.#setPhase("need-pair", "等待批准超时，请重新生成配对码");
        return;
      }
      this.#pollTimer = setTimeout(() => void tick(), APPROVAL_POLL_MS);
    };
    void tick();
  }

  #stopApprovalPolling(): void {
    if (this.#pollTimer) {
      clearTimeout(this.#pollTimer);
      this.#pollTimer = null;
    }
  }

  // ── 就绪：换 token + 建流 ───────────────────────────────────

  async #ensureReady(): Promise<void> {
    const creds = this.#creds.load();
    if (!creds.pairId || !creds.refreshToken) {
      this.#setPhase("need-pair");
      return;
    }

    let pairToken = this.#creds.hasFreshPairToken(creds) ? creds.pairToken : undefined;
    if (!pairToken) {
      try {
        const session = await this.#api.session(creds.refreshToken, creds.pairId);
        pairToken = session.pairToken;
        this.#creds.patch({ pairToken: session.pairToken, pairTokenExpiresAt: session.expiresAt });
      } catch (error) {
        if (error instanceof ApiError && error.isAuthFailure) {
          this.#creds.removeDevice(creds.pairId);
          this.#setPhase("need-pair", "配对已失效，请重新配对");
          return;
        }
        this.#setPhase("error", describe(error));
        return;
      }
    }
    if (!pairToken) {
      this.#setPhase("error", "无法获取 pairToken");
      return;
    }

    this.#setPhase("ready");
    await this.#refreshWorkspaces(pairToken);
    await this.#refreshTasks(pairToken);
    this.#startSse(pairToken);
    // 就绪后同步「同一台手机配过的全部 PC」（增量信息，不阻塞、失败静默，§6.2）
    void this.#refreshDevices();
  }

  #startSse(pairToken: string): void {
    this.#stopSse();
    const { pairId } = this.#creds.load();
    if (!pairId) return;

    this.#sse = new SseClient({
      url: `/sse?pairId=${encodeURIComponent(pairId)}`,
      // 现取 token：SSE 会随页面存活数小时，启动时的闭包值早就过期了
      token: () => {
        const c = this.#creds.load();
        return this.#creds.hasFreshPairToken(c) ? (c.pairToken ?? "") : "";
      },
      onUnauthorized: () => void this.#recoverCredentials(),
      cursors: () => this.#cursors,
      onFrame: (env) => {
        if (typeof env.seq === "number" && env.taskId && env.seq > (this.#cursors[env.taskId] ?? 0)) {
          this.#cursors[env.taskId] = env.seq;
        }
        if (env.type === Up.controlResult && this.#modelWaiter) {
          const payload = (env.payload ?? {}) as { name?: string; ok?: boolean; text?: string };
          if (payload.name === "/model") {
            const waiter = this.#modelWaiter;
            this.#modelWaiter = null;
            clearTimeout(waiter.timer);
            waiter.resolve(payload.ok ? (payload.text ?? "") : "");
          }
        }
        if (env.type === Up.online) {
          void this.#refreshWorkspaces(pairToken);
          if (this.#models.length === 0) void this.refreshModels();
        }
        if (env.type === Up.offline) this.#defaultModel = undefined;
        this.store.ingest(env);
      },
      onHello: (payload) => {
        const boot = payload.bootId ?? "";
        if (boot && this.#bootId && boot !== this.#bootId) {
          // 云端重启过：seq 归零，旧游标全部失效，必须从头回放
          console.warn("[pcp] 云端已重启，丢弃本地游标并重新同步");
          this.#cursors = {};
          this.store.reset();
        }
        // 游标比服务端还新 → 说明服务端把这个 pair 的状态回收过（seq 归零），
        // 继续带旧游标只会得到"一条都不回放"的静默空白，必须丢弃重来。
        const maxCursor = Math.max(0, ...Object.values(this.#cursors));
        if (payload.lastSeq < maxCursor) {
          console.warn("[pcp] 服务端 seq 已重置，丢弃本地游标重新同步");
          this.#cursors = {};
          this.store.reset();
        }

        // 回放补不全（断线期间产生的帧已被 ring 挤掉）：
        // 直接丢弃游标，并让页面从磁盘重拉——否则手机上是一段静默空白。
        if (payload.gap) {
          console.warn("[pcp] 回放存在缺口，改为从磁盘重拉历史");
          this.#cursors = {};
          this.#gapTick += 1;
          this.store.resetHistory();
        }
        this.#bootId = boot || this.#bootId;
        this.store.ingestHello(payload);
        this.#bridgeOnline = payload.bridgeOn;
        // 模型列表依赖 SSE 收到 control.result，必须在握手完成后再查
        if (payload.bridgeOn && this.#models.length === 0) void this.refreshModels();
        this.#notify();
      },
      onStatus: (status) => {
        this.#sseStatus = status;
        this.#notify();
        // 流断了不代表配对坏了，退避重连由 SseClient 负责
      },
      log: (msg) => console.warn(msg),
    });
    this.#sse.start();
    this.#startTaskRefresh(pairToken);
  }

  #stopSse(): void {
    this.#sse?.stop();
    this.#sse = null;
    this.#sseStatus = "idle";
    if (this.#tasksTimer) {
      clearInterval(this.#tasksTimer);
      if (this.#approvalTimer) clearInterval(this.#approvalTimer);
      this.#tasksTimer = null;
    }
  }

  /**
   * SSE 握手 401：pairToken 过期或被作废。
   * 用 refreshToken 换新的再重建流；refreshToken 也死了才回到配对页。
   * 页面在后台时 JS 被挂起，回来时 pairToken 几乎必然过期，这是主要恢复路径。
   */
  async #recoverCredentials(): Promise<void> {
    const creds = this.#creds.load();
    if (!creds.refreshToken || !creds.pairId) {
      this.#setPhase("need-pair", "配对已失效，请重新扫码");
      return;
    }
    // 防止 401 风暴：SseClient 内部还在退避重试，这里串行化处理
    if (this.#recovering) return;
    this.#recovering = true;
    try {
      const session = await this.#api.session(creds.refreshToken, creds.pairId);
      this.#creds.patch({ pairToken: session.pairToken, pairTokenExpiresAt: session.expiresAt });
      this.#stopSse();
      this.#startSse(session.pairToken);
      this.#refreshWorkspaces(session.pairToken);
      this.#refreshTasks(session.pairToken);
    } catch (error) {
      if (error instanceof ApiError && error.isAuthFailure) {
        this.#creds.removeDevice(creds.pairId);
        this.#setPhase("need-pair", "配对已失效，请重新扫码");
      } else {
        // 网络问题：SseClient 的退避循环会带着新 token 继续试
      }
    } finally {
      this.#recovering = false;
    }
  }

  /**
   * 重新同步（幂等）。页面从后台恢复、SSE 重连成功后调用。
   *
   * 为什么必须显式做：iOS/微信 webview 把页面挂起时 JS 冻结、定时器停摆、
   * 网络断开，pairToken 可能正好在这期间过期。回来后不能只指望 30s 的
   * 定时刷新（它带着旧 token），要立刻拉一次最新列表 + 刷新 token。
   * 任务列表 API 现在是 device 锚定，这次拉取会把所有 pair 代的任务带回来。
   */
  async resync(taskId?: string): Promise<void> {
    await this.refresh();
    void this.#refreshDevices(); // SSE 重连/回前台：同步设备表（§6.2）
    const { pairToken, pairId } = this.#creds.load();
    if (!pairToken || !pairId) throw new Error("配对不可用");
    if (taskId) this.#cursors[taskId] ??= 0;
    if (this.#sse?.status !== "connecting") this.#startSse(pairToken);
    if (taskId) {
      await this.focusTask(taskId);
      const task = this.store.snapshot().byId[taskId];
      if (task && isTerminal(task.status)) {
        await this.#api.history(pairToken, pairId, taskId);
        this.#armHistoryRetry(taskId, true);
      }
    }
  }

  async refresh(): Promise<void> {
    if (this.#phase !== "ready") return;
    const creds = this.#creds.load();
    if (!creds.refreshToken || !creds.pairId) return;
    let pairToken = this.#creds.hasFreshPairToken(creds) ? creds.pairToken : undefined;
    if (!pairToken) {
      try {
        const session = await this.#api.session(creds.refreshToken, creds.pairId);
        pairToken = session.pairToken;
        this.#creds.patch({ pairToken: session.pairToken, pairTokenExpiresAt: session.expiresAt });
      } catch {
        return; // 换 token 失败由 401 恢复 / 下次重试兜底
      }
    }
    if (!pairToken) return;
    // 并行拉：列表 + workspace 白名单
    await Promise.all([
      this.#refreshTasks(pairToken),
      this.#refreshWorkspaces(pairToken),
    ]);
    // 确保 SSE 是真活的：状态"在线"也可能是半开连接（iOS 挂起时读不到断连），
    // 交给客户端用自己的心跳时间戳判定，必要时立刻重连。
    if (this.#sse?.status === "online") {
      this.#sse.checkAlive();
    } else if (this.#sse?.status !== "connecting") {
      this.#startSse(pairToken);
    }
  }

  #startTaskRefresh(pairToken: string): void {
    if (this.#tasksTimer) clearInterval(this.#tasksTimer);
    this.#tasksTimer = setInterval(() => void this.#refreshTasks(this.#creds.load().pairToken ?? pairToken), TASKS_REFRESH_MS);
    if (this.#approvalTimer) clearInterval(this.#approvalTimer);
    // pi 的审批 90s 就自行 resolve 了，弹窗过点必须自己收掉
    this.#approvalTimer = setInterval(() => this.store.sweepApprovals(), 5_000);
  }

  /**
   * 刷新「同一台手机配过的全部 PC」（/pair/list）并同步进本地凭据。
   * 启动/重连/配对新设备后调用（spec §6.2）；失败静默——列表是增量信息，
   * 不影响当前设备的控制（设备状态权威在云端，下次启动再拉）。
   */
  async #refreshDevices(): Promise<void> {
    if (this.#reconnectingDevice) return; // 防重入：切换后 ensureReady 又会调本方法
    const creds0 = this.#creds.load();
    const { refreshToken } = creds0;
    if (!refreshToken) return;
    const previousActive = creds0.pairId;
    try {
      const { pairs } = await this.#api.pairList(refreshToken);
      if (!pairs.length) return;
      // 在线位 + 审批策略（展示用，非权威；权威是 SSE 的 bridge.capacity/在线事件）
      for (const p of pairs) {
        this.#deviceOnline[p.pairId] = p.device?.online ?? this.#deviceOnline[p.pairId] ?? false;
        if (p.device?.approvalMode) this.#deviceApprovalMode[p.pairId] = p.device.approvalMode;
      }
      // 设备名/在线位是云端权威，本地只展示：已知的设备同步新名字
      for (const p of pairs) {
        const existing = this.#creds.load().devices.find((d) => d.pairId === p.pairId);
        if (existing && p.device?.name && p.device.name !== existing.device.name) {
          this.#creds.upsertDevice({ ...existing, device: { ...existing.device, name: p.device.name } });
        }
      }
      // 已撤销/拒绝/过期的 pair 从本地移除（含当前设备 → 自动落到下一台，spec §7.3）
      for (const d of [...this.#creds.load().devices]) {
        const p = pairs.find((x) => x.pairId === d.pairId);
        if (!p || p.status === "revoked" || p.status === "rejected" || p.status === "expired") {
          this.#creds.removeDevice(d.pairId);
        }
      }
      // 会话进行中当前设备被移除（PC 侧撤销）→ active 已落到下一台，必须重连 SSE/任务
      const now = this.#creds.load();
      if (previousActive && now.pairId && now.pairId !== previousActive && this.#phase === "ready") {
        this.#reconnectingDevice = true;
        try {
          await this.switchDevice(now.pairId);
        } finally {
          this.#reconnectingDevice = false;
        }
      } else if (previousActive && !now.pairId && this.#phase === "ready") {
        // 一台不剩（当前设备被撤）→ 回配对页
        this.#stopSse();
        this.store.reset();
        this.#setPhase("need-pair", "当前设备的配对已被撤销");
      }
    } catch {
      /* 增量信息，失败不阻断 */
    }
  }

  async #refreshWorkspaces(pairToken: string): Promise<void> {
    const { pairId } = this.#creds.load();
    if (!pairId) return;
    try {
      const result = await this.#api.workspaces(pairToken, pairId);
      this.#workspaces = result.workspaces;
      this.#dirs = result.dirs ?? [];
      this.#bridgeOnline = result.online;
      this.#capacity = result.capacity;
      this.#defaultModel = result.defaultModel || undefined;
      this.#primed = true;
      this.#notify();
    } catch {
      // 拿不到就当作「已尝试过」：UI 可以显示离线，但不能一直停在"同步中"
      this.#primed = true;
      this.#notify();
    }
  }

  async #refreshTasks(pairToken: string): Promise<void> {
    const { pairId } = this.#creds.load();
    if (!pairId) return;
    try {
      const { tasks } = await this.#api.tasks(pairToken, pairId);
      this.store.mergeSummaries(tasks);
    } catch {
      /* 下次再试 */
    }
  }

  // ── 任务操作 ────────────────────────────────────────────────

  /** 上传附件，返回可放进 task.start 的引用。 */
  async upload(file: File, progress?: (n: number) => void): Promise<{ blobId: string; kind?: string; name?: string; mimeType?: string }> {
    const { pairToken, pairId } = this.#creds.load();
    if (!pairToken || !pairId) throw new Error("尚未就绪");
    const result = await this.#api.uploadBlob(pairToken, pairId, file, progress);
    return {
      blobId: result.blobId,
      kind: result.kind,
      name: file.name || result.name,
      mimeType: result.mimeType,
    };
  }

  /** 把 blobId 换成可直接放进 <img src> 的签名链接（内部缓存）。 */
  /**
   * 从 bridge 拉取 pi 的可用模型列表。
   * 应答不在 HTTP 响应里，而是 control.result SSE 帧，所以这里要等一跳。
   * 查询失败不报错到界面：用户仍可手动填 provider/model-id。
   */
  async refreshModels(): Promise<void> {
    const { pairToken, pairId } = this.#creds.load();
    if (!pairToken || !pairId || !this.#bridgeOnline || this.#modelWaiter) return;
    const text = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => {
        this.#modelWaiter = null;
        resolve("");
      }, MODEL_QUERY_TIMEOUT_MS);
      this.#modelWaiter = { resolve, timer };
      void this.#api.control(pairToken, pairId, "/model").catch(() => {
        if (this.#modelWaiter?.resolve === resolve) {
          clearTimeout(timer);
          this.#modelWaiter = null;
          resolve("");
        }
      });
    });
    const models = parseModelOptions(text);
    if (models.length > 0) {
      this.#models = models;
      this.#notify();
    }
  }

  async resolveBlobUrl(blobId: string, force = false): Promise<string> {
    const { pairToken, pairId } = this.#creds.load();
    if (!pairToken || !pairId) throw new Error("尚未就绪");
    return this.#api.blobUrl(pairToken, pairId, blobId, force);
  }

  async startTask(input: {
    prompt: string;
    workspace: string;
    isolation?: "shared" | "worktree";
    model?: string;
    blobs?: Array<{ blobId: string; kind?: string; name?: string; mimeType?: string }>;
  }): Promise<string> {
    const { pairToken, pairId } = this.#creds.load();
    if (!pairToken || !pairId) throw new Error("尚未就绪");
    const result = await this.#api.startTask(pairToken, pairId, input);
    return result.taskId;
  }

  async steerTask(taskId: string, input: TaskInput): Promise<void> {
    const { pairToken, pairId } = this.#creds.load();
    this.#cursors[taskId] ??= 0;
    this.store.beginInput(taskId, input);
    if (input.mode === "steer" && !this.store.snapshot().byId[taskId]?.pendingSteers.includes(input.text)) this.store.optimisticSteer(taskId, input.text);
    const id = input.messageId;
    const timer = setTimeout(() => {
      this.store.updateDelivery(taskId, id, "unknown", "尚未收到 pi 回执，可用原消息 ID 重试");
    }, 45_000);
    try {
      if (!pairToken || !pairId) throw new Error("尚未连接");
      await this.#api.inputTask(pairToken, pairId, taskId, input);
      this.store.updateDelivery(taskId, id, "cloud");
    } catch (error) {
      clearTimeout(timer);
      this.store.updateDelivery(taskId, id, error instanceof ApiError ? "failed" : "unknown", describe(error));
    }
  }

  async cancelTask(taskId: string): Promise<void> {
    const { pairToken, pairId } = this.#creds.load();
    if (!pairToken || !pairId) throw new Error("尚未就绪");
    await this.#api.cancelTask(pairToken, pairId, taskId);
  }

  /** 告诉 bridge 当前聚焦哪个任务，决定推全量 delta 还是只推摘要。 */
  async focusTask(taskId: string | null): Promise<void> {
    const { pairToken, pairId } = this.#creds.load();
    if (!pairToken || !pairId || !taskId) return;
    try {
      await this.#api.focusTask(pairToken, pairId, taskId);
    } catch {
      /* 非关键路径 */
    }
  }

  async answerApproval(approval: UiRequestPayload & { taskId: string }, decision: "approve" | "deny" | { value: unknown }): Promise<void> {
    const { pairToken, pairId } = this.#creds.load();
    if (!pairToken || !pairId) throw new Error("尚未就绪");

    const body: { requestId: string; confirmed?: boolean; value?: unknown; cancelled?: boolean } = {
      requestId: approval.requestId,
    };
    if (decision === "approve") body.confirmed = true;
    else if (decision === "deny") body.confirmed = false;
    else body.value = decision.value;

    await this.#api.respondUi(pairToken, pairId, body);
    this.store.clearApproval(approval.requestId);
  }

  /**
   * 拉取任务历史。只在「本地没有完整内容」时调用：
   * 刷新后 / 隔天回来 / ring 已被云端丢弃的情况下，本地 blocks 是残缺或空的。
   */
  async loadHistory(taskId: string, refresh = false, attempt = 0): Promise<void> {
    const { pairToken, pairId } = this.#creds.load();
    if (!pairToken || !pairId) return;
    const task = this.store.snapshot().byId[taskId];
    if (refresh) {
      if (!task) return;
      // 普通任务在运行中不重拉（会与实时流重复）；交接任务随时可以
      if (!task.handoff && !isTerminal(task.status)) return;
    }
    if (!refresh && task?.historyLoaded) return;
    if (task?.historyMorePending && task.historyLoaded) return;
    try {
      await this.#api.history(pairToken, pairId, taskId, refresh ? task?.historyRevision : undefined);
      // 应答走 SSE（history.data），不在这里等
      this.#armHistoryRetry(taskId, refresh, attempt);
    } catch (error) {
      if (error instanceof ApiError && error.code === "no_session") {
        // 老任务没有 sessionId（该字段是后加的），静默降级
        return;
      }
      throw error;
    }
  }

  /**
   * 「载入更早」：带着游标回 bridge 取下一页（更早的 600 块）。
   * 防连点：上一页还在路上时不再发第二个请求（否则同一页会被合并两次）。
   */
  async loadOlderHistory(taskId: string): Promise<void> {
    const { pairToken, pairId } = this.#creds.load();
    if (!pairToken || !pairId) return;
    const task = this.store.snapshot().byId[taskId];
    // 没有游标 = 已翻到头（交接任务同样分页：它的窗口是 [0, beforeMs)）
    if (!task?.historyBeforeMs || task.historyMorePending) return;
    this.store.beginOlderPage(taskId);
    try {
      await this.#api.history(pairToken, pairId, taskId, undefined, task.historyBeforeMs);
    } catch (error) {
      this.store.cancelOlderPage(taskId);
      throw error;
    }
  }

  /**
   * 历史请求的**显式重试**。
   *
   * 为什么必须有：`/api/history` 只是把请求转给 bridge（202），正文从 SSE 回来。
   * 这条链路会丢帧——实测 Mac 到云端每几分钟抖一次，回复正好撞上就永远收不到，
   * 手机上表现为"历史一直空白"。而重试原本只是"列表轮询顺带触发"的副作用，
   * 一旦没有其它事件就再也不会重试。这里按 4s/8s/15s 补三次，收不到才放弃。
   */
  #armHistoryRetry(taskId: string, refresh: boolean, attempt = 0): void {
    const previous = this.#historyRetries.get(taskId);
    if (previous) clearTimeout(previous);
    if (attempt >= HISTORY_RETRY_DELAYS.length) return;
    const delay = HISTORY_RETRY_DELAYS[attempt] as number;
    const timer = setTimeout(() => {
      this.#historyRetries.delete(taskId);
      const task = this.store.snapshot().byId[taskId];
      // 已经拿到了（historyLoaded 且内容非空）就不再骚扰 bridge
      if (!task || (task.historyLoaded && task.blocks.length > 0)) return;
      void this.loadHistory(taskId, refresh, attempt + 1).catch(() => {
        /* 重试失败就安静放弃，页面上的提示已经说明"会自动重试" */
      });
    }, delay);
    this.#historyRetries.set(taskId, timer);
  }

  async refreshWorkspaces(): Promise<void> {
    const { pairToken } = this.#creds.load();
    if (pairToken) await this.#refreshWorkspaces(pairToken);
  }

  dispose(): void {
    this.#stopSse();
    this.#stopApprovalPolling();
    for (const timer of this.#historyRetries.values()) clearTimeout(timer);
    this.#historyRetries.clear();
  }
}

/**
 * 把错误翻译成人话。
 * 不暴露内部错误码前缀（如 `unauthorized:`）—— 对用户没有信息量，只是噪音；
 * 只在没有 message 时才退回用 code。
 */
function describe(error: unknown): string {
  if (error instanceof ApiError) {
    return error.message || error.code;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}
