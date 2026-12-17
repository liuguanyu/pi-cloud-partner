#!/usr/bin/env node
/**
 * bridge 守护进程：把本机 pi 接到云端。
 *
 *   node src/daemon.ts                 # 读 ~/.pi/bridge/config.json + credentials.json
 *   node src/daemon.ts --once-check    # 只校验配置与凭据后退出
 *
 * 环境变量覆盖：
 *   PCP_SERVER_URL  PCP_DEVICE_ID  PCP_DEVICE_TOKEN
 *   PCP_BRIDGE_CONFIG  PCP_BRIDGE_CREDENTIALS
 *
 * 职责边界：
 *   - 连接/重连/心跳 → CloudClient
 *   - 任务排队与 pi 子进程 → Runner
 *   - 本文件只做「帧分发」和生命周期
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CloudClient, type CloudStatus } from "./cloud/client.ts";
import { loadConfig, loadCredentials, bridgeDir } from "./cloud/config.ts";
import { Down, Up, envelope, type Envelope } from "./cloud/protocol.ts";
import { InputReceipts } from "./cloud/receipts.ts";
import { Runner, type TaskRequest } from "./cloud/runner.ts";
import { startConsole, type ConsoleHandle } from "./local/console.ts";
import { KeepAwake } from "./local/keepawake.ts";
import { initApprovalMode, writeApprovalMode, type ApprovalMode } from "./local/approval-mode.ts";
import { scanWorkspaces, type DirEntry } from "./cloud/dirtree.ts";
import { materializeBlobs, type BlobRef } from "./cloud/attachments.ts";
import { createUploader } from "./cloud/blobupload.ts";
import { httpBase } from "./local/console.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const APPROVAL_EXTENSION = resolve(HERE, "..", "extensions", "approval.ts");
const PCP_SEND_EXTENSION = resolve(HERE, "..", "extensions", "pcp-send.ts");

function log(msg: string, data?: Record<string, unknown>): void {
  const stamp = new Date().toISOString().slice(11, 19);
  const extra = data && Object.keys(data).length > 0 ? " " + JSON.stringify(data) : "";
  console.log(`${stamp} ${msg}${extra}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const onceCheck = args.includes("--once-check");

  const cfg = loadConfig();
  const creds = loadCredentials();
  // 云端 HTTP 基址：附件下载、配对等本地控制台接口都基于它
  const base = httpBase(cfg.serverUrl);

  log("配置就绪", {
    server: cfg.serverUrl,
    device: cfg.name,
    workspaces: cfg.workspaces.length,
    maxRunning: cfg.maxRunning,
    trust: cfg.projectTrust,
    approval: cfg.approval,
    approvalPolicy: cfg.approvalPolicy,
    terminalAvoidance: cfg.terminalBusyWindowSeconds > 0 ? `${cfg.terminalBusyWindowSeconds}s` : "off",
  });

  if (cfg.workspaces.length === 0) {
    throw new Error("workspaces 为空：远程控制需要显式白名单，拒绝一切是默认行为");
  }
  if (!cfg.model) {
    log("警告：未配置 model，将使用 pi 的默认模型（可能没有有效凭据，表现为空回复）");
  }
  if (!cfg.approval) {
    log("警告：approval=false，工具调用不再需要人工确认");
  }

  // 审批策略：云端权威（手机远程可配 yolo），本地文件只是生效缓存。
  // 启动时用 config 默认值初始化；连上云端后 welcome/帧会再同步覆盖。
  if (cfg.approval) {
    const mode = initApprovalMode(cfg.approvalPolicy as ApprovalMode);
    log("审批策略（本地缓存，云端会同步）", { mode });
  }

  if (onceCheck) {
    log("配置与凭据校验通过");
    return;
  }

  // 候选目录：连上时若缓存为空就现扫，之后每 5 分钟刷新一次
  let dirCache: DirEntry[] = [];
  const refreshDirs = async (): Promise<void> => {
    dirCache = await scanWorkspaces(cfg.workspaces);
    log("已扫描候选目录", { dirs: dirCache.length, git: dirCache.filter((d) => d.isGit).length });
  };
  await refreshDirs();
  setInterval(() => void refreshDirs(), 5 * 60_000);

  const runner = new Runner({
    workspaces: cfg.workspaces,
    maxRunning: cfg.maxRunning,
    maxLiveChildren: cfg.maxLiveChildren,
    idleRecycleMs: cfg.idleRecycleMinutes * 60_000,
    model: cfg.model,
    sessionDir: cfg.sessionDir,
    approvalExtension: cfg.approval ? APPROVAL_EXTENSION : undefined,
    pcpSendExtension: PCP_SEND_EXTENSION,
    bridgeBaseDir: bridgeDir(),
    projectTrust: cfg.projectTrust,
    approvalPolicy: cfg.approvalPolicy,
    terminalBusyWindowMs: cfg.terminalBusyWindowSeconds * 1000,
    uploader: createUploader({ baseUrl: base, deviceToken: creds.deviceToken, log }),
    onUp: (env) => {
      if (!client.send(env)) {
        // 离线时上行帧直接丢弃：这些事件属于实时流，桥接侧有 ring buffer 兜底
        log("上行丢弃（离线）", { type: env.type });
      }
    },
    log,
  });

  const receipts = new InputReceipts(bridgeDir());
  const client = new CloudClient({
    url: cfg.serverUrl,
    deviceToken: creds.deviceToken,
    deviceId: creds.deviceId,
    deviceName: cfg.name,
    model: cfg.model,
    workspaces: cfg.workspaces,
    maxRunning: cfg.maxRunning,
    getLiveChildren: () => runner.capacity().liveChildren,
    getDirs: () => dirCache,
    heartbeatMs: cfg.heartbeatSeconds * 1000,
    onStatus: (status: CloudStatus, detail?: string) => {
      log(`连接状态 → ${status}`, detail ? { detail } : undefined);
      if (status === "online") {
        // 重连后立刻对账：云端 tasks 表是缓存，断连期间会变旧。
        // 每次连上都发（幂等），云端据此校正状态、重建审批弹层。
        const { tasks } = runner.snapshot();
        client.send(envelope(Up.stateSnapshot, { payload: { tasks } }));
        log("已上报状态快照", { tasks: tasks.length });
      }
    },
    onFrame: (env) => void handleFrame(env),
    log,
  });

  async function handleFrame(env: Envelope): Promise<void> {
    switch (env.type) {
      case Down.taskStart: {
        const payload = (env.payload ?? {}) as {
          prompt?: string;
          workspace?: string;
          isolation?: string;
          /** 本次任务指定模型（provider/model-id）；空 = bridge 配置默认 */
          model?: string;
          images?: unknown[];
          blobs?: BlobRef[];
        };
        if (!env.taskId || !payload.prompt || !payload.workspace) {
          log("task.start 缺字段，忽略", { taskId: env.taskId });
          return;
        }

        // 附件：图片变成 prompt 的 image 内容，其它落地到工作区
        let prompt = payload.prompt;
        let images = payload.images;
        if (payload.blobs?.length) {
          try {
            const materialized = await materializeBlobs(payload.blobs, {
              baseUrl: base,
              deviceToken: creds.deviceToken,
              workspace: payload.workspace,
              log,
            });
            if (materialized.images.length > 0) {
              images = [...(images ?? []), ...materialized.images];
            }
            if (materialized.notes.length > 0) {
              prompt += materialized.notes.join("\n");
            }
            log("附件已落地", {
              taskId: env.taskId,
              images: materialized.images.length,
              files: materialized.notes.length > 0 ? payload.blobs.length - materialized.images.length : 0,
            });
          } catch (error) {
            log("附件处理失败，继续执行", { taskId: env.taskId, error: String(error) });
            prompt += "\n\n（有附件未能读取）";
          }
        }

        const req: TaskRequest = {
          taskId: env.taskId,
          pairId: env.pairId ?? "",
          workspace: payload.workspace,
          prompt,
          isolation: payload.isolation ?? "shared",
          model: payload.model || undefined,
          images,
        };
        const result = runner.submit(req);
        log("收到任务", { taskId: env.taskId, workspace: payload.workspace, accepted: result.accepted, reason: result.reason });
        if (!result.accepted) {
          client.send(
            envelope(Up.taskFailed, {
              pairId: env.pairId,
              taskId: env.taskId,
              payload: { exitReason: result.reason ?? "rejected" },
            }),
          );
        }
        return;
      }

      case Down.taskInput: {
        const payload = (env.payload ?? {}) as {
          text?: string;
          mode?: "steer" | "follow_up";
          taskId?: string;
          /** follow_up 专用：bridge 重启后靠它恢复会话上下文 */
          workspace?: string;
          sessionId?: string;
          model?: string;
          previousModel?: string;
          messageId?: string;
          blobs?: BlobRef[];
        };
        const taskId = payload.taskId ?? env.taskId ?? "";
        const mode = payload.mode === "follow_up" ? "follow_up" : "steer";
        const { messageId, blobs } = payload;
        const report = (status: string, error?: string) => {
          if (!messageId && !error) return;
          client.send(envelope(Up.piEvent, {
            pairId: env.pairId, taskId,
            payload: messageId ? { type: "pcp_input_ack", messageId, status, error }
              : { type: "pcp_input_error", message: error, text: payload.text },
          }));
        };
        const send = async (dispatch: () => void) => {
          let text = payload.text ?? "";
          let images: unknown[] = [];
          if (blobs?.length) {
            const files = await materializeBlobs(blobs, {
              baseUrl: base, deviceToken: creds.deviceToken, strict: true,
              workspace: runner.inputWorkspace(taskId, payload.workspace), log,
            });
            text += files.notes.join("\n");
            images = files.images;
          }
          if (!payload.model && await runner.input(taskId, text, mode, images, dispatch)) return;
          if (mode === "steer") throw new Error("当前任务已结束，请改为续聊");
          await runner.followUp(taskId, text, {
            workspace: payload.workspace, sessionId: payload.sessionId,
            pairId: env.pairId, model: payload.previousModel,
          }, payload.model, images, dispatch);
        };
        if (messageId) await receipts.deliver(taskId, messageId, report, send);
        else await send(() => {}).catch(error => report("failed", String(error)));
        return;
      }

      case Down.taskCancel: {
        const taskId = env.taskId ?? ((env.payload as { taskId?: string } | undefined)?.taskId ?? "");
        const ok = runner.cancel(taskId);
        log("取消任务", { taskId, ok });
        return;
      }

      case Down.taskFocus: {
        const taskId = (env.payload as { taskId?: string } | undefined)?.taskId ?? null;
        runner.focus(taskId);
        log("切换聚焦任务", { taskId: taskId ?? "(清空)" });
        return;
      }

      case Down.uiResponse: {
        const payload = (env.payload ?? {}) as {
          requestId?: string;
          value?: unknown;
          confirmed?: boolean;
          cancelled?: boolean;
        };
        if (!payload.requestId) return;
        const ok = runner.respondUi(payload.requestId, {
          value: payload.value,
          confirmed: payload.confirmed,
          cancelled: payload.cancelled,
        });
        log("审批回填", { requestId: payload.requestId, ok });
        return;
      }

      case Down.controlExec: {
        const payload = (env.payload ?? {}) as { name?: string; args?: string[]; raw?: string };
        if (!payload.name) return;
        const result = await runner.control(payload.name, payload.args ?? [], payload.raw ?? "");
        client.send(
          envelope(Up.controlResult, {
            pairId: env.pairId,
            payload: { name: payload.name, ok: result.ok, text: result.text },
          }),
        );
        log("控制命令", { name: payload.name, ok: result.ok });
        return;
      }

      case Down.historyGet: {
        const payload = (env.payload ?? {}) as Partial<import("../../protocol/ts/wire.ts").HistoryGetPayload>;
        if (payload.taskId && payload.sessionId) {
          await runner.history({
            taskId: payload.taskId,
            sessionId: payload.sessionId,
            sinceMs: payload.sinceMs,
            beforeMs: payload.beforeMs,
            handoff: payload.handoff,
            revision: payload.revision,
            // 回显请求方给的 pairId：daemon 重启后本地不认识旧任务
            pairId: env.pairId ?? "",
          });
        } else {
          log("history.get 缺字段，忽略", { taskId: payload.taskId });
        }
        return;
      }

      case Down.deviceApproval: {
        // 手机远程切换审批策略（yolo 等）：落盘，审批扩展下次 tool_call 实时读到即生效
        const payload = (env.payload ?? {}) as { mode?: string };
        const mode = payload.mode;
        if (mode !== "balanced" && mode !== "strict" && mode !== "yolo") {
          log("device.approval 未知 mode，忽略", { mode });
          return;
        }
        writeApprovalMode(mode);
        log("审批策略已更新（云端下发）", { mode });
        return;
      }

      case Down.resume:
        // M2：云端自己维护 ring buffer 负责回放，桥接侧暂不处理深缺口
        log("resume 已忽略（云端 ring buffer 负责回放）");
        return;

      default:
        log("未处理的帧类型", { type: env.type });
    }
  }

  client.start();
  await client.whenOnline();
  log("已连接云端", { pairs: client.welcome?.pairIds.length ?? 0 });

  // welcome 携带当前审批策略（云端权威）：同步落盘，覆盖本地缓存。
  // 重连/重启后都以此为准，避免本地文件与云端漂移。
  if (cfg.approval && client.welcome?.approvalMode) {
    const mode = client.welcome.approvalMode as ApprovalMode;
    if (mode === "balanced" || mode === "strict" || mode === "yolo") {
      writeApprovalMode(mode);
      log("审批策略已同步（welcome）", { mode });
    }
  }

  // 启动即上报一次容量，手机端好显示 0/2
  client.send(envelope(Up.capacity, { payload: runner.capacity() }));

  // 临时禁止休眠：默认不开启，由本地控制台手动开关。
  // 「下班把活儿交给手机」时最有用——机器一睡手机就连不上。
  let keepAwake: KeepAwake | null = null;

  let consoleHandle: ConsoleHandle | null = null;
  if (cfg.deviceConsolePort > 0) {
    keepAwake = new KeepAwake({ log });

    consoleHandle = await startConsole({
      port: cfg.deviceConsolePort,
      distDir: cfg.deviceConsoleDist ?? resolve(HERE, "..", "..", "web", "dist"),
      serverUrl: cfg.serverUrl,
      deviceToken: creds.deviceToken,
      deviceName: cfg.name,
      workspaces: cfg.workspaces,
      sessionDir: cfg.sessionDir,
      keepAwake: {
        get: () => keepAwake?.state() ?? { active: false },
        set: (on, minutes) => keepAwake?.set(on, minutes) ?? { active: false },
      },
      status: () => ({
        online: client.status === "online",
        deviceId: creds.deviceId,
        capacity: runner.capacity(),
        pairs: client.welcome?.pairIds.length ?? 0,
      }),
      log,
    });
    log("打开本地控制台", { url: consoleHandle.url });
  }

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(`收到 ${signal}，正在关闭`);
    client.stop();
    // 退出前释放休眠断言：不依赖 caffeinate 的 -w 兜底，保证不留下「已禁止休眠」状态
    keepAwake?.disable();
    await consoleHandle?.close();
    await runner.shutdown();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  // 常驻：CloudClient 自己负责重连
  await new Promise<void>(() => {});
}

await main();
