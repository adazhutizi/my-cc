import { mkdir, copyFile } from 'node:fs/promises';

const path = p => new URL(p, import.meta.url);
await mkdir(path('./dist/'), { recursive: true });
for (const file of ['index.html', 'app.js', 'portal.css']) {
  await copyFile(path('./web/' + file), path('./dist/' + file));
}
await copyFile(path('../../static/index.html'), path('./dist/terminal.html'));
for (const file of ['terminal-viewport.js', 'terminal-notifications.js', 'notification-worker.js']) {
  await copyFile(path('../../static/' + file), path('./dist/' + file));
}
