<script setup lang="ts">
import PwaHint from "../components/PwaHint.vue";
/**
 * 配对视图：三条互斥的路径，由父组件通过 phase 决定显示哪一条。
 *   need-token        粘贴登录凭据（M1 没有 SSO）
 *   need-pair         输入 6 位配对码
 *   waiting-approval  等待 PC 上的人批准
 */
import { computed, onMounted, ref, watch } from "vue";
import type { Phase } from "../core/app.ts";
import type { PairView } from "../core/api.ts";

const props = defineProps<{
  phase: Phase;
  pairs: PairView[];
  error?: string;
  busy?: boolean;
  /** 扫码进来时 URL 里带的码，直接预填 */
  initialCode?: string;
  /** 已配对状态下「再配一台」：显示取消返回（multi-device §8.2） */
  canCancel?: boolean;
}>();

const emit = defineEmits<{
  claim: [code: string, deviceName: string];
  cancel: [];
}>();

/** 桌面图标（PWA 容器）与 Safari 存储相互独立：给图标场景一句针对性文案 */
const isStandalone =
  (navigator as { standalone?: boolean }).standalone === true ||
  window.matchMedia("(display-mode: standalone)").matches;

const codeInput = ref("");
const deviceName = ref(defaultDeviceName());

function defaultDeviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  return "浏览器";
}

const codeReady = computed(() => codeInput.value.trim().length === 6);

function applyInitialCode(value: string | undefined): void {
  const trimmed = (value ?? "").trim().toUpperCase();
  if (trimmed.length === 6) codeInput.value = trimmed;
}

onMounted(() => applyInitialCode(props.initialCode));
// 扫码进来时 App 可能比子组件晚拿到 URL 参数
watch(() => props.initialCode, applyInitialCode);
</script>

<template>
  <main class="wrap">
    <PwaHint />

    <section v-if="props.phase === 'need-pair'">
      <h1>{{ props.canCancel ? "再配一台设备" : "输入配对码" }}</h1>
      <p class="muted">在运行 pi 的那台电脑上打开控制台，生成 6 位配对码。</p>
      <input
        v-model="codeInput"
        class="code mono"
        placeholder="六位配对码"
        maxlength="6"
        autocapitalize="characters"
        autocorrect="off"
        spellcheck="false"
        @input="codeInput = codeInput.toUpperCase()"
      />
      <input v-model="deviceName" placeholder="设备名称" />
      <button class="primary wide" :disabled="!codeReady || props.busy" @click="emit('claim', codeInput, deviceName)">
        申请接管
      </button>
      <button v-if="props.canCancel" class="wide" :disabled="props.busy" @click="emit('cancel')">取消，返回</button>
      <p v-if="props.error" class="error">{{ props.error }}</p>
      <p class="hint muted">配对码 120 秒有效，一次性。</p>
      <p v-if="isStandalone" class="hint muted standalone-note">
        桌面图标与浏览器的存储相互独立，首次使用需要输码配对一次；
        同一台 iPhone 上配对过就会自动放行，无需回电脑点确认。
      </p>
      <p v-else class="hint muted standalone-note">
        浏览器里配的对自己会一直有效；但「添加到主屏幕」的图标有独立的存储，
        首次从图标进入需再配对一次，同一台 iPhone 会自动放行。
      </p>
    </section>

    <section v-else-if="props.phase === 'waiting-approval'">
      <h1>等待确认</h1>
      <p class="muted">
        申请已送达。请在那台电脑上点击「允许」——<strong>批准只能在电脑端完成</strong>，云端无权代替。
      </p>
      <div class="pending">
        <span class="spinner" />
        <span>等待批准…</span>
      </div>
      <p v-if="props.error" class="error">{{ props.error }}</p>
    </section>
  </main>
</template>

<style scoped>
.wrap {
  padding: 32px 20px calc(24px + env(safe-area-inset-bottom));
  max-width: 460px;
  margin: 0 auto;
}
h1 { font-size: 22px; margin: 0 0 8px; }
p { margin: 0 0 18px; font-size: 13px; }
code { background: var(--bg-raise); padding: 1px 5px; border-radius: 4px; }
input { margin-bottom: 12px; }
.code {
  font-size: 24px;
  letter-spacing: 0.35em;
  text-align: center;
  padding: 14px;
}
/* 占位符必须明显区别于真实输入，否则用户以为已经填好了 */
.code::placeholder {
  font-size: 15px;
  letter-spacing: normal;
  color: var(--fg-dim);
  opacity: 0.55;
}
.wide { width: 100%; }
.error { color: var(--err); font-size: 13px; margin-top: 12px; }
.error.small { font-size: 12px; }
.link {
  background: none;
  border: none;
  padding: 0;
  color: var(--accent);
  text-decoration: underline;
  font-size: inherit;
  cursor: pointer;
}
.link.subtle { color: var(--fg-dim); font-size: 12px; margin-top: 14px; }
.hint { font-size: 12px; margin-top: 12px; }
.pending {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 16px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--bg-soft);
  font-size: 14px;
}
.spinner {
  width: 14px;
  height: 14px;
  border: 2px solid var(--line);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 0.9s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
</style>
