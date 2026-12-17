<script setup lang="ts">
/**
 * 任务详情：时间线 + 审批 + 继续输入。
 *
 * 这里的输入框语义 = **steer / follow_up**（继续这个任务），
 * 与列表页的「新任务」是两件事，见 protocol/control.md §5。
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useDraft } from "../composables/useDraft.ts";
import { useSpeechInput } from "../composables/useSpeechInput.ts";
import type { BlobRef, TaskInput } from "../core/api.ts";
import type { UserBlock } from "../core/store.ts";
import { groupTools, toolSummary } from "../core/groupTools.ts";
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
  pairId?: string;
  upload: (file: File, progress?: (n: number) => void) => Promise<BlobRef>;
  bridgeOnline: boolean;
  connected: boolean;
  busy?: boolean;
  error?: string;
  /** 当前控制哪台 PC（详情顶栏展示，multi-device §8.3） */
  deviceName?: string;
}>();

const emit = defineEmits<{
  back: [];
  /** 打开侧滑抽屉（任务列表） */
  menu: [];
  connection: [];
  steer: [input: TaskInput];
  refreshModels: [];
  /** 任务压根没跑起来（目录不存在 / pi 起不来）→ 用同一目录重建 */
  recreate: [workspace: string];
  /** 载入更早的历史页（分页游标在 store 里） */
  loadOlder: [];
  cancel: [];
  answer: [approval: UiRequestPayload & { taskId: string }, decision: "approve" | "deny" | { value: unknown }];
}>();

const scroller = ref<HTMLElement | null>(null);
const { draft, textarea, add, remove, start, clear } = useDraft(
  computed(() => props.pairId + "." + props.task?.taskId), props.upload,
);

// 语音输入：识别结果追加到输入框（不自动发送，留编辑机会）。
// 识别期间用户可能手动改了输入框，用「追加」而非「覆盖」避免吃掉手打内容。
const speech = useSpeechInput({
  onFinal: (text) => {
    const cur = draft.value.text;
    draft.value.text = cur ? cur.replace(/\s+$/, "") + " " + text : text;
  },
});

const touch = matchMedia("(pointer: coarse)").matches;
const filePicker = ref<HTMLInputElement>();
const rows = computed(() => groupTools(props.task?.blocks ?? [], props.task?.prependedCount));
const deliveryText = {sending:"发送中…", cloud:"云端已接收", received:"电脑已接收", accepted:"✓ pi 已接收", failed:"发送失败", unknown:"结果待确认"};
function pick(event: Event) {
  const input = event.target as HTMLInputElement;
  add(input.files);
  input.value = "";
}
function pasted(event: ClipboardEvent) {
  const files = event.clipboardData?.files;
  if (files?.length) {
    if (!event.clipboardData?.getData("text/plain")) event.preventDefault();
    add(files);
  }
}
const nextModel = ref("");
// 选项表示「下一轮」意图：运行中也可以预选，任务结束、发下一条 follow_up 时生效。
// 只在「切换到另一个任务」时清空；同一任务 running→settled 的状态变化要保留预选，
// 否则「运行中选好下一轮模型」这个核心诉求会被状态翻转清掉。
watch(() => props.task?.taskId, () => { nextModel.value = ""; });
const modelOptions = computed(() => props.models.filter(m => m !== props.task?.model));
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
  () => (!terminal.value || resumable.value) && !!props.task &&
    !!(draft.value.text.trim() || draft.value.files.length) && draft.value.files.every(f => f.blob),
);
/** 能否预选「下一轮模型」：运行中（本轮未完，下一条 follow_up 生效）或可续聊时。
 *  与 canSend 的可用条件一致（not_started/spawn_failed 无法续聊，选了也没用）。 */
const canPickNextModel = computed(() => !terminal.value || resumable.value);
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
// 一次上滑只请求一页，离开顶部后再允许触发。
let topArmed = false;
function reachTop(): void {
  const task = props.task;
  if (!topArmed || !task?.historyBeforeMs || task.historyMorePending || !terminal.value || !props.bridgeOnline) return;
  topArmed = false;
  emit("loadOlder");
}

const BOTTOM_THRESHOLD_PX = 80;

function measure(): void {
  const node = scroller.value;
  if (!node) return;
  if (node.scrollTop > 32) topArmed = true;
  else if (node.scrollTop <= 2) reachTop();
  const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
  const bottom = distance < BOTTOM_THRESHOLD_PX;
  atBottom.value = bottom;
  if (bottom) hasNewBelow.value = false;
}

function scrollToBottom(smooth = false): void {
  const node = scroller.value;
  if (!node) return;
  node.scrollTo({ top: node.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  if (node.scrollHeight > node.clientHeight) topArmed = true;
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
  [() => props.task?.cursor, () => props.task?.blocks.length, () => props.task?.prependedCount],
  async ([, , count], [, , previous]) => {
    const node = scroller.value;
    if (!node) return;
    // Vue 更新 DOM 前再读取位置，等待网络期间用户仍可滚动。
    const prepended = (count ?? 0) > (previous ?? 0);
    const fromBottom = node.scrollHeight - Math.max(0, node.scrollTop);
    await nextTick();
    if (node !== scroller.value) return;
    if (prepended) {
      node.scrollTop = node.scrollHeight - fromBottom;
      measure();
    } else if (atBottom.value) {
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
    topArmed = false;
    atBottom.value = true;
    scrollToBottom();
  },
);

onMounted(async () => {
  await nextTick();
  scrollToBottom();
});

/** working 的点数：1→2→…→6→1 循环（到 6 直接跳回 1），任务运行中时驱动，结束即停 */
let dotTimer: number | undefined;
const dotCount = ref(1);
function startDots() {
  if (dotTimer !== undefined) return;
  dotTimer = window.setInterval(() => {
    dotCount.value = (dotCount.value % 6) + 1;
  }, 220);
}
function stopDots() {
  if (dotTimer === undefined) return;
  window.clearInterval(dotTimer);
  dotTimer = undefined;
  dotCount.value = 1;
}
watch(() => !terminal.value && !!props.task, on => on ? startDots() : stopDots(), { immediate: true });
onBeforeUnmount(stopDots);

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

function shortPath(path: string): string {
  if (!path) return "";
  const parts = path.split("/").filter(Boolean);
  return parts.slice(-2).join("/");
}

function send(): void {
  // Enter 键绕过按钮的 disabled，这里必须自己拦住重复发送
  if (props.busy || !canSend.value) return;
  const blobs = draft.value.files.map(f => f.blob!);
  emit("steer", {
    messageId: crypto.randomUUID().replaceAll("-", ""),
    text: draft.value.text.trim() || "请查看附件。",
    mode: terminal.value ? "follow_up" : "steer",
    model: resumable.value ? nextModel.value || undefined : undefined,
    blobs: blobs.length ? blobs : undefined,
  });
  clear();
}
function resend(block: UserBlock) {
  if (!block.input || block.delivery === "accepted") return;
  const input = {...block.input};
  if (block.delivery === "failed" && terminal.value && input.mode === "steer") input.mode = "follow_up";
  emit("steer", input);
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
        <div v-if="props.deviceName || props.task?.workspace" class="dh-sub">
          <span v-if="props.deviceName" class="dh-device muted">{{ props.deviceName }}</span>
          <template v-if="props.deviceName && props.task?.workspace"><span class="muted">·</span></template>
          <span v-if="props.task?.workspace" class="dh-dir muted mono" :title="props.task.workspace">{{ shortPath(props.task.workspace) }}</span>
        </div>
      </div>
      <button class="connection" aria-label="连接与通知" @click="emit('connection')">
        <span class="dot" :data-on="connected" /> {{connected ? '在线' : '检查连接'}}
      </button>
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

        <div v-if="props.task.historyBeforeMs && terminal" class="older muted" role="status">
          <span v-if="props.task.historyMorePending">正在载入更早的消息…</span>
          <span v-else-if="!props.bridgeOnline">电脑离线，暂时无法读取历史</span>
          <button v-else @click="emit('loadOlder')">加载更早的消息</button>
        </div>
        <template v-for="{block,key} in rows" :key="key">
          <details v-if="block.kind === 'tools'" class="tools">
            <summary>已执行 {{block.items.length}} 个操作 <small>{{toolSummary(block.items)}}</small></summary>
            <ToolCard v-for="(item, i) in block.items" :key="item.toolCallId || i" :block="item" />
          </details>
          <ToolCard v-else-if="block.kind === 'tool'" :block="block" />
          <MessageBlock
            v-else-if="block.kind === 'text' || block.kind === 'user' || block.kind === 'thinking'"
            :kind="block.kind"
            :text="block.text"
            :optimistic="block.kind === 'user' && !block.delivery ? block.optimistic : undefined"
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
          <div v-if="block.kind === 'user' && block.delivery" class="receipt muted" role="status">
            <span v-for="(b, index) in block.input?.blobs" :key="index">📎 {{b.name}} </span>
            {{ deliveryText[block.delivery] }} {{block.error}}
            <button v-if="block.delivery === 'failed' || block.delivery === 'unknown'" :disabled="busy || !bridgeOnline" @click="resend(block)">重试</button>
          </div>
        </template>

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
      <input type="file" ref="filePicker" multiple hidden @change="pick" />
      <div v-if="draft.files.length" class="files">
        <div v-for="(item,i) in draft.files" :key="i" class="attachment">
          <img v-if="item.preview" :src="item.preview" alt="附件预览" />
          <span>{{item.file.name}} {{item.blob ? '✓' : item.error || ('上传中 ' + item.progress + '%')}}</span>
          <button v-if="item.error" @click="start(item)">重试</button>
          <button aria-label="移除附件" @click="remove(i)">×</button>
        </div>
      </div>
      <div v-if="draft.warning" class="error">{{draft.warning}}</div>
      <div class="input-wrap">
      <textarea
        ref="textarea"
        v-model="draft.text"
        @paste="pasted"
        rows="1"
        :disabled="!resumable && terminal"
        :placeholder="
          !terminal
            ? '发消息…'
            : resumable
              ? '继续对话（同一个会话，不新建任务）'
              : '任务已结束'
        "
        @keydown.enter.exact="event => { if (!event.isComposing && !touch) { event.preventDefault(); send(); } }"
      />
      <!-- 运行中指示：legend 风格压在输入框上边框上，闪烁圆点与文字同行（右边距一个字宽） -->
      <div v-if="!terminal && props.task" class="working" role="status" aria-label="任务运行中">
        <span class="working-dot" />
        <span class="working-text">working<span class="dots">
          <i v-for="n in 6" :key="n" class="d" :class="{ on: n <= dotCount }">.</i>
        </span></span>
      </div>
      </div>
      <p class="model-hint muted" v-if="nextModel">下次发送时切换到 {{ nextModel }}</p>
      <p class="model-hint muted" v-else-if="!terminal">本轮结束后可切换模型</p>
      <!-- 语音识别中：实时预览 + 错误提示 -->
      <p v-if="speech.listening.value && speech.interim.value" class="speech-preview muted">{{ speech.interim.value }}…</p>
      <p v-if="speech.error.value" class="error">{{ speech.error.value }}</p>
      <!-- iOS 网页不支持语音识别（平台限制），引导用系统键盘麦克风 -->
      <p v-if="speech.iosHint.value" class="speech-preview muted">{{ speech.iosHint.value }}</p>
      <div class="composer-bar">
        <!-- 模型选择内嵌：发送前就选好下一轮用什么模型 -->
        <select
          v-if="props.task"
          class="model-chip"
          v-model="nextModel"
          aria-label="下一轮模型"
          :disabled="props.busy || !props.bridgeOnline || !canPickNextModel"
        >
          <option value="">{{ props.task.model || "当前模型" }}</option>
          <option v-for="model in modelOptions" :key="model" :value="model">{{ model }}</option>
        </select>
        <button
          v-if="props.models.length === 0"
          type="button"
          class="model-refresh"
          :disabled="props.busy || !props.bridgeOnline"
          title="重新获取模型列表"
          @click="emit('refreshModels')"
        >⟳</button>

        <button type="button" class="attach" aria-label="添加图片或文件" @click="filePicker?.click()">＋</button>
        <!-- 语音输入：识别结果追加到输入框，不自动发送（留编辑机会）。
             不支持的浏览器隐藏；识别中脉动 + 显示 interim 预览 -->
        <button
          v-if="speech.supported.value"
          type="button"
          class="mic"
          :class="{ on: speech.listening.value }"
          :disabled="!resumable && terminal"
          :title="speech.listening.value ? '停止语音输入' : '语音输入'"
          :aria-label="speech.listening.value ? '停止语音输入' : '语音输入'"
          @click="speech.toggle()"
        >
          <span v-if="speech.listening.value" class="mic-dot" />
          {{ speech.listening.value ? "●" : "🎤" }}
        </button>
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

<style scoped>.detail { position: relative; display: flex; flex-direction: column; height: 100%; min-height: 0; min-width: 0; }

.tools { background:var(--bg-soft); border:1px solid var(--line); border-radius:10px; margin:10px 0; padding:10px; }
.tools summary { cursor:pointer; font-size:13px; }
.tools small { color:var(--fg-dim); margin-left:6px; }
.receipt { font-size:12px; margin:-4px 0 10px; }
.receipt button, .attachment button { padding:4px 8px; color:var(--accent); }
.files { max-height:16vh; overflow:auto; }
.attachment { display:flex; gap:8px; align-items:center; font-size:12px; margin-bottom:4px; }
.attachment span { flex:1; overflow-wrap:anywhere; }
.attachment img { width:38px; height:38px; object-fit:cover; border-radius:6px; }
footer .attach { padding:0; width:36px; height:40px; font-size:20px; }
.composer-dock { position: relative; flex: 0 0 auto; }
.model-hint { margin: 0; font-size: 12px; overflow-wrap: anywhere; }
.input-wrap { position: relative; flex: 1 1 0; min-width: 0; }
/* 运行中指示：legend 风格压在输入框上边框上，圆点与文字同行。
   背景与线两侧同色（footer 与输入框都是 --bg-soft）→ 线断开但无可见色块 */
.working {
  position: absolute; left: 14px; top: 0;
  transform: translateY(-50%);
  display: flex; align-items: center; gap: 0.5em;
  padding: 0 8px; background: var(--bg-soft);
  color: var(--fg-dim);
  font-size: 12px; line-height: 1.2;
  pointer-events: none;
}
/* 点数区固定占 6 个点的宽，不随个数变化拖动文字 */
.dots { display: inline-flex; }
.dots .d { width: 0.3em; text-align: left; visibility: hidden; }
.dots .d.on { visibility: visible; }
.working-dot {
  flex: 0 0 auto; width: 7px; height: 7px; border-radius: 50%;
  background: var(--accent);
  animation: working-pulse 1.2s ease-in-out infinite;
}
@keyframes working-pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.35; transform: scale(0.7); } }
.timeline {
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  padding: 16px 16px 20px;
  overflow-anchor: none;
  overflow-wrap: anywhere;
  overscroll-behavior-y: contain;
  -webkit-overflow-scrolling: touch;
}

.headline h2 { font-size: 16px; margin: 0 0 6px; }

/* 顶栏 */
.detail-header {
  display: flex; align-items: center; gap: 8px;
  padding: calc(8px + env(safe-area-inset-top)) 16px 8px;
  border-bottom: 1px solid var(--line);
  background: var(--bg);
  flex: 0 0 auto;
}
.connection { display:flex; align-items:center; gap:5px; background:none; border:none; padding:9px 0 9px 5px; font-size:12px; }
.detail-header .menu {
  flex: 0 0 auto; width: 32px; height: 32px; padding: 0;
  border: 1px solid var(--line); border-radius: var(--radius);
  background: var(--bg-soft); font-size: 15px; line-height: 1;
}
.detail-header .back {
  flex: 0 0 auto; width: 32px; height: 32px; padding: 0;
  display: flex; align-items: center; justify-content: center;
  border: 1px solid var(--line); border-radius: 50%;
  background: var(--bg-soft); font-size: 16px; line-height: 1;
}
.dh-main { min-width: 0; flex: 1; }
.dh-title {
  font-size: 14px; font-weight: 600;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dh-dir { font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; }
.dh-sub { display: flex; align-items: center; gap: 5px; min-width: 0; }
.dh-device { font-size: 11px; flex: 0 0 auto; }
.task-model { font-size: 11px; overflow-wrap: anywhere; }
.older { min-height: 42px; text-align: center; font-size: 13px; }
.older button { background: transparent; border: 0; color: var(--accent); }
.chat-composer { display: flex; flex-direction: column; gap: 8px; }
.composer-bar { display: flex; align-items: center; gap: 8px; min-width: 0; }
.model-chip {
  flex: 1 1 0; width: 0; min-width: 0; height: 40px;
  font-size: 12px; padding: 6px 8px;
  border: 1px solid var(--line); border-radius: var(--radius);
  background: var(--bg-soft); color: var(--fg);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.stop {
  flex: 0 0 auto; width: 40px; height: 40px; border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  border: 1px solid var(--line); background: var(--bg-soft); color: var(--fg);
  font-size: 16px; line-height: 1;
}
/* 语音输入按钮：与 ＋/⏹ 同尺寸圆形；识别中红色脉动 */
.mic {
  flex: 0 0 auto; width: 40px; height: 40px; border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  border: 1px solid var(--line); background: var(--bg-soft); color: var(--fg);
  font-size: 17px; line-height: 1; padding: 0;
}
.mic.on { border-color: var(--err); color: var(--err); }
.mic-dot {
  position: absolute; width: 8px; height: 8px; border-radius: 50%;
  background: var(--err);
  animation: mic-pulse 1s ease-in-out infinite;
}
@keyframes mic-pulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.4; transform: scale(1.6); } }
.speech-preview { margin: 0; font-size: 12px; overflow-wrap: anywhere; }
.send { flex: 0 0 auto; padding: 8px 18px; }
.model-refresh {
  flex: 0 0 auto; width: 30px; height: 30px; border-radius: 50%;
  border: 1px solid var(--line); background: var(--bg-soft); font-size: 13px;
}
.task-model { margin: 0 0 10px; font-size: 12px; overflow-wrap: anywhere; }
.headline .sub { display: flex; align-items: center; gap: 8px; font-size: 12px; margin-bottom: 10px; flex-wrap: wrap; }

.center { text-align: center; color: var(--fg-dim); font-size: 13px; padding: 24px 0; }
.exit { font-size: 12px; padding: 10px 0; }

footer {
  display: flex;
  gap: 8px;
  align-items: stretch;
  padding: 12px 16px calc(14px + env(safe-area-inset-bottom));
  border-top: 1px solid var(--line);
  background: var(--bg-soft);
}
footer textarea { min-height: 46px; max-height: calc(6 * 1.55em + 24px); font-size: 16px; }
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
