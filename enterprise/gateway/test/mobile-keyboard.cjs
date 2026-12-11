// Build both entry points first. Set MCC_TEST_BROWSER=webkit to use Playwright WebKit.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { createServer } = require("node:net");
const { randomBytes } = require("node:crypto");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { WebSocket } = require("ws");
const { chromium, webkit, devices, expect } = require("playwright/test");
const { setTimeout: delay } = require("node:timers/promises");
const launchBrowser = () => process.env.MCC_TEST_BROWSER === "webkit" ? webkit.launch() : chromium.launch({ channel: "chrome" });

async function freePort() {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function bottom(locator) {
  const { y, height } = await locator.boundingBox();
  return y + height;
}

async function checkTypingStatus(terminal, visibleBottom, visibleTop = 0) {
  const status = terminal.locator("#statusbar");
  await expect.poll(() => bottom(status)).toBeCloseTo(visibleBottom, 0);
  const bar = await status.boundingBox();
  await expect.poll(() => bottom(terminal.locator("#mobile-keys"))).toBeCloseTo(bar.y, 0);
  const connection = await terminal.locator("#status-text").boundingBox();
  const reader = await terminal.locator("#reader-toggle").boundingBox();
  assert.ok(connection.x + connection.width < bar.x + bar.width / 3);
  assert.ok(reader.x > bar.x + bar.width * 2 / 3);
  for (const selector of ["#status-dot", "#status-text", "#reader-toggle"]) {
    const control = terminal.locator(selector);
    const rect = await control.boundingBox();
    assert.ok(rect.y >= visibleTop && rect.y + rect.height <= visibleBottom + 0.5, selector);
    assert.ok(await control.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }), selector + " is covered");
  }
}

async function setVisualHeight(page, height, scale = 1, offsetTop = 0, offsetLeft = 0, width) {
  await page.evaluate(geometry => {
    const viewport = window.visualViewport;
    for (const [name, value] of Object.entries(geometry)) {
      delete viewport[name];
      if (geometry.height !== null && value != null) Object.defineProperty(viewport, name, { configurable: true, value });
    }
    viewport.dispatchEvent(new Event("resize"));
  }, { height, scale, offsetTop, offsetLeft, width: width ?? null });
}

async function checkIOSAddressBar(browser, url, storageState) {
  const context = await browser.newContext({ ...devices["iPhone 13"], storageState });
  try {
    const phone = await context.newPage();
    await phone.goto(url);
    const terminal = storageState ? phone.frameLocator("#terminal-host iframe:not([inert])") : phone;
    const status = terminal.locator("#statusbar");
    const reader = terminal.locator("#reader-toggle");
    await terminal.locator("#status-dot.connected").waitFor();
    await terminal.locator(".xterm-helper-textarea").focus();
    const layoutBottom = await bottom(status);
    const layoutHeight = await phone.evaluate(() => innerHeight);
    const keys = terminal.locator("#mobile-keys"), keyHeight = (await keys.boundingBox()).height;
    const screen = terminal.locator(".xterm-screen");
    await terminal.locator('.xterm[style*="scale("]').waitFor();
    const restingWidth = (await screen.boundingBox()).width;
    async function checkRow(height, offsetTop, keyboardOpen = true) {
      await setVisualHeight(phone, height, 1, offsetTop);
      const rowHeight = await status.evaluate(el => el.offsetHeight);
      const inset = Math.round(Math.max(0, layoutHeight - height - offsetTop - rowHeight));
      await expect.poll(() => bottom(status)).toBeCloseTo(layoutBottom - inset, 0);
      const row = await status.boundingBox();
      let keysBottom = row.y;
      if (storageState) {
        const tabs = phone.locator(".terminal-top");
        if (keyboardOpen) await expect(tabs).toBeHidden();
        else {
          await expect.poll(() => bottom(tabs)).toBeCloseTo(row.y, 0);
          keysBottom = (await tabs.boundingBox()).y;
        }
      }
      await expect.poll(() => bottom(keys)).toBeCloseTo(keysBottom, 0);
      await expect.poll(async () => (await keys.boundingBox()).height).toBeCloseTo(keyHeight, 0);
      await expect.poll(async () => (await screen.boundingBox()).width).toBeCloseTo(restingWidth, 0);
      const left = await terminal.locator("#status-text").boundingBox(), right = await reader.boundingBox();
      assert.ok(left.x + left.width < row.x + row.width / 3 && right.x > row.x + 2 * row.width / 3);
      if (keyboardOpen) await expect(terminal.locator("#status-size")).toBeHidden();
      else await expect(terminal.locator("#status-size")).toBeVisible();
    }
    await checkRow(layoutHeight - 60, 0, false);
    await checkRow(layoutHeight - 95, 0, false);
    await checkRow(420, 0);
    await checkRow(280, 0);
    await status.evaluate(el => { el.style.minHeight = "58px"; });
    await checkRow(385, 25);
    // A small remaining inset can fit only part of the status row.
    await checkRow(385, layoutHeight - 385 - 12);
    await reader.click();
    await expect(reader).toHaveAttribute("aria-pressed", "true");
    await setVisualHeight(phone, null);
    await expect(terminal.locator("html")).not.toHaveClass(/address-bar-row/);
    await expect.poll(() => bottom(status)).toBeCloseTo(layoutBottom, 0);
    if (storageState) await expect(phone.locator(".terminal-top")).toBeHidden();
  } finally { await context.close(); }
}

test("网关终端在软键盘显隐时保留会话、输入焦点和草稿", { timeout: 30000 }, async t => {
  const { createGateway } = await import("../server.mjs");
  const { digest, secret } = await import("../config.mjs");
  const dir = await mkdtemp(join(tmpdir(), "mcc-keyboard-"));
  const port = await freePort();
  const origin = "http://127.0.0.1:" + port;
  const key = secret(), config = join(dir, "server.toml");
  await writeFile(config, [
    'host="127.0.0.1"', 'port=' + port, 'public_origin="' + origin + '"', 'revision=1',
    '[[credentials]]', 'sha256="' + digest(key) + '"',
  ].join("\n"));
  const gateway = createGateway(config, ""), agents = [];
  t.after(async () => {
    for (const agent of agents) agent.terminate();
    await gateway.close();
    await rm(dir, { recursive: true, force: true });
  });
  await gateway.listen();

  async function register(program, device = "workstation", startFolder) {
    const agent = new WebSocket("ws://127.0.0.1:" + port + "/agent", { headers: { Authorization: "Bearer " + key } });
    agents.push(agent);
    await once(agent, "open");
    const registered = once(agent, "message");
    agent.send(JSON.stringify({ type: "register", instance: randomBytes(16).toString("hex"), device, program, startFolder, started: 1, scan: true, attention: 0 }));
    const { id, ticket } = JSON.parse((await registered)[0]);
    const session = { url: origin + "/p/" + id + "/", scanUrl: origin + "/#scan/" + ticket, id, ticket, input: "" };
    let version = 0;
    session.focus = [];
    session.disconnect = () => {
      const closed = once(agent, "close");
      agent.terminate();
      return closed;
    };
    session.alert = () => agent.send(JSON.stringify({ type: "title", title: program, version: ++version, attention: version }));
    session.setTitle = title => agent.send(JSON.stringify({ type: "title", title, version: ++version }));
    agent.on("message", (data, binary) => {
      if (binary) {
        if (data[4] === 0x02) session.input += data.subarray(5).toString();
        if (data[4] === 0x0b) session.focus.push(data[5]);
      } else {
        const message = JSON.parse(data);
        if (message.type === "open") {
          session.disconnectViewer = () => agent.send(JSON.stringify({ type: "close", stream: message.stream }));
          const resize = Buffer.from([0, 0, 0, 0, 0x03, 0, 60, 0, 120]);
          resize.writeUInt32BE(message.stream);
          agent.send(resize);
          const endReplay = Buffer.alloc(5);
          endReplay.writeUInt32BE(message.stream);
          endReplay[4] = 0x09;
          agent.send(endReplay);
        }
      }
    });
    return session;
  }
  const longFolder = "项目 " + "a".repeat(165) + "-release";
  const shell = await register("shell", "workstation", longFolder), editor = await register("editor");
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await page.addInitScript(() => {
    if (!navigator.virtualKeyboard) Object.defineProperty(navigator, "virtualKeyboard", { value: new EventTarget() });
  });
  await page.goto(origin);
  await page.fill("#personal-key", key);
  await page.click("#login-form button");
  await t.test("长启动目录不遮挡操作，手机点卡片留白、桌面点目录均可进入会话", async () => {
    const row = page.locator(".process-row").filter({ has: page.locator('a[data-process-id="' + shell.id + '"]') });
    const folder = row.locator(".process-folder bdi");
    await expect(folder).toHaveText(longFolder);
    await expect(page.locator(".process-folder")).toHaveCount(1);
    for (const width of [320, 1100]) {
      await page.setViewportSize({ width, height: 844 });
      const fits = await row.evaluate(el => {
        const folder = el.querySelector("bdi");
        const box = folder.getBoundingClientRect();
        const action = el.querySelector(".rename-session").getBoundingClientRect();
        return el.scrollWidth <= el.clientWidth && folder.scrollWidth <= folder.clientWidth &&
          el.querySelector("strong").getBoundingClientRect().bottom <= box.top &&
          box.bottom <= el.querySelector("small").getBoundingClientRect().top &&
          (box.right <= action.left || box.bottom <= action.top);
      });
      assert.ok(fits, "folder layout at " + width + "px");
      if (width === 320) {
        await row.tap({ position: { x: 6, y: 6 } });
      } else {
        const box = await folder.boundingBox();
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      }
      await expect(page).toHaveURL(shell.url);
      await page.getByRole("link", { name: "返回我的进程" }).click();
      await expect(folder).toBeVisible();
    }
    await page.setViewportSize({ width: 390, height: 844 });
  });
  await t.test("目录将不同设备的在线会话排在前面，并可逐个或一键清除离线会话", async () => {
    const first = await register("idle-first", "a-laptop", "归档"), second = await register("idle-second");
    await Promise.all([first.disconnect(), second.disconnect()]);
    await page.reload();
    await expect(page.locator(".process-row .state")).toHaveText(["在线", "在线", "离线", "离线"]);
    const offline = page.locator(".process-row").filter({ hasText: "idle-first" });
    await expect(offline.locator(".process-folder bdi")).toHaveText("归档");
    await offline.tap({ position: { x: 6, y: 6 } });
    await expect(page).toHaveURL(origin + "/");
    await page.getByRole("button", { name: /删除离线会话 idle-first/ }).click();
    await expect(page.locator(".process-row .state.off")).toHaveCount(1);
    await expect(page.getByRole("button", { name: /删除离线会话 idle-second/ })).toBeVisible();
    await page.getByRole("button", { name: "清除全部离线会话" }).click();
    await expect(page.locator(".process-row")).toHaveCount(2);
    await page.reload();
    await expect(page.locator(".process-row .state")).toHaveText(["在线", "在线"]);
    await expect(page.locator("#clear-offline")).toBeHidden();
  });
  await t.test("同名会话可分别命名，清空后恢复最新终端标题", async () => {
    const row = page.locator(".process-row").filter({ has: page.locator('a[data-process-id="' + shell.id + '"]') });
    const input = page.getByLabel("自定义名称");
    shell.setTitle("editor");
    await page.reload();
    await expect(page.locator(".process-info strong")).toHaveText(["editor", "editor"]);
    await row.getByRole("button", { name: /重命名/ }).tap();
    await input.fill("生产日志");
    await expect(page).toHaveURL(origin + "/");
    await page.getByRole("button", { name: "保存" }).click();
    await expect(row.locator("strong")).toHaveText("生产日志");
    shell.setTitle("部署完成");
    await page.reload();
    await expect(row.locator("strong")).toHaveText("生产日志");
    await expect(page.locator(".process-info strong", { hasText: /^editor$/ })).toHaveCount(1);
    await row.getByRole("link").click();
    await expect(page).toHaveTitle("生产日志 · workstation");
    await expect(page.locator('#session-strip [aria-current] strong')).toHaveText("生产日志");
    await expect(page.locator("#session-select option:checked")).toContainText("生产日志");
    await page.getByRole("link", { name: "返回我的进程" }).click();
    await row.getByRole("button", { name: /重命名/ }).click();
    await expect(input).toHaveValue("生产日志");
    await input.fill("");
    await input.press("Enter");
    await expect(row.locator("strong")).toHaveText("部署完成");
    shell.setTitle("shell");
    await page.reload();
    await expect(row.locator("strong")).toHaveText("shell");
  });
  await page.locator('#device-list a[href="/p/' + shell.id + '/"]').press("Enter");

  const bar = page.locator(".terminal-top");
  const frame = page.locator('#terminal-host iframe[data-process-id="' + shell.id + '"]');
  const terminal = frame.contentFrame();
  const status = terminal.locator("#statusbar");
  const keys = terminal.locator("#mobile-keys");
  const input = terminal.locator(".xterm-helper-textarea");
  await terminal.locator("#status-dot.connected").waitFor();
  await input.focus();
  await expect(bar).toBeVisible();
  await page.keyboard.type("draft ");
  const restingBottom = await bottom(status);
  async function checkBottomEdges(statusEdge, keysEdge) {
    await expect.poll(() => bottom(status)).toBe(statusEdge);
    await expect.poll(() => bottom(keys)).toBe(keysEdge);
  }

  const visualHeight = (...args) => setVisualHeight(page, ...args);
  async function checkTypingLayout() {
    await expect(bar).toBeHidden();
    await expect(status).toHaveCSS("margin-top", "0px");
    await expect(terminal.locator("#mobile-keys .key-row")).toHaveCSS("display", "grid");
    await expect(input).toBeFocused();
  }
  async function checkBrowsingLayout() {
    await expect(bar).toBeVisible();
    await expect(status).toHaveCSS("margin-top", "44px");
  }
  async function keyboardRect(rect) {
    await page.evaluate(rect => {
      const keyboard = navigator.virtualKeyboard;
      if (rect) Object.defineProperty(keyboard, "boundingRect", { configurable: true, value: DOMRect.fromRect(rect) });
      else delete keyboard.boundingRect;
      keyboard.dispatchEvent(new Event("geometrychange"));
    }, rect);
  }

  // Pinch zoom and small browser-toolbar changes also resize the visual viewport.
  await visualHeight(422, 2);
  await checkBrowsingLayout();
  await visualHeight(794);
  await checkBrowsingLayout();

  await visualHeight(420);
  await checkTypingLayout();
  await checkTypingStatus(terminal, 420);
  await visualHeight(385, 1, 25, 12, 360);
  await checkTypingStatus(terminal, 410, 25);
  await expect.poll(async () => (await status.boundingBox()).x).toBe(12);
  await expect.poll(async () => (await status.boundingBox()).width).toBe(360);
  await page.keyboard.insertText("发布验证");
  await expect.poll(() => shell.input).toContain("draft 发布验证");
  await page.keyboard.press("Alt+Shift+ArrowLeft");
  await expect(page).toHaveURL(shell.url);
  await visualHeight(null);
  await checkBrowsingLayout();
  await expect(input).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => shell.input.endsWith("\r")).toBe(true);
  expect(editor.input).toBe("");

  // Overlay and floating keyboards can leave both viewport sizes unchanged.
  await keyboardRect({ x: 0, y: 400, width: 390, height: 444 });
  await checkTypingLayout();
  await checkTypingStatus(terminal, 400);
  await keyboardRect({ x: 0, y: 450, width: 240, height: 394 });
  await checkTypingStatus(terminal, 450);
  await keyboardRect({ x: 65, y: 460, width: 260, height: 200 });
  await checkTypingLayout();
  await expect(frame).toHaveCSS("height", "844px");
  await checkBottomEdges(restingBottom, (await status.boundingBox()).y);
  await keyboardRect(null);
  await checkBrowsingLayout();

  // Some mobile WebViews resize the outer window along with the visual viewport.
  await page.setViewportSize({ width: 390, height: 535 });
  await checkTypingLayout();
  await checkBottomEdges(535, (await status.boundingBox()).y);
  await page.setViewportSize({ width: 390, height: 844 });
  await checkBrowsingLayout();
  await page.setViewportSize({ width: 844, height: 390 });
  await checkBrowsingLayout();
  await visualHeight(230);
  await checkTypingLayout();
  await checkTypingStatus(terminal, 230);
  await expect.poll(async () => (await terminal.locator("#terminal").boundingBox()).height).toBeGreaterThan(80);
  await visualHeight(null);
  await checkBrowsingLayout();
  await page.setViewportSize({ width: 667, height: 320 });
  await expect(keys.locator(".key-row")).toHaveCSS("display", "grid");
  const keysBox = await keys.boundingBox();
  for (const key of await keys.locator("button").all()) {
    const rect = await key.boundingBox();
    assert.ok(rect.x >= keysBox.x && rect.x + rect.width <= keysBox.x + keysBox.width);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const editorTab = bar.locator('a[data-process-id="' + editor.id + '"]');
  const shellTab = bar.locator('a[data-process-id="' + shell.id + '"]');
  editor.alert();
  await expect(editorTab).toHaveClass(/unread/);
  await expect(page.locator('iframe[data-process-id="' + editor.id + '"]')).toHaveCount(0);
  await editorTab.click();
  await expect(page).toHaveURL(editor.url);
  const editorFrame = page.frameLocator('iframe[data-process-id="' + editor.id + '"]:not([inert])');
  await editorFrame.locator('#status-dot.connected').waitFor();
  await expect(editorTab).not.toHaveClass(/unread/);
  await expect.poll(() => shell.focus.at(-1)).toBe(0);
  await expect.poll(() => editor.focus).toEqual([1]);
  shell.alert();
  await expect(shellTab).toHaveClass(/unread/);
  editor.alert();
  await expect(editorFrame.locator('#terminal-notice')).toHaveText('终端需要关注');
  await expect(editorTab).not.toHaveClass(/unread/);
  await editorFrame.locator('.xterm-helper-textarea').focus();
  await page.keyboard.press("Alt+Shift+ArrowRight");
  await expect(page).toHaveURL(shell.url);
  await expect(frame).toBeVisible();
  await expect(shellTab).not.toHaveClass(/unread/);
  await expect.poll(() => shell.focus.at(-1)).toBe(1);
  await expect.poll(() => editor.focus).toEqual([1, 0]);

  await t.test("阅读模式跟随当前会话，释放页签占位并保留阅读位置", async () => {
    const reader = terminal.locator("#reader-toggle"), surface = terminal.locator("#terminal");
    await reader.click();
    await expect(reader).toHaveAttribute("aria-pressed", "true");
    await expect(bar).toBeHidden();
    await expect(keys).toBeHidden();
    await expect(status).toHaveCSS("margin-top", "0px");
    await expect.poll(() => bottom(surface)).toBeCloseTo((await status.boundingBox()).y, 0);
    const pan = await surface.evaluate(el => {
      for (const [type, x] of [["touchstart", 200], ["touchmove", 125], ["touchend", null]]) {
        const event = new Event(type, { bubbles: true, cancelable: true });
        event.touches = x === null ? [] : [{ clientX: x, clientY: 100 }];
        el.dispatchEvent(event);
      }
      return el.scrollLeft;
    });
    assert.ok(pan > 0);
    await page.keyboard.press("Alt+Shift+ArrowLeft");
    await expect(page).toHaveURL(shell.url);
    await page.goBack();
    await expect(page).toHaveURL(editor.url);
    await expect(editorFrame.locator("#reader-toggle")).toHaveAttribute("aria-pressed", "false");
    await expect(bar).toBeVisible();
    await page.goForward();
    await expect(frame).toBeVisible();
    await expect(bar).toBeHidden();
    await expect(reader).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => surface.evaluate(el => el.scrollLeft)).toBe(pan);
    shell.disconnectViewer();
    await expect(terminal.locator("#status-text")).toHaveText("Disconnected");
    await terminal.locator("#status-dot.connected").waitFor();
    await expect(bar).toBeHidden();
    await expect.poll(() => surface.evaluate(el => el.scrollLeft)).toBe(pan);
    await visualHeight(420);
    await reader.click();
    await expect(bar).toBeHidden();
    await expect(keys).toBeVisible();
    await checkTypingStatus(terminal, 420);
    await visualHeight(null);
    await checkBrowsingLayout();
  });
  await checkIOSAddressBar(browser, shell.url, await page.context().storageState());

  await t.test("窄窗口进入阅读后，切到桌面布局仍可退出阅读并切换会话", async () => {
    const desktop = await browser.newContext({ viewport: { width: 700, height: 800 }, storageState: await page.context().storageState() });
    try {
      const tab = await desktop.newPage();
      await tab.goto(shell.url);
      const active = tab.frameLocator("#terminal-host iframe:not([inert])");
      const reader = active.locator("#reader-toggle"), tabs = tab.locator(".terminal-top");
      await active.locator("#status-dot.connected").waitFor();
      await reader.click();
      await tab.setViewportSize({ width: 1200, height: 800 });
      await expect(tabs).toBeHidden();
      await expect(reader).toBeVisible();
      await reader.click();
      await expect(tabs).toBeVisible();
      await expect.poll(() => bottom(tabs)).toBeCloseTo((await tab.locator("iframe:not([inert])").boundingBox()).y, 0);
      await active.locator(".xterm-helper-textarea").focus();
      await tab.keyboard.press("Alt+Shift+ArrowRight");
      await expect(tab).toHaveURL(editor.url);
    } finally { await desktop.close(); }
  });

  await t.test("同一手机页签从后台恢复和重新载入时，即使两个 Cookie 都丢失也能连回原终端", async () => {
    const phone = await browser.newContext({ ...devices["iPhone 13"] });
    try {
      // A previously signed-in phone can wake with only its QR grant left.
      assert.equal((await phone.request.post(origin + "/api/session", { headers: { Origin: origin }, data: { key } })).status(), 200);
      const tab = await phone.newPage();
      await tab.goto(shell.scanUrl);
      const terminal = tab.frameLocator("iframe");
      await terminal.locator("#status-dot.connected").waitFor();
      const grant = await tab.evaluate(() => JSON.parse(sessionStorage.getItem("mcc.scan.tab")));
      assert.equal(grant.id, shell.id);
      await terminal.locator("#reader-toggle").click();
      await tab.evaluate(() => {
        window.originalFrame = document.querySelector("iframe");
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await phone.clearCookies();
      shell.disconnectViewer();
      const restored = tab.waitForResponse(res => res.url().endsWith("/api/scan/restore") && res.ok());
      await tab.evaluate(() => {
        delete document.hidden;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await restored;
      await terminal.locator("#status-dot.connected").waitFor();
      assert.equal(await tab.evaluate(() => window.originalFrame === document.querySelector("iframe")), true);
      await expect(terminal.locator("#reader-toggle")).toHaveAttribute("aria-pressed", "true");
      await expect(tab.locator("#login-view")).toBeHidden();
      await expect(tab).toHaveURL(shell.scanUrl);
      assert.deepEqual((await phone.cookies()).map(c => c.name), ["mcc-scan"]);
      assert.equal((await phone.request.get(editor.url + "terminal")).status(), 200);
      // Old bookmarks containing just the process path can still use the same tab's grant.
      await phone.clearCookies();
      await tab.goto(shell.url);
      await terminal.locator("#status-dot.connected").waitFor();
      await expect(tab).toHaveURL(shell.url);
      await expect(tab.locator("#session-strip a")).toHaveCount(2);
      // A newly created browsing session has no sessionStorage, even when the origin's data survives.
      const state = await phone.storageState();
      const restarted = await browser.newContext({ storageState: { ...state, cookies: [] } });
      try {
        const cold = await restarted.newPage();
        await cold.goto(editor.url);
        await cold.frameLocator("iframe").locator("#status-dot.connected").waitFor();
        await expect(cold).toHaveURL(editor.url);
        await expect(cold.locator("#session-strip a")).toHaveCount(2);
      } finally { await restarted.close(); }
      await tab.locator(".workbench-back").click();
      await phone.clearCookies();
      await tab.locator("#logout").click();
      await expect(tab.locator("#login-view")).toBeVisible();
      assert.equal(await tab.evaluate(() => sessionStorage.getItem("mcc.scan.tab")), null);
      assert.equal(await tab.evaluate(() => localStorage.getItem("mcc.scan.tab")), null);
      const revoked = await phone.request.post(origin + "/api/scan/restore", {
        headers: { Origin: origin }, data: { target: shell.id, resume: grant.resume },
      });
      assert.deepEqual(await revoked.json(), { id: null });
    } finally { await phone.close(); }
  });

  await t.test("扫码过夜直接连回原终端，旧版恢复凭据仍可使用，退出后需登录", async () => {
    const first = await browser.newContext();
    const scanned = await first.newPage();
    await scanned.goto(shell.scanUrl);
    await scanned.frameLocator("iframe").locator("#status-dot.connected").waitFor();
    await expect(scanned).toHaveURL(shell.scanUrl);
    const state = await first.storageState();
    await first.close();
    // Reopen with only the cookies still held by the browser nine hours later.
    state.origins = [];
    state.cookies = state.cookies.filter(c => c.expires > Date.now() / 1000 + 9 * 3600);
    assert.deepEqual(state.cookies.map(c => c.name).sort(), ["mcc-scan", "mcc-scan-restore"]);
    const resume = await browser.newContext({ storageState: { ...state, cookies: state.cookies.filter(c => c.name === "mcc-scan") } });
    try {
      const foreground = await resume.newPage();
      // Restore an iframe that got a 401 before the outer page finished checking its login.
      await foreground.route("**/p/*/terminal", route => route.fulfill({ status: 401, contentType: "application/json", body: '{"error":"请登录网关"}' }), { times: 1 });
      await foreground.goto(shell.url);
      await foreground.locator("iframe[data-load-failed]").waitFor();
      await foreground.evaluate(() => window.dispatchEvent(new Event("online")));
      await foreground.frameLocator("iframe").locator("#status-dot.connected").waitFor();
      await expect(foreground.locator("#login-view")).toBeHidden();
    } finally { await resume.close(); }
    // Existing phones can still present just the restore cookie after a restart or an upgrade.
    state.cookies = state.cookies.filter(c => c.name === "mcc-scan-restore");
    const reopened = await browser.newContext({ storageState: state });
    try {
      const restored = await reopened.newPage();
      await restored.goto(shell.url);
      await restored.frameLocator("iframe").locator("#status-dot.connected").waitFor();
      await expect(restored).toHaveURL(shell.url);
      await expect(restored.locator("#session-strip a")).toHaveCount(2);
      await restored.locator(".workbench-back").click();
      await restored.locator("#logout").click();
      await expect(restored.locator("#login-view")).toBeVisible();
      await restored.goto(shell.url);
      await expect(restored.locator("#login-view")).toBeVisible();
    } finally { await reopened.close(); }
  });

  await t.test("地址栏保留扫码原链，授权丢失和全新页签都能只凭此地址重新进入", async () => {
    const phone = await browser.newContext({ ...devices["iPhone 13"] });
    try {
      const tab = await phone.newPage();
      await tab.route("**/api/scan/redeem", route => route.fulfill({ status: 410, contentType: "application/json", body: '{"error":"终端暂时离线"}' }), { times: 1 });
      await tab.goto(shell.scanUrl);
      await expect(tab.locator("#status")).toContainText("已离线");
      await expect(tab).toHaveURL(shell.scanUrl);
      await expect(tab.locator("#login-view")).toBeHidden();
      await tab.evaluate(() => window.dispatchEvent(new Event("online")));
      const terminal = tab.locator('iframe[data-process-id="' + shell.id + '"]:not([inert])');
      await terminal.contentFrame().locator("#status-dot.connected").waitFor();
      await expect(tab).toHaveURL(shell.scanUrl);
      const firstFrame = await terminal.elementHandle();
      // Expire all browser grants while the page is suspended, including its remembered tab proof.
      await tab.evaluate(() => {
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await phone.request.delete(origin + "/api/session", { headers: { Origin: origin } });
      await phone.clearCookies();
      // A stale restoration cookie can keep failing even though the QR itself is still valid.
      await tab.route("**/api/scan/restore", route => route.fulfill({ status: 409, json: { error: "旧会话暂不可用" } }));
      shell.disconnectViewer();
      const renewed = tab.waitForResponse(r => r.url().endsWith("/api/scan/redeem") && r.ok(), { timeout: 5000 });
      await tab.evaluate(() => {
        sessionStorage.clear(); localStorage.clear(); delete document.hidden;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await renewed;
      await tab.unroute("**/api/scan/restore");
      await terminal.contentFrame().locator("#status-dot.connected").waitFor();
      assert.equal(await firstFrame.evaluate(f => f === document.querySelector("iframe")), true);
      await expect(tab).toHaveURL(shell.scanUrl);
      await phone.clearCookies();
      await tab.evaluate(() => { sessionStorage.clear(); localStorage.clear(); });
      await tab.reload();
      await terminal.contentFrame().locator("#status-dot.connected").waitFor();
      await expect(tab).toHaveURL(shell.scanUrl);
      await tab.locator(".workbench-back").click();
      await expect(tab.locator("#list-view")).toBeVisible();
      await tab.goBack();
      await terminal.contentFrame().locator("#status-dot.connected").waitFor();
      await expect(tab).toHaveURL(shell.scanUrl);
      await tab.goto(editor.scanUrl);
      await tab.frameLocator('iframe[data-process-id="' + editor.id + '"]:not([inert])').locator("#status-dot.connected").waitFor();
      await expect(tab).toHaveURL(editor.scanUrl);
      await expect(tab.locator("#session-strip a")).toHaveCount(2);
      await tab.locator('#session-strip a[data-process-id="' + shell.id + '"]').click();
      const switched = tab.frameLocator('iframe[data-process-id="' + shell.id + '"]:not([inert])');
      await switched.locator("#status-dot.connected").waitFor();
      await expect(tab).toHaveURL(editor.scanUrl);
      await phone.clearCookies();
      await tab.evaluate(() => { sessionStorage.clear(); localStorage.clear(); });
      await tab.reload();
      await switched.locator("#status-dot.connected").waitFor();
      await expect(tab).toHaveURL(editor.scanUrl);
      await tab.goBack();
      await tab.frameLocator('iframe[data-process-id="' + editor.id + '"]:not([inert])').locator("#status-dot.connected").waitFor();
      await tab.locator(".workbench-back").click();
      await tab.locator("#logout").click();
      await expect(tab.locator("#login-view")).toBeVisible();
      await expect(tab).toHaveURL(origin + "/");
    } finally { await phone.close(); }
  });

  await t.test("手机挂起一夜后，旧凭据恢复请求无响应也能自动连回当前终端", async () => {
    const phone = await browser.newContext({ ...devices["iPhone 13"] });
    try {
      const tab = await phone.newPage();
      await tab.clock.install();
      await tab.goto(shell.scanUrl);
      await tab.locator('#session-strip a[data-process-id="' + editor.id + '"]').click();
      const terminal = tab.frameLocator('iframe[data-process-id="' + editor.id + '"]:not([inert])');
      await terminal.locator("#status-dot.connected").waitFor();
      await tab.evaluate(() => {
        window.originalFrame = document.querySelector("iframe:not([inert])");
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await tab.clock.fastForward(10 * 3600 * 1000);
      await phone.clearCookies();
      editor.disconnectViewer();
      const pending = tab.waitForRequest(req => req.url().endsWith("/api/scan/restore"));
      await tab.route("**/api/scan/restore", () => {});
      await tab.evaluate(() => {
        delete document.hidden;
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await pending;
      const renewed = tab.waitForResponse(res => res.url().endsWith("/api/scan/redeem") && res.ok(), { timeout: 5000 });
      await tab.clock.fastForward(16000);
      await renewed;
      await terminal.locator("#status-dot.connected").waitFor({ timeout: 8000 });
      assert.ok(await tab.evaluate(() => window.originalFrame === document.querySelector("iframe:not([inert])")));
      await expect(tab.locator("#login-view")).toBeHidden();
      await expect(tab).toHaveURL(shell.scanUrl);
    } finally { await phone.close(); }
  });

  await t.test("切后台一分钟后连续收到 401，已登录的目录和终端保留原页直到凭据恢复", async () => {
    for (const url of [shell.url, origin + "/"]) {
      const phone = await browser.newContext({ ...devices["iPhone 13"] });
      try {
        const login = await phone.request.post(origin + "/api/session", { headers: { Origin: origin }, data: { key } });
        assert.equal(login.status(), 200);
        const cookies = await phone.cookies();
        const tab = await phone.newPage();
        await tab.clock.install();
        await tab.goto(url);
        const view = tab.locator(url === shell.url ? "#terminal-view" : "#list-view");
        await expect(view).toBeVisible();
        if (url === shell.url) await tab.frameLocator("iframe").locator("#status-dot.connected").waitFor();
        await tab.evaluate(() => {
          window.originalFrame = document.querySelector("iframe");
          Object.defineProperty(document, "hidden", { configurable: true, value: true });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await phone.clearCookies();
        await tab.clock.fastForward(60000);
        async function response(path, status) {
          const res = await tab.waitForResponse(r => new URL(r.url()).pathname === path && r.status() === status, { timeout: 5000 });
          await res.finished();
          // Let the page process the response body before advancing to the next poll.
          await tab.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
        }
        await tab.route("**/api/processes*", route => route.fulfill({ status: 503, json: { error: "网关暂不可用" } }), { times: 1 });
        const wake = response("/api/processes", 503);
        await tab.evaluate(() => {
          delete document.hidden;
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await wake;
        assert.ok(await view.isVisible());
        for (let i = 0; i < 3; i++) {
          const checked = response("/api/scan/restore", 200);
          await tab.clock.fastForward(5000);
          await checked;
          assert.ok(await view.isVisible(), "连续鉴权失败时应保留之前打开的页面");
        }
        await phone.addCookies(cookies);
        const recovered = response("/api/processes", 200);
        await tab.clock.fastForward(5000);
        await recovered;
        await expect(view).toBeVisible();
        await expect(tab).toHaveURL(url);
        assert.ok(await tab.evaluate(() => window.originalFrame === document.querySelector("iframe")));

        // A server-side logout also invalidates any previously issued copy of the cookie.
        const logout = await phone.request.delete(origin + "/api/session", { headers: { Origin: origin } });
        assert.ok(logout.ok());
        await phone.addCookies(cookies);
        const denied = response("/api/scan/restore", 200);
        await tab.clock.fastForward(5000);
        await denied;
        await tab.clock.fastForward(35000);
        await expect(tab.locator("#login-view")).toBeVisible();
        await expect(tab.locator("iframe")).toHaveCount(0);
      } finally { await phone.close(); }
    }
  });

  await t.test("旧进程页自动离开暂时的登录表单，慢请求也能完成恢复", async () => {
    const phone = await browser.newContext({ ...devices["iPhone 13"] });
    const slow = Promise.withResolvers();
    try {
      const login = await phone.request.post(origin + "/api/session", { headers: { Origin: origin }, data: { key } });
      assert.equal(login.status(), 200);
      const tab = await phone.newPage();
      await tab.clock.install();
      let requests = 0;
      await tab.route("**/api/processes?target=*", async route => {
        requests++;
        if (requests === 1) return route.fulfill({ status: 401, contentType: "text/html", body: "Unauthorized" });
        await slow.promise;
        await route.continue();
      });
      await tab.goto(shell.url);
      await expect(tab.locator("#login-view")).toBeVisible();
      await tab.clock.fastForward(5000);
      await expect.poll(() => requests).toBe(2);
      await tab.clock.fastForward(5500);
      slow.resolve();
      await tab.frameLocator("iframe").locator("#status-dot.connected").waitFor({ timeout: 5000 });
      assert.equal(requests, 2);
      await expect(tab).toHaveURL(shell.url);
      await expect(tab.locator("#login-view")).toBeHidden();
    } finally { slow.resolve(); await phone.close(); }
  });

  await t.test("只有旧进程地址或网关首页时，在手机找回同一个扫码链接", async () => {
    for (const url of [shell.url, origin + "/?next=" + shell.id, origin + "/"]) {
      const phone = await browser.newContext({ ...devices["iPhone 13"] });
      try {
        const tab = await phone.newPage();
        await tab.goto(url);
        await expect(tab.locator("#login-view")).toBeVisible();
        await expect(tab).toHaveURL(url);
        await tab.fill("#personal-key", key);
        await tab.click("#recover-scan");
        if (url === origin + "/") {
          await tab.selectOption("#recovery-process", shell.id);
          await tab.click("#recover-scan");
        }
        await tab.frameLocator("iframe").locator("#status-dot.connected").waitFor();
        await expect(tab).toHaveURL(shell.scanUrl);
        assert.equal((await phone.cookies()).some(c => c.name === "mcc"), false);
      } finally { await phone.close(); }
    }
  });
});

test("个人直连使用共享页面，键盘显隐和连接探测保留输入", { timeout: 30000 }, async t => {
  const port = await freePort(), token = randomBytes(24).toString("hex");
  const root = join(__dirname, "../../..");
  const binary = process.env.MCC_TEST_BINARY || join(root, "target/debug", process.platform === "win32" ? "my-cc.exe" : "my-cc");
  const child = spawn(binary, ["--mode", "personal", "--port", String(port), "--token", token, "--",
    "node", join(__dirname, "startup-modes.mjs"), "--child"], { windowsHide: true });
  const exited = once(child, "exit");
  child.stdout.on("data", bytes => {
    if (bytes.includes("\x1b[6n")) child.stdin.write("\x1b[1;1R");
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.write("\rdone\r");
      await Promise.race([exited, delay(1000, undefined, { ref: false })]);
      if (child.exitCode === null) child.kill();
    }
    await exited;
  });
  const origin = "http://127.0.0.1:" + port;
  await expect.poll(() => fetch(origin).then(r => r.ok, () => false)).toBe(true);
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  for (const [url, file] of [["/", "index.html"], ["/ui/terminal-viewport.js", "terminal-viewport.js"]]) {
    const response = await page.request.get(origin + url);
    assert.ok(response.ok());
    assert.ok((await response.body()).equals(await readFile(join(root, "static", file))), file);
  }
  let connections = 0, pongs = 0, webFocusReports = 0;
  page.on("websocket", ws => {
    connections++;
    ws.on("framesent", ({ payload }) => {
      if (payload[0] === 2 && ['\x1b[I', '\x1b[O'].includes(payload.subarray(1).toString())) webFocusReports++;
    });
    ws.on("framereceived", ({ payload }) => { if (payload[0] === 8) pongs++; });
  });
  await page.goto(origin + "/?token=" + token);
  await page.locator("#status-dot.connected").waitFor();
  await checkIOSAddressBar(browser, page.url());
  child.stdin.write("notice\r");
  await expect(page.locator("#terminal-notice")).toHaveText("终端需要关注");
  const textarea = page.locator(".xterm-helper-textarea");
  await textarea.evaluate(el => el.blur());
  await textarea.focus();
  const fresh = await browser.newPage();
  await fresh.addInitScript(() => {
    window.noticeCount = 0;
    new MutationObserver(records => {
      for (const record of records) {
        if (record.target.id === 'terminal-notice' && record.addedNodes.length) window.noticeCount++;
      }
    }).observe(document, { childList: true, subtree: true });
  });
  let replayEnded = false;
  fresh.on("websocket", ws => ws.on("framereceived", ({ payload }) => { if (payload[0] === 9) replayEnded = true; }));
  await fresh.goto(page.url());
  await expect.poll(() => replayEnded).toBe(true);
  await expect(fresh.locator("#terminal-notice")).toBeEmpty();
  child.stdin.write("notice\r");
  await expect(fresh.locator("#terminal-notice")).toHaveText("终端需要关注");
  assert.equal(await fresh.evaluate(() => window.noticeCount), 1);
  await fresh.evaluate(() => {
    window.systemNotices = [];
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    window.Notification = class {
      static permission = 'granted';
      constructor(title, options) { window.systemNotices.push({ title, ...options }); }
    };
  });
  child.stdin.write("notice\r");
  await expect.poll(() => fresh.evaluate(() => window.systemNotices.length)).toBe(1);
  await fresh.close();
  const status = page.locator("#statusbar"), input = page.locator(".xterm-helper-textarea");
  await input.focus();
  await expect(status).toHaveCSS("margin-top", "0px");
  const restingBottom = await bottom(status);
  await page.keyboard.type("do");
  await setVisualHeight(page, 385, 1, 25, 12, 360);
  await checkTypingStatus(page, 410, 25);
  await expect.poll(async () => (await status.boundingBox()).x).toBe(12);
  await expect.poll(async () => (await status.boundingBox()).width).toBe(360);
  const reader = page.locator("#reader-toggle");
  await reader.click();
  await expect(reader).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#mobile-keys")).toBeHidden();
  await expect.poll(() => bottom(status)).toBeCloseTo(410, 0);
  await reader.click();
  await input.focus();
  await checkTypingStatus(page, 410, 25);
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await expect(page.locator("#status-text")).toHaveText("Offline");
  await checkTypingStatus(page, 410, 25);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => pongs).toBeGreaterThan(0);
  await page.locator("#status-dot.connected").waitFor();
  await setVisualHeight(page, null);
  await expect.poll(() => bottom(status)).toBe(restingBottom);
  await expect.poll(() => bottom(page.locator("#mobile-keys"))).toBe((await status.boundingBox()).y);
  await expect(input).toBeFocused();
  await page.keyboard.type("ne");
  await page.keyboard.press("Enter");
  await expect.poll(() => child.exitCode).toBe(0);
  assert.equal(connections, 1);
  assert.equal(webFocusReports, 0);
});
