self.addEventListener('message', event => {
  const { title, tag } = event.data || {};
  if (event.source?.type !== 'window' || typeof title !== 'string' || typeof tag !== 'string') return;
  event.waitUntil(self.registration.showNotification(title, {
    body: '终端需要关注', tag, data: { clientId: event.source.id },
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(clients.get(event.notification.data.clientId).then(client => client?.focus()));
});
