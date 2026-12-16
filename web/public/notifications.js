self.addEventListener('push', event => {
  const {title, taskId, pairId} = event.data.json();
  const task = /^t_[a-f0-9]{8,32}$/.test(taskId) ? taskId : '';
  const pair = typeof pairId === 'string' ? pairId : '';
  event.waitUntil(self.registration.showNotification(`pi · ${title}`, {
    body: task ? '轻触查看任务' : '轻触查看连接', icon: '/icons/icon-192.png',
    tag: 'pcp-' + (task || 'device'), data: task + '|' + pair,
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  // 多设备（docs/MULTI-DEVICE.md §8.4）：通知属于某台 PC，点击后若当前
  // 控制目标不是它，页面启动时读取此标记先切换再跳详情
  const [task, pair] = String(event.notification.data || '').split('|');
  const target = task ? '/#/t/' + task : '/#/';
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
    const client = windows.find(c => new URL(c.url).pathname === '/') ?? (await self.clients.openWindow(self.location.origin + '/'));
    await client.focus();
    if (pair) {
      // 在页面上下文里存切换标记，页面 bootstrap 前读取（先于 hash 路由）
      await client.evaluate((p) => { try { localStorage.setItem('pcp.pendingSwitch', p); } catch {} }, pair);
    }
    await client.navigate(self.location.origin + target);
  })());
});
