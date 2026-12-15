self.addEventListener('push', event => {
  const {title, taskId} = event.data.json();
  const task = /^t_[a-f0-9]{8,32}$/.test(taskId) ? taskId : '';
  event.waitUntil(self.registration.showNotification(`pi · ${title}`, {
    body: task ? '轻触查看任务' : '轻触查看连接', icon: '/icons/icon-192.png',
    tag: 'pcp-' + (task || 'device'), data: task,
  }));
});
self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = new URL(event.notification.data ? '/#/t/' + event.notification.data : '/#/', self.location.origin);
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
    const client = windows.find(c => new URL(c.url).pathname === '/');
    if (!client) return self.clients.openWindow(url.href);
    await client.focus();
    return client.navigate(url.href);
  })());
});
