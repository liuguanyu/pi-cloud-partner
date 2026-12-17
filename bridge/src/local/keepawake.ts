/**
 * 临时禁止休眠（macOS: caffeinate 子进程 / Windows: powercfg 临时改活动电源方案）。
 *
 * ⚠ Windows 分支**未经验证**（2026-12-16 在 macOS 上写的，未在 Windows 上跑过）：
 *   - powercfg 需要普通用户对活动电源方案有写权限（通常有）；
 *   - 方案被组策略锁定时 /setactive 失败 → 还原并返回 { active:false }，不崩、不污染系统；
 *   - 改前读原值，进程退出/被杀时 process.on('exit') 精确还原。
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
import { spawn, spawnSync, type ChildProcess } from "node:child_process";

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
  /** Windows powercfg：改前读到的原空闲睡眠值（秒）；null = 未改动 */
  #winOriginal: { ac: number | null; dc: number | null } | null = null;
  #winRestoreHooked = false;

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
    if (process.platform === "win32") return this.#enableWindows(bounded);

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
    // Windows：还原 powercfg 原值（powercfg 改的是系统值，进程退出不会自动还原）
    this.#restoreWindows();
  }

  // ── Windows（powercfg；未经验证，见文件头）──────────────────────────

  #enableWindows(bounded: number | undefined): KeepAwakeState {
    try {
      // 一次查整个 SUB_SLEEP 组：第一个 STANDBY 项输出里先交流后电池，
      // 取前两个 0x 值。LC_ALL=C 强制英文输出，避免 locale 差异。
      const out = spawnSync("powercfg", ["/query", "SCHEME_ACTIVE", "SUB_SLEEP"], {
        env: { ...process.env, LC_ALL: "C" },
      });
      const vals = out.stdout.toString().match(/0x([0-9a-fA-F]{1,8})/g)?.map((h) => parseInt(h.slice(2), 16)) ?? [];
      if (vals.length < 2) {
        this.#log?.("powercfg 未读到空闲睡眠设置（输出格式不符或无此项），跳过防休眠");
        return { active: false };
      }
      const ac = vals[0] as number;
      const dc = vals[1] as number;
      this.#winOriginal = { ac, dc };
      // 0 = 从不（单位：秒）
      if (ac !== null) spawnSync("powercfg", ["/setacvalueindex", "SCHEME_ACTIVE", "SUB_SLEEP", "STANDBY", "0"]);
      if (dc !== null) spawnSync("powercfg", ["/setdcvalueindex", "SCHEME_ACTIVE", "SUB_SLEEP", "STANDBY", "0"]);
      const applied = spawnSync("powercfg", ["/setactive", "SCHEME_ACTIVE"]);
      if (applied.status !== 0) {
        this.#restoreWindows();
        this.#log?.("powercfg /setactive 失败（方案可能被系统策略锁定），防休眠未生效", {
          err: applied.stderr.toString().trim(),
        });
        return { active: false };
      }
      if (!this.#winRestoreHooked) {
        this.#winRestoreHooked = true;
        process.on("exit", () => this.#restoreWindows());
      }
      this.#minutes = bounded;
      this.#until = bounded ? Date.now() + bounded * 60_000 : undefined;
      if (bounded) {
        this.#timer = setTimeout(() => this.disable(), bounded * 60_000 + 500);
        (this.#timer as { unref?: () => void }).unref?.();
      }
      this.#log?.("已禁止休眠（powercfg）", { minutes: bounded ?? "until-off" });
      return { active: true, until: this.#until, minutes: this.#minutes };
    } catch (error) {
      this.#log?.("保持唤醒失败（Windows）", { error: String(error) });
      return { active: false };
    }
  }

  #restoreWindows(): void {
    if (!this.#winOriginal) return;
    const { ac, dc } = this.#winOriginal;
    if (ac !== null) spawnSync("powercfg", ["/setacvalueindex", "SCHEME_ACTIVE", "SUB_SLEEP", "STANDBY", String(ac)]);
    if (dc !== null) spawnSync("powercfg", ["/setdcvalueindex", "SCHEME_ACTIVE", "SUB_SLEEP", "STANDBY", String(dc)]);
    if (ac !== null || dc !== null) spawnSync("powercfg", ["/setactive", "SCHEME_ACTIVE"]);
    this.#winOriginal = null;
  }
}
