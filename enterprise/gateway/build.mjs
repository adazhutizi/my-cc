import { mkdir, copyFile } from 'node:fs/promises';

const path = p => new URL(p, import.meta.url);
await mkdir(path('./dist/'), { recursive: true });
for (const file of ['index.html', 'app.js', 'portal.css']) {
  await copyFile(path('./web/' + file), path('./dist/' + file));
}
await copyFile(path('../../static/index.html'), path('./dist/terminal.html'));
await copyFile(path('../../static/terminal-viewport.js'), path('./dist/terminal-viewport.js'));
