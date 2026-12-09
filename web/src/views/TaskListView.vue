<script setup lang="ts">
import PwaHint from "../components/PwaHint.vue";
/**
 * 任务列表 + 新建任务。
 *
 * 语义约定（protocol/control.md §5）：
 *   列表页的输入框 = **新建任务**；要继续某个任务必须点进去在详情页输入（= steer）。
 *   这是两件不同的事，UI 上必须能区分，否则用户以为在追问、实际开了新任务。
 */
import { computed, ref, watch } from "vue";
import type { Capacity } from "@wire";
import type { TaskView } from "../core/store.ts";

interface DirEntry {
  path: string;
  name: string;
  depth: number;
  isGit: boolean;
}

const props = defineProps<{
  tasks: TaskView[];
  workspaces: string[];
  /** 白名单下扫描出的候选目录（git 仓库排在前面） */
  dirs: DirEntry[];
  /** bridge 上 pi 的可用模型，空数组时退化为手动输入 */
  models: string[];
  defaultModel?: string;
  capacity?: Capacity;
  bridgeOnline: boolean;
  /** 首次同步完成前不要断言"离线" */
  primed: boolean;
  busy?: boolean;
  error?: string;
  /** 从失败任务点「重新创建」带过来的目录：打开面板并预填 */
  prefillWorkspace?: string;
  /** 嵌在侧滑抽屉里：去掉外层居中容器与底部留白，改用抽屉自己的滚动 */
  embedded?: boolean;
  /** 每次自增表示「请打开输入面板」（landing 的新建按钮触发） */
  openComposerKey?: number;
}>();

interface BlobRef {
  blobId: string;
  kind?: string;
  name?: string;
  mimeType?: string;
}

const emit = defineEmits<{
  create: [input: { prompt: string; workspace: string; isolation: "shared" | "worktree"; model?: string; blobs: BlobRef[] }];
  open: [taskId: string];
  upload: [files: FileList];
  refreshModels: [];
}>();

const prompt = ref("");
const workspace = ref(props.workspaces[0] ?? "");
const isolation = ref<"shared" | "worktree">("shared");
/** 留空 = 沿用 PC 端 bridge 配置的默认模型 */
const model = ref("");
const showComposer = ref(false);
watch(showComposer, (open) => {
  if (open && props.models.length === 0) emit("refreshModels");
});
watch(
  () => props.openComposerKey,
  (key) => {
    if (key) showComposer.value = true;
  },
);
const manualMode = ref(false);
/** 已上传成功的附件 */
const attachments = ref<Array<BlobRef & { name?: string }>>([]);
const uploading = ref(false);
const uploadError = ref("");
const fileInput = ref<HTMLInputElement | null>(null);

/** 根目录在前，git 仓库次之，其余按名字（后端已排好序，这里只做缩进展示） */
const selectableDirs = computed<DirEntry[]>(() => {
  if (props.dirs.length > 0) return props.dirs;
  // 兜底：只有白名单根目录
  return props.workspaces.map((path) => ({
    path,
    name: path.split("/").filter(Boolean).pop() ?? path,
    depth: 0,
    isGit: false,
  }));
});

function dirLabel(dir: DirEntry): string {
  const indent = "\u00a0\u00a0".repeat(dir.depth);
  const mark = dir.isGit ? "● " : "";
  return `${indent}${mark}${dir.name}${dir.depth === 0 ? "  （根目录）" : ""}`;
}

// workspace 的默认值必须跟随 props 回填：组件挂载时白名单可能还没拉回来，
// 只初始化一次会导致「下拉有选项、但内部值仍是空」从而永远禁用提交。
watch(workspace, () => {
  // 手动输入的内容会写回同一个变量，这里不做额外处理
});

watch(
  () => props.workspaces,
  (list) => {
    // 手动输入模式（或从失败任务带过来的自定义路径）不要被白名单回填覆盖，
    // 否则用户刚填/刚预填的路径会瞬间被打回默认值（实测踩过）
    if (manualMode.value) return;
    if (!workspace.value && list.length > 0) workspace.value = list[0] as string;
    if (workspace.value && !list.includes(workspace.value)) workspace.value = list[0] ?? "";
  },
  { immediate: true, deep: false },
);

/**
 * 手动输入的目录是否在 bridge 扫描到的候选列表里。
 *
 * 任务失败的常见原因就是旧目录被改名/删除，而界面对任意字符串都放行——
 * 用户会拿着死路径反复提交，每次都白跑一趟（实测连提三次）。这里在提交前
 * 拦住「未知目录」，并要求二次确认。
 */
const workspaceKnown = computed(
  () => !workspace.value || selectableDirs.value.some((d) => d.path === workspace.value),
);
/** 已看过警告并坚持提交 */
const forceSubmit = ref(false);
/** 从失败任务带回来、但已失效的原目录（仅作提示，不预填输入框） */
const staleWorkspace = ref("");


const canCreate = computed(
  () =>
    props.primed &&
    props.bridgeOnline &&
    prompt.value.trim().length > 0 &&
    workspace.value.length > 0 &&
    !uploading.value &&
    (workspaceKnown.value || forceSubmit.value),
);

function pickFiles(): void {
  fileInput.value?.click();
}

function onFilesPicked(event: Event): void {
  const input = event.target as HTMLInputElement;
  const files = input.files;
  if (!files || files.length === 0) return;
  uploadError.value = "";
  uploading.value = true;
  emit("upload", files);
  // 清空 input，否则选同一个文件不会再次触发 change
  input.value = "";
}

/** App 在收到上传完成回调后调用（见 App.vue 的 handleUpload） */
function addAttachment(blob: BlobRef): void {
  attachments.value = [...attachments.value, blob];
}

function removeAttachment(blobId: string): void {
  attachments.value = attachments.value.filter((item) => item.blobId !== blobId);
}

/** 从任务详情「重新创建」进来：打开输入面板并预填目录 */
watch(
  () => props.prefillWorkspace,
  (ws) => {
    if (!ws) return;
    const known = selectableDirs.value.some((d) => d.path === ws);
    // 目录还能扫到 → 直接预填；已失效 → 不预填（预填只会让人原样再提交一次），
    // 旧路径放进提示里做参考，输入框留空逼用户重选。
    manualMode.value = true;
    workspace.value = known ? ws : "";
    staleWorkspace.value = known ? "" : ws;
    forceSubmit.value = false;
    showComposer.value = true;
  },
  { immediate: true },
);

defineExpose({ addAttachment, setUploading: (v: boolean) => (uploading.value = v), setUploadError: (msg: string) => (uploadError.value = msg) });

const capacityText = computed(() => {
  const cap = props.capacity;
  if (!cap) return "";
  const queued = cap.queued ? ` · 排队 ${cap.queued}` : "";
  return `${cap.running}/${cap.maxRunning} 运行${queued}`;
});

function submit(): void {
  if (!canCreate.value) return;
  emit("create", {
    prompt: prompt.value.trim(),
    workspace: workspace.value,
    isolation: isolation.value,
    ...(model.value.trim() ? { model: model.value.trim() } : {}),
    blobs: attachments.value.map(({ blobId, kind, name, mimeType }) => ({ blobId, kind, name, mimeType })),
  });
  prompt.value = "";
  attachments.value = [];
  showComposer.value = false;
}

const taskGroups = computed(() => {
  const groups = new Map<string, TaskView[]>();
  for (const task of props.tasks) {
    const workspace = task.workspace.replace(/\/+$/, "") || (task.workspace ? "/" : "");
    const tasks = groups.get(workspace) ?? [];
    tasks.push(task);
    groups.set(workspace, tasks);
  }
  return [...groups].map(([workspace, tasks]) => ({ workspace, tasks }));
});

/** 按开始时间倒序（无开始时间的排最后），用于「最近」段 */
const recentTasks = computed(() =>
  [...props.tasks].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0)),
);

/** 当前展示哪一段：recent（最近）/ groups（按目录分组） */
const listMode = ref<"recent" | "groups">("recent");

/** 失败标记：failed / cancelled / not_started / spawn_failed 都标出来 */
function isFailed(task: TaskView): boolean {
  return task.status === "failed" || task.status === "cancelled" ||
    task.exitReason === "not_started" || task.exitReason === "spawn_failed";
}
const expandedGroups = ref<Record<string, boolean>>({});
function activeTaskCount(tasks: TaskView[]): number {
  return tasks.filter(({ status }) => ["running", "starting", "awaiting_approval", "queued"].includes(status)).length;
}

function groupOpen(workspace: string, tasks: TaskView[], index: number): boolean {
  return expandedGroups.value[workspace] ?? (index === 0 || activeTaskCount(tasks) > 0);
}

function shortPath(path: string): string {
  if (!path) return "";
  const parts = path.split("/").filter(Boolean);
  return parts.slice(-2).join("/");
}

function statusLabel(status: string): string {
  return (
    {
      queued: "排队中",
      running: "运行中",
      awaiting_approval: "待审批",
      settled: "已完成",
      failed: "失败",
      cancelled: "已取消",
      interrupted: "已中断（状态未同步）",
      stale: "状态未知",
    } as Record<string, string>
  )[status] ?? status;
}
</script>

<template>
  <main :class="props.embedded ? 'embedded' : 'wrap'">
    <div class="meta">
      <span class="dot" :data-on="props.bridgeOnline ? 'true' : 'false'" />
      <span class="muted">
        {{ !props.primed ? "正在同步…" : props.bridgeOnline ? "本机在线" : "本机离线" }}
      </span>
      <span v-if="capacityText" class="muted">· {{ capacityText }}</span>
    </div>

    <p v-if="props.bridgeOnline && props.defaultModel" class="model-name muted">
      默认模型 <code>{{ props.defaultModel }}</code>
    </p>

    <PwaHint />

    <p v-if="props.primed && !props.bridgeOnline" class="notice">
      那台电脑当前不在线。可以查看历史任务，但无法下发新任务。
    </p>

    <p v-if="props.tasks.length === 0" class="empty muted">还没有任务。在下面输入你的第一个需求。</p>

    <!-- 段切换：最近 / 按目录分组 -->
    <div v-if="props.tasks.length > 0" class="segmented">
      <button type="button" :class="{ on: listMode === 'recent' }" @click="listMode = 'recent'">最近</button>
      <button type="button" :class="{ on: listMode === 'groups' }" @click="listMode = 'groups'">分组</button>
    </div>

    <!-- 最近：不分组，直接按时间倒序 -->
    <section v-if="listMode === 'recent'" class="task-group">
      <button type="button" class="group-toggle" aria-expanded="true">
        <span>▾</span>
        <span class="group-path">最近 {{ recentTasks.length }} 项</span>
        <span v-if="activeTaskCount(recentTasks)" class="muted">{{ activeTaskCount(recentTasks) }} 项进行中</span>
      </button>
      <ul class="list">
        <li v-for="task in recentTasks" :key="task.taskId" @click="emit('open', task.taskId)">
          <div class="row">
            <span class="title">{{ task.title }}</span>
            <span v-if="isFailed(task)" class="fail-mark" title="此任务未正常完成">!</span>
            <span class="pill" :data-status="task.status">{{ statusLabel(task.status) }}</span>
          </div>
          <div class="sub muted">
            <span v-if="task.holdReason === 'terminal_busy'" class="held">终端正在使用该目录，已排队</span>
            <span v-else-if="task.lastLine" class="line">{{ task.lastLine }}</span>
            <span v-else class="dir">{{ shortPath(task.workspace) || task.workspace }}</span>
          </div>
        </li>
      </ul>
    </section>

    <!-- 分组：按目录聚簇 -->
    <section v-if="listMode === 'groups'" v-for="({ workspace: groupPath, tasks }, index) in taskGroups" :key="groupPath" class="task-group">
      <button type="button" class="group-toggle" :aria-expanded="groupOpen(groupPath, tasks, index)"
        @click="expandedGroups[groupPath] = !groupOpen(groupPath, tasks, index)">
        <span>{{ groupOpen(groupPath, tasks, index) ? '▾' : '▸' }}</span>
        <span class="group-path" :title="groupPath">{{ shortPath(groupPath) || groupPath || '未知目录' }}</span>
        <span v-if="activeTaskCount(tasks)" class="muted">{{ activeTaskCount(tasks) }} 项进行中</span>
        <span class="muted">{{ tasks.length }} 项</span>
      </button>
      <ul v-if="groupOpen(groupPath, tasks, index)" class="list">
      <li v-for="task in tasks" :key="task.taskId" @click="emit('open', task.taskId)">
        <div class="row">
          <span class="title">{{ task.title }}</span>
          <span v-if="isFailed(task)" class="fail-mark" title="此任务未正常完成">!</span>
          <span class="pill" :data-status="task.status">{{ statusLabel(task.status) }}</span>
        </div>
        <div class="sub muted">
          <span v-if="task.holdReason === 'terminal_busy'" class="held">终端正在使用该目录，已排队</span>
          <span v-else-if="task.lastLine" class="line">{{ task.lastLine }}</span>
        </div>
      </li>
      </ul>
    </section>

    <div v-if="showComposer" class="composer">
      <label class="field">
        <span class="label muted">
          工作目录
          <span v-if="props.dirs.length === 0" class="warn-inline">（尚未同步到目录列表，可手动输入）</span>
        </span>
        <select v-if="!manualMode" v-model="workspace">
          <option v-for="dir in selectableDirs" :key="dir.path" :value="dir.path">
            {{ dirLabel(dir) }}
          </option>
        </select>
        <input
          v-if="manualMode"
          v-model="workspace"
          class="mono manual"
          placeholder="/绝对路径（需在白名单内）"
          autocapitalize="off"
          autocorrect="off"
          spellcheck="false"
        />
        <p v-if="staleWorkspace" class="warn-text">
          原目录 <span class="mono">{{ staleWorkspace }}</span> 已不在候选列表中（可能被改名或删除）。
          请在 Mac 上确认路径后重新输入或从列表选择。
        </p>
        <p v-else-if="!workspaceKnown" class="warn-text">
          <span class="mono">{{ workspace }}</span> 不在候选列表中。若目录确实存在，等 bridge 下次扫描
          （≤5 分钟）后它会出现在列表里；否则请先确认路径。
          <button class="link" @click="forceSubmit = true">仍要提交</button>
        </p>
        <button v-if="props.dirs.length > 0" class="link" @click="manualMode = !manualMode">
          {{ manualMode ? "从列表选择" : "手动输入路径" }}
        </button>
      </label>
      <label class="check">
        <input v-model="isolation" type="checkbox" :true-value="'worktree'" :false-value="'shared'" />
        <span>worktree 隔离（同一仓库并行跑时用）</span>
      </label>
      <label class="field">
        <span class="label muted">
          模型
          <button
            v-if="props.models.length === 0"
            type="button"
            class="link refresh-models"
            @click.prevent="emit('refreshModels')"
          >
            重新获取
          </button>
        </span>
        <select v-model="model">
          <option value="">{{ props.defaultModel ? `默认（${props.defaultModel}）` : "默认（PC 配置）" }}</option>
          <option v-for="m in props.models" :key="m" :value="m">{{ m }}</option>
        </select>
        <p v-if="props.models.length === 0" class="muted">模型列表暂不可用，可以重新获取或使用默认模型。</p>
      </label>
      <textarea v-model="prompt" rows="3" placeholder="要它做什么？例：修一下登录接口的 500" />

      <div v-if="attachments.length > 0 || uploading" class="attach-list">
        <span v-for="item in attachments" :key="item.blobId" class="chip">
          {{ item.kind === "image" ? "🖼" : "📄" }} {{ item.name || item.blobId.slice(0, 8) }}
          <button class="chip-x" @click="removeAttachment(item.blobId)">×</button>
        </span>
        <span v-if="uploading" class="chip muted">上传中…</span>
      </div>
      <p v-if="uploadError" class="error small">{{ uploadError }}</p>
      <div class="actions">
        <button :disabled="props.busy || uploading" @click="showComposer = false">取消</button>
        <button :disabled="uploading" @click="pickFiles">📎 附件</button>
        <button class="primary" :disabled="!canCreate || props.busy" @click="submit">新任务</button>
      </div>
      <input ref="fileInput" type="file" multiple hidden @change="onFilesPicked" />
      <p v-if="props.error" class="error">{{ props.error }}</p>
    </div>

    <button v-else class="fab primary" :disabled="!props.bridgeOnline" @click="showComposer = true">
      ＋ 新任务
    </button>
  </main>
</template>

<style scoped>
.wrap { padding: 14px 14px calc(90px + env(safe-area-inset-bottom)); max-width: 620px; margin: 0 auto; }

/* 抽屉内：自身就是滚动容器，顶部留安全区，底部留 FAB 空间 */
.embedded {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden; /* 抽屉里横向滚动条很碍眼（实测会出现） */
  padding: 12px 14px calc(84px + env(safe-area-inset-bottom));
  -webkit-overflow-scrolling: touch;
}

/* 抽屉宽度有限：卡片和按钮都不许撑破容器 */
.embedded .list li,
.embedded .task-group,
.embedded .segmented { max-width: 100%; }
.embedded .sub .line,
.embedded .sub .dir { min-width: 0; }

.model-name { margin: 0 0 10px; font-size: 12px; overflow-wrap: anywhere; }
.meta { display: flex; align-items: center; gap: 7px; font-size: 12px; padding: 4px 2px 10px; }

.notice {
  background: #2a2312;
  border: 1px solid #4a3a13;
  color: #d29922;
  border-radius: var(--radius);
  padding: 10px 12px;
  font-size: 13px;
  margin: 0 0 12px;
}

.task-group { margin-bottom: 14px; }
.group-toggle { display: flex; align-items: center; gap: 8px; width: 100%; text-align: left; margin-bottom: 6px; }
.group-path { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.list {
  list-style: none; margin: 0; padding: 0;
  display: grid; gap: 8px;
  /* minmax(0,1fr)：grid 项的 min-width 默认是 auto，长标题会把卡片撑得比容器还宽
     （抽屉里表现为状态徽标被裁掉 + 横向滚动） */
  grid-template-columns: minmax(0, 1fr);
}
.list li {
  background: var(--bg-soft);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  padding: 12px;
  cursor: pointer;
}
.list li:active { background: var(--bg-raise); }

.row { display: flex; align-items: center; gap: 10px; min-width: 0; }
.row .pill { flex: 0 0 auto; }
.title { font-size: 14px; font-weight: 600; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sub { display: flex; gap: 8px; font-size: 12px; margin-top: 5px; }
.sub .line { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sub .held { color: var(--warn); }
.sub .dir { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* 失败标记：红色 ! 圆圈（模仿 Workbuddy 的异常任务徽标） */
.fail-mark {
  flex: 0 0 auto;
  width: 16px; height: 16px; line-height: 14px;
  border: 1px solid var(--err); color: var(--err);
  border-radius: 50%; text-align: center; font-size: 11px; font-weight: 700;
}

/* 段切换：最近 / 分组 */
.segmented {
  display: flex; gap: 6px; margin: 4px 0 12px;
}
.segmented button {
  flex: 1; padding: 7px 0; font-size: 13px;
  border: 1px solid var(--line); border-radius: var(--radius);
  background: var(--bg-soft); color: var(--fg-dim);
}
.segmented button.on { background: var(--accent); border-color: var(--accent); color: #fff; }

.empty { text-align: center; padding: 32px 12px; font-size: 13px; }

.fab {
  position: sticky;
  left: 50%;
  transform: translateX(-50%);
  bottom: calc(14px + env(safe-area-inset-bottom));
  margin: 12px auto 0;
  display: block;
  padding: 12px 24px;
  border-radius: 999px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
  z-index: 2;
}

.composer {
  position: sticky;
  left: 0;
  right: 0;
  bottom: 0;
  background: var(--bg-soft);
  border-top: 1px solid var(--line);
  border-radius: 16px 16px 0 0;
  padding: 16px 14px calc(16px + env(safe-area-inset-bottom));
  display: grid;
  gap: 10px;
  z-index: 40;
}
.field .label { font-size: 11px; display: block; margin-bottom: 4px; }
.field .manual { margin-top: 6px; font-size: 13px; }
.field .link {
  background: none;
  border: none;
  padding: 0;
  margin-top: 6px;
  color: var(--accent);
  font-size: 12px;
  text-decoration: underline;
  cursor: pointer;
}
.warn-inline { color: var(--warn); }
.refresh-models { margin-left: 8px; }
.warn-text {
  margin: 6px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--warn);
  word-break: break-all;
}
.warn-text .link { margin-left: 2px; }
.check { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--fg-dim); }
.check input { width: auto; }
.actions { display: flex; gap: 10px; }
.actions button { flex: 1; }
.actions button:nth-child(2) { flex: 0 0 auto; }

.attach-list { display: flex; flex-wrap: wrap; gap: 6px; }
.chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  padding: 4px 8px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--bg);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chip-x { background: none; border: none; padding: 0 0 0 2px; color: var(--fg-dim); cursor: pointer; }
.error.small { font-size: 12px; }
.error { color: var(--err); font-size: 12px; }
</style>
