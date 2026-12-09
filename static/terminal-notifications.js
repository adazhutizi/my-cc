function offerTerminalNotifications(button) {
  function update() {
    button.hidden = !window.isSecureContext || !('Notification' in window) || Notification.permission !== 'default';
  }
  update();
  button.addEventListener('click', async () => {
    try { await Notification.requestPermission(); }
    catch { button.title = '请在浏览器的网站设置中允许通知'; }
    update();
  });
  window.addEventListener('focus', update);
}

function terminalPageInBackground() {
  return document.hidden || !document.hasFocus();
}

async function notifyBackgroundTerminal(title, tag) {
  if (!terminalPageInBackground() || !('Notification' in window) || Notification.permission !== 'granted') return;
  const options = { body: '终端需要关注', tag };
  try {
    const notice = new Notification(title, options);
    notice.onclick = () => { window.focus(); notice.close(); };
  } catch {
    // Mobile browsers may support notifications only through a service worker.
    if (!('serviceWorker' in navigator)) return;
    try {
      await navigator.serviceWorker.register('/notification-worker.js');
      const registration = await navigator.serviceWorker.ready;
      if (terminalPageInBackground()) registration.active?.postMessage({ title, tag });
    } catch { /* In-page reminders remain available. */ }
  }
}
