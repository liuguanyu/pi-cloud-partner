<script setup lang="ts">
/**
 * 应用外壳：只做三件事 —— 显隐路由、选视图、把动作转给 controller。
 *
 * 路由极简（hash）：`#/` 列表，`#/t/<taskId>` 详情。
 * 三个视图之间没有共享状态，全部来自 useBridge 的快照。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { bootstrap, useBridge } from "./composables/useBridge.ts";
import PairingView from "./views/PairingView.vue";
import ConnectionDialog from "./components/ConnectionDialog.vue";
import DeviceSwitcher from "./components/DeviceSwitcher.vue";
import TaskListView from "./views/TaskListView.vue";
import TaskDetailView from "./views/TaskDetailView.vue";
import DeviceView from "./views/DeviceView.vue";
import { isTerminal } from "./core/store.ts";
import type { UiRequestPayload } from "@wire";

/**
 * 本地控制台模式（/device）。
 *
 * 双重判定，缺一不可：
 *   1. hostname 必须是回环地址 —— 公网域名下即使手动访问 #/device 也不渲染
 *   2. hash 为 #/device
 * 这样"设备端页面"不可能被外网访问到（它本来也只由 bridge 在本地提供）。
 */
const isLoopback = ["127.0.0.1", "localhost", "::1"].includes(location.hostname);
const deviceMode = ref(isLoopback && (location.hash === "#/device" || location.pathname === "/device"));
// 本地控制台不需要抽屉
const drawerDisabled = computed(() => deviceMode.value);

const { state, actions } = useBridge();
const connectionOpen = ref(false);

const route = ref<string>(location.hash || "#/");
/** 任务列表组件的引用：上传结果需要回填到它的附件列表 */
const taskListRef = ref<InstanceType<typeof TaskListView> | null>(null);

/**
 * 扫码链接形如 https://host/m?code=ABC123。
 * 读出码预填到配对页，然后把 query 从地址栏抹掉 —— 否则刷新会拿一个已用过的码重填。
 */
const initialPairCode = ref<string>(new URLSearchParams(location.search).get("code") ?? "");
const busy = ref(false);
/** 从失败任务「重新创建」带回来的目录（交给列表页预填输入面板） */
const prefillWorkspace = ref<string | undefined>(undefined);
const actionError = ref<string | undefined>(undefined);

/** 侧滑抽屉（任务列表）开合：菜单从左侧推出来，主区域始终留给对话 */
const drawerOpen = ref(false);
/** 抽屉里点「新任务」时转发给列表页 */
const composerHint = ref(0);

/** 「再配一台」：保留已有 pair 凭据，进配对页扫码（multi-device §8.2） */
const addingDevice = ref(false);

watch(drawerOpen, (open) => {
  // 抽屉打开时禁止背景滚动，避免抽屉和列表同时滚（手机上很容易发生）
  document.body.style.overflow = open ? "hidden" : "";
});
onBeforeUnmount(() => {
  document.body.style.overflow = "";
});

window.addEventListener("hashchange", () => {
  route.value = location.hash || "#/";
  deviceMode.value = isLoopback && (location.hash === "#/device" || location.pathname === "/device");
});

/**
 * 页面从后台恢复可见 → 立即重新同步。
 *
 * 这是「扫码进去 → 切后台干别的 → 回来任务没了」的解药：webview 挂起页面
 * 期间 JS 冻结、网络断、pairToken 可能过期，回来后 30s 定时刷新还带着旧
 * token。这里一可见就拉一次 device 锚定的全量列表 + 必要时换 token。
 */
function onVisible(): void {
  if (document.visibilityState === "visible" && !deviceMode.value) {
    void actions.refresh();
  }
}
document.addEventListener("visibilitychange", onVisible);
window.addEventListener("pageshow", onVisible); // bfcache 恢复也走一次

const activeTaskId = computed(() => {
  const match = /^#\/t\/([^/]+)$/.exec(route.value);
  return match?.[1] ? decodeURIComponent(match[1]) : null;
});

const activeTask = computed(() => (activeTaskId.value ? state.value.view.byId[activeTaskId.value] : undefined));

/** 详情顶栏显示当前控制哪台 PC（multi-device §8.3） */
const currentDeviceName = computed(() => {
  const c = state.value.credentials;
  const d = c.devices.find((x) => x.pairId === c.activePairId);
  return d?.device.name;
});
const approvals = computed(() => state.value.view.approvals);

const sseLabel = computed(
  () =>
    ({
      idle: "未连接",
      connecting: "连接中",
      online: "已连接",
      offline: "重连中",
    })[state.value.sseStatus],
);

watch(
  activeTaskId,
  (taskId) => {
    // 告诉 bridge 当前聚焦谁，决定推全量 delta 还是只推摘要
    void actions.focusTask(taskId);
  },
  { immediate: true },
);

// 等任务摘要到齐再拉取。交接任务进入详情或结束时检查文件指纹。
watch(
  () => {
    const task = activeTask.value;
    return task ? [task.taskId, task.status, !!task.handoff].join("|") : "";
  },
  () => {
    const task = activeTask.value;
    if (!task) return;
    if (task.handoff) {
      if (isTerminal(task.status)) void run(() => actions.loadHistory(task.taskId, true));
    } else if (!task.historyLoaded && !task.blocks.length) {
      void run(() => actions.loadHistory(task.taskId));
    }
  },
  { immediate: true },
);

// SSE 回放补不全（断线太久，中间帧被 ring 挤掉）：直接重拉当前任务的历史。
watch(
  () => state.value.gapTick,
  (tick) => {
    if (!tick) return;
    const taskId = activeTask.value?.taskId;
    if (!taskId) return;
    void run(() => actions.loadHistory(taskId, true));
  },
);

onMounted(() => {
  if (initialPairCode.value) {
    const cleaned = location.pathname + location.hash;
    window.history.replaceState(null, "", cleaned);
  }
  // 本地控制台不需要配对凭据，别去跑手机端的 bootstrap
  if (!deviceMode.value) bootstrap();
});

// 多设备（§8.4）：从「某台 PC」的通知点进来 → 若当前控制目标不是它，先切过去再跳详情。
// 标记由 service worker 在 client 上下文写入（notifications.js），在 bootstrap 前读取。
const pendingSwitch = (() => {
  try {
    const p = localStorage.getItem("pcp.pendingSwitch");
    if (p) localStorage.removeItem("pcp.pendingSwitch");
    return p;
  } catch {
    return null;
  }
})();
watch(
  () => state.value.phase,
  async (phase) => {
    if (!pendingSwitch || deviceMode.value || phase !== "ready") return;
    if (state.value.credentials.activePairId !== pendingSwitch) {
      await run(() => actions.switchDevice(pendingSwitch));
    }
  },
  { immediate: true },
);

function go(hash: string): void {
  location.hash = hash;
}

async function run<T>(fn: () => Promise<T>): Promise<void> {
  busy.value = true;
  actionError.value = undefined;
  try {
    await fn();
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : String(error);
  } finally {
    busy.value = false;
  }
}

/**
 * 「断开」= 立刻作废配对，手机需要重新扫码。
 * 它在标题栏、一次点击就生效，手机上滑动时极易误触 —— 必须二次确认。
 */
function confirmUnpair(): void {
  const ok = window.confirm("断开后这台手机需要重新扫码配对。确定断开？");
  if (ok) void run(() => actions.revokePair());
}

function handleSwitchDevice(pairId: string): void {
  void run(() => actions.switchDevice(pairId));
}

/** 撤销某台设备（DeviceSwitcher 内部已二次确认） */
function handleRevokeDevice(pairId: string): void {
  void run(() => actions.revokePair(pairId));
}

/** 切换某台设备的审批策略（yolo 等；DeviceSwitcher 内开启 yolo 已二次确认） */
function handleDeviceApproval(pairId: string, mode: string): void {
  void run(() => actions.deviceApproval(pairId, mode));
}

async function handleUpload(files: FileList): Promise<void> {
  const list = taskListRef.value;
  if (!list) return;
  list.setUploading(true);
  try {
    for (const file of Array.from(files)) {
      const blob = await actions.upload(file);
      list.addAttachment(blob);
    }
  } catch (error) {
    list.setUploadError(error instanceof Error ? error.message : String(error));
  } finally {
    list.setUploading(false);
  }
}

async function handleCreate(input: {
  prompt: string;
  workspace: string;
  isolation: "shared" | "worktree";
  model?: string;
  blobs: Array<{ blobId: string; kind?: string; name?: string; mimeType?: string }>;
}): Promise<void> {
  await run(async () => {
    const taskId = await actions.startTask(input);
    // 预填值用完即清：否则同目录第二次「重新创建」时 props 没变化，watcher 不触发
    prefillWorkspace.value = undefined;
    go(`#/t/${encodeURIComponent(taskId)}`);
  });
}

/** 任务因目录不存在/pi 起不来而没跑起来：回列表并用原目录预填，改完一键发。 */
function handleRecreate(workspace: string): void {
  prefillWorkspace.value = workspace;
  go("#/");
}

async function handleAnswer(
  approval: UiRequestPayload & { taskId: string },
  decision: "approve" | "deny" | { value: unknown },
): Promise<void> {
  await run(() => actions.answer(approval, decision));
}
</script>

<template>
  <div class="app">
    <!-- 设备端页面独立成支，不与手机端共用任何 header/状态 -->
    <DeviceView v-if="deviceMode" />

    <template v-else>


    <div v-if="approvals.length > 0 && !activeTask?.pendingApproval" class="approval-banner" @click="go(`#/t/${approvals[0]!.taskId}`)">
      {{ approvals.length }} 个操作等待审批 →
    </div>

    <PairingView
      v-if="addingDevice || state.phase === 'need-pair' || state.phase === 'waiting-approval'"
      :phase="addingDevice ? 'need-pair' : state.phase"
      :pairs="state.pairs"
      :error="actionError ?? state.error"
      :busy="busy"
      :initial-code="initialPairCode"
      :can-cancel="addingDevice"
      @claim="(code, name) => run(async () => { await actions.claim(code, name); addingDevice = false; })"
      @cancel="addingDevice = false"
    />

    <div v-else-if="state.phase === 'booting'" class="booting muted">正在连接…</div>

    <div v-else-if="state.phase === 'error'" class="booting">
      <p class="error">{{ state.error }}</p>
      <button @click="run(() => actions.unpair())">重新配对</button>
    </div>

    <template v-else>
      <!-- 侧滑抽屉：任务列表。点菜单图标从左向右推出，遮罩点击关闭 -->
      <aside v-if="!drawerDisabled" class="drawer" :class="{ open: drawerOpen }" aria-label="任务列表">
        <div class="drawer-head">
          <span class="drawer-title">任务</span>
          <button class="drawer-close" aria-label="关闭" @click="drawerOpen = false">×</button>
        </div>
        <!-- 设备切换器（multi-device §8.1）：多台 PC 时在这里切换控制目标 -->
        <DeviceSwitcher
          :devices="state.credentials.devices"
          :active-pair-id="state.credentials.activePairId"
          :device-online="state.deviceOnline"
          :device-approval-mode="state.deviceApprovalMode"
          :busy="busy"
          @switch="(id) => { handleSwitchDevice(id); drawerOpen = false; }"
          @add="() => { addingDevice = true; drawerOpen = false; }"
          @revoke="handleRevokeDevice"
          @approval="handleDeviceApproval"
        />
        <TaskListView
          :tasks="state.view.tasks"
          :workspaces="state.workspaces"
          :dirs="state.dirs"
          :models="state.models"
          :default-model="state.defaultModel"
          :capacity="state.capacity"
          :bridge-online="state.view.bridgeOnline"
          :primed="state.primed"
          :busy="busy"
          :error="actionError"
          :embedded="true"
          :open-composer-key="composerHint"
          ref="taskListRef"
          @create="handleCreate"
          @upload="handleUpload"
          @refresh-models="run(() => actions.refreshModels())"
          :prefill-workspace="prefillWorkspace"
          @open="(taskId) => { drawerOpen = false; go(`#/t/${encodeURIComponent(taskId)}`); }"
        />
      </aside>
      <div v-if="drawerOpen && !drawerDisabled" class="scrim" @click="drawerOpen = false" />

      <!-- landing：没有选中任务时主区域给一个入口页（与抽屉并存） -->
      <section v-if="!activeTaskId" class="landing">
        <div class="landing-head" :class="{ hidden: drawerOpen }">
          <button class="menu" aria-label="任务列表" @click="drawerOpen = true">☰</button>
          <button class="brand" aria-label="连接与通知" @click="connectionOpen = true">
            <span class="dot" :data-on="state.view.bridgeOnline ? 'true' : 'false'" />
            <strong>pi</strong>
            <span class="muted sse">{{ state.view.bridgeOnline ? sseLabel : "电脑离线" }}</span>
          </button>
          <button class="ghost" @click="confirmUnpair">断开</button>
        </div>
        <div class="landing-inner">
          <p class="landing-mark">pi</p>
          <p class="landing-sub muted">远程控制你电脑上的 pi</p>
          <button class="primary landing-new" @click="drawerOpen = true; composerHint += 1">
            ＋ 新建任务
          </button>
          <p v-if="state.view.tasks.length > 0" class="landing-hint muted">
            或从左侧菜单选择已有任务（{{ state.view.tasks.length }} 个）
          </p>
        </div>
      </section>

      <ConnectionDialog v-if="connectionOpen" :task-id="activeTaskId ?? undefined" @close="connectionOpen = false" />
      <TaskDetailView
        v-if="activeTaskId"
        :task="activeTask"
        :models="state.models"
        :bridge-online="state.view.bridgeOnline"
        @refresh-models="actions.refreshModels"
        :busy="busy"
        :error="actionError"
        @back="go('#/')"
        @menu="drawerOpen = true"
        :connected="state.sseStatus === 'online' && state.view.bridgeOnline"
        @connection="connectionOpen=true"
        @loadOlder="run(() => actions.loadOlderHistory(activeTaskId!))"
        @steer="input => actions.steerTask(activeTaskId!, input)"
        :upload="actions.upload"
        :pair-id="state.credentials.pairId"
        @recreate="handleRecreate"
        :device-name="currentDeviceName"
        @cancel="run(() => actions.cancelTask(activeTaskId!))"
        @answer="handleAnswer"
      />

    </template>
    </template>
  </div>
</template>

<style scoped>
.menu {
  flex: 0 0 auto; width: 34px; height: 34px; padding: 0;
  border: 1px solid var(--line); border-radius: var(--radius);
  background: var(--bg-soft); font-size: 16px; line-height: 1;
}
.app {
  display: flex; flex-direction: column; height: 100%; position: relative;
  padding-inline: env(safe-area-inset-left) env(safe-area-inset-right);
}

/* ── 侧滑抽屉：从左推出，盖住主区域 ── */
.drawer {
  position: absolute;
  inset: 0 auto 0 0;
  width: min(86vw, 380px);
  background: var(--bg);
  border-right: 1px solid var(--line);
  z-index: 60;
  transform: translateX(-100%);
  transition: transform 0.22s ease;
  display: flex;
  flex-direction: column;
  box-shadow: 12px 0 32px rgba(0, 0, 0, 0.5);
}
.drawer.open { transform: translateX(0); }
.drawer-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: calc(10px + env(safe-area-inset-top)) 14px 10px;
  border-bottom: 1px solid var(--line);
  flex: 0 0 auto;
}
.drawer-title { font-size: 15px; font-weight: 600; }
.drawer-close {
  width: 30px; height: 30px; padding: 0; border-radius: 50%;
  font-size: 18px; line-height: 1; color: var(--fg-dim);
}
.scrim {
  position: absolute; inset: 0;
  background: rgba(0, 0, 0, 0.55);
  z-index: 55;
}

/* ── landing：没有任务时的主区域 ── */
.landing { flex: 1; display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.landing-head {
  position: sticky;
  top: 0;
  z-index: 10;
  display: flex; align-items: center; gap: 10px;
  padding: calc(10px + env(safe-area-inset-top)) 12px 10px;
  border-bottom: 1px solid var(--line);
  background: var(--bg);
  flex: 0 0 auto;
}
.landing-head.hidden { display: none; }
.landing-inner {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  width: 100%;
  overflow-y: auto;
  justify-content: center;
  justify-content: safe center;
  padding: 24px;
  text-align: center;
}
.landing-mark { font-size: 34px; font-weight: 700; margin: 0 0 6px; letter-spacing: 0.02em; }
.landing-sub { font-size: 14px; margin: 0 0 26px; }
.landing-new { padding: 13px 30px; border-radius: 999px; font-size: 15px; }
.landing-hint { font-size: 12px; margin: 18px 0 0; }

.landing-head .brand { padding:6px 0; background:none; border:0; display: flex; align-items: center; gap: 8px; flex: 1; }
.landing-head .sse { font-size: 12px; }
.back, .ghost {
  background: transparent;
  border: 1px solid var(--line);
  padding: 6px 11px;
  font-size: 13px;
}

.approval-banner {
  background: #33220f;
  border-bottom: 1px solid #5a3a17;
  color: #f0883e;
  font-size: 13px;
  padding: 10px 14px;
  cursor: pointer;
}

.booting { padding: 40px 20px; text-align: center; font-size: 14px; }
.error { color: var(--err); margin-bottom: 14px; }
</style>
