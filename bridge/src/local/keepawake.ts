/**
 * 临时禁止休眠（基于 macOS 自带 caffeinate）。
 *
 * 为什么需要：手机远程操控这台 Mac 时，机器一睡就断连——WSS 掉线、任务停在
 * 半截、手机上只看到「已中断」。下班把活儿交给手机的场景里，这正是最常见的
 * 「怎么没反应了」。
 *
 * 为什么用 caffeinate 而不是 `pmset` 改系统设置：
 *   1. 不需要 root，也不改任何持久配置（pmset 改完会一直生效，容易忘记还原）
 *   2. caffeinate 进程一退，断言自动失效——进程被杀、注销、重启都自动恢复，
 *      是「临时」的天然语义
 *   3. 可以按需指定时长，到点自动放开
 *
 * 注意 caffeinate 的参数语义：
 *   -d  阻止显示器休眠
 *   -i  阻止系统空闲休眠
 *   -s  仅在接电源时阻止系统休眠（笔记本用电池时不生效）
 *   我们只用 -i（+ 可选 -d）：保持系统不睡就够了，且电池下也不该硬撑。
 *   这里刻意不加 -d：远程操作时屏幕该灭就灭，能省电也不会被意外看到内容。
 */
import { spawn, type ChildProcess } from "node:child_process";

export interface KeepAwakeState {
  active: boolean;
  /** 自动失效的时间点（unix ms）；未指定时长时不存在 */
  until?: number;
  /** 实际生效的分钟数（回显给界面） */
  minutes?: number;
}

export interface KeepAwakeOptions {
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

const MAX_MINUTES = 8 * 60;

export class KeepAwake {
  #proc: ChildProcess | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #until: number | undefined;
  #minutes: number | undefined;
  #log: KeepAwakeOptions["log"];

  constructor(opts: KeepAwakeOptions = {}) {
    this.#log = opts.log;
  }

  state(): KeepAwakeState {
    if (!this.#proc) return { active: false };
    const out: KeepAwakeState = { active: true };
    if (this.#until) out.until = this.#until;
    if (this.#minutes) out.minutes = this.#minutes;
    return out;
  }

  /** 开启（minutes 省略/0 = 一直保持到手动关闭）。重复调用会重置计时。 */
  enable(minutes?: number): KeepAwakeState {
    this.#clear();
    const bounded = minutes && minutes > 0 ? Math.min(Math.floor(minutes), MAX_MINUTES) : undefined;

    // -i 阻止系统空闲休眠；-w <pid> 让 caffeinate 跟随本进程退出，避免孤儿进程
    const args = ["-i", "-w", String(process.pid)];
    if (bounded) args.unshift("-t", String(bounded * 60));
    try {
      const proc = spawn("caffeinate", args, { stdio: "ignore", detached: false });
      proc.on("error", (error) => {
        this.#log?.("caffeinate 启动失败", { error: String(error) });
        this.#proc = null;
      });
      proc.on("exit", () => {
        if (this.#proc === proc) {
          this.#proc = null;
          this.#until = undefined;
          this.#minutes = undefined;
          this.#log?.("保持唤醒已结束");
        }
      });
      this.#proc = proc;
      this.#minutes = bounded;
      this.#until = bounded ? Date.now() + bounded * 60_000 : undefined;
      // 兜底计时器：caffeinate 自己也会按 -t 退出，这里只是让状态更及时
      if (bounded) {
        this.#timer = setTimeout(() => this.disable(), bounded * 60_000 + 500);
        this.#timer.unref?.();
      }
      this.#log?.("已禁止休眠", { minutes: bounded ?? "until-off" });
      return this.state();
    } catch (error) {
      this.#log?.("保持唤醒失败", { error: String(error) });
      return { active: false };
    }
  }

  disable(): KeepAwakeState {
    this.#clear();
    this.#log?.("已恢复休眠策略");
    return { active: false };
  }

  set(on: boolean, minutes?: number): KeepAwakeState {
    return on ? this.enable(minutes) : this.disable();
  }

  #clear(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    const proc = this.#proc;
    this.#proc = null;
    this.#until = undefined;
    this.#minutes = undefined;
    if (proc && !proc.killed) {
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
    }
  }
}
