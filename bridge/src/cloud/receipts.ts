import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { PiCommandError } from "../pi/client.ts";

type Status = "received" | "accepted" | "failed" | "unknown";

// 每条消息一个本地收据。进入 RPC 后若进程退出，保留占位，避免重发同一条指令。
export class InputReceipts {
  private dir: string;
  private active = new Set<string>();
  constructor(base: string) {
    this.dir = join(base, "input-receipts");
    mkdirSync(this.dir, {recursive: true, mode: 0o700});
  }

  async deliver(task: string, id: string, report: (status: Status, error?: string) => void,
    send: (dispatch: () => void) => Promise<void>): Promise<void> {
    if (!/^t_[a-f0-9]{8,32}$/.test(task) || !/^[a-f0-9]{32}$/.test(id)) return report("failed", "无效的消息标识");
    const path = join(this.dir, `${task}-${id}`);
    if (this.active.has(path)) return report("received");
    try {
      writeFileSync(path, "pending", {flag: "wx", mode: 0o600});
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return report("failed", "电脑无法保存投递记录");
      try {
        if (readFileSync(path, "utf8") === "accepted") return report("accepted");
      } catch { /* 无法确认时禁止重复执行 */ }
      return report("unknown", "上次投递结果不明，请先同步核对");
    }
    this.active.add(path);
    let dispatched = false;
    try {
      report("received");
      await send(() => { dispatched = true; });
      writeFileSync(path, "accepted");
      report("accepted");
    } catch (e) {
      if (dispatched && (!(e instanceof PiCommandError) || e.message.startsWith("命令超时"))) {
        report("unknown", "pi 回执中断，请先同步核对");
      } else {
        try { unlinkSync(path); } catch { /* 下次检查已存在的记录 */ }
        report("failed", String(e).slice(0, 300));
      }
    } finally {
      this.active.delete(path);
    }
  }
}
