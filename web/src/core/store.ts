/**
 * 领域状态容器（纯 TS，零框架依赖）。
 *
 * 职责单一：把协议帧**归约**成可渲染的视图状态，并在节流窗口结束时产出一份
 * 不可变快照。它**不发请求、不建连接、不认识 DOM/框架**。
 *
 * 为什么单独一层（而不是直接在组件里 setState）：
 *   `text_delta` 每秒可能几十条。若每条都触发框架更新，手机会掉帧。
 *   这里把增量写入内部可变结构，最多 33ms 推送一次快照。
 */
import { formatToolArgs, formatToolResult } from "./toolformat.ts";
import {
  Down,
  PairEvents,
  Up,
  type Capacity,
  type Envelope,
  type StreamHelloPayload,
  type UiRequestPayload,
} from "@wire";

export type TaskStatus =
  | "queued"
  | "running"
  | "awaiting_approval"
  | "settled"
  | "failed"
  | "cancelled"
  | string;

export type Delivery = "sending" | "cloud" | "received" | "accepted" | "failed" | "unknown";
export type UserBlock = { kind: "user"; text: string; optimistic?: boolean; input?: import("./api.ts").TaskInput; delivery?: Delivery; error?: string };
export type Block =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool"; toolCallId: string; toolName: string; argsText: string; resultText?: string; isError?: boolean; durationMs?: number; done: boolean }
  | UserBlock
  | { kind: "image"; data: string; mimeType: string }
  | { kind: "blobImage"; blobId: string; mimeType?: string; name?: string }
  | { kind: "file"; blobId: string; name: string; mimeType?: string; bytes?: number; note?: string };

export interface ApprovalRequest extends UiRequestPayload {
  taskId: string;
  receivedAt: number;
}

export interface TaskView {
  taskId: string;
  model?: string;
  /** 这条任务是「交接的已有会话」：历史不按任务时间裁剪，且可随时重新拉最新 */
  handoff?: boolean;
  /** 上次拉到的历史对应会话文件的指纹（ino:size:mtime:ctime），用于跳过无变化 */
  historyRevision?: string;
  title: string;
  workspace: string;
  isolation: string;
  status: TaskStatus;
  cursor: number;
  startedAt?: number;
  settledAt?: number;
  exitReason?: string;
  lastLine: string;
  blocks: Block[];
  pendingApproval?: ApprovalRequest;
  /** 队列位次（queued 时） */
  queuePosition?: number;
  /** 是否已从磁盘拉取过完整历史 */
  historyLoaded?: boolean;
  /** 历史被截断（只回放了最近若干块，更早的内容仍在电脑上） */
  historyTruncated?: boolean;
  /** "载入更早"游标（unix ms）：翻完一页后带着它继续；缺省 = 已翻到头 */
  historyBeforeMs?: number;
  /** 正在翻"更早一页"（防连点） */
  historyMorePending?: boolean;
  /** 维持已有消息的 Vue key，避免前插历史时展开状态错位。 */
  prependedCount?: number;
  /** 最近一次采纳的 history.data 帧的生成时间（bridge 侧 unix ms）；用于丢弃 SSE 重放的旧帧 */
  lastHistoryFrameAt?: number;
  /** 排队被挂起的原因（例如 terminal_busy：终端正在使用该目录） */
  holdReason?: string;
  /**
   * 待处理的插话（steer 队列）。
   *
   * 发送即乐观入队（用户立刻看到自己说了什么），随后 pi 的 queue_update
   * 事件用权威状态校准。pi 在当前回合结束时消费队列，queue_update 清空
   * → 队列项自动出队消失，无需额外动作。
   */
  pendingSteers: string[];
}

export interface AppView {
  tasks: TaskView[];
  byId: Record<string, TaskView>;
  approvals: ApprovalRequest[];
  capacity?: Capacity;
  bridgeOnline: boolean;
  lastSeq: number;
  updatedAt: number;
}

interface MutableTask extends TaskView {
  /** 已经从磁盘拉过完整历史 */
  historyLoaded?: boolean;
  /** 本段助手消息的起始块下标；message_end 时整段按权威内容重建 */
  segmentStart?: number;
  /** "载入更早"的 15s 超时兜底（SSE 丢帧时把按钮从"正在载入…"解放出来） */
  historyMorePendingTimer?: ReturnType<typeof setTimeout>;
}

const FLUSH_INTERVAL_MS = 33;

const EMPTY_VIEW: AppView = {
  tasks: [],
  byId: {},
  approvals: [],
  bridgeOnline: false,
  lastSeq: 0,
  updatedAt: 0,
};

function matchesInput(original: string, actual: string): boolean {
  return actual === original || actual.startsWith(original + "\n\n用户上传了以下附件，可直接用工具查看：");
}

export class TaskStore {
  #tasks = new Map<string, MutableTask>();
  #approvals = new Map<string, ApprovalRequest>();
  #capacity: Capacity | undefined;
  #bridgeOnline = false;
  #lastSeq = 0;

  #snapshot: AppView = EMPTY_VIEW;
  #dirty = false;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #listeners = new Set<() => void>();

  // ── 订阅 ────────────────────────────────────────────────────

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  snapshot(): AppView {
    return this.#snapshot;
  }

  /** 每任务已收到的最新 seq，用于断线续传。 */
  cursors(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const task of this.#tasks.values()) {
      if (task.cursor > 0) out[task.taskId] = task.cursor;
    }
    return out;
  }

  reset(): void {
    for (const task of this.#tasks.values()) clearTimeout(task.historyMorePendingTimer);
    this.#tasks.clear();
    this.#approvals.clear();
    this.#capacity = undefined;
    this.#bridgeOnline = false;
    this.#lastSeq = 0;
    this.#touch(true);
  }

  /**
   * 只把历史标记为「需要重拉」，不清任务列表。
   *
   * 用于 SSE 回放出现缺口（断线太久，中间帧已被 ring 挤掉）：任务元数据仍然
   * 有效，但 blocks 可能是残缺的，页面应重新从磁盘拉一次。
   */
  resetHistory(): void {
    for (const task of this.#tasks.values()) {
      clearTimeout(task.historyMorePendingTimer);
      task.historyMorePending = false;
      task.historyLoaded = false;
      task.historyRevision = undefined;
    }
    this.#touch(true);
  }

  // 刷新未变化的会话时 bridge 不回包，必须保留现有游标。
  beginOlderPage(taskId: string): void {
    const task = this.#task(taskId);
    task.historyMorePending = true;
    task.historyMorePendingTimer = setTimeout(() => this.cancelOlderPage(taskId), 15_000);
    this.#touch(true);
  }

  cancelOlderPage(taskId: string): void {
    const task = this.#tasks.get(taskId);
    if (!task?.historyMorePending) return;
    clearTimeout(task.historyMorePendingTimer);
    task.historyMorePending = false;
    task.historyMorePendingTimer = undefined;
    this.#touch(true);
  }

  // ── 归约 ────────────────────────────────────────────────────

  ingestHello(payload: StreamHelloPayload): void {
    this.#bridgeOnline = payload.bridgeOn;
    if (payload.lastSeq > 0) this.#lastSeq = payload.lastSeq;
    this.#touch();
  }

  ingest(env: Envelope): void {
    if (typeof env.seq === "number" && env.seq > this.#lastSeq) this.#lastSeq = env.seq;

    switch (env.type) {
      case Up.piEvent:
        this.#applyPiEvent(env);
        break;
      case Up.taskEnqueued:
      case Up.taskStarted:
      case Up.taskSummary:
      case Up.taskAwaiting:
      case Up.taskSettled:
      case Up.taskFailed:
      case Up.taskCancelled:
      case Up.taskTitleUpdated:
        this.#applyTaskLifecycle(env);
        break;
      case Up.model: {
        // 只更新模型，不改状态（老任务补齐用；不能把它"复活"成 running）
        const payload = (env.payload ?? {}) as { taskId?: string; model?: string };
        const taskId = payload.taskId ?? env.taskId;
        if (taskId && typeof payload.model === "string" && payload.model) {
          this.#task(taskId).model = payload.model;
          this.#touch();
        }
        break;
      }
      case Up.taskState: {
        const payload = (env.payload ?? {}) as { taskId?: string; status?: string; exitReason?: string };
        const taskId = payload.taskId ?? env.taskId;
        if (taskId && payload.status) {
          const task = this.#task(taskId);
          task.status = payload.status;
          // 活跃态（follow_up 重跑 / 快照校正）必须清掉上一轮的结束标记，
          // 否则「结束原因: completed」会和 running 状态并存。
          if (payload.exitReason) task.exitReason = payload.exitReason;
          else if (!isTerminal(payload.status)) task.exitReason = undefined;
          if (payload.status === "interrupted") task.settledAt = task.settledAt ?? env.ts;
          else if (!isTerminal(payload.status)) task.settledAt = undefined;
          if (isTerminal(payload.status)) this.#closeDanglingTools(task);
        }
        break;
      }
      case Up.historyData:
        this.#applyHistory(env);
        break;
      case Up.uiRequest:
        this.#applyUiRequest(env);
        break;
      case Up.capacity:
        this.#capacity = env.payload as Capacity;
        break;
      case Up.online:
        this.#bridgeOnline = true;
        break;
      case Up.offline:
        this.#bridgeOnline = false;
        break;
      case PairEvents.revoked:
      case PairEvents.rejected:
        this.#bridgeOnline = false;
        break;
      default:
        return;
    }
    this.#touch();
  }

  /** 用 HTTP 拉到的任务摘要补齐 SSE 没见过的任务（冷启动场景）。 */
  mergeSummaries(summaries: Array<{ taskId: string; title: string; workspace: string; status: string; isolation: string; startedAt?: number; settledAt?: number; exitReason?: string; model?: string; handoff?: boolean }>): void {
    for (const s of summaries) {
      const existing = this.#tasks.get(s.taskId);
      if (existing) {
        existing.title = existing.title || s.title;
        existing.workspace = existing.workspace || s.workspace;
        if (s.handoff) existing.handoff = true;
        if (!existing.startedAt) existing.startedAt = s.startedAt;
        if (!existing.settledAt) existing.settledAt = s.settledAt;
        if (!existing.exitReason) existing.exitReason = s.exitReason;
        // 模型只在本地缺失时补：实时事件里的更权威
        if (!existing.model && s.model) existing.model = s.model;
        // 现有状态（SSE 实时）是权威：它活着就说明上一轮的结束标记作废。
        // 不按摘要的 status 判断，否则过期摘要会把已确认的终态原因抹掉。
        if (!isTerminal(existing.status)) {
          existing.exitReason = undefined;
          existing.settledAt = undefined;
        }
        // 但反方向必须允许：SSE 可能半开死掉（实测），手机就会永远停在旧的
        // 非终态上——既看不到新内容，也不会去重拉历史。摘要来自库里（权威），
        // 当它说“已结束”而本地还认为在跑时，采纳摘要。
        if (isTerminal(s.status) && !isTerminal(existing.status)) {
          existing.status = s.status;
          if (s.exitReason) existing.exitReason = s.exitReason;
          if (s.settledAt) existing.settledAt = s.settledAt;
          this.#closeDanglingTools(existing);
          continue;
        }
        // 其余情况不要用摘要覆盖实时状态（SSE 更新鲜）
        continue;
      }
      this.#tasks.set(s.taskId, {
        taskId: s.taskId,
        title: s.title,
        workspace: s.workspace,
        isolation: s.isolation,
        model: s.model,
        handoff: s.handoff,
        status: s.status,
        cursor: 0,
        startedAt: s.startedAt,
        // 冷启动摘要若本身是活跃态，就不该带终态的结束标记
        settledAt: isTerminal(s.status) ? s.settledAt : undefined,
        exitReason: isTerminal(s.status) ? s.exitReason : undefined,
        lastLine: "",
        blocks: [],
        pendingSteers: [],
      });
    }
    this.#touch();
  }

  setBridgeOnline(online: boolean): void {
    this.#bridgeOnline = online;
    this.#touch();
  }

  setCapacity(capacity: Capacity | undefined): void {
    this.#capacity = capacity;
    this.#touch();
  }

  /**
   * 审批回答后本地立即清掉，避免用户重复点击（服务端仍是权威）。
   * 必须同时清任务上的 pendingApproval —— 详情页的弹层读的是它，
   * 只清 approvals 列表会导致「任务都结束了，弹窗还挂着」。
   */
  clearApproval(requestId: string): void {
    let changed = this.#approvals.delete(requestId);
    for (const task of this.#tasks.values()) {
      if (task.pendingApproval?.requestId === requestId) {
        task.pendingApproval = undefined;
        changed = true;
      }
    }
    if (changed) this.#touch();
  }

  // ── 内部：任务生命周期 ──────────────────────────────────────

  #task(taskId: string, patch: Partial<MutableTask> = {}): MutableTask {
    let task = this.#tasks.get(taskId);
    if (!task) {
      task = {
        taskId,
        title: patch.title ?? taskId.slice(0, 10),
        workspace: patch.workspace ?? "",
        isolation: patch.isolation ?? "shared",
        status: patch.status ?? "queued",
        cursor: 0,
        lastLine: "",
        blocks: [],
        pendingSteers: [],
      };
      this.#tasks.set(taskId, task);
    }
    Object.assign(task, patch);
    return task;
  }

  #applyTaskLifecycle(env: Envelope): void {
    const taskId = env.taskId ?? (env.payload as { taskId?: string } | undefined)?.taskId;
    if (!taskId) return;
    const payload = (env.payload ?? {}) as Record<string, unknown>;
    const task = this.#task(taskId);

    if (env.type === Up.taskFailed && typeof payload.error === "string" && payload.error) {
      task.blocks.push({ kind: "text", text: "任务失败：" + payload.error });
    }
    if (typeof payload.workspace === "string") task.workspace = payload.workspace;
    if (typeof payload.isolation === "string") task.isolation = payload.isolation;
    if (payload.handoff === true) task.handoff = true;
    if (typeof payload.model === "string") task.model = payload.model || undefined;
    if (typeof payload.title === "string" && payload.title) task.title = payload.title;
    if (typeof payload.exitReason === "string" && payload.exitReason) task.exitReason = payload.exitReason;
    if (typeof payload.queuePosition === "number") task.queuePosition = payload.queuePosition;
    if (typeof payload.holdReason === "string") task.holdReason = payload.holdReason;

    const statusByType: Record<string, TaskStatus> = {
      [Up.taskEnqueued]: "queued",
      [Up.taskStarted]: "running",
      [Up.taskAwaiting]: "awaiting_approval",
      [Up.taskSettled]: "settled",
      [Up.taskFailed]: "failed",
      [Up.taskCancelled]: "cancelled",
    };
    const nextStatus = statusByType[env.type];
    if (nextStatus) {
      task.status = nextStatus;
      // 任务真正开始/结束后，「终端占用」的挂起提示就不再成立
      if (nextStatus === "running" || nextStatus === "settled" || nextStatus === "failed") {
        task.holdReason = undefined;
      }
      // follow_up 让任务重回活跃态：清掉上一轮的结束标记。
      // 必须从 payload 读 exitReason 之后再清，否则会把本轮 failed 原因抹掉。
      if (!isTerminal(nextStatus)) {
        task.exitReason = undefined;
        task.settledAt = undefined;
      }
    }

    if (nextStatus === "running" && !task.startedAt) task.startedAt = env.ts;
    if ((nextStatus === "settled" || nextStatus === "failed" || nextStatus === "cancelled") && !task.settledAt) {
      task.settledAt = env.ts;
    }

    const summary = payload.summary as { lastLine?: string; pendingApproval?: boolean } | undefined;
    if (summary?.lastLine) task.lastLine = summary.lastLine;
    if (summary?.pendingApproval === false && task.pendingApproval) task.pendingApproval = undefined;

    // 终态任务不该再挂着审批弹层（pi 侧超时拒绝后可能不再发新事件）
    if (nextStatus === "settled" || nextStatus === "failed" || nextStatus === "cancelled") {
      this.#closeDanglingTools(task);
      if (task.pendingApproval) {
        this.#approvals.delete(task.pendingApproval.requestId);
        task.pendingApproval = undefined;
      }
    }

    this.#recordCursor(task, env);
  }

  // ── 内部：pi 事件 ───────────────────────────────────────────

  #applyPiEvent(env: Envelope): void {
    const taskId = env.taskId;
    if (!taskId) return;
    const rec = (env.payload ?? {}) as Record<string, unknown>;
    const task = this.#task(taskId);
    const type = String(rec.type ?? "");

    switch (type) {
      case "message_start": {
        const message = rec.message as { role?: string; content?: unknown } | undefined;
        if (message?.role === "assistant") {
          task.segmentStart = task.blocks.length;
          task.status = "running";
          // 新回合开跑，上一轮的结束标记必然失效（SSE 重放时尤其重要）
          task.exitReason = undefined;
          task.settledAt = undefined;
        }
        break;
      }
      case "message_update": {
        const inner = rec.assistantMessageEvent as { type?: string; delta?: string } | undefined;
        if (!inner?.delta) break;
        if (inner.type === "text_delta") {
          this.#appendText(task, "text", inner.delta);
          task.lastLine = (task.lastLine + inner.delta).slice(-200);
        } else if (inner.type === "thinking_delta") {
          this.#appendText(task, "thinking", inner.delta);
        }
        break;
      }
      case "message_end": {
        const message = rec.message as { role?: string; content?: unknown; provider?: string; model?: string } | undefined;
        if (message?.role === "assistant") {
          if (message.provider && message.model) task.model = message.provider + "/" + message.model;
          this.#rebuildSegment(task, message.content);
          task.segmentStart = undefined;
        } else if (message?.role === "user") {
          const text = contentToText(message.content);
          if (!text) break;
          // 这条消息在发送时已经乐观上屏：SSE 回来只是确认，不能重复插一条。
          // 找的是最早的未确认乐观块，连续发多条相同内容时按顺序一一对应。
          const pending = task.blocks.find(
            (b) => b.kind === "user" && b.optimistic && b.delivery !== "failed" && matchesInput(b.text, text),
          );
          if (pending && pending.kind === "user") {
            pending.optimistic = undefined;
            if (pending.input) { pending.delivery = "accepted"; pending.error = undefined; }
          } else {
            task.blocks.push({ kind: "user", text });
          }
        }
        break;
      }
      case "pcp_input_ack": {
        if (typeof rec.messageId === "string" && ["received", "accepted", "failed", "unknown"].includes(String(rec.status))) {
          this.updateDelivery(taskId, rec.messageId, rec.status as Delivery, String(rec.error ?? ""));
        }
        break;
      }
      case "pcp_input_error": {
        if (typeof rec.text === "string") this.removeOptimisticUserMessage(taskId, rec.text);
        task.blocks.push({ kind: "text", text: `续聊失败：${String(rec.message ?? "未知错误")}` });
        break;
      }
      case "pcp_artifact": {
        // agent 通过 pcp_send 把文件/截图发过来（blob 已上传，这里只有引用）
        const blobId = String(rec.blobId ?? "");
        if (blobId) {
          task.blocks.push({
            kind: rec.kind === "image" ? "blobImage" : "file",
            blobId,
            mimeType: typeof rec.mimeType === "string" ? rec.mimeType : undefined,
            name: typeof rec.name === "string" ? rec.name : "文件",
            bytes: typeof rec.bytes === "number" ? rec.bytes : undefined,
            note: typeof rec.note === "string" ? rec.note : undefined,
          });
          // blobImage 块需要 name，file 块需要 note/bytes：上面已按 kind 放好
          const last = task.blocks[task.blocks.length - 1];
          if (last && last.kind === "blobImage" && typeof rec.name === "string") last.name = rec.name;
        }
        break;
      }
      case "pcp_artifact_error": {
        // 云端上传失败：不能静默吞掉，否则用户以为文件在路上。
        const name = String(rec.name ?? "文件");
        const message = String(rec.message ?? "文件发送失败，请让 agent 重试");
        task.blocks.push({ kind: "text", text: `⚠️ **发送失败**：${name} — ${message}` });
        break;
      }
      case "queue_update": {
        // pi 的权威插话队列：消费时 steering 变空 → 队列项自动出队
        const q = (rec as { steering?: unknown }).steering;
        const list = Array.isArray(q) ? q.filter((x): x is string => typeof x === "string") : [];
        if ((task.pendingSteers?.length ?? 0) !== list.length ||
            task.pendingSteers?.some((x, i) => x !== list[i])) {
          task.pendingSteers = list;
        }
        this.#touch();
        break;
      }
      case "tool_execution_start": {
        const toolCallId = String(rec.toolCallId ?? "");
        const toolName = String(rec.toolName ?? "tool");
        const args = rec.args as unknown;
        const existing = task.blocks.find((b) => b.kind === "tool" && b.toolCallId === toolCallId);
        if (existing && existing.kind === "tool") {
          existing.done = false;
        } else {
          task.blocks.push({
            kind: "tool",
            toolCallId,
            toolName,
            argsText: formatToolArgs(toolName, args),
            done: false,
          });
        }
        break;
      }
      case "tool_execution_end": {
        const toolCallId = String(rec.toolCallId ?? "");
        let block = task.blocks.find((b) => b.kind === "tool" && b.toolCallId === toolCallId);
        if (!block) {
          block = {
            kind: "tool",
            toolCallId,
            toolName: String(rec.toolName ?? "tool"),
            argsText: "",
            done: false,
          };
          task.blocks.push(block);
        }
        if (block.kind === "tool") {
          block.done = true;
          block.isError = Boolean(rec.isError);
          block.resultText = formatToolResult(rec.result, Boolean(rec.isError));
          if (typeof rec.durationMs === "number") block.durationMs = rec.durationMs;
        }
        break;
      }
      case "agent_settled": {
        task.status = rec.aborted ? "cancelled" : "settled";
        if (!task.settledAt) task.settledAt = env.ts;
        if (task.pendingSteers?.length) {
          task.pendingSteers = [];
          this.#touch();
        }
        // 同一处再兜一次：pi 已 settle，任何残留审批都失效了
        if (task.pendingApproval) {
          this.#approvals.delete(task.pendingApproval.requestId);
          task.pendingApproval = undefined;
        }
        break;
      }
      default:
        break;
    }

    this.#recordCursor(task, env);
  }

  #appendText(task: MutableTask, kind: "text" | "thinking", delta: string): void {
    const last = task.blocks[task.blocks.length - 1];
    if (last && last.kind === kind) {
      last.text += delta;
      return;
    }
    task.blocks.push(kind === "text" ? { kind: "text", text: delta } : { kind: "thinking", text: delta });
  }

  /** message_end 是权威终态：用它的 content 重建本段，消掉流式拼接误差。 */
  #rebuildSegment(task: MutableTask, content: unknown): void {
    if (task.segmentStart === undefined) return;
    const rebuilt = blocksFromContent(content);
    if (rebuilt.length === 0) {
      task.segmentStart = undefined;
      return;
    }
    // 助手生成过程中手机可能已插话，重建助手块时保留这些消息及其回执。
    const inputs = task.blocks.slice(task.segmentStart).filter(b => b.kind === "user" && b.input);
    task.blocks.splice(task.segmentStart, task.blocks.length - task.segmentStart, ...rebuilt, ...inputs);
  }

  // ── 内部：历史回放 ──────────────────────────────────────────

  /**
   * 历史是权威数据（来自磁盘会话文件），直接替换 blocks。
   * 与实时流拼接的内容相比，它更完整、顺序更正确。
   */
  #applyHistory(env: Envelope): void {
    const payload = (env.payload ?? {}) as {
      taskId?: string;
      blocks?: Block[];
      handoff?: boolean;
      revision?: string;
      /** 会话文件里读到的模型（老任务的库记录可能没有） */
      model?: string;
      missing?: boolean;
      truncated?: boolean;
      beforeMs?: number;
      requestedBeforeMs?: number;
    };
    const taskId = payload.taskId ?? env.taskId;
    if (!taskId) return;
    const task = this.#task(taskId);

    if (payload.handoff) {
      task.handoff = true;
      // 交接任务同样分页（窗口 [0, beforeMs)）：游标由后面的统一逻辑按响应更新
      // 交接的任务在跑时不拿历史覆盖实时流（否则会把自己刚说的话重叠一份）
      if (!isTerminal(task.status)) return;
    }
    // 只合并与当前请求匹配的分页响应。超时后的迟到帧、断线重放都不能覆盖最新消息。
    const older = payload.requestedBeforeMs !== undefined;
    if (older && (!task.historyMorePending || payload.requestedBeforeMs !== task.historyBeforeMs || !isTerminal(task.status))) return;
    if (env.ts <= (task.lastHistoryFrameAt ?? -1)) return;
    if (!older && task.historyLoaded && payload.revision && payload.revision === task.historyRevision) return;
    clearTimeout(task.historyMorePendingTimer);
    task.historyMorePendingTimer = undefined;
    task.historyMorePending = false;
    if (payload.missing) {
      task.lastLine ||= "（历史会话文件已不存在）";
      return;
    }
    if (!Array.isArray(payload.blocks) || !payload.blocks.length) {
      if (older) task.historyBeforeMs = undefined;
      return;
    }
    task.lastHistoryFrameAt = env.ts;
    if (!older && payload.model) task.model = payload.model;

    // 历史里通常已经包含刚发的消息；万一 pi 还没落盘，保留未确认的乐观块，
    // 否则用户刚发出去的话会在历史回放时闪一下消失。
    const pending = task.blocks.filter(
      (b) => b.kind === "user" && b.optimistic,
    );
    // 历史里的工具调用都是**已经结束**的：不标 done 会永远显示"运行中"，
    // 而且会按"运行中"自动展开（实测刷新后的历史整页都是展开的工具卡）
    const incoming = payload.blocks.map((block) =>
      block.kind === "tool" ? { ...block, done: true } : { ...block },
    );
    task.prependedCount = older ? (task.prependedCount ?? 0) + incoming.length : 0;
    task.blocks = older ? [...incoming, ...task.blocks] : incoming;
    if (!older) {
      // Keep undelivered messages even when an older turn has identical text.
      for (const block of pending) {
        if (block.kind !== "user") continue;
        if (block.delivery === "accepted" && incoming.some(b => b.kind === "user" && matchesInput(block.text, b.text))) continue;
        task.blocks.push({ ...block });
      }
    }
    task.historyLoaded = true;
    if (!older) task.historyRevision = payload.revision;
    task.historyTruncated = Boolean(payload.truncated);
    // 游标 = 响应自带的 beforeMs（本页最旧一条，"载入更早"的正确起点）；
    // 没带 = 已翻到头，清空（按钮消失）。无条件覆盖：重试同页返回相同值，无害；
    // 全量替换后它指向新 600 的头部，正是继续翻页该从哪开始
    task.historyBeforeMs = typeof payload.beforeMs === "number" ? payload.beforeMs : undefined;
  }

  // ── 内部：审批 ──────────────────────────────────────────────

  /**
   * 丢弃已过期的审批请求。
   *
   * pi 侧按 timeout（审批扩展设 90s）会自行 resolve 成"拒绝"，随后继续跑；
   * 但客户端不知道这件事，弹窗会一直挂着、跨任务越积越多（实测反馈：
   * "没有审批的会积压"）。过期就直接收掉，别让人去点一个早已无意义的按钮。
   *
   * 兜底：老云端不下发 expiresAt 时按 receivedAt + 120s 估（90s 时限 + 余量）。
   */
  #pruneApprovals(now: number): boolean {
    const FALLBACK_MS = 120_000;
    let changed = false;
    for (const [requestId, approval] of this.#approvals) {
      const deadline = approval.expiresAt ?? approval.receivedAt + FALLBACK_MS;
      if (now <= deadline) continue;
      this.#approvals.delete(requestId);
      changed = true;
      for (const task of this.#tasks.values()) {
        if (task.pendingApproval?.requestId !== requestId) continue;
        task.pendingApproval = undefined;
        // pi 只是在这次调用上用了默认值（拒绝），任务本身还在跑
        if (task.status === "awaiting_approval") task.status = "running";
        task.blocks.push({
          kind: "text",
          text: "⏱️ **审批已超时**：这次操作按默认策略被拒绝（读操作放行、写操作需确认）。需要的话让 agent 再试一次。",
        });
      }
    }
    return changed;
  }

  /**
   * 定时扫一次过期审批。
   *
   * 必须由外部定时调用：任务在等审批时一个帧都不来，快照不会被重算，
   * 弹窗就会一直挂着（只有事件到达时才会顺带剪枝）。
   */
  sweepApprovals(): void {
    if (this.#pruneApprovals(Date.now())) this.#touch(true);
  }

  #applyUiRequest(env: Envelope): void {
    const payload = (env.payload ?? {}) as UiRequestPayload;
    if (!payload.requestId) return;
    const taskId = env.taskId ?? "";
    const approval: ApprovalRequest = {
      ...payload,
      taskId,
      receivedAt: env.ts,
    };
    this.#approvals.set(payload.requestId, approval);
    if (taskId) {
      const task = this.#task(taskId);
      task.pendingApproval = approval;
      task.status = "awaiting_approval";
      this.#recordCursor(task, env);
    }
  }

  /**
   * 任务已经终止（含 interrupted）但工具块还挂着「运行中」。
   *
   * 原因：桥接/电脑端重启时 tool_execution_end 永远不会到了。不收尾的话，
   * 详情页会永久显示一排“运行中”，看着像还在干活（实测踩过）。
   */
  #closeDanglingTools(task: MutableTask): void {
    for (const block of task.blocks) {
      if (block.kind === "tool" && !block.done) block.done = true;
    }
  }

  #recordCursor(task: MutableTask, env: Envelope): void {
    if (typeof env.seq === "number" && env.seq > task.cursor) task.cursor = env.seq;
  }

  /**
   * 插话乐观入队：发送成功立即上屏，不等 pi 的 queue_update（虽然它通常
   * 立刻就到）。queue_update 到达时以权威列表整体替换，不会产生重复。
   */
  optimisticSteer(taskId: string, text: string): void {
    if (!text) return;
    const task = this.#task(taskId);
    task.pendingSteers = [...(task.pendingSteers ?? []), text];
    this.#touch(true);
  }

  /** 请求失败时撤掉乐观入队项，避免队列里挂着一条没发出去的插话。 */
  removeOptimisticSteer(taskId: string, text: string): void {
    const task = this.#tasks.get(taskId);
    if (!task) return;
    const idx = task.pendingSteers?.lastIndexOf(text) ?? -1;
    if (idx >= 0) {
      task.pendingSteers.splice(idx, 1);
      this.#touch(true);
    }
  }

  beginInput(taskId: string, input: import("./api.ts").TaskInput): void {
    const task = this.#task(taskId);
    const block = task.blocks.find((b): b is UserBlock => b.kind === "user" && b.input?.messageId === input.messageId);
    const next: UserBlock = {kind:"user", text:input.text, input, optimistic:true, delivery:"sending"};
    if (block) Object.assign(block, next, {error: undefined});
    else task.blocks.push(next);
    this.#touch(true);
  }

  updateDelivery(taskId: string, id: string, status: Delivery, error?: string): void {
    const task = this.#tasks.get(taskId);
    const block = task?.blocks.find((b): b is UserBlock => b.kind === "user" && b.input?.messageId === id);
    if (!block || block.delivery === "accepted" || (status === "cloud" && block.delivery !== "sending")) return;
    if (status === "unknown" && (block.delivery === "failed" || block.delivery === "unknown")) return;
    block.delivery = status;
    block.error = error;
    if (status === "failed" && block.input?.mode === "steer") this.removeOptimisticSteer(taskId, block.text);
    this.#touch(true);
  }

  /** 发送失败：撤掉本地乐观消息，不显示实际上没发出去的内容。 */
  removeOptimisticUserMessage(taskId: string, text: string): void {
    const task = this.#tasks.get(taskId);
    if (!task) return;
    const idx = task.blocks.findIndex(
      (b) => b.kind === "user" && b.optimistic && b.text === text,
    );
    if (idx >= 0) {
      task.blocks.splice(idx, 1);
      this.#touch(true);
    }
  }

  // ── 内部：快照 ──────────────────────────────────────────────

  #touch(immediate = false): void {
    if (immediate) {
      this.#rebuild();
      return;
    }
    if (this.#dirty) return;
    this.#dirty = true;
    this.#timer = setTimeout(() => {
      this.#dirty = false;
      this.#timer = null;
      this.#rebuild();
    }, FLUSH_INTERVAL_MS);
  }

  #rebuild(): void {
    // 深拷贝到不可变快照：Vue 用 shallowRef 只换引用，不追踪内部变化
    const tasks: TaskView[] = [];
    const byId: Record<string, TaskView> = {};
    for (const task of this.#tasks.values()) {
      const copy: TaskView = {
        taskId: task.taskId,
        title: task.title,
        workspace: task.workspace,
        isolation: task.isolation,
        status: task.status,
        cursor: task.cursor,
        lastLine: task.lastLine,
        blocks: task.blocks.map((block) => ({ ...block })),
        pendingSteers: [...(task.pendingSteers ?? [])],
      };
      if (task.model !== undefined) copy.model = task.model;
      if (task.handoff) copy.handoff = true;
      if (task.historyRevision) copy.historyRevision = task.historyRevision;
      if (task.startedAt !== undefined) copy.startedAt = task.startedAt;
      if (task.settledAt !== undefined) copy.settledAt = task.settledAt;
      if (task.exitReason !== undefined) copy.exitReason = task.exitReason;
      if (task.pendingApproval !== undefined) copy.pendingApproval = task.pendingApproval;
      if (task.queuePosition !== undefined) copy.queuePosition = task.queuePosition;
      if (task.historyLoaded !== undefined) copy.historyLoaded = task.historyLoaded;
      if (task.historyTruncated) copy.historyTruncated = true;
      if (task.historyBeforeMs !== undefined) copy.historyBeforeMs = task.historyBeforeMs;
      if (task.historyMorePending) copy.historyMorePending = true;
      if (task.prependedCount) copy.prependedCount = task.prependedCount;
      if (task.holdReason !== undefined) copy.holdReason = task.holdReason;
      tasks.push(copy);
      byId[copy.taskId] = copy;
    }

    // 活跃优先，其次按开始时间倒序
    const weight = (status: TaskStatus): number =>
      status === "awaiting_approval" ? 0 : status === "running" ? 1 : status === "queued" ? 2 : 3;
    tasks.sort((a, b) => {
      const delta = weight(a.status) - weight(b.status);
      if (delta !== 0) return delta;
      return (b.startedAt ?? 0) - (a.startedAt ?? 0);
    });

    const view: AppView = {
      tasks,
      byId,
      approvals: [...this.#approvals.values()].sort((a, b) => a.receivedAt - b.receivedAt),
      bridgeOnline: this.#bridgeOnline,
      lastSeq: this.#lastSeq,
      updatedAt: Date.now(),
    };
    if (this.#capacity) view.capacity = this.#capacity;

    this.#snapshot = view;
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch {
        /* 单个订阅者异常不影响其他订阅者 */
      }
    }
  }
}

// ── 纯函数助手 ────────────────────────────────────────────────

/** 统一取工具调用参数：兼容 arguments(JSON 字符串) / input / args 三种写法。 */
export function toolArgs(block: unknown): unknown {
  if (typeof block !== "object" || block === null) return undefined;
  const b = block as { arguments?: unknown; input?: unknown; args?: unknown };
  const raw = b.arguments ?? b.input ?? b.args;
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: string; text?: string } => typeof block === "object" && block !== null)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text ?? "")
    .join("");
}

function blocksFromContent(content: unknown): Block[] {
  if (!Array.isArray(content)) return [];
  const out: Block[] = [];
  for (const raw of content) {
    if (typeof raw !== "object" || raw === null) continue;
    const block = raw as { type?: string; text?: string; id?: string; name?: string; input?: unknown };
    if (block.type === "text" && typeof block.text === "string") {
      out.push({ kind: "text", text: block.text });
    } else if (block.type === "thinking" && typeof block.text === "string") {
      out.push({ kind: "thinking", text: block.text });
    } else if (
      block.type === "image" &&
      typeof (block as { data?: unknown }).data === "string"
    ) {
      const img = block as { data: string; mimeType?: string };
      out.push({ kind: "image", data: img.data, mimeType: img.mimeType ?? "image/png" });
    } else if (
      block.type === "blobImage" &&
      typeof (block as { blobId?: unknown }).blobId === "string"
    ) {
      const ref = block as { blobId: string; mimeType?: string; name?: string };
      out.push({ kind: "blobImage", blobId: ref.blobId, mimeType: ref.mimeType, name: ref.name });
    } else if ((block.type === "toolCall" || block.type === "tool_call") && block.id) {
      out.push({
        kind: "tool",
        toolCallId: block.id,
        toolName: block.name ?? "tool",
        // pi 的 toolCall 块字段是 arguments（JSON 字符串），不是 input；
        // 只读 input 会得到 undefined（实测）
        argsText: formatToolArgs(block.name ?? "tool", toolArgs(block)),
        done: false,
      });
    }
  }
  return out;
}

/** 供 UI 判断：这个任务是否已经不会再自动继续。 */
export function isTerminal(status: TaskStatus): boolean {
  return status === "settled" || status === "failed" || status === "cancelled" || status === "interrupted";
}

export { Down };
