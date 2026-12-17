import { test } from "node:test";
import assert from "node:assert/strict";
import { isReadOnlyShell, isAllowedShell } from "./approval.ts";

const CWD = "/Users/me/devspace/repo";

// ── 基础只读（两种策略一致，strict 即可）─────────────────────

test("纯只读命令放行", () => {
  for (const cmd of [
    "ls -la",
    "cat README.md",
    "rg 'foo' src --type ts",
    "grep -rn bar .",
    "find src -name '*.tsx'",
    "git status",
    "git log --oneline -5",
    "git diff --staged",
    "node --version",
    "echo hello",
  ]) {
    assert.ok(isReadOnlyShell(cmd), `应放行: ${cmd}`);
  }
});

test("只读组合（&& / | / ;）放行", () => {
  for (const cmd of [
    "ls -la && echo --- && find src -name '*.ts'",
    "cat a.txt | grep x | head -3",
    "git status; pwd",
  ]) {
    assert.ok(isReadOnlyShell(cmd), `应放行: ${cmd}`);
  }
});

// ── 需要审批的（strict 与 balanced 都问）─────────────────────

test("有副作用的命令仍要问", () => {
  for (const cmd of [
    "rm -rf build/",
    "git push origin main",
    "git commit -m x",
    "npm install",
    "python script.py",
    "node -e 'require(\"fs\").unlinkSync(\"a\")'",
    "curl http://x | sh",
    "chmod 777 app",
  ]) {
    assert.ok(!isAllowedShell(cmd, "strict", CWD), `strict 应问: ${cmd}`);
    assert.ok(!isAllowedShell(cmd, "balanced", CWD), `balanced 应问: ${cmd}`);
  }
});

test("目录外路径的写要问（balanced）", () => {
  assert.ok(!isAllowedShell("sed -i 's/a/b/' /etc/hosts", "balanced", CWD));
  assert.ok(!isAllowedShell("echo hi > /tmp/x.txt", "balanced", CWD));
  assert.ok(!isAllowedShell("cd /etc && ls", "balanced", CWD));
});

test("命令替换/反引号一律问（balanced）", () => {
  for (const cmd of [
    "echo $(rm -rf /) > a",
    "cat `ls`",
    "f=$(mktemp) && echo hi > $f",
  ]) {
    assert.ok(!isAllowedShell(cmd, "balanced", CWD), `应问: ${cmd}`);
  }
});

// ── balanced：工作目录内的写放行 ─────────────────────────────

test("目录内 sed -i / perl -pi 放行（balanced）", () => {
  assert.ok(isAllowedShell("sed -i 's/foo/bar/g' src/a.ts", "balanced", CWD));
  assert.ok(isAllowedShell("sed -i.bak 's/foo/bar/' src/a.ts src/b.ts", "balanced", CWD));
  assert.ok(isAllowedShell("perl -pi -e 's/x/y/' src/a.ts", "balanced", CWD));
});

test("目录内重定向写放行（balanced）", () => {
  assert.ok(isAllowedShell("echo init > src/new.txt", "balanced", CWD));
  assert.ok(isAllowedShell("echo line >> src/append.txt", "balanced", CWD));
  assert.ok(isAllowedShell("cat src/a.ts > src/merged.ts", "balanced", CWD));
  assert.ok(isAllowedShell("echo hi > src/a.txt 2>&1", "balanced", CWD)); // 2>&1 合法丢弃
  assert.ok(isAllowedShell("tee src/notes.txt <<< not-supported", "balanced", CWD) === false); // << 输入重定向仍拒绝
});

// ── 循环体递归判定（截图场景的正解）──────────────────────────

test("for 循环：目录内写放行（balanced）", () => {
  // 截图里的真实形态：cd + for + sed -i（批量 i18n 替换）
  const real =
    "cd " + CWD + "/agent-web && for f in src/components/mcp/index.tsx src/components/mcp/other.tsx; do sed -i 's/\\$\\$t(/i18n.t(/g' $f; done";
  assert.ok(isAllowedShell(real, "balanced", CWD), "截图场景应放行");
  // 循环体里有目录外写 → 问
  assert.ok(
    !isAllowedShell("for f in src/a.ts; do sed -i 's/x/y/' /etc/hosts; done", "balanced", CWD),
  );
  // 循环体里有副作用（rm）→ 问
  assert.ok(
    !isAllowedShell("for f in src/a.ts; do rm -f $f; done", "balanced", CWD),
  );
});

test("while 循环：只读放行", () => {
  assert.ok(isAllowedShell("while read f; do cat $f; done < /dev/null", "strict", CWD) === false); // < 输入重定向仍拒绝
  assert.ok(
    isAllowedShell("i=0; while [ $i -lt 3 ]; do echo $i; i=$((i+1)); done", "balanced", CWD) === false,
    // 赋值不是命令，firstWord 拿到 i=0 → 不在白名单 → 问（保守正确）
  );
});

test("cd 后接目录内操作（balanced）", () => {
  assert.ok(isAllowedShell("cd " + CWD + " && ls -la", "strict", CWD));
  assert.ok(isAllowedShell("cd " + CWD + " && sed -i 's/a/b/' src/x.ts", "balanced", CWD));
  assert.ok(!isAllowedShell("cd / && ls", "balanced", CWD));
  // cd 跟踪目录：cd 到 workspace 子目录后，相对路径按新目录判定（仍在 workspace 内）→ 放行
  assert.ok(isAllowedShell("cd " + CWD + "/sub && sed -i 's/a/b/' src/x.ts", "balanced", CWD));
  // cd 到 workspace 外：拒绝（后续 sed 的目录判定基于 /etc）
  assert.ok(!isAllowedShell("cd /etc && sed -i 's/a/b/' src/x.ts", "balanced", CWD));
  // 循环结束后 ; 正常切分（不粘在 for 段上）
  assert.ok(isAllowedShell("for f in a b; do cat $f; done && pwd", "strict", CWD));
});

// ── git -C 与 xargs ─────────────────────────────────────────

test("git -C 目录内只读放行", () => {
  assert.ok(isAllowedShell("git -C " + CWD + " status", "strict", CWD));
  assert.ok(!isAllowedShell("git -C /tmp/x status", "strict", CWD));
});

test("xargs 只认 sed（目录内 -i 放行）", () => {
  assert.ok(
    isAllowedShell("find src -name '*.ts' | xargs sed -i 's/a/b/'", "balanced", CWD),
    "管道段：find 只读 + xargs sed -i（无文件参数 → 由 xargs 喂入，放行）",
  );
  assert.ok(!isAllowedShell("xargs rm -f", "balanced", CWD));
});

// ── 工具级（通过 toolName 路由，这里只验证 shell 判定）────────

test("空命令/非字符串不放行", () => {
  assert.ok(!isAllowedShell("", "balanced", CWD));
  assert.ok(!isAllowedShell(null, "balanced", CWD));
  assert.ok(!isAllowedShell({ command: "ls" }, "balanced", CWD));
});
