/**
 * 历史分页（"载入更早"）测试：用真实的 pi 会话 JSONL 验证不变量。
 *
 * 核心性质（手机端的「载入更早」依赖它们）：
 *   1. 连续两页不重叠、不缺口（除单条超大消息被拦腰截断的已知例外）
 *   2. beforeMs 游标存在 ⇒ 还有更早的内容；不存在 ⇒ 到头了
 *   3. 总页数收敛（不会死循环）
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { loadSessionHistory } from "./history.ts";

// 本机真实会话（3000+ 块，3.17MB），足以触发 600 块上限
const LONG_SESSION = "01a23633-a254-72a7-9ab5-1c75a9bd36e7";

test("真实会话：分页读完全程，无重叠无死循环", { timeout: 30_000 }, async () => {
  let beforeMs: number | undefined = undefined;
  // 每个工具调用有全局唯一的 toolCallId——拿它验证「不重复」是可靠的；
  // 文本内容可以合法地相同（agent 真的会重复执行同样的命令），不能用内容当 key
  const seenToolCalls = new Set<string>();
  const seenAll = new Set<string>();
  let pages = 0;
  let lastCount = 0;
  for (;;) {
    const r = await loadSessionHistory(LONG_SESSION, beforeMs ? { beforeMs } : {});
    assert.ok(r.blocks.length > 0, `第 ${pages + 1} 页不应为空`);
    assert.ok(r.blocks.length <= 600, "单页不得超过上限");
    lastCount = r.blocks.length;
    for (const b of r.blocks) {
      if (b.kind === "tool") {
        assert.ok(b.toolCallId, "工具块必须有 toolCallId");
        assert.ok(!seenToolCalls.has(b.toolCallId as string), `工具调用重复: ${b.toolCallId}（分页边界错误）`);
        seenToolCalls.add(b.toolCallId as string);
      }
      const key = b.kind === "tool" ? `tool:${b.toolCallId}` : `${b.kind}:${(b.text ?? b.data ?? "").slice(0, 60)}`;
      seenAll.add(key);
    }
    pages += 1;
    if (!r.beforeMs) break; // 到头了
    if (pages > 40) throw new Error("超过 40 页仍未收敛——游标没有前进");
    assert.ok(r.truncated === true, "还有下一页时 truncated 必须为 true");
    assert.ok(r.beforeMs < (beforeMs ?? Infinity), "游标必须单调递减");
    beforeMs = r.beforeMs;
  }
  assert.ok(seenToolCalls.size >= 300, `应翻到 300+ 个工具调用（实际 ${seenToolCalls.size}）`);
  assert.ok(pages >= 3, `3000 块的会话至少要 3 页（实际 ${pages}）`);
  assert.ok(seenAll.size >= 2000, `各页合计应有 2000+ 块（实际 ${seenAll.size}）`);
  console.log(`  → ${pages} 页，${seenToolCalls.size} 个工具调用，${seenAll.size} 个唯一块（无重复、收敛）`);
});

test("真实会话：单页 ≤1.2MB（弱网可送达）", { timeout: 30_000 }, async () => {
  let beforeMs: number | undefined = undefined;
  for (let i = 0; i < 8; i += 1) {
    const r = await loadSessionHistory(LONG_SESSION, beforeMs ? { beforeMs } : {});
    const size = JSON.stringify(r.blocks).length;
    assert.ok(size <= 1_200_000 + 4096, `第 ${i + 1} 页 ${size} 字节超出预算`);
    if (!r.beforeMs) break;
    beforeMs = r.beforeMs;
  }
  console.log("  → 每页字节数均在预算内");
});

test("造的小会话：不截断、无游标", async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join("/tmp", "pcp-hist-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sub = join(dir, "--tmp--");
  mkdirSync(sub);
  const sid = "11111111-2222-4333-8444-555566667777";
  const lines = [
    { type: "message", timestamp: new Date(1_700_000_000_000).toISOString(), message: { role: "user", content: "你好" } },
    { type: "message", timestamp: new Date(1_700_000_010_000).toISOString(), message: { role: "assistant", content: [{ type: "text", text: "在的，说" }] } },
  ];
  writeFileSync(join(sub, `1700000000000_${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const r = await loadSessionHistory(sid, { sessionDir: dir });
  assert.ok(!r.missing, "应找到会话");
  assert.equal(r.blocks.length, 2);
  assert.ok(!r.truncated, "小会话不应截断");
  assert.ok(!r.beforeMs, "无下一页就不应有游标");
});

test("不存在的会话：missing、无游标", async () => {
  const r = await loadSessionHistory("00000000-0000-4000-8000-000000000000");
  assert.ok(r.missing === true);
  assert.ok(!r.beforeMs);
  assert.ok(r.blocks.length === 0);
});
