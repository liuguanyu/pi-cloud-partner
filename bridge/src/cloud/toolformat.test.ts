/**
 * 工具块格式化的一致性测试。
 *
 * 实时流走 web/src/core/toolformat.ts，历史回放走 bridge/src/cloud/toolformat.ts
 * ——两份实现必须给出完全一样的文本，否则用户会看到"刷新前后同一次调用长得
 * 不一样"。这里同时 import 两边，跑同一批样本比对输出。
 *
 * 跑法：cd bridge && node --test src/cloud/toolformat.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import * as bridge from "./toolformat.ts";
// 跨包相对引用：只在这条测试里用，web 侧不反向依赖 bridge
import * as web from "../../../web/src/core/toolformat.ts";

const SAMPLES: Array<{ name: string; tool: string; args: unknown; result?: unknown; isError?: boolean }> = [
  { name: "bash 命令", tool: "bash", args: { command: "npm run test -- --watch=false" } },
  {
    name: "read 路径",
    tool: "read",
    args: { path: "/Users/x/src/app.ts", offset: 10, limit: 40 },
  },
  {
    name: "write 内容",
    tool: "write",
    args: { path: "/tmp/a.ts", content: "export const a = 1;\n", mode: "overwrite" },
  },
  {
    name: "grep",
    tool: "grep",
    args: { pattern: "approval", path: "/Users/x", glob: "*.ts" },
  },
  {
    name: "bash 成功",
    tool: "bash",
    args: { command: "echo hi" },
    result: {
      content: [{ type: "text", text: "hi\n" }],
      structuredContent: { output: "hi\n", exit_code: 0, truncated: false },
    },
  },
  {
    name: "bash 失败",
    tool: "bash",
    args: { command: "foo" },
    result: {
      content: [{ type: "text", text: "bash: foo: command not found" }],
      structuredContent: { exit_code: 127 },
    },
    isError: true,
  },
  {
    name: "含图片",
    tool: "read",
    args: { path: "/tmp/a.png" },
    result: { content: [{ type: "text", text: "screenshot" }, { type: "image", data: "..." }] },
  },
  { name: "未知工具", tool: "weird", args: { alpha: 1, beta: { nested: [1, 2] } } },
  { name: "字符串参数", tool: "bash", args: "-la /tmp" },
];

test("web 与 bridge 的参数格式化完全一致", () => {
  for (const sample of SAMPLES) {
    assert.equal(
      web.formatToolArgs(sample.tool, sample.args),
      bridge.formatToolArgs(sample.tool, sample.args),
      `参数不一致：${sample.name}`,
    );
  }
});

test("web 与 bridge 的结果格式化完全一致", () => {
  for (const sample of SAMPLES) {
    if (sample.result === undefined) continue;
    assert.equal(
      web.formatToolResult(sample.result, sample.isError),
      bridge.formatToolResult(sample.result, sample.isError),
      `结果不一致：${sample.name}`,
    );
  }
});

test("bash 参数只显示命令本身", () => {
  assert.equal(bridge.formatToolArgs("bash", { command: "ls -la", cwd: "/tmp" }), "ls -la");
});

test("文件工具先给路径", () => {
  const text = bridge.formatToolArgs("read", { path: "/tmp/a.ts", offset: 3 });
  assert.equal(text.split("\n")[0], "/tmp/a.ts");
  assert.match(text, /"offset": 3/);
});

test("退出码与截断标记", () => {
  const text = bridge.formatToolResult({ structuredContent: { output: "boom", exit_code: 2, truncated: true } });
  assert.match(text, /boom/);
  assert.match(text, /\[exit 2\]/);
  assert.match(text, /\[输出已截断\]/);
});

test("超长结果带截断说明而不是静默丢弃", () => {
  const text = bridge.formatToolResult({ content: [{ type: "text", text: "x".repeat(9000) }] });
  assert.match(text, /已截断，共 9000 字符/);
});

test("没有任何文本时退回 JSON 而不是空白", () => {
  const text = bridge.formatToolResult({ details: { pcpSend: { path: "/tmp/x.md" } } });
  assert.match(text, /pcpSend/);
});
