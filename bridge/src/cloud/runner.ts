/**
 * 任务执行器：把云下发的 task 变成真实的 pi 子进程执行。
 *
 * 并发模型（protocol/tasks.md §2）：
 *   - 一个 workspace + model 组合一个 pi 子进程，**同一 workspace 内串行**
 *   - 不同 workspace 可并行，受 maxRunning 限制
 *   - 切换模型不会改动正在跑的进程：下一次任务用新 key 另起一个子进程
 *   - 空闲 child 到点回收（每个约 184MB RSS）
 *
 * 关键实现约束（都来自实测，别改回去）：
 *   1. cwd 在 spawn 时固定。跨目录必须重建子进程 —— switch_session 会让 cwd 变
 *      但 project trust / .pi/skills / settings / MCP 不会重新解析。
 *   2. project trust 必须显式传 --approve/--no-approve。RPC 模式下没人能回答弹窗，
 *      不传就会「静默不加载」项目级资源。
 *   3. 一个 child 同时只跑一个 run，因此 extension_ui_request 天然能归因到 taskId。
 */
import { basename, extname } from "node:path";
import { existsSync, realpathSync, statSync } from "node:fs";
import { DIALOG_METHODS, PiClient, isUiRequest, type PiRecord, type UiRequest } from "../pi/client.ts";
import { execControl, type ControlResult } from "../control/index.ts";
import { isWorkspaceBusyByTerminal } from "./busy.ts";
import { envelope, Up, type Envelope } from "./protocol.ts";
import { INLINE_IMAGE_B64_LIMIT, type BlobUploader } from "./blobupload.ts";
import { rewriteLargeImages } from "./image-transform.ts";

export interface RunnerOptions {
  workspaces: string[];
  maxRunning: number;
  maxLiveChildren: number;
  idleRecycleMs: number;
  model?: string;
  sessionDir?: string;
  /** 审批扩展路径；为空表示不加载（危险，仅调试） */
  approvalExtension?: string;
  /** pcp_send 扩展路径（agent 主动把文件发给手机） */
  pcpSendExtension?: string;
  /** sidecar 记录目录（~/.pi/bridge），pcp_send 的发送历史落这里 */
  bridgeBaseDir?: string;
  /** 审批策略，透传给 pi 子进程里的审批扩展 */
  approvalPolicy: "balanced" | "strict";
  /**
   * 审批兜底超时（毫秒）。pi 的 extension_ui_request 自带 timeout（审批扩展设的
   * 90s），过期后 pi 自己会按默认值 resolve —— 但云端/手机并不知道，于是
   * 失效的审批会在手机上一直挂着、越积越多（实测反馈）。
   * 这里记下过期时刻，过点就丢弃，不再当成"待审批"。
   */
  approvalTimeoutMs?: number;
  /** deny = 不加载项目级资源（默认、安全）；approve = 加载 */
  projectTrust: "approve" | "deny";
  /**
   * 终端避让窗口（毫秒）：该 workspace 的会话文件在窗口内被**非 bridge** 进程
   * 写过，就视为"人在终端里用"，任务排队等待。0 = 关闭避让。
   */
  terminalBusyWindowMs: number;
  onUp: (env: Envelope) => void;
  log: (msg: string, data?: Record<string, unknown>) => void;
  /**
   * 图片转存上传器。agent 产出的内联 base64 大图（超过 INLINE_IMAGE_B64_LIMIT）
   * 转发前传成 blob，事件里换成引用。未提供时大图降级为占位（见 #forwardPiEvent）。
   */
  uploader?: BlobUploader;
}

export interface TaskRequest {
  taskId: string;
  /** 云端按 pair 路由事件；上行帧必须原样带回 */
  pairId: string;
  workspace: string;
  prompt: string;
  isolation: string;
  /** 本次任务指定的 provider/model-id；空 = bridge 配置默认模型 */
  model?: string;
  images?: unknown[];
}

type TaskState = "queued" | "running" | "awaiting_approval" | "settled" | "failed" | "cancelled";

interface HistoryRequest {
  taskId: string;
  sessionId: string;
  /** 回包必须带它：daemon 重启后本地已不知道旧任务属于哪个 pair，猜不出来 */
  pairId: string;
  /** 只取该时间点之后的消息（任务开始时间） */
  sinceMs?: number;
  /** 分页游标：只取该时间点之前的消息（"载入更早"） */
  beforeMs?: number;
  handoff?: boolean;
  revision?: string;
}

interface HeldTask {
  taskId: string;
  workspace: string;
  since: number;
}

interface RunningTask {
  req: TaskRequest;
  reportedModel?: string;
  workspace: string;
  child: Child;
  epoch: number;
  state: TaskState;
  lastLine: string;
  lastSummaryAt: number;
  settled: boolean;
}

interface Child {
  id: string;
  workspace: string;
  /** 启动时实际使用的模型（undefined = bridge 配置默认） */
  model?: string;
  client: PiClient;
  task: RunningTask | null;
  lastUsedAt: number;
  /** 最近一次拿到的 sessionId，用于把"自己写的会话"从忙碌判定里排除 */
  sessionId?: string;
}

const SUMMARY_INTERVAL_MS = 1_000;

export class Runner {
  #opts: RunnerOptions;
  #queue: TaskRequest[] = [];
  #running = new Map<string, RunningTask>();
  #starting = new Set<string>();
  #children = new Map<string, Child>();
  #childSeq = 0;
  /** 已结束任务的会话上下文：follow_up 重建子进程时要靠 workspace + sessionId + model */
  #finishedTasks = new Map<string, { sessionId: string; workspace: string; pairId: string; model?: string }>();
  #focusedTaskId: string | null = null;
  /** requestId → 发起它的 child 与**请求详情**（对账时要重发给手机） */
  #uiOwner = new Map<string, { child: Child; request: UiRequest; expiresAt: number }>();
  /** 最近一次见到的 pairId，用于给已结束任务补上行帧的归属 */
  #lastPairId: string | undefined;
  #settleWaiters = new Map<string, () => void>();
  /** workspace → 因"终端正在使用"被挂起的时间，用于只提示一次 */
  #heldByTerminal = new Map<string, number>();
  #pumpTimer: ReturnType<typeof setTimeout> | null = null;
  #recycler: ReturnType<typeof setInterval> | null = null;
  /** 过期审批清理定时器 */
  #approvalPruner: ReturnType<typeof setInterval> | null = null;
  #closed = false;

  constructor(opts: RunnerOptions) {
    this.#opts = opts;
    this.#recycler = setInterval(() => void this.#recycleIdle(), 30_000);
  }

  /**
   * child 的复用键 = workspace + model。
   * 同一目录切模型必须另起进程：pi 的模型在启动时由 --model 固定，
   * 直接对活跃进程 set_model 会污染别的任务，也无法保留原来的会话语义。
   */
  #childKey(workspace: string, model?: string): string {
    return `${workspace}\u0000${model ?? ""}`;
  }

  // ── 对外接口 ────────────────────────────────────────────────

  submit(req: TaskRequest): { accepted: boolean; reason?: string } {
    if (!this.#workspaceAllowed(req.workspace)) {
      return { accepted: false, reason: "workspace_not_allowed" };
    }
    if (this.#queue.length >= 50) {
      return { accepted: false, reason: "queue_full" };
    }
    this.#queue.push(req);
    this.#emitCapacity();
    this.#pump();
    return { accepted: true };
  }

  inputWorkspace(taskId: string, fallback?: string): string {
    const workspace = this.#running.get(taskId)?.workspace ?? this.#finishedTasks.get(taskId)?.workspace ?? fallback;
    if (!workspace || !this.#workspaceAllowed(workspace)) throw new Error("附件目录不在白名单内");
    return this.#resolveWorkspace(workspace);
  }

  async input(taskId: string, text: string, mode: "steer" | "follow_up", images?: unknown[], dispatch?: () => void): Promise<boolean> {
    const task = this.#running.get(taskId);
    if (!task) return false;
    dispatch?.();
    await task.child.client.send({ type: mode, message: text, ...(images?.length ? { images } : {}) });
    return true;
  }

  /**
   * 任务结束后继续对话（follow_up）。
   *
   * 任务 settle 时从 #running 摘除，但 pi 子进程通常还活着（空闲保留窗口内），
   * 直接复用，或从磁盘上的原会话文件重建。
   *
   * 两条路径都必须建立 RunningTask 并挂到 child.task 上：事件转发
   * （#forwardPiEvent）依赖它把 pi 事件归因到这个 taskId，否则手机收不到。
   */
  async followUp(
    taskId: string,
    text: string,
    fallback?: { workspace?: string; sessionId?: string; pairId?: string; model?: string },
    selectedModel?: string,
    images?: unknown[],
    dispatch?: () => void,
  ): Promise<void> {
    const remembered = this.#finishedTasks.get(taskId);
    const sessionId = remembered?.sessionId ?? fallback?.sessionId;
    const workspace = this.#resolveWorkspace(remembered?.workspace ?? fallback?.workspace ?? "");
    const pairId = fallback?.pairId ?? remembered?.pairId;
    if (!sessionId || !pairId || !this.#workspaceAllowed(workspace)) throw new Error("找不到可续聊的会话");
    const model = selectedModel ?? remembered?.model ?? fallback?.model;
    if (this.#workspaceInUse(workspace) || this.#running.size + this.#starting.size >= this.#opts.maxRunning) {
      throw new Error("工作目录或运行容量正被占用，请稍后再续聊");
    }
    this.#starting.add(workspace);
    let task: RunningTask | undefined;
    try {
      const { findSessionFile } = await import("./history.ts");
      const sessionFile = await findSessionFile(sessionId, this.#opts.sessionDir);
      if (!sessionFile) throw new Error("原会话文件已不存在");
      // 把「正要续聊的这个会话」排除掉：bridge 重启会杀掉自己的子进程，
      // 会话文件的 mtime 就在几十秒内，否则会被误判成"人在终端里用"而拒绝续聊。
      const localWork = await this.#terminalBusy(workspace, fallback?.workspace, [sessionId]);
      if (localWork.busy) throw new Error("Mac 终端近期使用过此目录，请退出终端会话并稍后重试");
      const key = this.#childKey(workspace, model);
      for (const [childKey, child] of this.#children) {
        if (childKey === key ? child.sessionId !== sessionId : child.sessionId === sessionId) {
          if (child.task) throw new Error("原会话正在运行");
          this.#children.delete(childKey);
          await child.client.stop();
        }
      }
      const child = await this.#ensureChild(workspace, sessionId, model);
      let state = await child.client.getState();
      if (state.sessionId !== sessionId) throw new Error("pi 未能恢复原会话");
      child.sessionId = sessionId;
      state = await confirmModel(child.client, state, selectedModel);
      task = {
        req: { taskId, pairId, workspace, prompt: text, isolation: "shared", model },
        workspace, child, epoch: 1, state: "running", lastLine: "", lastSummaryAt: 0, settled: false,
        reportedModel: formatModel(state.model),
      };
      child.task = task;
      this.#running.set(taskId, task);
      this.#starting.delete(workspace);
      this.#lastPairId = pairId;
      if (!this.#focusedTaskId) this.#focusedTaskId = taskId;
      this.#emit(task, Up.taskStarted, { ...this.#taskPayload(task), sessionId });
      this.#emitCapacity();
      const effectiveModel = selectedModel ?? formatModel(state.model) ?? model;
      this.#finishedTasks.set(taskId, { workspace, sessionId, pairId, model: effectiveModel });
      dispatch?.();
      await child.client.prompt(text, images);
    } catch (error) {
      if (task) this.#finish(task, "error");
      throw error;
    } finally {
      if (!task) {
        this.#starting.delete(workspace);
        this.#pump();
      }
    }
  }

  cancel(taskId: string): boolean {
    // 还没开始跑：直接从队列里摘掉
    const idx = this.#queue.findIndex((t) => t.taskId === taskId);
    if (idx >= 0) {
      this.#queue.splice(idx, 1);
      this.#up(
        envelope(Up.taskCancelled, {
          pairId: this.#queue[idx]?.pairId,
          taskId,
          payload: { exitReason: "queue_cancelled" },
        }),
      );
      this.#emitCapacity();
      return true;
    }
    const task = this.#running.get(taskId);
    if (!task) return false;
    void task.child.client.abort().catch(() => {});
    return true;
  }

  focus(taskId: string | null): void {
    this.#focusedTaskId = taskId;
  }

  /** 回填审批结果。requestId 是 pi 侧 extension_ui_request 的 id。 */
  respondUi(requestId: string, body: { value?: unknown; confirmed?: boolean; cancelled?: boolean }): boolean {
    const entry = this.#uiOwner.get(requestId);
    if (!entry) return false;
    this.#uiOwner.delete(requestId);
    if (Date.now() > entry.expiresAt) {
      // pi 那边早已按 timeout 自动 resolve（默认拒绝），这里再回也没人听
      this.#opts.log("审批已超时，忽略回填", { requestId });
      return false;
    }
    const child = entry.child;
    void child.client.respondUi(requestId, body).catch(() => {});
    // 状态在本地切回 running，但**不再重发 task.started**：
    // 手机刚刚亲自点了批准，它知道任务在继续；重发会造成「开始」事件重复。
    const task = child.task;
    if (task) task.state = "running";
    return true;
  }

  /**
   * 读取某任务的历史正文。
   *
   * 云端不存正文，只存 sessionId；这里回到磁盘读 pi 写的 JSONL。
   * 所以即使 daemon 重启、云端 ring 清空，昨天的任务依然可回看。
   */
  async history(req: HistoryRequest): Promise<void> {
    const { findSessionFile, loadSessionHistory } = await import("./history.ts");
    let revision: string | undefined;
    if (req.handoff) {
      if (this.#running.has(req.taskId)) return;
      const path = await findSessionFile(req.sessionId, this.#opts.sessionDir);
      const info = path && statSync(path, { throwIfNoEntry: false });
      if (info) revision = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
      if (!req.beforeMs && revision && revision === req.revision) return;
    }
    const result = await loadSessionHistory(req.sessionId, {
      sessionDir: this.#opts.sessionDir,
      sinceMs: req.sinceMs,
      beforeMs: req.beforeMs,
    });
    // 历史块里的内联大图 → blob 引用，避免 historyData 帧被撑大
    const blocks = await this.#blobsifyHistoryImages(result.blocks, req.pairId || this.#pairIdFor(req.taskId));
    // 合并 pcp_send 的发送记录：pi 的 JSONL 不存自定义工具的 details，
    // 历史里「agent 发过什么文件」只能靠 sidecar 回放（刷新/重连后不能丢）
    if (!req.beforeMs && this.#opts.bridgeBaseDir) {
      const { loadArtifacts, artifactsToBlocks } = await import("./artifacts.ts");
      const artifacts = artifactsToBlocks(loadArtifacts(this.#opts.bridgeBaseDir, req.taskId));
      if (artifacts.length > 0) blocks.push(...artifacts);
    }
    // 老任务的库记录里没有模型：从会话文件读到的值顺手回填，手机端立刻能显示
    if (req.handoff && this.#running.has(req.taskId)) return;
    if (result.model && !req.revision && !req.beforeMs) {
      this.#backfillModel(req.taskId, result.model, req.pairId);
    }
    this.#opts.log("历史读取", {
      taskId: req.taskId,
      blocks: blocks.length,
      missing: Boolean(result.missing),
      model: result.model,
    });
    // 诊断用：历史帧一旦发不出去，手机上就是"永远空白"，必须能看出是哪一步丢的
    this.#opts.log("历史帧外发", {
      taskId: req.taskId,
      pairId: req.pairId || this.#pairIdFor(req.taskId) || null,
      handoff: Boolean(req.handoff),
      blocks: blocks.length,
    });
    this.#opts.onUp(
      envelope(Up.historyData, {
        pairId: req.pairId || this.#pairIdFor(req.taskId),
        taskId: req.taskId,
        payload: {
          taskId: req.taskId,
          blocks,
          ...(req.handoff ? { handoff: true } : {}),
          ...(revision ? { revision } : {}),
          ...(result.model ? { model: result.model } : {}),
          ...(result.missing ? { missing: true } : {}),
          ...(result.truncated ? { truncated: true } : {}),
          ...(req.beforeMs ? { requestedBeforeMs: req.beforeMs } : {}),
          ...(result.beforeMs ? { beforeMs: result.beforeMs } : {}),
        },
      }),
    );
  }

  /** 把历史里的内联大图换成 blobImage 引用；小图与无上传器时原样保留。 */
  async #blobsifyHistoryImages(blocks: unknown[], pairId: string | undefined): Promise<unknown[]> {
    const uploader = this.#opts.uploader;
    if (!uploader || !pairId) return blocks;
    const out: unknown[] = [];
    for (const raw of blocks) {
      const block = raw as {
        kind?: string;
        data?: string;
        mimeType?: string;
        blobId?: string;
      };
      if (block.kind === "image" && typeof block.data === "string" && block.data.length > INLINE_IMAGE_B64_LIMIT) {
        const mimeType = block.mimeType ?? "image/png";
        const name = this.#nameForMime(mimeType);
        const result = await uploader.uploadImage(block.data, mimeType, pairId, name);
        if (result) {
          out.push({ kind: "blobImage", blobId: result.blobId, mimeType: result.mimeType ?? mimeType, name: result.name ?? name });
          continue;
        }
        // 转存失败：历史里的图丢了就丢了，用占位替代，不阻塞其它块
        this.#opts.log("历史图片转存失败，已降级", { mimeType, bytes: block.data.length });
        out.push({ kind: "text", text: "（历史图片过大，未能转存）" });
        continue;
      }
      out.push(block);
    }
    return out;
  }

  /** 从原会话回填模型，避免改变任务状态。 */
  #backfillModel(taskId: string, model: string, pairId: string): void {
    const ctx = this.#finishedTasks.get(taskId);
    if (ctx && !ctx.model) {
      ctx.model = model;
    }
    this.#up(
      envelope(Up.model, {
        pairId: pairId || this.#pairIdFor(taskId),
        taskId,
        payload: { taskId, model },
      }),
    );
  }

  /** 历史请求可能针对已结束的任务，此时从「最近见过的任务」里找回 pairId。 */
  #pairIdFor(taskId: string): string | undefined {
    const running = this.#running.get(taskId);
    if (running) return running.req.pairId;
    return this.#lastPairId;
  }

  /** 处理控制面命令（/resume /new /fork …）。 */
  async control(name: string, args: string[], raw: string): Promise<ControlResult> {
    const child = this.#anyChild();
    // 查询模型列表不需要真实会话：还没发过任务时也要让手机端能选模型。
    // 临时起一个 pi 进程问完就停，不进 #children（不占 capacity、不干扰任务）。
    if (!child && name === "/model" && args.length === 0) {
      return this.#modelsFromTempChild();
    }
    if (!child) return { ok: false, text: "当前没有可用的 pi 子进程（先发一个任务）" };
    return execControl(
      {
        client: child.client,
        cwd: child.workspace,
        sessionDir: this.#opts.sessionDir,
        switchWorkspace: (newCwd: string) => this.#switchWorkspace(child, newCwd),
      },
      { name, args, rawArgs: raw },
    );
  }

  /** 手机端还没发过任务时，临时起 pi 进程查询可用模型；不进 #children。 */
  async #modelsFromTempChild(): Promise<ControlResult> {
    const workspace = this.#opts.workspaces.find((w) => statSync(w, { throwIfNoEntry: false })?.isDirectory());
    if (!workspace) return { ok: false, text: "白名单下没有可用目录，无法查询模型列表" };

    const args: string[] = [];
    if (this.#opts.model) args.push("--model", this.#opts.model);
    // 与常驻 child 一样显式给信任决定，避免 RPC 模式下静默等待/跳过资源
    args.push(this.#opts.projectTrust === "approve" ? "--approve" : "--no-approve");
    const client = new PiClient({
      cwd: workspace,
      args,
      onStderr: (chunk) => this.#opts.log("模型查询 stderr", { chunk: chunk.trim().slice(0, 200) }),
    });
    try {
      await client.start();
      return await execControl(
        { client, cwd: workspace, sessionDir: this.#opts.sessionDir },
        { name: "/model", args: [], rawArgs: "" },
      );
    } catch (error) {
      return { ok: false, text: `查询模型失败：${String(error)}` };
    } finally {
      await client.stop().catch(() => {});
    }
  }

  /**
   * 状态对账快照。
   *
   * 数据全部来自本进程已有的内存结构，不额外调用 pi —— 因为问题不是 pi 不知道，
   * 而是云端缓存因为事件断流而变旧。
   */
  /**
   * 丢弃已过期（超过 pi 侧 timeout）的审批请求。
   *
   * 为什么必须在 bridge 侧做：pi 到点会用自己的默认值 resolve，不再等客户端；
   * 但 bridge/云端并不知道这件事，条目会一直留着，状态对账时又被推回手机，
   * 于是"没有审批的"越积越多（实测反馈：审批超额后毫无意义地堆积）。
   */
  #pruneExpiredApprovals(): void {
    const now = Date.now();
    for (const [requestId, entry] of this.#uiOwner) {
      if (now <= entry.expiresAt) continue;
      this.#uiOwner.delete(requestId);
      const task = entry.child.task;
      if (!task) continue;
      task.state = "running";
      this.#opts.log("审批超时，已丢弃", { requestId, taskId: task.req.taskId });
      // 让手机把弹层收掉并恢复"进行中"（pi 仍在跑，只是这次调用被默认拒绝）
      this.#emit(task, Up.taskStarted, this.#taskPayload(task));
    }
  }

  snapshot(): {
    tasks: Array<{
      taskId: string;
      status: "running" | "queued" | "awaiting_approval";
      approval?: {
        requestId: string;
        method: string;
        title?: string;
        message?: string;
        options?: string[];
        taskId: string;
        expiresAt?: number;
      };
    }>;
  } {
    const tasks: Array<{
      taskId: string;
      status: "running" | "queued" | "awaiting_approval";
      approval?: {
        requestId: string;
        method: string;
        title?: string;
        message?: string;
        options?: string[];
        taskId: string;
        expiresAt?: number;
      };
    }> = [];

    for (const task of this.#running.values()) {
      const entry: (typeof tasks)[number] = {
        taskId: task.req.taskId,
        status: task.state === "awaiting_approval" ? "awaiting_approval" : "running",
      };
      if (task.state === "awaiting_approval") {
        const approval = [...this.#uiOwner.values()].find(
          (item) => item.child.task?.req.taskId === task.req.taskId && Date.now() <= item.expiresAt,
        );
        if (approval) {
          const request = approval.request;
          entry.approval = {
            requestId: request.id,
            method: String(request.method ?? "confirm"),
            title: typeof request.title === "string" ? request.title : undefined,
            message: typeof request.message === "string" ? request.message : undefined,
            options: Array.isArray(request.options) ? (request.options as string[]) : undefined,
            taskId: task.req.taskId,
            expiresAt: approval.expiresAt,
          };
        }
      }
      tasks.push(entry);
    }

    for (const queued of this.#queue) {
      if (!tasks.some((t) => t.taskId === queued.taskId)) {
        tasks.push({ taskId: queued.taskId, status: "queued" });
      }
    }
    return { tasks };
  }

  capacity(): {
    running: number;
    maxRunning: number;
    liveChildren: number;
    maxLiveChildren: number;
    queued: number;
  } {
    return {
      running: this.#running.size,
      maxRunning: this.#opts.maxRunning,
      liveChildren: this.#children.size,
      maxLiveChildren: this.#opts.maxLiveChildren,
      queued: this.#queue.length,
    };
  }

  async shutdown(): Promise<void> {
    this.#closed = true;
    if (this.#recycler) clearInterval(this.#recycler);
    if (this.#pumpTimer) {
      clearTimeout(this.#pumpTimer);
      this.#pumpTimer = null;
    }
    const children = [...this.#children.values()];
    this.#children.clear();
    await Promise.allSettled(children.map((c) => c.client.stop()));
  }

  // ── 调度 ────────────────────────────────────────────────────

  #pump(): void {
    if (this.#closed) return;
    void this.#pumpAsync();
  }

  #workspaceInUse(workspace: string): boolean {
    return this.#starting.has(workspace) || [...this.#running.values()].some((task) => task.workspace === workspace);
  }

  async #pumpAsync(): Promise<void> {
    if (this.#closed) return;
    while (this.#running.size + this.#starting.size < this.#opts.maxRunning && this.#queue.length > 0) {

      let picked = -1;
      let heldAny = false;
      for (let i = 0; i < this.#queue.length; i += 1) {
        const candidate = this.#queue[i];
        if (!candidate) continue;
        const workspace = this.#resolveWorkspace(candidate.workspace);
        if (this.#workspaceInUse(workspace)) continue;

        // 终端避让：人在这个目录里用 pi，就先不动它
        const verdict = await this.#terminalBusy(workspace, candidate.workspace);
        if (verdict.busy) {
          heldAny = true;
          this.#holdForTerminal(candidate, workspace, verdict.ageMs ?? 0);
          continue;
        }
        if (this.#closed || this.#running.size + this.#starting.size >= this.#opts.maxRunning) return;
        if (this.#queue[i] !== candidate || this.#workspaceInUse(workspace)) continue;
        this.#heldByTerminal.delete(workspace);
        picked = i;
        break;
      }

      if (picked < 0) {
        if (heldAny) this.#schedulePump(10_000);
        return;
      }
      const [req] = this.#queue.splice(picked, 1);
      if (!req) return;
      void this.#run(req);
    }
  }

  /**
   * 终端占用检查。
   *  - 排除自己子进程的 sessionId（否则自己的写入会被当成"人在用"）
   *  - 同时查归一化前后的路径（软链会让会话目录名不一致）
   */
  async #terminalBusy(
    workspace: string,
    rawWorkspace?: string,
    /** 明确不算"别人在用"的会话（例如刚被自己重启杀掉、正要续聊的那个） */
    ignoreSessionIds?: string[],
  ): Promise<{ busy: boolean; ageMs?: number }> {
    if (this.#opts.terminalBusyWindowMs <= 0) return { busy: false };
    const own = new Set<string>(ignoreSessionIds ?? []);
    for (const child of this.#children.values()) {
      if (child.sessionId) own.add(child.sessionId);
    }
    const extra = rawWorkspace && rawWorkspace !== workspace ? [rawWorkspace] : [];
    return isWorkspaceBusyByTerminal(workspace, {
      windowMs: this.#opts.terminalBusyWindowMs,
      ownSessionIds: own,
      sessionDir: this.#opts.sessionDir,
      extraWorkspaces: extra,
    });
  }

  /** 同一次挂起只通知一次，避免每 10 秒刷一条。 */
  #holdForTerminal(req: TaskRequest, workspace: string, ageMs: number): void {
    if (this.#heldByTerminal.has(workspace)) return;
    this.#heldByTerminal.set(workspace, Date.now());
    this.#opts.log("终端正在使用该目录，任务排队", {
      taskId: req.taskId,
      workspace,
      lastWriteAgoMs: ageMs,
    });
    this.#up(
      envelope(Up.taskEnqueued, {
        pairId: req.pairId,
        taskId: req.taskId,
        payload: {
          taskId: req.taskId,
          workspace,
          holdReason: "terminal_busy",
          status: "queued",
        },
      }),
    );
  }

  #schedulePump(delayMs: number): void {
    if (this.#pumpTimer) return;
    this.#pumpTimer = setTimeout(() => {
      this.#pumpTimer = null;
      this.#pump();
    }, delayMs);
  }

  async #run(req: TaskRequest): Promise<void> {
    const workspace = this.#resolveWorkspace(req.workspace);
    this.#starting.add(workspace);
    let child: Child;
    try {
      child = await this.#ensureChild(workspace, undefined, req.model);
    } catch (error) {
      this.#starting.delete(workspace);
      this.#opts.log("子进程启动失败", { taskId: req.taskId, error: String(error) });
      this.#up(
        envelope(Up.taskFailed, {
          pairId: req.pairId,
          taskId: req.taskId,
          payload: { exitReason: "spawn_failed", error: String(error) },
        }),
      );
      this.#pump();
      return;
    }

    this.#lastPairId = req.pairId;
    const task: RunningTask = {
      req,
      workspace,
      child,
      epoch: (child.task?.epoch ?? 0) + 1,
      state: "running",
      lastLine: "",
      lastSummaryAt: 0,
      settled: false,
    };
    child.task = task;
    child.lastUsedAt = Date.now();
    this.#running.set(req.taskId, task);
    this.#starting.delete(workspace);

    // 新任务默认抢焦点：手机刚点的那个任务最可能想看
    if (!this.#focusedTaskId) this.#focusedTaskId = req.taskId;

    this.#emit(task, Up.taskStarted, this.#taskPayload(task));
    this.#emitCapacity();

    try {
      const state = await confirmModel(child.client, await child.client.getState(), req.model);
      task.reportedModel = formatModel(state.model);
      // 把 sessionId 报给云端：历史回看要靠它定位磁盘上的 JSONL，
      // 且必须落库——否则 daemon 重启后就没法回看旧任务了。
      const sessionId = typeof state.sessionId === "string" ? state.sessionId : "";
      if (sessionId) {
        child.sessionId = sessionId;
        this.#finishedTasks.set(task.req.taskId, {
          sessionId,
          workspace: task.workspace,
          pairId: task.req.pairId,
          model: req.model,
        });
      }
      if (sessionId || task.reportedModel) {
        this.#emit(task, Up.taskStarted, { ...this.#taskPayload(task), sessionId: sessionId || undefined });
      }
      const streaming = Boolean(state.isStreaming);
      const accepted = await child.client.prompt(
        req.prompt,
        req.images,
        streaming ? "followUp" : undefined,
      );
      this.#opts.log("任务已提交", { taskId: req.taskId, disposition: accepted.disposition, workspace });
      await this.#waitSettled(task);
    } catch (error) {
      this.#finish(task, "error", String(error));
    } finally {
      if (!task.settled) {
        // 保险：无论走哪条路径都要收尾，否则 running 计数泄漏
        this.#finish(task, task.state === "failed" ? "error" : "completed");
      }
    }
  }

  #waitSettled(task: RunningTask): Promise<void> {
    return new Promise<void>((resolve) => {
      if (task.settled) {
        resolve();
        return;
      }
      this.#settleWaiters.set(task.req.taskId, resolve);
    });
  }

  #finish(task: RunningTask, exitReason: string, error?: string): void {
    if (task.settled) return;
    task.settled = true;
    task.state = exitReason === "completed" ? "settled" : "failed";
    this.#running.delete(task.req.taskId);
    if (task.child.task === task) {
      task.child.task = null;
      task.child.lastUsedAt = Date.now();
    }
    for (const [requestId, entry] of this.#uiOwner) {
      if (entry.child === task.child) this.#uiOwner.delete(requestId);
    }
    if (this.#focusedTaskId === task.req.taskId) this.#focusedTaskId = null;
    this.#emit(task, exitReason === "completed" ? Up.taskSettled : Up.taskFailed, {
      ...this.#taskPayload(task),
      exitReason,
      ...(error ? { error } : {}),
    });
    this.#emitCapacity();
    this.#pump();
  }

  // ── 子进程管理 ──────────────────────────────────────────────

  async #ensureChild(workspace: string, sessionId?: string, model?: string): Promise<Child> {
    if (!statSync(workspace, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`工作目录不存在或不是目录：${workspace}`);
    }
    const key = this.#childKey(workspace, model);
    const existing = this.#children.get(key);
    if (existing) return existing;

    if (this.#children.size >= this.#opts.maxLiveChildren) {
      await this.#evictOldestIdle();
    }

    const args: string[] = [];
    // 手机端按任务指定的模型优先；未指定沿用 bridge 配置。
    const effectiveModel = model || (sessionId ? undefined : this.#opts.model);
    if (effectiveModel) args.push("--model", effectiveModel);
    // 用具体文件恢复，避免 --session-id 在找不到文件时创建空会话。
    if (sessionId) {
      const { findSessionFile } = await import("./history.ts");
      const path = await findSessionFile(sessionId, this.#opts.sessionDir);
      if (!path) throw new Error("原会话文件已不存在");
      args.push("--session", path);
    }
    if (this.#opts.sessionDir) args.push("--session-dir", this.#opts.sessionDir);
    if (this.#opts.approvalExtension) args.push("-e", this.#opts.approvalExtension);
    if (this.#opts.pcpSendExtension) args.push("-e", this.#opts.pcpSendExtension);
    // 必须显式给出信任决定，否则 RPC 模式下会静默跳过项目级资源
    args.push(this.#opts.projectTrust === "approve" ? "--approve" : "--no-approve");

    const client = new PiClient({
      cwd: workspace,
      args,
      // 审批扩展在 pi 进程里读这个环境变量
      env: { PCP_APPROVAL_POLICY: this.#opts.approvalPolicy },
      onStderr: (chunk) => this.#opts.log("pi stderr", { chunk: chunk.trim().slice(0, 200) }),
    });
    await client.start();

    const child: Child = {
      id: `c${++this.#childSeq}`,
      workspace,
      model,
      client,
      task: null,
      lastUsedAt: Date.now(),
    };
    this.#children.set(key, child);
    this.#wireChild(child);
    this.#opts.log("child 就绪", { childId: child.id, workspace, model: effectiveModel ?? "(pi 默认)", trust: this.#opts.projectTrust });
    return child;
  }

  /** 挂事件转发与审批转发。一个 child 同时只有一个 run，因此 taskId 唯一可判。 */
  #wireChild(child: Child): void {
    child.client.onRecord((rec) => {
      // 一个 child 只有一个 run，所以 agent_settled 必然属于当前 task
      if (rec.type === "agent_settled" && child.task && !child.task.settled) {
        const task = child.task;
        this.#finish(task, "completed");
        this.#settleWaiters.get(task.req.taskId)?.();
        this.#settleWaiters.delete(task.req.taskId);
      }
      void this.#forwardPiEvent(child, rec);
    });
    child.client.onUiRequest((req) => this.#forwardUiRequest(child, req));
  }

  /**
   * 转发前把超大的内联图片换成 blob 引用。
   *
   * 只有 assistant_message（权威终态）里的内联图片可能超大；message_update 只带
   * text/thinking delta，不会带 base64 图片。改写是异步的：命中大图时先不转发，
   * 上传完成后再把**改写后的**事件发出去。上传失败则降级为占位文本，避免把
   * 超大 base64 硬塞进 wss 帧（会撞 4MB 读限）。
   */
  async #forwardPiEvent(child: Child, rec: PiRecord): Promise<void> {
    const task = child.task;
    if (!task) return;

    if (rec.type === "extension_error") {
      this.#opts.log("扩展错误", { error: String(rec.error), event: String(rec.event) });
    }

    // agent 通过 pcp_send 主动发文件：上传成 blob，推给手机，记 sidecar
    if (rec.type === "tool_execution_end" && rec.toolName === "pcp_send") {
      void this.#handlePcpSend(child, rec as PiRecord & { result?: { details?: { pcpSend?: { path: string; size: number; note?: string } } } });
    }

    // 跟踪最后一行输出，供未聚焦任务推摘要
    if (rec.type === "message_update") {
      const inner = rec.assistantMessageEvent as { type?: string; delta?: string } | undefined;
      if (inner?.type === "text_delta" && typeof inner.delta === "string") {
        task.lastLine = (task.lastLine + inner.delta).slice(-400);
      }
    }

    // 命中需要改写的事件：把大图片换 blob。返回改写后的记录（可能相同）。
    const outgoing = await this.#materializeInlineImages(child, rec);

    const focused = this.#focusedTaskId === task.req.taskId;
    if (focused) {
      this.#up(
        envelope(Up.piEvent, {
          pairId: task.req.pairId,
          taskId: task.req.taskId,
          epoch: task.epoch,
          payload: outgoing,
        }),
      );
      return;
    }

    const now = Date.now();
    if (now - task.lastSummaryAt >= SUMMARY_INTERVAL_MS) {
      task.lastSummaryAt = now;
      this.#up(
        envelope(Up.taskSummary, {
          pairId: task.req.pairId,
          taskId: task.req.taskId,
          epoch: task.epoch,
          payload: { summary: { lastLine: task.lastLine.replace(/\s+/g, " ").trim().slice(-160) } },
        }),
      );
    }
  }

  /**
   * agent 调用 pcp_send 把文件发给手机。
   * 扩展只做了校验与返回 details.pcpSend；真正的读取、上传、推送在这里。
   */
  async #handlePcpSend(child: Child, rec: PiRecord & { result?: { details?: { pcpSend?: { path: string; size: number; note?: string } } } }): Promise<void> {
    const task = child.task;
    const details = rec.result?.details?.pcpSend;
    if (!task || !details?.path) return;
    const pairId = task.req.pairId;
    const uploader = this.#opts.uploader;
    if (!uploader) {
      this.#opts.log("pcp_send 无上传器，忽略", { taskId: task.req.taskId });
      return;
    }
    const name = basename(details.path);
    const mimeType = guessMime(details.path);
    const kind = mimeType.startsWith("image/") ? "image" : "file";
    const result = await uploader.uploadLocalFile(details.path, mimeType, pairId, name);
    if (!result) {
      this.#opts.log("pcp_send 上传失败", { taskId: task.req.taskId, path: details.path });
      // 必须让手机上看到失败：否则 agent 回复「已发送」，用户却在手机上等一个
      // 永远不会到的文件（8:57 的 500 就是这样被静默吞掉的）。
      this.#up(
        envelope(Up.piEvent, {
          pairId,
          taskId: task.req.taskId,
          epoch: task.epoch,
          payload: {
            type: "pcp_artifact_error",
            name,
            reason: "upload_failed",
            message: "文件发送失败（云端上传未成功），可让 agent 重试",
          },
        }),
      );
      return;
    }
    // 推给手机：复用 piEvent 透传，负载是一个合成的 pcp_artifact 记录
    this.#up(
      envelope(Up.piEvent, {
        pairId,
        taskId: task.req.taskId,
        epoch: task.epoch,
        payload: {
          type: "pcp_artifact",
          blobId: result.blobId,
          kind,
          name: name,
          mimeType: result.mimeType ?? mimeType,
          bytes: details.size,
          note: details.note,
        },
      }),
    );
    // 记 sidecar：pi 的 JSONL 不存 details，历史回放靠它
    if (this.#opts.bridgeBaseDir) {
      const { recordArtifact } = await import("./artifacts.ts");
      recordArtifact(this.#opts.bridgeBaseDir, {
        taskId: task.req.taskId,
        blobId: result.blobId,
        kind,
        name,
        mimeType: result.mimeType ?? mimeType,
        bytes: details.size,
        note: details.note,
        at: Date.now(),
      });
    }
    this.#opts.log("pcp_send 已发送", { taskId: task.req.taskId, name, kind, bytes: details.size });
  }

  /**
   * 扫描事件里的内联 base64 图片，把超阈值的转成 blob 引用。
   *
   * 结构：pi 的 assistant_message 事件形如
   *   { type, message: { role:"assistant", content: [ {type:"text",...}, {type:"image",data,mimeType}, ... ] } }
   * 我们递归找所有 { type:"image", data, mimeType } 块，逐个判断是否需要转存。
   * 小图直接内联（省一次往返）；大图上传成 blob，事件里换成
   *   { type:"blobImage", blobId, mimeType, name }
   * 手机 store 据此用签名 URL 渲染。
   */
  async #materializeInlineImages(child: Child, rec: PiRecord): Promise<PiRecord> {
    const content = this.#extractImageContent(rec);
    if (!content) return rec;
    const pairId = child.task?.req.pairId ?? this.#lastPairId;
    const uploader = this.#opts.uploader;
    const { content: out, changed } = await rewriteLargeImages(content, {
      limit: INLINE_IMAGE_B64_LIMIT,
      // 无上传器或无 pair 归属时 process 返回 null → 占位降级（避免撞帧上限）
      process: async (block) => {
        if (!uploader || !pairId) return null;
        const mimeType = block.mimeType ?? "image/png";
        const result = await uploader.uploadImage(block.data, mimeType, pairId, this.#nameForMime(mimeType));
        if (!result) return null;
        return {
          type: "blobImage",
          blobId: result.blobId,
          mimeType: result.mimeType ?? mimeType,
          name: result.name,
        };
      },
      fallback: () => ({ type: "text", text: "（图片过大且未能转存，无法显示）" }),
    });
    if (!changed) return rec;
    return { ...rec, message: { ...((rec as any).message ?? {}), content: out } };
  }

  /** 从事件里取出可能是图片数组的 content；没有就返回 null。 */
  #extractImageContent(rec: PiRecord): unknown[] | null {
    const msg = (rec as { message?: { role?: string; content?: unknown } }).message;
    if (msg && Array.isArray(msg.content)) return msg.content as unknown[];
    return null;
  }

  #isImageBlock(block: unknown): block is { type: string; data: string; mimeType?: string } {
    if (typeof block !== "object" || block === null) return false;
    const b = block as { type?: unknown; data?: unknown };
    return b.type === "image" && typeof b.data === "string";
  }

  #nameForMime(mime: string): string {
    const base = mime.includes("/") ? mime.split("/")[1] : mime;
    const ext = base?.split("+")[0] || "png";
    return `agent-${Date.now()}.${ext}`;
  }

  #forwardUiRequest(child: Child, req: UiRequest): void {
    const task = child.task;
    // notify/setStatus 这类只通知不等待响应的方法不该进审批队列：
    // 它们没有 response 可回，混进来只会被当成"永远不批"的待办（实测积压来源之一）
    if (!DIALOG_METHODS.has(String(req.method ?? ""))) {
      this.#opts.log("忽略非对话框 UI 请求", { method: String(req.method ?? "") });
      return;
    }
    const timeoutMs = typeof req.timeout === "number" && req.timeout > 0
      ? req.timeout
      : this.#opts.approvalTimeoutMs ?? 90_000;
    this.#uiOwner.set(req.id, { child, request: req, expiresAt: Date.now() + timeoutMs });
    if (task) {
      task.state = "awaiting_approval";
      task.lastSummaryAt = 0;
    }
    this.#up(
      envelope(Up.uiRequest, {
        pairId: task?.req.pairId,
        taskId: task?.req.taskId,
        payload: {
          requestId: req.id,
          method: req.method,
          title: req.title,
          message: req.message,
          options: req.options,
          // 手机端据此显示剩余时间，过点就自动收起（pi 侧已按默认值处理）
          expiresAt: Date.now() + timeoutMs,
          taskTitle: task ? basename(task.workspace) : undefined,
        },
      }),
    );
    if (task) {
      this.#emit(task, Up.taskAwaiting, { ...this.#taskPayload(task), summary: { pendingApproval: true } });
    }
  }

  async #switchWorkspace(child: Child, newCwd: string): Promise<PiClient> {
    if (!this.#workspaceAllowed(newCwd)) {
      throw new Error(`workspace ${newCwd} 不在白名单内`);
    }
    if (child.task) throw new Error("当前任务运行中，不能切换 workspace");

    this.#children.delete(this.#childKey(child.workspace, child.model));
    await child.client.stop();
    const replacement = await this.#ensureChild(this.#resolveWorkspace(newCwd));
    return replacement.client;
  }

  async #evictOldestIdle(): Promise<void> {
    const idle = [...this.#children.values()]
      .filter((c) => c.task === null)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    const victim = idle[0];
    if (!victim) return;
    this.#children.delete(this.#childKey(victim.workspace, victim.model));
    this.#opts.log("回收空闲 child", { childId: victim.id, workspace: victim.workspace, model: victim.model ?? "default" });
    await victim.client.stop().catch(() => {});
  }

  async #recycleIdle(): Promise<void> {
    if (this.#children.size <= 1) return;
    const now = Date.now();
    for (const child of [...this.#children.values()]) {
      if (child.task !== null) continue;
      if (now - child.lastUsedAt < this.#opts.idleRecycleMs) continue;
      this.#children.delete(this.#childKey(child.workspace, child.model));
      this.#opts.log("空闲回收", { childId: child.id, workspace: child.workspace });
      await child.client.stop().catch(() => {});
    }
    this.#emitCapacity();
  }

  // ── 工具 ────────────────────────────────────────────────────

  #anyChild(): Child | null {
    for (const child of this.#children.values()) return child;
    return null;
  }

  #workspaceAllowed(workspace: string): boolean {
    if (this.#opts.workspaces.length === 0) return false;
    const target = canonical(workspace);
    return this.#opts.workspaces.some((allowed) => {
      const base = canonical(allowed);
      return target === base || target.startsWith(base + "/");
    });
  }

  #resolveWorkspace(workspace: string): string {
    return canonical(workspace);
  }

  #taskPayload(task: RunningTask): Record<string, unknown> {
    return {
      taskId: task.req.taskId,
      workspace: task.workspace,
      isolation: task.req.isolation,
      childId: task.child.id,
      ...(task.reportedModel ? { model: task.reportedModel } : {}),
      epoch: task.epoch,
      title: basename(task.workspace),
      startedAt: Date.now(),
    };
  }

  #emit(task: RunningTask, type: string, payload: Record<string, unknown>): void {
    this.#up(
      envelope(type, {
        pairId: task.req.pairId,
        taskId: task.req.taskId,
        epoch: task.epoch,
        payload,
      }),
    );
  }

  #up(env: Envelope): void {
    this.#opts.onUp(env);
  }

  #emitCapacity(): void {
    const cap = this.capacity();
    this.#up(envelope(Up.capacity, { payload: cap }));
  }
}

/**
 * 路径规范化。
 * macOS 上 /tmp 是 /private/tmp 的软链：不规范化会让同一目录被当成两个 workspace，
 * 会话目录、trust 查找、并发锁全部对不上。
 */
export function canonical(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  if (existsSync(trimmed)) {
    try {
      return realpathSync(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}


// ── 工具函数 ─────────────────────────────────────────────────

// 新建和续聊共用同一校验。模型 ID 本身可含斜杠，仅切分 provider。
async function confirmModel(client: PiClient, state: Record<string, unknown>, selected?: string) {
  if (!selected || formatModel(state.model) === selected) return state;
  const slash = selected.indexOf("/");
  if (slash <= 0 || state.isStreaming) throw new Error("当前无法切换到所选模型");
  await client.setModel(selected.slice(0, slash), selected.slice(slash + 1));
  const actual = await client.getState();
  if (actual.sessionId !== state.sessionId || formatModel(actual.model) !== selected) {
    throw new Error("pi 未能在原会话中切换到所选模型，消息未发送");
  }
  return actual;
}

function formatModel(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { id, provider } = value as { id?: unknown; provider?: unknown };
  if (typeof id !== "string" || !id) return undefined;
  return typeof provider === "string" && provider ? `${provider}/${id}` : id;
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
  ".svg": "image/svg+xml", ".pdf": "application/pdf",
  ".json": "application/json", ".md": "text/markdown", ".txt": "text/plain",
  ".log": "text/plain", ".csv": "text/csv", ".zip": "application/zip",
  ".html": "text/html", ".js": "text/javascript", ".ts": "text/typescript",
};
function guessMime(path: string): string {
  return MIME_BY_EXT[extname(path).toLowerCase()] ?? "application/octet-stream";
}
