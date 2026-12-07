(() => {
  const $ = id => document.getElementById(id);
  const rootTitle = document.title;
  const target = () => /^\/p\/([a-f0-9]{64})\/$/.exec(location.pathname)?.[1];
  const path = id => '/p/' + id + '/';
  let sequence = 0, lastView = '', identity = '', pendingLogin = null, scan = null;
  const tabKey = 'mcc.scan.tab', logoutKey = 'mcc.scan.logout';
  let tabGrant = null, enrollment = null, confirmUnauthorized = null;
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
  async function restoreScan(id) {
    const tab = rememberedTab(id);
    const target = id || tab?.id || null;
    const restored = await post('/api/scan/restore', { target, resume: tab?.id === target ? tab.resume : undefined });
    if (restored.id) rememberTab(restored);
    return restored;
  }
  const host = $('terminal-host'), bar = document.querySelector('.terminal-top');
  const activeFrame = () => host.querySelector('iframe:not([inert])');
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
  async function api(url, options) {
    const res = await fetch(url, { cache: 'no-store', ...options });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data.error), { code: res.status });
    return data;
  }
  function post(url, body) {
    return api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }
  function openScan(ticket, renew = false) {
    if (location.pathname !== '/' || location.hash !== '#scan/' + ticket) return null;
    if (scan?.ticket !== ticket) scan = { ticket, url: location.href };
    const entry = scan;
    if (!entry.pending && (!entry.id || renew)) {
      entry.pending = post('/api/scan/redeem', { ticket }).then(grant => {
        entry.id = grant.id;
        if (location.href === entry.url) rememberTab(grant);
        return grant.id;
      }).finally(() => { entry.pending = null; });
    }
    return entry.pending || entry.id;
  }
  function sessionUrl(id) {
    return id === scan?.id ? scan.url : path(id);
  }
  function navigate(url, replace = false) {
    if (new URL(url, location.href).href !== location.href) history[replace ? 'replaceState' : 'pushState'](null, '', url);
    refresh();
  }
  function list(rows) {
    const devices = new Map();
    for (const p of rows) {
      if (!devices.has(p.device)) devices.set(p.device, []);
      devices.get(p.device).push(p);
    }
    $('device-list').replaceChildren();
    $('summary').textContent = rows.length ? devices.size + ' 台设备 · ' + rows.filter(p => p.online).length + ' 个在线'
      : '还没有连接的进程。请在配置好网关的工作设备上运行 my-cc --mode enterprise。';
    for (const [device, processes] of devices) {
      const card = node('article', '', 'device'), header = node('div', '', 'device-head');
      header.append(node('span', '', 'monitor'), node('h2', device));
      card.append(header);
      for (const p of processes) {
        const row = node('div', '', 'process-row'), info = node('div', '', 'process-info');
        info.append(node('strong', p.title || p.program), node('small', p.program + ' · ' + new Date(p.started * 1000).toLocaleString() + ' · ' + p.id.slice(-8)));
        row.append(info, node('span', p.online ? '在线' : '离线', 'state' + (p.online ? '' : ' off')));
        if (p.online) {
          const link = node('a', '进入终端 →', 'link row-link');
          link.href = sessionUrl(p.id); row.append(link);
        }
        card.append(row);
      }
      $('device-list').append(card);
    }
    show('list');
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
      navigate(tabs[(i + (e.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length].href);
    }, true);
    activate(frame, true);
  }
  function terminal(current, rows) {
    const title = current.title || current.program;
    const strip = $('session-strip'), select = $('session-select');
    const scroll = strip.scrollLeft;
    strip.replaceChildren(); select.replaceChildren();
    const groups = new Map(), names = new Map();
    const groupKey = p => JSON.stringify([p.device, p.title || p.program]);
    for (const p of rows) names.set(groupKey(p), (names.get(groupKey(p)) || 0) + 1);
    for (const p of rows) {
      const name = p.title || p.program;
      if (!groups.has(p.device)) {
        const group = document.createElement('optgroup');
        group.label = p.device; groups.set(p.device, group); select.append(group);
      }
      const option = new Option(name + ' · ' + p.id.slice(-8), p.id);
      option.disabled = !p.online; groups.get(p.device).append(option);
      if (!p.online && p.id !== current.id) continue;
      const link = node('a', '');
      link.href = sessionUrl(p.id); link.dataset.processId = p.id; link.title = name + ' · ' + p.device;
      link.append(node('strong', name), node('small', (names.get(groupKey(p)) > 1 ? p.id.slice(-8) + ' · ' : '') + p.device));
      if (p.id === current.id) link.setAttribute('aria-current', 'page');
      strip.append(link);
    }
    $('session-picker').hidden = strip.childElementCount < 2;
    select.value = current.id;
    $('terminal-title').textContent = title;
    document.title = title + ' · ' + current.device;
    const previous = activeFrame();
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
      frame.src = path(current.id) + 'terminal'; frame.title = title;
      frame.addEventListener('load', () => bindSession(frame));
      host.append(frame);
    } else { frame.title = title; activate(frame, frame !== previous); }
  }
  async function loadProcesses(id, ticket) {
    const url = '/api/processes' + (id ? '?target=' + id : '');
    let data, authError;
    try { data = await api(url); }
    catch (err) { if (err.code !== 401) throw err; authError = err; }
    if (data && (!id || data.scope === id || data.processes.some(p => p.id === id))) {
      // Enrol tabs opened with a scan cookie from a previous gateway version.
      if (data.scope && !rememberedTab(data.scope) && enrollment !== data.scope) {
        enrollment = data.scope;
        try { await restoreScan(data.scope); } catch { enrollment = null; }
      }
      return data;
    }
    // A full login for another account can coexist with a remembered scan.
    const restored = await restoreScan(id);
    if (restored.id || (ticket && await openScan(ticket, true))) {
      try { return await api(url); }
      catch (err) {
        // The gateway accepted the grant. A failed follow-up must not tear down the live frame.
        if (err.code === 401) throw new Error('正在恢复终端连接');
        throw err;
      }
    }
    if (authError) throw authError;
    return data;
  }
  async function refresh() {
    if (document.hidden) return;
    const serial = ++sequence;
    const scanRoute = location.pathname === '/' && location.hash.startsWith('#scan/');
    const ticket = scanRoute && /^#scan\/([\w-]{32})$/.exec(location.hash)?.[1];
    if (scanRoute && !ticket) { lastView = ''; return status('扫码链接格式无效。'); }
    const next = !scanRoute && location.pathname === '/' && new URLSearchParams(location.search).get('next');
    let id = target() || (/^[a-f0-9]{64}$/.test(next) ? next : null);
    try {
      if (ticket) id = await openScan(ticket);
      if (serial !== sequence) return;
      const data = await loadProcesses(id, ticket);
      if (serial !== sequence) return;
      confirmUnauthorized = null;
      if (next && id) history.replaceState(null, '', path(id));
      const key = JSON.stringify([data.owner, data.scope]);
      if (identity !== key) { $('terminal-host').replaceChildren(); identity = key; }
      $('logout').hidden = false;
      const rows = data.processes.sort((a, b) => a.device.localeCompare(b.device) || a.started - b.started || a.id.localeCompare(b.id));
      const frame = activeFrame();
      if (frame?.hasAttribute('data-load-failed') && frame.dataset.processId === id && rows.some(p => p.id === id && p.online)) {
        frame.removeAttribute('data-load-failed');
        frame.contentWindow.location.replace(frame.src);
      }
      const signature = JSON.stringify([key, id, rows]);
      if (signature === lastView) return;
      lastView = signature;
      for (const frame of [...$('terminal-host').children]) if (!rows.some(p => p.id === frame.dataset.processId)) frame.remove();
      if (!id) return list(rows);
      const p = rows.find(p => p.id === id);
      if (!p) return status('当前账户没有可访问的对应进程。');
      if (!p.online && !$('terminal-host').querySelector('[data-process-id="' + id + '"]')) return status('设备已离线，正在等待重新连接。');
      terminal(p, rows);
    } catch (e) {
      if (serial !== sequence) return;
      lastView = '';
      if (ticket) {
        if ($('terminal-view').hidden || !id || activeFrame()?.dataset.processId !== id) {
          status(e.code === 410 ? '终端已离线或扫码链接已失效。终端重新上线后会自动重试。' : '暂时无法连接扫码终端，正在重试。');
        }
      } else if (e.code === 401) {
        if (id && activeFrame()?.dataset.processId === id && confirmUnauthorized !== id) {
          confirmUnauthorized = id;
          setTimeout(refresh, 1000);
          return;
        }
        $('terminal-host').replaceChildren(); identity = ''; $('logout').hidden = true;
        if (pendingLogin !== id) $('recovery-process').hidden = true;
        pendingLogin = id;
        show('login');
      } else if (e.code === 409) {
        $('logout').hidden = false;
        if ($('terminal-view').hidden || activeFrame()?.dataset.processId !== id) status(e.message);
      } else if ($('terminal-view').hidden) status('暂时无法连接网关，正在重试。');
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
        picker.replaceChildren(...result.processes.map(p => new Option((p.title || p.program) + ' · ' + p.device + ' · ' + p.id.slice(-8), p.id)));
        picker.hidden = !result.processes.length;
        $('login-error').textContent = picker.hidden ? '这把密钥当前没有在线终端。' : '选择要找回链接的终端，再点「找回扫码链接」。';
        if (!picker.hidden) picker.focus();
        return;
      }
      $('login-form').reset(); $('login-error').textContent = '';
      pendingLogin = null; picker.hidden = true;
      navigate(recover ? '/#scan/' + result.ticket : id ? path(id) : '/', true);
    } catch (err) { $('login-error').textContent = err.message; }
  };
  $('logout').onclick = async () => {
    try {
      await api('/api/session', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(rememberedTab() || {}) });
      forgetTab();
      try {
        localStorage.setItem(logoutKey, String(Date.now()));
        localStorage.removeItem(tabKey);
      } catch {}
      location.replace('/');
    }
    catch { status('退出失败，请检查连接后重试。'); }
  };
  $('session-select').onchange = e => navigate(sessionUrl(e.target.value));
  document.addEventListener('click', e => {
    const link = e.target.closest('a');
    if (!link || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || link.origin !== location.origin) return;
    e.preventDefault(); navigate(link.href);
  });
  window.addEventListener('popstate', refresh);
  window.addEventListener('hashchange', refresh);
  window.addEventListener('storage', e => {
    if (e.key === logoutKey && e.newValue && location.hash.startsWith('#scan/')) location.replace('/');
  });
  window.addEventListener('pageshow', e => { if (e.persisted) refresh(); });
  window.addEventListener('online', refresh);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { ++sequence; confirmUnauthorized = null; }
    else refresh();
  });
  refresh();
  setInterval(() => { if ($('login-view').hidden) refresh(); }, 5000);
})();
