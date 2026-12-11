(() => {
  const $ = id => document.getElementById(id);
  const rootTitle = document.title;
  const target = () => /^\/p\/([a-f0-9]{64})\/$/.exec(location.pathname)?.[1];
  const path = id => '/p/' + id + '/';
  const displayName = p => p.customName || p.title || p.program;
  let lastView = '', identity = '', pendingLogin = null, scan = null;
  let checking = null, hadSession = false, loggingOut = false;
  const tabKey = 'mcc.scan.tab', logoutKey = 'mcc.scan.logout';
  const AUTH_RECHECK_MS = 30_000;
  let tabGrant = null, enrollment = null, unauthorizedSince = null;
  try { tabGrant = JSON.parse(sessionStorage.getItem(tabKey)); } catch {}
  function logoutVersion() {
    try { return localStorage.getItem(logoutKey); } catch { return null; }
  }
  function forgetTab() {
    tabGrant = null;
    try { sessionStorage.removeItem(tabKey); } catch {}
  }
  function rememberedTab(id) {
    if (tabGrant && tabGrant.version !== logoutVersion()) forgetTab();
    if (tabGrant && (!id || tabGrant.id === id)) return tabGrant;
    // The OS can discard the tab's browsing session while leaving first-party site data intact.
    try {
      const saved = JSON.parse(localStorage.getItem(tabKey));
      if (saved && saved.version === logoutVersion() && (!id || saved.id === id)) return saved;
    } catch {}
    return null;
  }
  function rememberTab({ id, resume }) {
    if (!/^[a-f0-9]{64}$/.test(id) || !/^[\w-]{22}\.[\w-]{43}$/.test(resume)) return;
    tabGrant = { id, resume, version: logoutVersion() };
    try { sessionStorage.setItem(tabKey, JSON.stringify(tabGrant)); } catch {}
    try { localStorage.setItem(tabKey, JSON.stringify(tabGrant)); } catch {}
  }
  async function restoreScan(id, signal) {
    const tab = rememberedTab(id) || rememberedTab();
    const target = id || tab?.id || null;
    const restored = await post('/api/scan/restore', { target, source: tab?.id, resume: tab?.resume }, signal);
    if (restored.id && !signal.aborted) rememberTab(restored);
    return restored;
  }
  const host = $('terminal-host'), bar = document.querySelector('.terminal-top');
  const activeFrame = () => host.querySelector('iframe:not([inert])');
  const unread = new Set(), lastAttention = new Map(), watchers = new Map();
  let processes = new Map(), requestedSelection;
  function paintUnread(id) {
    const link = $('session-strip').querySelector('[data-process-id="' + id + '"]');
    if (link) {
      link.classList.toggle('unread', unread.has(id));
      link.setAttribute('aria-label', link.title + (unread.has(id) ? '，有新提醒' : ''));
    }
    const option = $('session-select').querySelector('option[value="' + id + '"]');
    if (option) option.text = (unread.has(id) ? '● ' : '') + option.dataset.label;
  }
  function readSession(id) {
    if (!terminalPageInBackground() && unread.delete(id)) paintUnread(id);
  }
  function attention(id, sequence) {
    const p = processes.get(id);
    if (!p) return;
    if (typeof sequence === 'bigint') {
      if (sequence <= (lastAttention.get(id) ?? 0n)) return;
      lastAttention.set(id, sequence);
    }
    const frame = activeFrame();
    if (!terminalPageInBackground() && frame?.dataset.processId === id) {
      frame.contentWindow.dispatchEvent(new Event('terminal-show-notice'));
    } else {
      unread.add(id);
      paintUnread(id);
      notifyBackgroundTerminal(displayName(p), 'my-cc-' + id);
    }
  }
  // An unopened tab needs only live notifications. Its full terminal stream takes
  // over after opening, with the same sequence number during the brief overlap.
  function syncWatcher(id) {
    const p = processes.get(id);
    const frame = host.querySelector('[data-process-id="' + id + '"]');
    const existing = watchers.get(id);
    if (!p?.online || !p.supportsAttention || frame?.hasAttribute('data-stream-open')) {
      if (existing) { watchers.delete(id); existing.close(); }
      return;
    }
    if (existing) return;
    const url = new URL(path(id) + 'ws?attention=1', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(url);
    const watchingIdentity = identity;
    ws.binaryType = 'arraybuffer';
    watchers.set(id, ws);
    ws.onmessage = e => {
      if (watchingIdentity !== identity || e.data.byteLength !== 9) return;
      const view = new DataView(e.data);
      if (view.getUint8(0) === 0x0c) attention(id, view.getBigUint64(1));
    };
    ws.onclose = () => { if (watchers.get(id) === ws) watchers.delete(id); };
  }
  function updateProcesses(rows) {
    processes = new Map(rows.map(p => [p.id, p]));
    if (renameDialog.open && !processes.has(editing.id)) renameDialog.close();
    for (const id of watchers.keys()) if (!processes.has(id)) syncWatcher(id);
    for (const id of unread) if (!processes.has(id)) unread.delete(id);
    for (const id of lastAttention.keys()) if (!processes.has(id)) lastAttention.delete(id);
    for (const id of processes.keys()) syncWatcher(id);
  }
  function requestFocus(frame, focused) {
    if (!frame || (frame.hasAttribute('data-connected-before') && !frame.hasAttribute('data-stream-open'))) return;
    frame.dataset.requestedFocus = focused ? '1' : '0';
    frame.contentWindow?.dispatchEvent(new Event('terminal-focus-request'));
  }
  const syncViewport = observeTerminalViewport(() => document.activeElement === activeFrame(), viewport => {
    if ($('terminal-view').hidden) return;
    setTerminalViewport(document.documentElement, viewport);

    const doc = activeFrame()?.contentDocument;
    bar.hidden = viewport.keyboardOpen || !!doc?.body?.classList.contains('reading');
    const status = doc?.getElementById('statusbar');
    if (!status) return;
    // On iOS the frame fills the layout viewport; its terminal applies the top window's inset once.
    setTerminalViewport(doc.documentElement, {
      ...viewport, top: 0, left: 0, width: host.clientWidth,
      height: viewport.addressBarRow ? viewport.height : host.clientHeight,
    }, status);
    const tabHeight = getComputedStyle(bar).position === 'absolute' ? bar.offsetHeight : 0;
    doc.documentElement.style.setProperty('--session-bar-height', tabHeight + 'px');
    $('terminal-view').style.setProperty('--session-bar-bottom', (host.clientHeight - status.getBoundingClientRect().top) + 'px');
  });
  function node(tag, text, cls) {
    const el = document.createElement(tag);
    el.textContent = text;
    if (cls) el.className = cls;
    return el;
  }
  function show(view) {
    if (view !== 'list' && renameDialog.open) renameDialog.close();
    for (const id of ['login', 'list', 'terminal', 'status']) $(id + '-view').hidden = id !== view;
    document.body.classList.toggle('in-terminal', view === 'terminal');
    if (view === 'terminal') syncViewport();
    else {
      document.documentElement.classList.remove('keyboard-open');
      for (const f of $('terminal-host').children) f.inert = true;
      document.title = rootTitle;
    }
  }
  function status(message) {
    $('status').textContent = message;
    $('back').hidden = false;
    show('status');
  }
  async function api(url, { signal, ...options } = {}) {
    const request = new AbortController();
    const abort = () => request.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(abort, 15000);
    try {
      const res = await fetch(url, { cache: 'no-store', ...options, signal: request.signal });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw Object.assign(new Error(body?.error || res.statusText), { code: res.status });
      }
      return await res.json();
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
    }
  }
  function post(url, body, signal) {
    return api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
  }
  async function openScan(ticket, signal, renew = false) {
    if (location.pathname !== '/' || location.hash !== '#scan/' + ticket) return null;
    if (scan?.ticket !== ticket) scan = { ticket, url: location.href };
    const entry = scan;
    if (entry.id && !renew) return entry.id;
    const grant = await post('/api/scan/redeem', { ticket }, signal);
    if (!signal.aborted && location.href === entry.url) {
      entry.id = grant.id;
      rememberTab(grant);
    }
    return grant.id;
  }
  function sessionUrl(id) {
    return id === scan?.id ? scan.url : path(id);
  }
  function navigate(url, replace = false) {
    if (new URL(url, location.href).href !== location.href) history[replace ? 'replaceState' : 'pushState'](null, '', url);
    refresh();
  }
  // Keep the original QR URL recoverable even while viewing a different terminal.
  function selectSession(id) {
    requestedSelection = id;
    if (!scan?.id || location.href !== scan.url) return navigate(id ? sessionUrl(id) : '/');
    const current = history.state?.scanId === scan.id ? history.state.processId : scan.id;
    if (current !== id) history.pushState({ scanId: scan.id, processId: id }, '', scan.url);
    refresh();
  }
  function directoryQuery() {
    return location.href === scan?.url && scan.id ? '?target=' + scan.id : '';
  }
  const renameDialog = $('rename-dialog'), nameInput = $('session-name');
  let editing;
  function editName(p) {
    editing = { id: p.id, identity, url: '/api/processes/' + p.id + '/name' + directoryQuery() };
    nameInput.value = p.customName || '';
    nameInput.placeholder = p.title || p.program;
    $('name-error').textContent = '';
    $('save-name').disabled = false;
    renameDialog.showModal();
    nameInput.select();
  }
  $('cancel-name').onclick = () => renameDialog.close();
  $('rename-form').onsubmit = async e => {
    e.preventDefault();
    const edit = editing, save = $('save-name');
    if (save.disabled) return;
    save.disabled = true;
    $('name-error').textContent = '';
    try {
      await api(edit.url, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identity: edit.identity, name: nameInput.value }) });
      if (editing === edit && renameDialog.open) renameDialog.close();
      checking?.controller.abort();
      await refresh();
    } catch (err) {
      if (editing === edit) $('name-error').textContent = err.code ? err.message : '保存失败，请检查连接后重试。';
    } finally {
      if (editing === edit) save.disabled = false;
    }
  };
  async function removeOffline(button, id) {
    const owner = identity, result = $('clear-result');
    button.disabled = true;
    result.textContent = '';
    try {
      const url = '/api/processes/offline' + (id ? '/' + id : '') + directoryQuery();
      const { removed } = await api(url, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identity: owner }) });
      if (identity === owner) result.textContent = removed ? '已清除 ' + removed + ' 个离线会话。' : '当前没有离线会话可清除。';
    } catch (err) {
      if (identity === owner) result.textContent = err.code ? err.message : '清除失败，请检查连接后重试。';
    } finally {
      button.disabled = false;
      checking?.controller.abort();
      await refresh();
    }
  }
  $('clear-offline').onclick = e => removeOffline(e.currentTarget);
  function list(rows) {
    const online = rows.filter(p => p.online), offline = rows.filter(p => !p.online);
    const devices = new Set(rows.map(p => p.device));
    $('device-list').replaceChildren();
    $('summary').textContent = rows.length ? devices.size + ' 台设备 · ' + online.length + ' 个在线'
      : '还没有连接的进程。请在配置好网关的工作设备上运行 my-cc --mode enterprise。';
    $('clear-offline').hidden = !offline.length;
    for (const [sessions, label] of [[online, '在线会话'], [offline, '离线会话']]) {
      if (online.length && offline.length) $('device-list').append(node('h2', label, 'session-heading'));
      appendDevices(sessions);
    }
    show('list');
  }
  function appendDevices(rows) {
    const devices = new Map();
    for (const p of rows) {
      if (!devices.has(p.device)) devices.set(p.device, []);
      devices.get(p.device).push(p);
    }
    for (const [device, processes] of devices) {
      const card = node('article', '', 'device'), header = node('div', '', 'device-head');
      header.append(node('span', '', 'monitor'), node('h2', device));
      card.append(header);
      for (const p of processes) {
        const row = node('div', '', 'process-row'), info = node('div', '', 'process-info');
        const name = displayName(p), rename = node('button', '重命名', 'link rename-session');
        rename.type = 'button';
        rename.setAttribute('aria-label', '重命名会话 ' + name + ' · ' + p.id.slice(-8));
        rename.onclick = () => editName(p);
        info.append(node('strong', name));
        if (p.startFolder) {
          const folder = node('div', '', 'process-folder');
          folder.append(node('span', '启动目录'), node('bdi', p.startFolder));
          info.append(folder);
        }
        info.append(node('small', p.program + ' · ' + new Date(p.started * 1000).toLocaleString() + ' · ' + p.id.slice(-8)));
        row.append(info, node('span', p.online ? '在线' : '离线', 'state' + (p.online ? '' : ' off')), rename);
        if (p.online) {
          const link = node('a', '进入终端 →', 'link row-link');
          link.setAttribute('aria-label', '进入终端 ' + name + ' · ' + p.id.slice(-8));
          link.href = sessionUrl(p.id); link.dataset.processId = p.id; row.append(link);
        } else {
          const button = node('button', '删除', 'remove-offline row-link');
          button.type = 'button';
          button.setAttribute('aria-label', '删除离线会话 ' + name + ' · ' + p.id.slice(-8));
          button.onclick = () => removeOffline(button, p.id);
          row.append(button);
        }
        card.append(row);
      }
      $('device-list').append(card);
    }
  }
  function activate(frame, focus) {
    if (frame.inert || !frame.isConnected) return;
    syncViewport();
    if (focus && matchMedia('(pointer:fine)').matches) {
      frame.focus({ preventScroll: true });
      frame.contentDocument?.querySelector('.xterm-helper-textarea')?.focus({ preventScroll: true });
    }
  }
  function bindSession(frame) {
    const doc = frame.contentDocument;
    const status = doc?.getElementById('statusbar');
    // A restored mobile tab can load its iframe before the shell renews its login.
    frame.toggleAttribute('data-load-failed', !status);
    if (!status) return;
    function syncIfActive() {
      if (frame === activeFrame()) syncViewport();
    }
    new frame.contentWindow.ResizeObserver(syncIfActive).observe(status, { box: 'border-box' });
    new frame.contentWindow.MutationObserver(syncIfActive).observe(doc.body, { attributes: true, attributeFilter: ['class'] });
    frame.contentWindow.addEventListener('keydown', e => {
      if (frame.inert || bar.hidden || $('session-picker').hidden) return;
      if (e.isComposing || !e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey) return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const tabs = [...$('session-strip').children], i = tabs.findIndex(a => a.dataset.processId === frame.dataset.processId);
      if (i < 0) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      selectSession(tabs[(i + (e.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length].dataset.processId);
    }, true);
    activate(frame, true);
  }
  function terminal(current, rows) {
    const title = displayName(current);
    const strip = $('session-strip'), select = $('session-select');
    const scroll = strip.scrollLeft;
    strip.replaceChildren(); select.replaceChildren();
    let group, previousProcess;
    const names = new Map();
    const groupKey = p => JSON.stringify([p.device, displayName(p)]);
    for (const p of rows) names.set(groupKey(p), (names.get(groupKey(p)) || 0) + 1);
    for (const p of rows) {
      const name = displayName(p);
      if (!previousProcess || p.device !== previousProcess.device || p.online !== previousProcess.online) {
        group = document.createElement('optgroup');
        group.label = p.online ? p.device : p.device + '（离线）'; select.append(group);
      }
      previousProcess = p;
      const option = new Option(name + ' · ' + p.id.slice(-8), p.id);
      option.dataset.label = option.text;
      option.disabled = !p.online; group.append(option);
      if (!p.online && p.id !== current.id) continue;
      const link = node('a', '');
      link.href = sessionUrl(p.id); link.dataset.processId = p.id; link.title = name + ' · ' + p.device;
      link.append(node('strong', name), node('small', (names.get(groupKey(p)) > 1 ? p.id.slice(-8) + ' · ' : '') + p.device));
      if (p.id === current.id) link.setAttribute('aria-current', 'page');
      strip.append(link);
      paintUnread(p.id);
    }
    $('session-picker').hidden = strip.childElementCount < 2;
    select.value = current.id;
    $('terminal-title').textContent = title;
    document.title = title + ' · ' + current.device;
    const previous = activeFrame();
    const switching = requestedSelection === current.id && previous?.dataset.processId !== current.id;
    requestedSelection = undefined;
    if (switching) requestFocus(previous, false);
    for (const f of host.children) f.inert = f.dataset.processId !== current.id;
    let frame = activeFrame();
    show('terminal');
    strip.scrollLeft = scroll;
    const selected = strip.querySelector('[aria-current]');
    if (selected) {
      const a = selected.getBoundingClientRect(), b = strip.getBoundingClientRect();
      if (a.left < b.left) strip.scrollLeft += a.left - b.left;
      if (a.right > b.right) strip.scrollLeft += a.right - b.right;
    }
    if (!frame) {
      frame = document.createElement('iframe');
      frame.dataset.processId = current.id;
      frame.dataset.managedViewport = '';
      frame.toggleAttribute('data-agent-attention', !!current.supportsAttention);
      if (switching) frame.dataset.requestedFocus = '1';
      frame.src = path(current.id) + 'terminal'; frame.title = title;
      frame.addEventListener('terminal-attention', e => attention(current.id, e.detail));
      frame.addEventListener('terminal-stream-change', () => syncWatcher(current.id));
      frame.addEventListener('load', () => bindSession(frame));
      host.append(frame);
    } else {
      frame.toggleAttribute('data-agent-attention', !!current.supportsAttention);
      if (switching) requestFocus(frame, true);
      frame.title = title; activate(frame, frame !== previous);
    }
    readSession(current.id);
  }
  async function loadProcesses(id, ticket, signal) {
    const url = '/api/processes' + (id ? '?target=' + id : '');
    const directory = () => api(url, { signal });
    const includesTarget = data => data && (!id || data.scope === id || data.processes.some(p => p.id === id));
    let data, authError;
    try { data = await directory(); }
    catch (err) { if (err.code !== 401) throw err; authError = err; }
    if (includesTarget(data)) {
      // Enrol tabs opened with a scan cookie from a previous gateway version.
      if (data.scope && !rememberedTab(data.scope) && enrollment !== data.scope) {
        enrollment = data.scope;
        try { await restoreScan(data.scope, signal); } catch { enrollment = null; }
      }
      return data;
    }
    // A full login for another account can coexist with a remembered scan.
    let restored;
    try {
      restored = await restoreScan(id, signal);
      if (restored.id) {
        const refreshed = await directory();
        if (!ticket || includesTarget(refreshed)) return refreshed;
      }
    } catch (err) {
      if (signal.aborted || !ticket) {
        if (restored?.id && err.code === 401) throw new Error('正在恢复终端连接');
        throw err;
      }
    }
    // Reopening the QR URL signs in again, even if an older restore proof is unusable.
    if (ticket) {
      await openScan(ticket, signal, true);
      return directory();
    }
    if (authError) throw authError;
    return data;
  }
  async function refresh() {
    if (document.hidden || loggingOut) return;
    const url = location.href, selection = history.state?.processId;
    if (checking?.url === url && checking.selection === selection && !checking.controller.signal.aborted) return;
    checking?.controller.abort();
    const scanRoute = location.pathname === '/' && location.hash.startsWith('#scan/');
    const ticket = scanRoute && /^#scan\/([\w-]{32})$/.exec(location.hash)?.[1];
    if (scanRoute && !ticket) { lastView = ''; return status('扫码链接格式无效。'); }
    const next = !scanRoute && location.pathname === '/' && new URLSearchParams(location.search).get('next');
    const controller = new AbortController(), { signal } = controller;
    checking = { url, selection, controller };
    let id = target() || (/^[a-f0-9]{64}$/.test(next) ? next : null);
    try {
      let source;
      if (ticket) {
        source = await openScan(ticket, signal);
        id = history.state?.scanId === source ? history.state.processId : source;
      }
      if (signal.aborted) return;
      const data = await loadProcesses(source || id, ticket, signal);
      if (signal.aborted) return;
      hadSession = true;
      unauthorizedSince = null;
      if (next && id) history.replaceState(null, '', path(id));
      const key = data.identity ?? JSON.stringify([data.owner, data.scope]);
      if (identity !== key) { updateProcesses([]); host.replaceChildren(); $('clear-result').textContent = ''; identity = key; }
      $('logout').hidden = false;
      const rows = data.processes.sort((a, b) => Number(b.online) - Number(a.online) || a.device.localeCompare(b.device) || a.started - b.started || a.id.localeCompare(b.id));
      updateProcesses(rows);
      if (source && id && id !== source && !rows.some(p => p.id === id)) id = source;
      const frame = activeFrame();
      if (frame?.hasAttribute('data-load-failed') && frame.dataset.processId === id && rows.some(p => p.id === id && p.online)) {
        frame.removeAttribute('data-load-failed');
        frame.contentWindow.location.replace(frame.src);
      }
      const signature = JSON.stringify([key, id, rows]);
      if (signature === lastView) {
        requestedSelection = undefined;
        return;
      }
      lastView = signature;
      for (const frame of [...$('terminal-host').children]) if (!rows.some(p => p.id === frame.dataset.processId)) frame.remove();
      if (!id) {
        if (requestedSelection === null) requestFocus(activeFrame(), false);
        requestedSelection = undefined;
        return list(rows);
      }
      const p = rows.find(p => p.id === id);
      if (!p) return status('当前账户没有可访问的对应进程。');
      if (!p.online && !$('terminal-host').querySelector('[data-process-id="' + id + '"]')) return status('设备已离线，正在等待重新连接。');
      terminal(p, rows);
    } catch (e) {
      if (signal.aborted) return;
      lastView = '';
      const sameView = id ? !$('terminal-view').hidden && activeFrame()?.dataset.processId === id : !$('list-view').hidden;
      if (e.code !== 401) unauthorizedSince = null;
      if (ticket) {
        if ($('terminal-view').hidden || !id || activeFrame()?.dataset.processId !== id) {
          status(e.code === 410 ? '终端已离线或扫码链接已失效。终端重新上线后会自动重试。' : '暂时无法连接扫码终端，正在重试。');
        }
      } else if (e.code === 401) {
        if (identity && sameView) {
          // Keep the current view while foreground requests recheck its credentials.
          const time = performance.now();
          unauthorizedSince ??= time;
          if (time - unauthorizedSince < AUTH_RECHECK_MS) return;
        }
        unauthorizedSince = null;
        updateProcesses([]); host.replaceChildren(); identity = ''; $('logout').hidden = true;
        if (pendingLogin !== id) $('recovery-process').hidden = true;
        pendingLogin = id;
        show('login');
      } else if (e.code === 409) {
        $('logout').hidden = false;
        if (!sameView) status(e.message);
      } else if (!sameView) status('暂时无法连接网关，正在重试。');
    } finally {
      if (checking?.controller === controller) checking = null;
    }
  }
  const picker = $('recovery-process');
  $('personal-key').addEventListener('input', () => { picker.hidden = true; });
  $('login-form').onsubmit = async e => {
    e.preventDefault();
    try {
      const key = $('personal-key').value, id = pendingLogin;
      const recover = e.submitter === $('recover-scan');
      const result = recover ? await post('/api/scan/link', { key, target: id || (picker.hidden ? null : picker.value) }) : await post('/api/session', { key });
      if (result.processes) {
        picker.replaceChildren(...result.processes.map(p => new Option(displayName(p) + ' · ' + p.device + ' · ' + p.id.slice(-8), p.id)));
        picker.hidden = !result.processes.length;
        $('login-error').textContent = picker.hidden ? '这把密钥当前没有在线终端。' : '选择要找回链接的终端，再点「找回扫码链接」。';
        if (!picker.hidden) picker.focus();
        return;
      }
      $('login-form').reset(); $('login-error').textContent = '';
      pendingLogin = null; picker.hidden = true;
      checking?.controller.abort();
      navigate(recover ? '/#scan/' + result.ticket : id ? path(id) : '/', true);
    } catch (err) { $('login-error').textContent = err.message; }
  };
  $('logout').onclick = async () => {
    loggingOut = true;
    checking?.controller.abort();
    try {
      await api('/api/session', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(rememberedTab() || {}) });
      forgetTab();
      try {
        localStorage.setItem(logoutKey, String(Date.now()));
        localStorage.removeItem(tabKey);
      } catch {}
      location.replace('/');
    }
    catch { loggingOut = false; status('退出失败，请检查连接后重试。'); }
  };
  $('session-select').onchange = e => selectSession(e.target.value);
  document.addEventListener('click', e => {
    const link = e.target.closest('a');
    if (!link || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || link.origin !== location.origin) return;
    e.preventDefault();
    if (link.dataset.processId) selectSession(link.dataset.processId);
    else if (link.classList.contains('workbench-back')) selectSession(null);
    else navigate(link.href);
  });
  window.addEventListener('popstate', () => {
    requestedSelection = scan && location.href === scan.url
      ? (history.state?.scanId === scan.id ? history.state.processId : scan.id) : target() || null;
    refresh();
  });
  window.addEventListener('hashchange', refresh);
  window.addEventListener('storage', e => {
    if (e.key === logoutKey && e.newValue) {
      loggingOut = true;
      checking?.controller.abort();
      location.replace('/');
    }
  });
  function suspend() {
    checking?.controller.abort();
    unauthorizedSince = null;
  }
  window.addEventListener('pagehide', suspend);
  window.addEventListener('pageshow', e => { if (e.persisted) refresh(); });
  window.addEventListener('focus', () => {
    readSession(activeFrame()?.dataset.processId);
    refresh();
  });
  window.addEventListener('online', refresh);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) suspend();
    else {
      readSession(activeFrame()?.dataset.processId);
      refresh();
    }
  });
  refresh();
  setInterval(() => {
    if (document.hidden) {
      for (const id of processes.keys()) syncWatcher(id);
      return;
    }
    if ($('login-view').hidden || hadSession || pendingLogin || rememberedTab()) refresh();
  }, 5000);
})();
