<script setup lang="ts">
/**
 * 设备切换器（multi-device，docs/MULTI-DEVICE.md §8.1）。
 *
 * 放在任务列表抽屉顶部：每台已配对 PC 一行（在线点 + 名称 + 切换/撤销），
 * 末尾「＋ 添加设备」。只有一台时不显示切换动作，只留「添加」（§8.1/G5 零退化）。
 */
import type { PairCredential } from "../core/credential.ts";

const props = defineProps<{
  devices: PairCredential[];
  activePairId?: string;
  /** pairId → 在线位（云端权威，展示用） */
  deviceOnline?: Record<string, boolean>;
  busy?: boolean;
}>();

const emit = defineEmits<{
  switch: [pairId: string];
  add: [];
  revoke: [pairId: string];
}>();

function online(d: PairCredential): boolean {
  return props.deviceOnline?.[d.pairId] ?? false;
}

function confirmRevoke(d: PairCredential): void {
  const ok = window.confirm(`撤销「${d.device.name}」的配对？撤销后这台电脑需要重新扫码。`);
  if (ok) emit("revoke", d.pairId);
}
</script>

<template>
  <div class="devices" role="listbox" aria-label="已配对设备">
    <div v-for="d in devices" :key="d.pairId" class="devices-row">
      <span class="dot" :data-on="online(d) ? 'true' : 'false'" />
      <span class="name" :title="d.device.name">{{ d.device.name }}</span>
      <template v-if="devices.length > 1">
        <span v-if="d.pairId === activePairId" class="tag">当前</span>
        <button v-else class="go" :disabled="busy" @click="emit('switch', d.pairId)">切换</button>
      </template>
      <button class="x" :disabled="busy" title="撤销这台设备的配对" @click="confirmRevoke(d)">撤销</button>
    </div>
    <button v-if="!busy" class="add" @click="emit('add')">＋ 添加设备</button>
  </div>
</template>

<style scoped>
.devices {
  border-bottom: 1px solid var(--line);
  padding: 8px 14px;
  flex: 0 0 auto;
}
.devices-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 0;
  font-size: 13px;
}
.dot {
  flex: 0 0 auto;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--fg-dim);
}
.dot[data-on="true"] { background: var(--ok); }
.name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tag {
  font-size: 11px;
  color: var(--accent);
  flex: 0 0 auto;
}
.go {
  flex: 0 0 auto;
  padding: 3px 10px;
  font-size: 12px;
}
.x {
  flex: 0 0 auto;
  padding: 3px 8px;
  font-size: 12px;
  color: var(--err);
  border-color: transparent;
  background: none;
}
.x:not(:disabled):active { background: rgba(248, 81, 73, 0.12); }
.add {
  width: 100%;
  margin-top: 6px;
  padding: 8px;
  font-size: 13px;
  color: var(--accent);
}
</style>
