<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { useBridge } from '../composables/useBridge.ts';
import type { Capacity } from '@wire';

const props = defineProps<{taskId?:string}>();
const emit = defineEmits<{close:[]}>();
const {state, actions} = useBridge();
interface Details { device:string; online:boolean; lastSeenAt?:number; now:number; capacity?:Capacity; subscribed?:boolean; publicKey?:string }
const info = ref<Details>();
const error = ref('');
const progress = ref('');
const refreshing = ref(false);
const supported = 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window;
const dialog = ref<HTMLDialogElement>();
async function request(body?:object) {
  const {pairToken,pairId} = state.value.credentials;
  const response = await fetch(`/api/${body?'push':'connection'}?pairId=${encodeURIComponent(pairId ?? '')}`, {
    method: body?'POST':'GET', headers: {Authorization:`Bearer ${pairToken}`, 'Content-Type':'application/json'},
    body: body ? JSON.stringify(body) : undefined, signal:AbortSignal.timeout(12000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || '获取连接状态失败');
  return data;
}
async function inspect() {
  try { info.value = await request(); error.value=''; }
  catch { info.value=undefined; error.value='无法连接云端，请检查网络或重新同步'; }
}
let timer: ReturnType<typeof setInterval>;
onMounted(() => { dialog.value?.showModal(); void inspect(); timer=setInterval(()=>{ if (!refreshing.value) void inspect(); },10000); });
onUnmounted(()=>clearInterval(timer));
async function sync() {
  refreshing.value=true;
  try {
    await actions.resync(props.taskId);
    await inspect();
    progress.value=info.value ? '已刷新连接和任务列表' : '';
  } catch (e) { progress.value=String(e); }
  finally { refreshing.value=false; }
}
async function toggle() {
  const data=info.value;
  if (!data?.publicKey) return;
  refreshing.value=true;
  try {
    if (data.subscribed) {
      await request({disable:true});
      data.subscribed=false;
      progress.value='已关闭通知';
    } else {
      if (await Notification.requestPermission() !== 'granted') throw new Error('请在系统设置中允许通知');
      await navigator.serviceWorker.register('/notifications.js');
      const reg=await navigator.serviceWorker.ready;
      const key = Uint8Array.from(atob(data.publicKey.replace(/-/g,'+').replace(/_/g,'/')), c=>c.charCodeAt(0));
      let sub=await reg.pushManager.getSubscription();
      if (sub && String(new Uint8Array(sub.options.applicationServerKey ?? new ArrayBuffer(0)))!==String(key)) {
        await sub.unsubscribe(); sub=null;
      }
      sub ??= await reg.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:key});
      await request({subscription:sub.toJSON()});
      data.subscribed=true;
      progress.value='已开启通知';
    }
  } catch (e) { progress.value = e instanceof Error ? e.message : '通知设置失败'; }
  finally { refreshing.value=false; }
}
</script>
<template>
  <dialog ref="dialog" @close="emit('close')" aria-label="连接与通知">
    <header><strong>连接与通知</strong><button aria-label="关闭" @click="dialog?.close()">×</button></header>
    <p>手机事件流 <b>{{ {online:'已连接',idle:'未连接',connecting:'连接中',offline:'重连中'}[state.sseStatus] }}</b></p>
    <p v-if="info">{{info.device || '电脑'}} <b>{{info.online?'在线':'离线'}}</b></p>
    <p v-if="info?.lastSeenAt">最近心跳 <b>{{Math.max(0, Math.round((info.now-info.lastSeenAt)/1000))}} 秒前</b></p>
    <p v-if="info?.capacity">运行 {{info.capacity.running}} / {{info.capacity.maxRunning}} · 排队 {{info.capacity.queued ?? 0}} · 待审批 {{state.view.approvals.length}}</p>
    <small v-if="error">{{error}}</small>
    <button class="primary" :disabled="refreshing" @click="sync">重新同步</button>
    <hr />
    <strong>系统通知</strong>
    <small>任务完成、失败、等待审批或电脑离线时提醒。锁屏不显示对话正文。</small>
    <small v-if="!supported">当前环境不支持推送。iPhone 请用 Safari 添加到主屏幕，从图标打开后授权。</small>
    <button v-if="info?.publicKey && (supported || info.subscribed)" :disabled="refreshing" @click="toggle">{{info.subscribed?'关闭通知':'开启通知'}}</button>
    <small v-else-if="info && supported">服务端未启用推送</small>
    <small role="status">{{progress}}</small>
  </dialog>
</template>
<style scoped>
dialog { width:min(92vw,380px); background:var(--bg-soft); color:var(--fg); border:1px solid var(--line); border-radius:16px; padding:18px; }
dialog::backdrop { background:#0009; }
header,p {display:flex; align-items:center; justify-content:space-between; gap:8px; overflow-wrap:anywhere}
header button {padding:3px 10px; font-size:18px}
small {color:var(--fg-dim);display:block; margin:10px 0;overflow-wrap:anywhere}
hr {border:none; border-top:1px solid var(--line); margin:18px 0}
dialog>button {width:100%}
</style>
