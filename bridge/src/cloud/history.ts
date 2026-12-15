/**
 * 会话历史读取（bridge 侧）。
 *
 * 会话正文唯一的家是 pi 写的 JSONL：`~/.pi/agent/sessions/--<mangled-cwd>--/<ts>_<sessionId>.jsonl`。
 * 云端只在 ring buffer 里留最近的实时事件，重启就没了，所以"隔天看昨天的任务"
 * 必须回到磁盘取。
 *
 * 输出刻意做成**扁平的 block 列表**，与 web 的 TaskView.blocks 同构，
 * 前端拿到即可直接替换渲染，不需要再做一次归约。
 */
import { createReadStream, existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createJsonlReader } from "../pi/framing.ts";
import { defaultSessionDir } from "../sessions/index.ts";
import { formatToolArgs, formatToolResult } from "./toolformat.ts";

export interface HistoryBlock {
  kind: "text" | "thinking" | "user" | "tool" | "image" | "blobImage";
  text?: string;
  toolCallId?: string;
  toolName?: string;
  argsText?: string;
  resultText?: string;
  isError?: boolean;
  /** 历史块恒为 true（都是已结束的调用），让手机端不必靠猜 */
  done?: boolean;
  /** image 块：内联 base64（小图）；blobImage 块：blob 引用（大图） */
  data?: string;
  mimeType?: string;
  blobId?: string;
  name?: string;
}

/** 历史回放里内联图片的 base64 上限（与 live 流一致的量级） */
const HISTORY_IMAGE_B64_LIMIT = 512 * 1024;

export interface HistoryOptions {
  sessionDir?: string;
  /**
   * 只返回该时间点之后的消息。
   *
   * 为什么需要：pi 的会话是**按 workspace 续用**的（同一个目录下的多个任务
   * 共享一个 session）。若不过滤，"回看这个任务"会把之前几轮全部显示出来，
   * 用户看到的是整段会话而不是这次任务做了什么。
   */
  sinceMs?: number;
  /** 分页游标：只返回该时间点**之前**的消息（"载入更早"用）。与 sinceMs 组合 = 取窗口 [sinceMs, beforeMs) */
  beforeMs?: number;
}

export interface HistoryResult {
  blocks: HistoryBlock[];
  /**
   * 该段会话实际使用的模型（provider/id）。
   *
   * 老任务的库记录里没有模型（当时还没采集），但 pi 的会话 JSONL 每条消息
   * 都带 provider + modelId —— 回放历史时顺手取出来，手机端就能显示老任务
   * 用的是什么模型，也能借此把库里的空值补上。
   */
  model?: string;
  /** 会话文件不存在（被删/被清理/换了机器） */
  missing?: boolean;
  /** 命中条数上限，前面的内容被截断 */
  truncated?: boolean;
  /**
   * "载入更早"的游标：截断时 = 已返回最旧一条消息的时间。
   * 下次请求带上它，bridge 就返回 [sinceMs, beforeMs) 之间的下一段。
   * 不返回表示到头了（没有更早的内容），手机端据此隐藏按钮。
   */
  beforeMs?: number;
}

/**
 * 单次回放的块数上限。
 *
 * 为什么从 3000 降到 600：实测一个长会话 3000 块 = **3.17MB 的单帧**，
 * 而手机侧 SSE 会周期性断连（40~60 秒一次）。大帧传到一半被断开就是白传，
 * 手机上表现为"历史一直空白、每 10 秒重试一次"，永远填不满（实测踩过）。
 * 600 块约 0.7MB，能稳定送达；更早的内容本来就很少有人回看。
 */
const MAX_BLOCKS = 600;

/** 单次回放的大致字节上限（块数之外的第二道闸，防止单块特别大时又爆帧）。 */
const MAX_BYTES = 1_200_000;

/**
 * 按 sessionId 定位文件。
 *
 * 不依赖 cwd：模板里每天/每个目录都可能不同，直接扫一遍 sessions 根目录找
 * `<timestamp>_<sessionId>.jsonl` 最稳，也能覆盖"任务跑在别的 workspace"的情况。
 */
export async function findSessionFile(sessionId: string, sessionDir = defaultSessionDir()): Promise<string | null> {
  if (!sessionId) return null;
  let dirs: string[];
  try {
    dirs = await readdir(sessionDir);
  } catch {
    return null;
  }
  const suffix = `_${sessionId}.jsonl`;
  for (const dir of dirs) {
    if (!dir.startsWith("--")) continue;
    const full = join(sessionDir, dir);
    try {
      const names = await readdir(full);
      const hit = names.find((name) => name.endsWith(suffix));
      if (hit) return join(full, hit);
    } catch {
      continue;
    }
  }
  return null;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const raw of content) {
    if (typeof raw !== "object" || raw === null) continue;
    const block = raw as { type?: string; text?: string };
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("");
}

/** 取工具调用参数：兼容 arguments(JSON 字符串) / input / args。 */
function toolArgsOf(block: unknown): unknown {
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

/** 读取会话文件并还原成 block 列表（跳过 system 与压缩等元信息条目）。 */
export async function loadSessionHistory(
  sessionId: string,
  opts: HistoryOptions = {},
): Promise<HistoryResult> {
  const path = await findSessionFile(sessionId, opts.sessionDir ?? defaultSessionDir());
  if (!path || !existsSync(path)) return { blocks: [], missing: true };

  const blocks: HistoryBlock[] = [];
  // 与 blocks 平行的消息时间戳：裁剪后用它做"载入更早"的游标。
  // **必须与 blocks 同步裁剪**，否则游标会指向整个文件的第一条（实测踩过）
  const blockTimes: number[] = [];
  // 整个文件里最早一条消息的时间：游标到达这里就停，不能再往前
  let firstTs = Number.POSITIVE_INFINITY;
  let truncated = false;
  // 后出现的覆盖先出现的：一个会话可能中途换过模型，展示"最近一次用过的"
  let model: string | undefined;
  /** 任务时间窗内的模型切换；任务本身没切换过时它就是空 */
  let modelInWindow: string | undefined;
  const byToolCall = new Map<string, HistoryBlock>();

  await new Promise<void>((resolve) => {
    const reader = createJsonlReader({
      onRecord: (raw) => {
        const entry = raw as Record<string, unknown>;
        // pi 把模型切换记在独立的 model_change 条目里（不含 message）。
        // 必须在 message 过滤之前处理，否则永远读不到模型。
        if (entry.type === "model_change") {
          const provider = typeof entry.provider === "string" ? entry.provider : "";
          const modelId = typeof entry.modelId === "string" ? entry.modelId : "";
          if (modelId) {
            const name = provider ? `${provider}/${modelId}` : modelId;
            model = name;
            // 只要任务时间窗内的那次切换（窗口外的属于上一轮会话的历史）
            const ts = Date.parse(String(entry.timestamp ?? ""));
            const inWindow = !opts.sinceMs || !Number.isFinite(ts) || ts >= opts.sinceMs - 2000;
            if (inWindow) modelInWindow = name;
          }
          return;
        }
        if (entry.type !== "message") return;
        const rawTs = Date.parse(String(entry.timestamp ?? ""));
        const tsOk = Number.isFinite(rawTs);
        // 按任务起始时间裁剪（留 2s 容差：任务记录时间与首条消息写入时间有抖动）
        if (opts.sinceMs && opts.sinceMs > 0 && tsOk && rawTs < opts.sinceMs - 2000) return;
        // 分页游标：只取 beforeMs 之前的消息。
        // **用 >= 排除游标消息本身**：它的所有 block 已在上一页发过（游标就是它的
        // 时间戳，它是上一页最旧一条，不可能被截断），再用 > 会把它重复送一遍
        //（实测：同一 toolCall 跨页出现两次）。
        if (opts.beforeMs && opts.beforeMs > 0 && tsOk && rawTs >= opts.beforeMs) return;
        const ts = tsOk ? rawTs : 0;
        if (ts > 0) firstTs = Math.min(firstTs, ts);
        const push = (b: HistoryBlock): void => {
          blocks.push(b);
          blockTimes.push(ts);
        };
        const message = entry.message as Record<string, unknown> | undefined;
        if (!message) return;
        const role = String(message.role ?? "");

        if (role === "user") {
          const text = textOf(message.content).trim();
          if (text) push({ kind: "user", text });
          // 用户发的截图：content 里是 image 块，同样受历史帧上限约束
          const content = message.content;
          if (Array.isArray(content)) {
            for (const raw of content) {
              if (typeof raw !== "object" || raw === null) continue;
              const img = raw as { type?: unknown; data?: unknown; mimeType?: unknown };
              if (img.type === "image" && typeof img.data === "string" && img.data.length <= HISTORY_IMAGE_B64_LIMIT) {
                push({ kind: "image", data: img.data, mimeType: typeof img.mimeType === "string" ? img.mimeType : "image/png" });
              }
            }
          }
          return;
        }

        if (role === "assistant") {
          // 续接时 pi 可能通过启动参数切换模型，实际回复也能确认使用的模型。
          if (typeof message.provider === "string" && typeof message.model === "string" && message.model) {
            modelInWindow = message.provider + "/" + message.model;
          }
          const content = message.content;
          if (!Array.isArray(content)) return;
          for (const rawBlock of content) {
            if (typeof rawBlock !== "object" || rawBlock === null) continue;
            const block = rawBlock as { type?: string; text?: string; id?: string; name?: string; input?: unknown };
            if (block.type === "text" && block.text) {
              push({ kind: "text", text: block.text });
            } else if (block.type === "thinking" && block.text) {
              push({ kind: "thinking", text: block.text });
            } else if (block.type === "image" && typeof (block as { data?: unknown }).data === "string") {
              // 会话文件里图片是内联 base64。历史走 HTTP POST，同样有帧上限：
              // 大图不回放（live 流里它已经变成 blob 引用了，磁盘上的原件只供本地看）
              const img = block as { data: string; mimeType?: string };
              if (img.data.length <= HISTORY_IMAGE_B64_LIMIT) {
                push({ kind: "image", data: img.data, mimeType: img.mimeType ?? "image/png" });
              }
            } else if ((block.type === "toolCall" || block.type === "tool_call") && block.id) {
              const toolBlock: HistoryBlock = {
                kind: "tool",
                toolCallId: block.id,
                toolName: block.name ?? "tool",
                // pi 的 toolCall 块参数在 arguments（JSON 字符串）里，不是 input
                // 格式化规则与实时流共用（web/src/core/toolformat.ts 的镜像），
                // 否则刷新前后同一次调用会长得不一样
                argsText: formatToolArgs(String(block.name ?? "tool"), toolArgsOf(rawBlock)),
                // 历史里的调用都已经结束了：显式标记，别让 UI 显示"运行中"
                done: true,
              };
              push(toolBlock);
              byToolCall.set(block.id, toolBlock);
            }
          }
          return;
        }

        if (role === "toolResult") {
          const id = String(message.toolCallId ?? "");
          const target = byToolCall.get(id);
          // 历史里 toolResult 的 content 是块数组：交给统一格式化，避免裸 JSON
          const resultText = formatToolResult(
            { content: message.content },
            Boolean(message.isError),
          );
          if (target) {
            target.resultText = resultText;
            target.isError = Boolean(message.isError);
          } else {
            push({
              kind: "tool",
              toolCallId: id,
              toolName: String(message.toolName ?? "tool"),
              argsText: "",
              resultText,
              isError: Boolean(message.isError),
            });
          }
        }
      },
      onMalformed: () => {
        /* 跳过坏行 */
      },
    });

    const stream = createReadStream(path, { encoding: "utf8" });
    stream.on("data", (chunk) => reader.push(String(chunk)));
    stream.on("end", () => {
      reader.flush();
      resolve();
    });
    stream.on("error", () => resolve());
  });

  if (blocks.length > MAX_BLOCKS) {
    truncated = true;
    const drop = blocks.length - MAX_BLOCKS;
    blocks.splice(0, drop);
    blockTimes.splice(0, drop);
  }
  // 块数达标但单块很大（例如超长 diff/日志）时继续从头部裁，宁可少显示也不爆帧
  let bytes = 0;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    bytes += JSON.stringify(blocks[i]).length;
    if (bytes > MAX_BYTES) {
      truncated = true;
      blocks.splice(0, i + 1);
      blockTimes.splice(0, i + 1);
      break;
    }
  }
  const result: HistoryResult = { blocks };
  if (truncated) result.truncated = true;
  // 游标 = 已返回最旧一条 block 的消息时间，下次 [sinceMs, beforeMs) 继续往前。
  // 两个停止条件：
  //   a. 没截断 → 已经拿到全部
  //   b. 游标已到达会话第一条消息 → 没有更早的了（否则手机端会多按一次「载入更早」
  //      只得到 0~1 条，实测踩过）
  // 边界情况：最旧一条消息恰好被拦腰截断（单条消息 > 上限）时，它的前半段会被
  // 下一次整体排除——宁可丢半条也不重复，600 块/1.2MB 远超单条消息常态。
  if (!truncated || blockTimes.length === 0) {
    // 无游标
  } else {
    // 走到这里 blockTimes.length > 0 已确认
    const cursor = blockTimes[0] as number;
    if (cursor <= firstTs) {
      // 到头了，不再给游标
    } else {
      result.beforeMs = cursor;
    }
  }
  const effective = modelInWindow ?? model;
  if (effective) result.model = effective;
  return result;
}
