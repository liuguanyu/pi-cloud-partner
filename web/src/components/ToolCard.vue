<script setup lang="ts">
/**
 * 工具调用卡片。折叠态只显示「工具名 + 状态」，展开看参数与结果。
 * 纯展示，不决定审批（审批是 ApprovalSheet 的职责）。
 */
import { computed } from "vue";

const props = defineProps<{
  block: {
    toolCallId: string;
    toolName: string;
    argsText: string;
    resultText?: string;
    isError?: boolean;
    durationMs?: number;
    done: boolean;
  };
}>();

const label = computed(() => props.block.toolName || "tool");
const state = computed(() => {
  if (!props.block.done) return "运行中";
  if (props.block.isError) return "失败";
  return props.block.durationMs !== undefined ? `${props.block.durationMs}ms` : "完成";
});
/**
 * 摘要行里的一行预览：折叠时也能看出这个工具到底在干什么。
 *
 * 之前折叠态只有「bash 运行中」，几行卡片长得一模一样（实测反馈让人看不出
 * 在跑什么）。取参数第一行即可，bash 就是命令本身。
 */
const preview = computed(() => {
  const first = (props.block.argsText ?? "").split("\n").find((line) => line.trim().length > 0);
  if (!first) return "";
  const trimmed = first.trim();
  return trimmed.length > 90 ? `${trimmed.slice(0, 90)}…` : trimmed;
});
</script>

<!-- 运行中的工具自动展开（能看见实时输出），结束后默认折叠（正文保持连续） -->
<template>
  <details
    class="tool"
    :data-error="props.block.isError ? 'true' : 'false'"
    :open="props.block.done ? undefined : true"
  >
    <summary>
      <span class="name mono">{{ label }}</span>
      <span v-if="preview" class="preview mono">{{ preview }}</span>
      <span class="state">{{ state }}</span>
    </summary>
    <div class="section">
      <div class="label">参数</div>
      <pre class="mono">{{ props.block.argsText || "(空)" }}</pre>
    </div>
    <div v-if="props.block.resultText" class="section">
      <div class="label">结果</div>
      <pre class="mono">{{ props.block.resultText }}</pre>
    </div>
  </details>
</template>

<style scoped>
.tool {
  margin: 8px 0;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--bg-soft);
  overflow: hidden;
}
.tool[data-error="true"] { border-color: #4a2224; }

summary {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  cursor: pointer;
  font-size: 13px;
  list-style: none;
}
summary::marker { content: ""; }
.name { color: var(--accent); flex: 0 0 auto; }
/* 折叠时显示参数预览，展开后让位给完整内容 */
.preview {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  color: var(--fg-dim);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
details[open] .preview { display: none; }
.state { margin-left: auto; color: var(--fg-dim); font-size: 12px; flex: 0 0 auto; }
.tool[data-error="true"] .state { color: var(--err); }

.section { padding: 0 12px 10px; }
.label { font-size: 11px; color: var(--fg-dim); margin: 4px 0; }
pre {
  margin: 0;
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--fg-dim);
  max-height: 220px;
  overflow: auto;
}
</style>
