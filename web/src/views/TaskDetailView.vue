<script setup lang="ts">
/**
 * 任务详情：时间线 + 审批 + 继续输入。
 *
 * 这里的输入框语义 = **steer / follow_up**（继续这个任务），
 * 与列表页的「新任务」是两件事，见 protocol/control.md §5。
 */
import { computed, nextTick, onMounted, ref, watch } from "vue";
import MessageBlock from "../components/MessageBlock.vue";
import ToolCard from "../components/ToolCard.vue";
import ImageBlock from "../components/ImageBlock.vue";
import FileBlock from "../components/FileBlock.vue";
import ApprovalSheet from "../components/ApprovalSheet.vue";
import { isTerminal, type TaskView } from "../core/store.ts";
import type { UiRequestPayload } from "@wire";

const props = defineProps<{
  task?: TaskView;
  models: string[];
  bridgeOnline: boolean;
  busy?: boolean;
  error?: string;
}>();

const emit = defineEmits<{
  back: [];
  /** 打开侧滑抽屉（任务列表） */
  menu: [];
  steer: [text: string, mode: "steer" | "follow_up", model?: string];
  refreshModels: [];
  /** 任务压根没跑起来（目录不存在 / pi 起不来）→ 用同一目录重建 */
  recreate: [workspace: string];
  /** 载入更早的历史页（分页游标在 store 里） */
  loadOlder: [];
  cancel: [];
  answer: [approval: UiRequestPayload & { taskId: string }, decision: "approve" | "deny" | { value: unknown }];
}>();

const scroller = ref<HTMLElement | null>(null);
const draft = ref("");
const nextModel = ref("");
watch(() => props.task?.taskId, () => { nextModel.value = ""; });
/** 视口是否贴在底部；只有贴底时才自动跟随新内容 */
const atBottom = ref(true);
/** 用户翻到上面后又来了新内容，用这个提示他 */
const hasNewBelow = ref(false);

const terminal = computed(() => (props.task ? isTerminal(props.task.status) : true));
/** 插话队列（store 的 pendingSteers，pi queue_update 为权威） */
const queue = computed(() => props.task?.pendingSteers ?? []);

// 新插话入队时，若用户贴着底部则随之滚动（和消息流一致）
// 队列自身有滚动：新条目入队时滚到队列底部（最新一条贴着输入栏）
const queueEl = ref<HTMLElement | null>(null);
watch(queue, (list) => {
  if (queueEl.value) queueEl.value.scrollTop = queueEl.value.scrollHeight;
  void list;
});
// 终态任务都能试着续聊：
//   settled / failed / cancelled —— 正常结束，会话仍在磁盘上
//   interrupted（state_lost）—— 电脑重启或断连导致运行状态丢了，但 pi 每写完
//   一条消息就落盘，会话文件是完整的，所以续聊安全（之前一律禁止过于保守）
// 只有「从未真正开始」的两种不能续：not_started / spawn_failed，只能重建。
const resumable = computed(() => {
  const st = props.task?.status;
  const reason = props.task?.exitReason;
  return Boolean(st) && terminal.value && reason !== "not_started" && reason !== "spawn_failed";
});
const canSend = computed(
  () => (!terminal.value || resumable.value) && draft.value.trim().length > 0,
);
/** 中断的任务给一句解释，避免用户以为会话本身坏了 */
const interruptedHint = computed(
  () => props.task?.status === "interrupted" || props.task?.exitReason === "state_lost",
);
/** 这两个退出原因说明任务从未真正开始：续聊无意义，只能重建 */
const canRecreate = computed(() => {
  const reason = props.task?.exitReason;
  return Boolean(props.task?.workspace) && (reason === "not_started" || reason === "spawn_failed");
});
const showJump = computed(() => !atBottom.value);
// 载入更早：翻页时用户正看着中间某条消息，新内容插到顶部后必须把滚动位置补回去，
// 否则视口会突然跳到最顶部（用户正在读的内容没了，很恶心）
let preOlderTop = 0;
let pendingOlder = false;
function onLoadOlder(): void {
  preOlderTop = scroller.value?.scrollTop ?? 0;
  pendingOlder = true;
  emit("loadOlder");
}
watch(
  () => props.task?.blocks.length,
  async (len, oldLen) => {
    if (!pendingOlder) return;
    if (len === undefined || oldLen === undefined || len <= oldLen) return;
    await nextTick();
    pendingOlder = false;
    const node = scroller.value;
    if (!node) return;
    const firstEl = node.querySelector(".timeline > *:not(.headline)") as HTMLElement | null;
    if (!firstEl) return;
    node.scrollTop = preOlderTop + firstEl.getBoundingClientRect().height + 8;
    preOlderTop = 0;
  },
);

const BOTTOM_THRESHOLD_PX = 80;

function measure(): void {
  const node = scroller.value;
  if (!node) return;
  const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
  const bottom = distance < BOTTOM_THRESHOLD_PX;
  atBottom.value = bottom;
  if (bottom) hasNewBelow.value = false;
}

function scrollToBottom(smooth = false): void {
  const node = scroller.value;
  if (!node) return;
  node.scrollTo({ top: node.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  atBottom.value = true;
  hasNewBelow.value = false;
}

/**
 * 跟随新内容。
 *
 * 注意监听的是 **cursor（事件水位）** 而不是 blocks.length：
 * 流式打印是在同一个 block 内追加文本，块数不变，
 * 只监听块数的话"边打边滚"根本不成立（之前的 bug）。
 */
watch(
  () => [props.task?.cursor, props.task?.blocks.length] as const,
  async () => {
    await nextTick();
    if (atBottom.value) {
      scrollToBottom();
    } else {
      hasNewBelow.value = true;
    }
  },
);

// 打开任务时直接落到最新位置
watch(
  () => props.task?.taskId,
  async () => {
    await nextTick();
    atBottom.value = true;
    scrollToBottom();
  },
);

onMounted(async () => {
  await nextTick();
  scrollToBottom();
});

/**
 * 空内容时的文案。
 * 不能一律写"等待输出…"——任务已经结束了却还显示等待，会让人以为还在跑。
 */
function emptyHint(task: TaskView): string {
  if (!isTerminal(task.status)) return "等待输出…";
  // 交接来的任务内容在电脑磁盘上，手机这边是空的：这时空白不代表「没有输出」，
  // 而是历史还没取回来。链路抖动（实测这台 Mac 到云端每分钟都在断）会让取回
  // 失败并自动重试，必须把这件事说出来，否则就是个说不清的黑屏。
  if (!task.historyLoaded && (task.handoff || task.cursor > 0)) {
    return "正在从电脑读取历史…（链路不稳定时会自动重试）";
  }
  if (task.exitReason === "not_started") {
    return "任务没有开始。请在任务列表刷新工作目录后，重新创建任务。";
  }
  if (task.exitReason === "spawn_failed") {
    return "电脑未能启动 pi。请确认工作目录仍存在，再重新创建任务。";
  }
  if (task.exitReason === "state_lost") {
    return "任务中途与电脑失联，最终状态未同步。";
  }
  if (task.status === "failed") return "任务失败了，没有产生输出。";
  if (task.status === "cancelled") return "任务已取消。";
  return "这次任务没有产生输出。";
}

function shortModel(model: string): string {
  const slash = model.lastIndexOf("/");
  return slash >= 0 ? model.slice(slash + 1) : model;
}

function shortPath(path: string): string {
  if (!path) return "";
  const parts = path.split("/").filter(Boolean);
  return parts.slice(-2).join("/");
}

function send(): void {
  // Enter 键绕过按钮的 disabled，这里必须自己拦住重复发送
  if (props.busy || !canSend.value) return;
  // 还在跑 → steer（插话）；已结束 → follow_up（续接会话）
  emit("steer", draft.value.trim(), terminal.value ? "follow_up" : "steer",
    resumable.value ? nextModel.value || undefined : undefined);
  draft.value = "";
}
</script>

<template>
  <div class="detail">
    <!-- 顶栏：任务标题 + 目录（模仿 Workbuddy 详情页 header 的信息密度） -->
    <div class="detail-header">
      <button class="menu" aria-label="任务列表" @click="emit('menu')">☰</button>
      <button class="back" @click="emit('back')">←</button>
      <div class="dh-main">
        <div class="dh-title" :title="props.task?.title">{{ props.task?.title ?? "…" }}</div>
        <div v-if="props.task?.workspace" class="dh-dir muted mono" :title="props.task.workspace">
          {{ shortPath(props.task.workspace) }}
        </div>
      </div>
    </div>

    <div ref="scroller" class="timeline" @scroll.passive="measure">
      <p v-if="!props.task" class="muted center">任务不存在或尚未同步</p>
      <template v-else>
        <div class="headline">
          <div class="sub muted">
            <span class="pill" :data-status="props.task.status">{{ props.task.status }}</span>
            <span v-if="props.task.isolation === 'worktree'" class="pill">worktree</span>
            <span v-if="props.task.model" class="task-model">模型 <code>{{ props.task.model }}</code></span>
          </div>
        </div>

        <template v-for="(block, index) in props.task.blocks" :key="index">
          <ToolCard v-if="block.kind === 'tool'" :block="block" />
          <MessageBlock
            v-else-if="block.kind === 'text' || block.kind === 'user' || block.kind === 'thinking'"
            :kind="block.kind"
            :text="block.text"
            :optimistic="block.kind === 'user' ? block.optimistic : undefined"
          />
          <ImageBlock
            v-else-if="block.kind === 'image'"
            kind="image"
            :data="block.data"
            :mimeType="block.mimeType"
          />
          <ImageBlock
            v-else-if="block.kind === 'blobImage'"
            kind="blobImage"
            :blobId="block.blobId"
            :mimeType="block.mimeType"
            :name="block.name"
          />
          <FileBlock v-else-if="block.kind === 'file'" :block="block" />
        </template>

        <div
          v-if="props.task.historyTruncated && props.task.blocks.length > 0"
          class="truncated-hint"
        >
          <p class="muted">仅显示最近的内容（更早的记录仍在电脑上的会话文件里）</p>
          <button
            class="load-older"
            :disabled="!props.task.historyBeforeMs || props.task.historyMorePending"
            @click="onLoadOlder"
          >
            {{ props.task.historyMorePending ? "正在载入…" : "⬆ 载入更早" }}
          </button>
        </div>

        <p v-if="props.task.blocks.length === 0" class="muted center">
          {{ emptyHint(props.task) }}
        </p>

        <!-- 从没跑起来的任务：给一条可操作的路，而不是只让人回列表手动重建 -->
        <button
          v-if="canRecreate"
          class="recreate"
          :disabled="props.busy"
          @click="emit('recreate', props.task.workspace)"
        >
          <span class="recreate-title">用这个目录重新创建任务</span>
          <span class="recreate-sub">目录若已改名或删除，请在列表里重新选择</span>
        </button>

        <div v-if="props.task.exitReason && terminal" class="exit muted">
          <template v-if="interruptedHint">
            任务被中断（电脑端重启或连接断开，运行状态没来得及同步）。
            会话内容仍在电脑上，直接在下面继续对话即可。
          </template>
          <template v-else>结束原因：{{ props.task.exitReason }}</template>
        </div>
      </template>
    </div>

    <div class="composer-dock">
    <button v-if="showJump" class="jump" @click="scrollToBottom(true)">
      ↓ 回到最新<template v-if="hasNewBelow"> · 有新内容</template>
    </button>

    <!-- 插话队列：固定在底部输入栏上方（独立于滚动区与操作栏），
         有新插话时自动滚动进视野 -->
    <div v-if="queue.length > 0" ref="queueEl" class="steer-queue">
      <div class="steer-label">
        ⌨ 待插入 {{ queue.length }} 条
        <span v-if="!terminal" class="muted">· 当前回合结束后依次生效</span>
      </div>
      <div v-for="(item, i) in queue" :key="i" class="steer-item">
        <span class="steer-dot" />{{ item }}
      </div>
    </div>

    <footer class="chat-composer">
      <textarea
        v-model="draft"
        rows="1"
        :disabled="!resumable && terminal"
        :placeholder="
          !terminal
            ? '发消息…'
            : resumable
              ? '继续对话（同一个会话，不新建任务）'
              : '任务已结束'
        "
        @keydown.enter.exact.prevent="send"
      />
      <div class="composer-bar">
        <!-- 模型选择内嵌：发送前就选好下一轮用什么模型 -->
        <select
          v-if="props.task"
          class="model-chip"
          v-model="nextModel"
          :disabled="props.busy || !props.bridgeOnline || (terminal && !resumable)"
        >
          <option value="">{{ props.task.model ? shortModel(props.task.model) : "模型" }}</option>
          <option v-for="model in props.models" :key="model" :value="model">{{ shortModel(model) }}</option>
        </select>
        <button
          v-if="props.models.length === 0"
          type="button"
          class="model-refresh"
          :disabled="props.busy || !props.bridgeOnline"
          title="重新获取模型列表"
          @click="emit('refreshModels')"
        >⟳</button>
        <div class="spacer" />
        <!-- 运行中：停止按钮常驻（替代原来单独的中断按钮） -->
        <button
          v-if="!terminal"
          class="stop"
          :disabled="props.busy"
          title="中断任务"
          @click="emit('cancel')"
        >⏹</button>
        <button class="primary send" :disabled="!canSend || props.busy" @click="send">发送</button>
      </div>
    </footer>
    </div>

    <p v-if="props.error" class="error">{{ props.error }}</p>

    <ApprovalSheet
      v-if="props.task?.pendingApproval"
      :approval="props.task.pendingApproval"
      :busy="props.busy"
      @decide="(decision) => emit('answer', props.task!.pendingApproval!, decision)"
    />
  </div>
</template>

<style scoped>.detail { position: relative; display: flex; flex-direction: column; height: 100%; }

.composer-dock { position: relative; flex: 0 0 auto; }
.model-hint { margin: 0; padding: 0 12px 6px; font-size: 11px; }
.timeline {
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  padding: 14px 14px 8px;
  -webkit-overflow-scrolling: touch;
}

.headline h2 { font-size: 16px; margin: 0 0 6px; }

/* 顶栏 */
.detail-header {
  display: flex; align-items: center; gap: 8px;
  padding: calc(8px + env(safe-area-inset-top)) 12px 8px;
  border-bottom: 1px solid var(--line);
  background: var(--bg);
  flex: 0 0 auto;
}
.detail-header .menu {
  flex: 0 0 auto; width: 32px; height: 32px; padding: 0;
  border: 1px solid var(--line); border-radius: var(--radius);
  background: var(--bg-soft); font-size: 15px; line-height: 1;
}
.detail-header .back {
  flex: 0 0 auto; width: 32px; height: 32px;
  border: 1px solid var(--line); border-radius: 50%;
  background: var(--bg-soft); font-size: 16px; line-height: 1;
}
.dh-main { min-width: 0; flex: 1; }
.dh-title {
  font-size: 14px; font-weight: 600;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dh-dir { font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.task-model { font-size: 11px; overflow-wrap: anywhere; }
.truncated-hint {
  margin: 18px 0 8px;
  padding-top: 12px;
  border-top: 1px dashed var(--line);
}
.truncated-hint p { margin: 0 0 10px; }
.load-older {
  width: 100%;
  padding: 9px;
  font-size: 13px;
  color: var(--fg-dim);
  background: transparent;
  border: 1px solid var(--line);
  border-radius: 8px;
  cursor: pointer;
}
.load-older:hover:not(:disabled) { border-color: var(--accent); color: var(--fg); }
.load-older:disabled { opacity: 0.55; cursor: default; }
.chat-composer { display: flex; flex-direction: column; gap: 6px; }
.composer-bar { display: flex; align-items: center; gap: 8px; }
.composer-bar .spacer { flex: 1; }
.model-chip {
  max-width: 46%; min-width: 0;
  font-size: 12px; padding: 6px 8px;
  border: 1px solid var(--line); border-radius: var(--radius);
  background: var(--bg-soft); color: var(--fg);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.stop {
  flex: 0 0 auto; width: 40px; height: 40px; border-radius: 50%;
  border: 1px solid var(--err); background: var(--bg-soft); color: var(--err);
  font-size: 16px; line-height: 1;
}
.send { flex: 0 0 auto; padding: 8px 18px; }
.model-refresh {
  flex: 0 0 auto; width: 30px; height: 30px; border-radius: 50%;
  border: 1px solid var(--line); background: var(--bg-soft); font-size: 13px;
}
.task-model { margin: 0 0 10px; font-size: 12px; overflow-wrap: anywhere; }
.headline .sub { display: flex; align-items: center; gap: 8px; font-size: 12px; margin-bottom: 10px; flex-wrap: wrap; }

.center { text-align: center; color: var(--fg-dim); font-size: 13px; padding: 24px 0; }
.truncated-hint {
  margin: 0 0 10px;
  padding: 7px 10px;
  font-size: 12px;
  border: 1px dashed var(--line);
  border-radius: var(--radius);
  text-align: center;
}
.exit { font-size: 12px; padding: 10px 0; }

footer {
  display: flex;
  gap: 8px;
  align-items: flex-end;
  padding: 10px 12px calc(10px + env(safe-area-inset-bottom));
  border-top: 1px solid var(--line);
  background: var(--bg-soft);
}
footer textarea { flex: 1; max-height: 96px; font-size: 14px; }
footer button { flex: 0 0 auto; padding: 10px 14px; }

.error { color: var(--err); font-size: 12px; padding: 0 14px 8px; margin: 0; }

/* 翻上去之后才出现；贴在右下、输入框之上 */
.jump {
  position: absolute;
  right: 14px;
  bottom: calc(100% + 8px);
  padding: 8px 14px;
  border-radius: 999px;
  font-size: 12px;
  background: var(--bg-raise);
  border: 1px solid var(--line);
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
  color: var(--fg);
  z-index: 10;
}

/* 固定区：timeline 之外、footer 之上，不随消息流滚动 */
.steer-queue {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 12px;
  border-top: 1px solid var(--line);
  background: #111a26;
  max-height: 34vh;
  overflow-y: auto;
}
.steer-label { font-size: 11px; color: var(--accent); }
.steer-item {
  font-size: 12.5px;
  line-height: 1.5;
  display: flex;
  gap: 6px;
  align-items: flex-start;
  word-break: break-word;
}
.steer-dot {
  flex: 0 0 6px;
  width: 6px; height: 6px;
  border-radius: 50%;
  background: var(--accent);
  margin-top: 7px;
  animation: steer-pulse 1.2s ease-in-out infinite;
}
@keyframes steer-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
.recreate {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 100%;
  margin: 14px 0 4px;
  padding: 11px 14px;
  text-align: left;
  border: 1px solid var(--accent);
  border-radius: var(--radius);
  background: #0e1a29;
  color: var(--fg);
  cursor: pointer;
}
.recreate:hover { background: #12233a; }
.recreate:disabled { opacity: 0.5; cursor: not-allowed; }
.recreate-title { font-size: 13.5px; font-weight: 600; color: var(--accent); }
.recreate-sub { font-size: 11.5px; color: var(--fg-dim); }
</style>
