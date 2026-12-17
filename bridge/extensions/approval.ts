/**
 * 远程审批闸门。
 *
 * 设计目标：**只问真正需要问的**。早期实现里"含 `&&` 就不放行"导致
 * `ls -la a && echo --- && ls -la b` 这种纯读命令也要人点一次，
 * 手机上被审批弹窗淹没——这是本文件重写的原因。
 *
 * 策略（`approvalPolicy`）：
 *   strict    —— 除了只读工具，全部要问（最保守）
 *   balanced  —— 只读 + **在工作目录内写文件** 自动放行；其余要问（默认）
 *
 * 工具分档：
 *   1. 只读工具（read/grep/find/ls/bg_status 等）→ 放行
 *   2. write/edit/multi_edit（工作目录内）→ balanced 放行
 *   3. bash / run_background → 走 shell 判定：strict 只放行只读；
 *      balanced 额外放行「工作目录内的写」（sed -i / perl -pi / echo>file /
 *      cat file>out / tee），且支持 for/while 循环体、cd 跟踪目录、
 *      git -C、( ) 子 shell、xargs sed
 *   4. 其他（bg_cancel、codemode、mcp__*、执行脚本、网络、git 写、目录外写）→ 必须问
 *
 * shell 判定的保守边界（一律要问，balanced 也不放行）：
 *   - `$( )` / 反引号（命令替换可能藏副作用；`$((..))` 算术不命中）
 *   - 输入重定向 `<` / heredoc `<<`、`&>` 合并重定向
 *   - 任何不在白名单/目录内写规则里的命令（rm/git 写/npm/脚本执行…）
 *   - `for`/`while` 循环体里有任何一段不安全
 *   - 多段命令里**任何一段**不通过就整条拒绝（不能只看首段）
 *
 * 时间超时由 pi 侧按 timeout 自动 resolve（默认拒绝），本文件不自己计时。
 *
 * 完全放行（yolo）= bridge config 的 "approval": false（不加载本扩展），
 * 作用域是整台 bridge，不是单任务。
 */
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";

// bg_status 只读查询（后台任务状态），不该问人；bg_cancel 有副作用，仍问。
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls", "bg_status"]);
const WRITE_TOOLS = new Set(["write", "edit", "multi_edit", "apply_patch", "patch"]);

// pcp_send：agent 把文件「发回给手机」。两种策略下都放行，理由：
//   1. 手机是本产品的信任锚（L1，只有主人能配对），发文件给手机 ≈ 交给主人，
//      不等于外泄到外部
//   2. 它不增加任何新的读权限 —— agent 本来就能 read 这些文件，pcp_send 只是
//      把「已能读」的东西传出去
//   3. 若每次都弹审批，用户会困惑「我都让它发了还让我点一次」
// 真正的副作用（上传）由 bridge 侧完成，扩展本身只读文件 + 返回标记。
const SEND_TOOLS = new Set(["pcp_send"]);

/** 只读命令白名单（按首词判定；无参数时只读的命令才进这里，如 tee 无参数读 stdin） */
const READ_ONLY_CMDS = new Set([
  "ls", "cat", "head", "tail", "wc", "pwd", "echo", "printf", "which", "whereis",
  "file", "stat", "du", "df", "tree", "grep", "rg", "ag", "find", "fd",
  "sort", "uniq", "cut", "tr", "diff", "cmp", "comm", "jq", "basename",
  "dirname", "realpath", "readlink", "date", "whoami", "hostname", "uname", "tee",
  "true", "false",
]);

/** 只允许查询版本的命令（跑脚本会执行任意代码，必须问） */
const VERSION_ONLY_CMDS = new Set([
  "node", "npm", "pnpm", "yarn", "bun", "python", "python3", "go", "rustc",
  "tsc", "pi", "docker", "git-lfs",
]);

/** git 的只读子命令 */
const READ_ONLY_GIT = new Set([
  "status", "diff", "log", "show", "branch", "rev-parse", "ls-files",
  "blame", "shortlog", "describe", "remote", "tag", "stash", "config",
]);

/** git config 只允许读取 */
function isReadOnlyGit(args: string[]): boolean {
  const sub = args[0];
  if (!sub) return false;
  if (sub === "config") return args.includes("--get") || args.includes("-l") || args.includes("--list");
  if (sub === "stash") return args[1] === "list";
  if (sub === "remote") return args.length === 1 || args[1] === "-v" || args[1] === "show";
  if (sub === "tag") return args.length === 1 || args[1] === "-l" || args[1] === "--list";
  return READ_ONLY_GIT.has(sub);
}

const READ_ONLY_TIMEOUT_MS = 90_000;

/** 读云端下发的审批策略缓存（~/.pi/bridge/approval-mode）；文件缺失/非法返回 null。 */
function readModeFile(): "balanced" | "strict" | "yolo" | null {
  try {
    const f = join(homedir(), ".pi", "bridge", "approval-mode");
    if (!existsSync(f)) return null;
    const raw = readFileSync(f, "utf8").trim();
    return raw === "balanced" || raw === "strict" || raw === "yolo" ? raw : null;
  } catch {
    return null;
  }
}

export default function approvalExtension(pi: any): void {
  const envPolicy = process.env.PCP_APPROVAL_POLICY === "strict" ? "strict" : "balanced";

  pi.on("tool_call", async (event: any, ctx: any) => {
    const toolName = String(event?.toolName ?? "unknown");
    const input = (event?.input ?? {}) as Record<string, unknown>;
    const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : "";

    // 0) 每次调用实时读云端下发的审批策略（yolo 短路）。
    //    权威在云端，本地文件是 bridge 落盘的生效缓存；切换立即生效不重启。
    const mode = readModeFile() ?? envPolicy;
    if (mode === "yolo") return; // 全部放行
    const policy = mode === "strict" ? "strict" : "balanced";

    // 1) 只读工具：直接放行
    if (READ_ONLY_TOOLS.has(toolName)) return;

    // 1.5) 发送工具：放行（见 SEND_TOOLS 注释）
    if (SEND_TOOLS.has(toolName)) return;

    // 2) 工作目录内的写文件：balanced 下放行
    if (WRITE_TOOLS.has(toolName)) {
      const target = typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : "";
      if (policy === "balanced" && target && insideCwd(target, { cwd })) return;
    }

    // 3) shell：bash 与 run_background 同一把尺子（都是"跑一条命令"）。
    //    strict 只放行只读；balanced 额外放行 workspace 内的写（循环体递归判定）。
    if (toolName === "bash" && isAllowedShell(input.command, policy, cwd)) return;
    if (toolName === "run_background" && isAllowedShell(input.command, policy, cwd)) return;

    // 4) 其余一律问人
    if (!ctx?.hasUI) {
      return { block: true, reason: `非交互模式未获批：${toolName}` };
    }

    const allowed = await ctx.ui.confirm(
      `远程审批：${toolName}`,
      summarize(input),
      { timeout: READ_ONLY_TIMEOUT_MS },
    );
    if (!allowed) {
      return { block: true, reason: `用户拒绝或超时未响应：${toolName}` };
    }
    return undefined;
  });
}

// ── 路径判断 ──────────────────────────────────────────────────

/** 目标是否在工作目录（pi 的 cwd = 选定的 workspace）内。 */
function insideCwd(target: string, ctx: { cwd: string }): boolean {
  const cwd = ctx.cwd;
  if (!cwd) return false;
  const abs = isAbsolute(target) ? target : resolve(cwd, target);
  const rel = relative(cwd, abs);
  // 空串表示就是 cwd 本身；以 .. 开头表示跑到外面去了
  if (rel === "") return true;
  return !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

// ── shell 放行判定 ────────────────────────────────────────────

export function isReadOnlyShell(command: unknown): boolean {
  return isAllowedShell(command, "strict", "");
}

/**
 * shell 命令是否放行。strict = 只放行只读；balanced = 只读 + 工作目录内的写。
 *
 * **逐段验证，任何一段不通过即整条拒绝**（早期 bug：只读分支直接 return 首段结果，
 * `echo $(rm -rf /) > a` 这种"首段只读 + 子 shell 删库"会被放行）。
 *
 * 段级递归：cd 跟踪"当前目录"（cd 子目录后的相对路径按新目录判定）；
 * for/while 循环体、( ) 子 shell 都独立递归验证。
 */
export function isAllowedShell(command: unknown, policy: "strict" | "balanced", cwd: string): boolean {
  if (typeof command !== "string") return false;
  const raw = command.trim();
  if (!raw) return false;
  let dir = cwd;
  for (const seg of splitSegments(raw)) {
    if (seg.sub) {
      // 子 shell 独立验证；其内部 cd 不影响外层
      if (!isAllowedShell(seg.text, policy, dir)) return false;
      continue;
    }
    const { clean, targets } = splitRedirects(seg.text);
    if (clean === null) return false; // 含 $( )、反引号、< / << 等
    const words = clean.split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] as string)) i += 1; // 跳过 ENV=xx / i=$((..)) 赋值
    const head = words[i];
    if (!head) continue; // 纯赋值段（i=1）：无副作用
    const args = words.slice(i + 1);

    if (head === "cd") {
      if (args.length !== 1 || !args[0]) return false;
      const abs = resolveDir(args[0], dir);
      if (!abs || !insideCwd(abs, { cwd })) return false;
      dir = abs;
      continue;
    }

    let segOk: boolean;
    if (targets.length === 0) {
      // 无输出重定向：只读白名单（两种策略）
      if (VERSION_ONLY_CMDS.has(head)) {
        segOk = args.some((a) => a === "--version" || a === "-v" || a === "-V");
      } else if (head === "git") {
        if (args[0] === "-C" && args[1]) {
          const d = resolveDir(args[1], dir);
          segOk = !!d && insideCwd(d, { cwd }) && isReadOnlyGit(args.slice(2));
        } else {
          segOk = isReadOnlyGit(args);
        }
      } else if (head === "for" || head === "while") {
        const body = loopBody(words, i);
        segOk = body !== null && isAllowedShell(body, policy, dir);
      } else if (head === "xargs") {
        // xargs 只认 sed（管道前段已由前面各段验证为只读）
        segOk = args[0] === "sed" && checkInPlace(args.slice(1), policy);
      } else if (head === "sed" || head === "perl") {
        if (hasInPlaceFlag(args)) {
          // 原地编辑 = 写：balanced 下文件必须全在 workspace 内
          segOk = policy === "balanced" && inPlaceTargets(args, dir).every((t) => insideCwd(t, { cwd }));
        } else {
          segOk = true; // 无 -i：读文件输出到 stdout，只读
        }
      } else {
        segOk = READ_ONLY_CMDS.has(head);
      }
    } else {
      // 有输出重定向 → 写操作，balanced 下目标（含 cat 的读源）必须全在 workspace 内
      if (policy !== "balanced") {
        segOk = false;
      } else if (head === "echo" || head === "printf" || head === "tee") {
        const t = targets[0];
        segOk = targets.length === 1 && t !== undefined && insideCwd(resolveDir(t, dir) ?? t, { cwd });
      } else if (head === "cat") {
        const files = args.filter((a) => !a.startsWith("-"));
        segOk =
          targets.every((t) => t !== undefined && insideCwd(resolveDir(t, dir) ?? t, { cwd })) &&
          files.every((f) => insideCwd(resolveDir(f, dir) ?? f, { cwd }));
      } else {
        segOk = false;
      }
    }
    if (!segOk) return false;
  }
  return true;
}

/** 解析目录（相对按 base），base 缺失时只认绝对路径。 */
function resolveDir(p: string, base: string): string | null {
  if (isAbsolute(p)) return p;
  return base ? resolve(base, p) : null;
}

/** sed -i / -i.bak / --in-place / perl -pi 等原地标志。 */
function hasInPlaceFlag(args: string[]): boolean {
  return args.some((a) => a === "-i" || a === "--in-place" || /^-i(\.\w+)?$/.test(a) || /^-[a-zA-Z]*i[a-zA-Z]*$/.test(a));
}

/** 原地编辑的文件目标：跳过选项与 -e 后的表达式参数。
 *  sed 的表达式（非 -e 形式）会被当成一个"文件"参与判定 —— 它相对解析后
 * 落在 workspace 内，不影响对真实文件参数的校验。 */
function inPlaceTargets(args: string[], dir: string): string[] {
  const out: string[] = [];
  let skipNext = false; // -e/-E 后第一个参数是表达式
  for (const a of args) {
    if (a === "--") break;
    if (skipNext) { skipNext = false; continue; }
    if (a === "-e" || a === "-E") { skipNext = true; continue; }
    if (a === "-i" || a === "--in-place" || /^-i(\.\w+)?$/.test(a)) continue;
    if (a.startsWith("-")) continue;
    const abs = resolveDir(a, dir);
    if (abs) out.push(abs);
  }
  return out;
}

/** 拆分输出重定向（引号感知）。
 *  放行：> file / >> file（目标收集进 targets）、>/dev/null、2>&1（fd 复制丢弃）。
 *  拒绝（clean=null）：< / <<、&> 合并重定向、$( )、反引号、未闭合引号。
 *  引号内的 > 不是重定向（`sed 's/a > b/c/'` 不受影响）。 */
function splitRedirects(segment: string): { clean: string | null; targets: string[] } {
  // 顶层按 ; 再切一层（for 的 do...done 里就有 ;），逐片处理后用 ; 拼回
  const subs = segment.split(";").map((p) => p.trim()).filter(Boolean);
  const pieces: string[] = [];
  const targets: string[] = [];
  for (const sub of subs) {
    const r = oneSplitRedirects(sub);
    if (r === null) return { clean: null, targets: [] };
    if (r.clean.trim()) pieces.push(r.clean.trim());
    targets.push(...r.targets);
  }
  return { clean: pieces.join("; "), targets };
}

/** 单片（不含顶层 ;）。fd 复制 N>&M 先剥掉（合法丢弃），剩余 &> 在字符循环里判为 &> 拒绝。 */
function oneSplitRedirects(text: string): { clean: string; targets: string[] } | null {
  const targets: string[] = [];
  // N>&M（2>&1 等 fd 复制）与 N>/dev/null 都是丢弃：剥掉。
  // 注意顺序：2>&1 是 `&1`（& 在数字前），先剥 fd 复制再剥 /dev/null
  text = text
    .replace(/\d*>&\d/g, " ")
    .replace(/\d?>\s*\/dev\/null/g, " ");
  let out = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string;
    if (quote) {
      out += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; continue; }
    if (ch === "<") return null; // 输入重定向/heredoc：保守拒绝
    if (ch === "&" && text[i + 1] === ">") return null; // &> 合并重定向（fd 复制已被上面剥掉）
    if (ch === ">") {
      const rest = text.slice(i);
      const m = rest.match(/^(\d?)>(>)?\s*(\S+)/);
      if (!m || m[3] === undefined) return null;
      targets.push(m[3]);
      out += " ";
      i += m[0].length - 1;
      continue;
    }
    out += ch;
  }
  if (quote) return null; // 引号未闭合
  if (/[<>]/.test(out)) return null; // 残留 <
  if (/`|\$\(/.test(out)) return null; // 命令替换/反引号（$((..)) 算术不命中）
  return { clean: out, targets };
}

/** 按 ; && || | 换行与 ( ) 子 shell 切分（引号感知）。
 *  for/while 结构内的 ; 不切（do...done 要完整交给 loopBody 递归判定）；
 *  sub=true 的段是 ( ) 内的完整命令串，由调用方递归验证。 */
function splitSegments(command: string): { text: string; sub: boolean }[] {
  const out: { text: string; sub: boolean }[] = [];
  const stack: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let doDepth = 0; // 未闭合的 do 数
  let pendingLoop = false; // 见到 for/while、还没见到 do
  const noteWord = (w: string): void => {
    if (w === "do") doDepth += 1;
    else if (w === "done") {
      doDepth = Math.max(0, doDepth - 1);
      if (doDepth === 0) pendingLoop = false; // 循环结束
    } else if ((w === "for" || w === "while") && doDepth === 0) pendingLoop = true;
  };
  const flush = (): void => {
    const t = current.trim();
    if (t) out.push({ text: t, sub: stack.length > 0 });
    current = "";
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] as string;
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === "(") {
      if (stack.length === 0) flush();
      stack.push("");
      continue;
    }
    if (ch === ")") {
      const inner = stack.pop();
      if (inner === undefined) return out; // 未闭合：保守
      flush();
      const t = (inner + " " + current).trim();
      if (t) out.push({ text: t, sub: true });
      current = "";
      continue;
    }
    if (stack.length > 0) { stack[stack.length - 1] += ch; continue; }
    if (ch === "&" || ch === "|" || ch === ";" || ch === "\n" || /\s/.test(ch)) {
      // 词边界：current 末尾的完整词参与 do/done/for/while 跟踪
      const m = current.match(/(\S+)$/);
      if (m && m[1] !== undefined) noteWord(m[1]);
      const isSep = ch === "|" || ch === ";" || ch === "\n" || (ch === "&" && command[i + 1] === "&");
      // 注意：单个 & 不是分隔符（fd 复制 2>&1 里的 &，由 splitRedirects 剥掉；
      // 后台执行 & 在脚本命令里罕见，保守保留给后续处理）
      if (isSep && (doDepth > 0 || pendingLoop)) {
        // for/while 结构内：; 保留给 loopBody
        current += ch;
        continue;
      }
      if (isSep) {
        const next = command[i + 1];
        if ((ch === "&" || ch === "|") && next === ch) i += 1;
        flush();
        if (ch === ";") pendingLoop = false; // 循环结构结束后的 ; 复位（done 已把 doDepth 归零）
        continue;
      }
      current += ch; // 普通空白
      continue;
    }
    current += ch;
  }
  flush();
  // 未闭合的子 shell：保守（其内容按子段验证，不会更松）
  for (const inner of stack) if (inner.trim()) out.push({ text: inner.trim(), sub: true });
  return out;
}

/** 取 for/while 的循环体：`for f in A B; do BODY; done`。找不到 do/done 返回 null。
 *  words 来自 splitRedirects 之后的文本，; 是独立词（do/done 前后有空格）。 */
function loopBody(words: string[], start: number): string | null {
  let doPos = -1;
  for (let k = start + 1; k < words.length; k += 1) {
    if (words[k] === "do") { doPos = k; break; }
  }
  if (doPos === -1) return null;
  let depth = 1;
  for (let k = doPos + 1; k < words.length; k += 1) {
    if (words[k] === "do") depth += 1;
    else if (words[k] === "done") {
      depth -= 1;
      if (depth === 0) return words.slice(doPos + 1, k).join(" ");
    }
  }
  return null;
}

/** xargs 喂给 sed 的批量原地编辑：balanced 下带 -i 放行。
 *  参数由管道喂入，无法静态判定文件集 —— 与「直接 sed -i」同一尺度；
 *  管道前段（find/rg 等）已由 isAllowedShell 逐段验证为只读。 */
function checkInPlace(args: string[], policy: "strict" | "balanced"): boolean {
  if (policy !== "balanced") return false;
  if (args[0] === "-n" || args[0] === "--no-edit") return true; // 只读打印
  return hasInPlaceFlag(args);
}

// ── 展示 ──────────────────────────────────────────────────────

function summarize(input: unknown, max = 220): string {
  let text: string;
  try {
    text = JSON.stringify(input);
  } catch {
    text = String(input);
  }
  if (text === undefined) text = "(无参数)";
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}
