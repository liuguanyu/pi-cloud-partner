/**
 * 设备审批策略（yolo 等）的本地落盘与读取。
 *
 * 权威在云端（devices.approval_mode）：手机远程切换、bridge 重连随 welcome 同步。
 * 这里只存「生效缓存」——审批扩展每次 tool_call 实时读取，
 * 切换立即生效（运行中的 child 也即时切换，不重启）。
 *
 * 文件：~/.pi/bridge/approval-mode（0600）。bridge 启动时若云端还没下发过，
 * 用 config 的默认策略初始化；之后一律以云端为准。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type ApprovalMode = "balanced" | "strict" | "yolo";

const FILE = join(homedir(), ".pi", "bridge", "approval-mode");

export function readApprovalMode(): ApprovalMode | null {
  try {
    if (!existsSync(FILE)) return null;
    const raw = readFileSync(FILE, "utf8").trim();
    return raw === "balanced" || raw === "strict" || raw === "yolo" ? raw : null;
  } catch {
    return null;
  }
}

export function writeApprovalMode(mode: ApprovalMode): void {
  const dir = join(homedir(), ".pi", "bridge");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(FILE, mode, { mode: 0o600 });
}

/** 启动初始化：文件已存在则尊重（云端重连会再同步），否则用默认。 */
export function initApprovalMode(defaultMode: ApprovalMode): ApprovalMode {
  const cur = readApprovalMode();
  if (cur) return cur;
  writeApprovalMode(defaultMode);
  return defaultMode;
}
