import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const extension = fileURLToPath(new URL('../', import.meta.url)).replace(/[\\/]$/, '');
const tempParent = path.join(extension, 'test');
const profile = await mkdtemp(path.join(tempParent, '.smoke-'));
const requests = [];
const config = { ok: true, hasToken: false, manualPhoneHost: '', preferTransport: 'wifi_first', sendShortcut: 'enter', autoRefresh: false, alignSessionDefault: true };
let delay = 0;
let status = { ok: true, transport: "wifi", queueLength: 3, paired: true };
const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const server = createServer(async (request, response) => {
  const url = new URL(request.url, 'http://invalid.invalid');
  if (url.origin !== 'http://127.0.0.1:19765') return response.writeHead(403).end();
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const rawBuffer = Buffer.concat(chunks);
  if (url.pathname === '/api/upload' && request.method === 'POST') {
    const fileName = decodeURIComponent(String(request.headers['x-file-name'] ?? ''));
    requests.push({ path: url.pathname, method: request.method, fileName, mimeType: request.headers['x-file-mime'], rawBytes: rawBuffer });
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-File-Name, X-File-Mime');
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ ok: true, stagedId: 'smoke-staged-1', displayName: fileName, sizeBytes: rawBuffer.length }));
    return;
  }
  const body = rawBuffer.length ? JSON.parse(rawBuffer) : undefined;
  requests.push({ path: url.pathname, method: request.method, body });
  let payload = { ok: true };
  if (url.pathname === '/api/status') payload = status;
  if (url.pathname === '/api/config') {
    if (body) {
      const { token, ...updates } = body;
      Object.assign(config, updates);
      if (token) {
        config.hasToken = true;
        config.tokenPreview = `${token.slice(0, 4)}...${token.slice(-4)}`;
      }
    }
    payload = { ...config };
  }
  if (url.pathname === '/api/send') await nap(delay);
  if (url.pathname === '/api/action/stop') payload.stopped = true;
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-File-Name, X-File-Mime');
  response.setHeader('Content-Type', 'application/json');
  response.end(JSON.stringify(payload));
});
server.on('connect', (_, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
// Chromium drives an isolated mock ChatGPT page and an HTTP proxy. The proxy
// answers loopback requests without using the running PC Bridge or a phone.
const chromium = process.env.BRIDGE_CHROMIUM_BINARY || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const chrome = spawn(chromium, [
  '--headless=new', '--no-first-run', '--disable-background-networking', '--disable-default-apps',
  '--enable-unsafe-extension-debugging', '--remote-debugging-pipe', `--user-data-dir=${profile}`,
  `--proxy-server=http://127.0.0.1:${server.address().port}`, '--proxy-bypass-list=<-loopback>', 'about:blank'
], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], windowsHide: true });
const stderr = [];
chrome.stderr.on('data', (data) => stderr.push(String(data)));
const pending = new Map();
const paused = [];
let cdpId = 0;
let buffered = '';
let navigations = 0;
const fixture = Buffer.from(`<!doctype html><meta charset="utf-8"><title>Mock ChatGPT</title>
  <textarea id="prompt-textarea" placeholder="询问 ChatGPT"></textarea>
  <script nonce="smoke-fixture">
    const composer = document.getElementById('prompt-textarea');
    window.captured = {};
    for (const type of ['keydown', 'keypress', 'keyup', 'paste', 'input', 'compositionstart', 'compositionupdate', 'compositionend']) {
      window.addEventListener(type, event => {
        captured[type] = (captured[type] || 0) + 1;
        if (type !== 'keydown' && type !== 'paste') return;
        if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) return;
        composer.focus();
        if (type === 'paste') composer.value += event.clipboardData?.getData('text/plain') || '';
      }, true);
    }
  </script>`).toString('base64');
function cdp(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    const id = ++cdpId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 12000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      if (message.error) reject(new Error(`${method}: ${message.error.message}`));
      else resolve(message.result);
    });
    chrome.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
  });
}
chrome.stdio[4].setEncoding('utf8');
chrome.stdio[4].on('data', (chunk) => {
  buffered += chunk;
  for (let boundary = buffered.indexOf('\0'); boundary !== -1; boundary = buffered.indexOf('\0')) {
    const message = JSON.parse(buffered.slice(0, boundary));
    buffered = buffered.slice(boundary + 1);
    if (message.id) {
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    }
    if (message.method === 'Fetch.requestPaused') {
      navigations++;
      paused.push(cdp('Fetch.fulfillRequest', {
        requestId: message.params.requestId, responseCode: 200, body: fixture,
        responseHeaders: [
          { name: 'Content-Type', value: 'text/html; charset=utf-8' },
          { name: 'Content-Security-Policy', value: "default-src 'none'; frame-src 'self'; script-src 'nonce-smoke-fixture'; require-trusted-types-for 'script'; img-src data:" }
        ]
      }, message.sessionId));
    }
  }
});
async function waitFor(check, label, attempts = 60) {
  for (let index = 0; index < attempts; index++) {
    const result = await check();
    if (result) return result;
    await nap(100);
  }
  throw new Error(`Timed out: ${label}`);
}

try {
  const version = await cdp('Browser.getVersion');
  console.log(version.product);
  const { id: extensionId } = await cdp('Extensions.loadUnpacked', { path: extension });
  assert.ok(extensionId);
  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  const tab = (method, params) => cdp(method, params, sessionId);
  await tab('DOM.enable');
  await tab('Fetch.enable', { patterns: [{ urlPattern: 'https://chatgpt.com/*', resourceType: 'Document' }] });
  await tab('Page.navigate', { url: 'https://chatgpt.com/' });
  const extensionOrigin = `chrome-extension://${extensionId}`;
  const panelUrl = `${extensionOrigin}/panel.html`;
  const panelSessions = new Map();
  async function evaluate(expression, session) {
    const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, returnByValue: true }, session);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }
  const onPage = (expression) => evaluate(expression, sessionId);
  async function onPanel(expression) {
    const { targetInfos } = await cdp('Target.getTargets');
    const panel = targetInfos.find(({ type, url }) => type === 'iframe' && url === panelUrl);
    if (!panel) return undefined;
    if (!panelSessions.has(panel.targetId)) {
      const { sessionId: panelSession } = await cdp('Target.attachToTarget', { targetId: panel.targetId, flatten: true });
      panelSessions.set(panel.targetId, panelSession);
    }
    return evaluate(expression, panelSessions.get(panel.targetId));
  }
  async function onNode(nodeId, operation, value) {
    return onPanel(`(() => {
      const node = document.getElementById(${JSON.stringify(nodeId)});
      return node ? (${operation.toString()}).call(node, ${JSON.stringify(value)}) : undefined;
    })()`);
  }
  const text = (name) => onNode(name, function () { return this.textContent; });
  const click = (name) => onNode(name, function () { this.click(); return true; });
  const value = (name, value) => onNode(name, function (value) {
    if (value !== undefined) {
      this.value = value;
      this.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
    }
    return this.value;
  }, value);
  const sends = () => requests.filter((call) => call.path === '/api/send');
  await waitFor(async () => (await text('pill-status')) === 'Wi-Fi', 'Wi-Fi status from proxy');
  await onPage(`window.blockedForeignFrame = false;
    document.addEventListener('securitypolicyviolation', event => {
      if (event.effectiveDirective === 'frame-src' && event.blockedURI.startsWith('https://csp-probe.invalid')) {
        blockedForeignFrame = true;
      }
    });
    const forbiddenFrame = document.createElement('iframe');
    forbiddenFrame.src = 'https://csp-probe.invalid/';
    document.body.append(forbiddenFrame);`);
  await waitFor(() => onPage('blockedForeignFrame'), 'frame-src self enforced for page-authored cross-origin iframe');
  await onPage('forbiddenFrame.remove()');
  const frameId = 'chatgpt-phone-bridge-frame';
  const frameBox = () => onPage(`(() => {
    const r = document.getElementById('${frameId}').getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  })()`);
  const collapsed = await frameBox();
  assert.ok(collapsed.width <= 200 && collapsed.height <= 45);
  await onPage(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    const clipboardData = new DataTransfer(); clipboardData.setData('text/plain', 'host positive control');
    document.body.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData }));`);
  assert.deepEqual(await onPage('captured'), { keydown: 1, paste: 1 });
  assert.equal(await onPage('document.getElementById("prompt-textarea").value'), 'host positive control');
  await onPage('captured = {}; document.getElementById("prompt-textarea").value = "";');
  await click('open');
  assert.equal(await text('queue'), '排队 3');
  await waitFor(async () => (await frameBox()).width === 380 && (await frameBox()).height > 100, 'authenticated expanded frame resize');
  await onPanel("window.editorClick = null; document.addEventListener('mousedown', e => { editorClick = [e.target.id, e.clientX, e.clientY]; });");
  let previousBox;
  const frame = await waitFor(async () => {
    const box = await frameBox();
    const currentBox = JSON.stringify(box);
    if (previousBox === currentBox) return box;
    previousBox = currentBox;
    return null;
  }, 'frame geometry settled');
  const editor = await waitFor(() => onPanel(`(() => {
    const r = document.getElementById('message').getBoundingClientRect();
    const x = r.left + 10, y = r.top + 10;
    return document.elementFromPoint(x, y)?.id === 'message' ? { x, y } : null;
  })()`), 'editor is inside the resized frame');
  const point = { x: frame.x + editor.x, y: frame.y + editor.y, button: 'left', clickCount: 1 };
  await tab('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
  await tab('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
  assert.equal(await onPage('document.activeElement.id'), frameId);
  assert.equal(await onPanel('document.activeElement.id'), 'message',
    JSON.stringify({ frame, editor, point, hit: await onPanel('editorClick') }));
  await tab('Input.insertText', { text: '中文' });
  await tab('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', text: 'a', windowsVirtualKeyCode: 65 });
  await tab('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
  await tab('Input.insertText', { text: '\n第二行 🚀' });
  assert.equal(await value('message'), '中文a\n第二行 🚀');
  await click('send');
  assert.match(await text('feedback'), /没有可对齐/u);
  assert.equal(sends().length, 0);
  await click('session-mode');
  assert.equal(await text('session-mode'), '直发手机当前会话');
  if (process.argv.includes('--long-wait')) delay = 34000;
  await tab('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', modifiers: 8, windowsVirtualKeyCode: 13 });
  await tab('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', modifiers: 8, windowsVirtualKeyCode: 13 });
  assert.equal(sends().length, 0);
  await tab('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await tab('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  if (delay) await nap(delay);
  await waitFor(async () => (await text('feedback')) === '已发送到手机。', 'direct send');
  delay = 0;
  const first = sends()[0].body;
  assert.equal(first.alignSession, false);
  assert.equal(first.conversationUrl, undefined);
  assert.equal(first.text, '中文a\n第二行 🚀');
  assert.equal(await onPage('document.getElementById("prompt-textarea").value'), '');
  assert.deepEqual(await onPage('captured'), {});
  assert.equal(navigations, 1);

  await tab('Runtime.evaluate', { expression: "history.pushState({}, '', '/c/new-route');" });
  await click('session-mode');
  await waitFor(async () => /new-route/u.test(await text('session')), 'SPA URL sent over channel');
  await onPage(`(() => {
    const frame = document.getElementById('${frameId}');
    const channel = new MessageChannel();
    frame.contentWindow.postMessage({ type: 'page-url', href: 'https://chatgpt.com/c/forged-route' },
      ${JSON.stringify(extensionOrigin)}, [channel.port2]);
    channel.port1.postMessage('fake-proof');
    channel.port1.close();
    window.postMessage({ type: 'resize', width: 1, height: 1, expanded: false }, location.origin);
    window.postMessage({ type: 'refresh' }, location.origin);
  })()`);
  await nap(150);
  assert.match(await text('session'), /new-route/u);
  assert.equal((await frameBox()).width, 380);
  assert.equal(navigations, 1);
  await click('settings-button');
  await value('send-shortcut', 'enter');
  await click('save-settings');
  await waitFor(async () => (await text('feedback')) === '设置已保存。', 'saved shortcut');
  await click('settings-button');
  await value('message', '输入法校验');
  await onNode('message', function () {
    this.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, composed: true }));
    this.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, composed: true, cancelable: true }));
    this.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, composed: true }));
    this.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true, cancelable: true }));
    this.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true, composed: true }));
    return true;
  });
  assert.equal(sends().length, 1);
  await onNode('message', function () {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([1, 2, 3])], '照片.png', { type: 'image/png' }));
    this.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, composed: true, cancelable: true }));
    return true;
  });
  await waitFor(async () => (await text('image-count')) === '1 / 4', 'clipboard screenshot');
  await click('send');
  await waitFor(async () => (await text('feedback')) === '已发送到手机。', 'aligned attachment send');
  const second = sends().at(-1).body;
  assert.equal(second.conversationUrl, 'https://chatgpt.com/c/new-route');
  assert.deepEqual(second.images, [{ name: '照片.png', mimeType: 'image/png', dataBase64: 'AQID' }]);
  assert.equal(await onPage('document.getElementById("prompt-textarea").value'), '');
  assert.deepEqual(await onPage('captured'), {});
  await click('stop');
  await waitFor(async () => (await text('feedback')) === '已停止手机上的生成。', 'stop action');
  await click('new-chat');
  await waitFor(async () => (await text('feedback')) === '已在手机上新建会话。', 'new chat action');

  await click('settings-button');
  await click('auto-refresh');
  await click('save-settings');
  await waitFor(async () => (await text('feedback')) === '设置已保存。' && config.autoRefresh, 'saved auto page refresh');
  await click('settings-button');
  delay = 700;
  await value('message', '发出后继续输入');
  await click('send');
  await waitFor(() => sends().length === 3, 'pending auto-refresh send');
  await value('message', '保留新草稿');
  await waitFor(async () => (await text('feedback')) === '已发送到手机。', 'protected pending edits');
  assert.equal(await value('message'), '保留新草稿');
  assert.equal(navigations, 1);
  await click('send');
  await waitFor(() => sends().length === 4, 'pending navigation guard send');
  await tab('Runtime.evaluate', { expression: "history.pushState({}, '', '/c/other-route');" });
  await waitFor(async () => (await text('feedback')) === '已发送到手机。', 'protected navigation change');
  assert.equal(sends()[3].body.conversationUrl, 'https://chatgpt.com/c/new-route');
  assert.equal(navigations, 1);
  delay = 0;
  await value('message', '刷新当前会话');
  await click('send');
  await waitFor(() => navigations === 2, 'successful send reload');
  await waitFor(async () => (await text('pill-status')) === 'Wi-Fi', 'page remounted');
  await click('open');
  await value('message', '手动刷新保留草稿');
  await click('refresh');
  assert.equal(await onPanel('document.getElementById("refresh-check").hidden'), false);
  await click('refresh-cancel');
  assert.equal(await value('message'), '手动刷新保留草稿');
  assert.equal(navigations, 2);
  await click('refresh');
  await click('refresh-confirm');
  await waitFor(() => navigations === 3, 'manual page reload');
  await waitFor(async () => (await text('pill-status')) === 'Wi-Fi', 'page remounted for compact mode');
  await click('open');
  await waitFor(async () => (await frameBox()).width === 380, 'full panel width');
  const fullHeight = (await frameBox()).height;
  await click('toggle-compact');
  await waitFor(async () => (await frameBox()).width === 300, 'compact panel width');
  const compactHeight = (await frameBox()).height;
  assert.ok(compactHeight < fullHeight - 100 && compactHeight < 140,
    `expected compact height < 140 and much shorter than fullHeight=${fullHeight}, got ${compactHeight}`);
  await value('message', '简约模式发送');
  await click('send');
  await waitFor(() => sends().at(-1)?.body?.text === '简约模式发送', 'compact mode send');
  await waitFor(() => navigations === 4, 'auto reload after compact send');
  await waitFor(async () => (await text('pill-status')) === 'Wi-Fi', 'page remounted keeping compact mode');
  await click('open');
  await waitFor(async () => (await frameBox()).width === 300, 'persisted compact panel width');
  await click('toggle-full');
  await waitFor(async () => (await frameBox()).width === 380, 'restored full panel width');

  await onNode('file-picker', function () {
    const dt = new DataTransfer();
    dt.items.add(new File([new TextEncoder().encode('%PDF-1.7-test-ebook')], '算法导论.pdf', { type: 'application/pdf' }));
    this.files = dt.files;
    this.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  });
  await waitFor(async () => (await text('image-count')) === '1 / 4', 'staged PDF attached in panel');
  await value('message', '请总结这本书');
  await click('send');
  await waitFor(() => sends().at(-1)?.body?.stagedFiles?.[0] === 'smoke-staged-1', 'streamed PDF upload + stagedFiles send');
  const uploaded = requests.find((item) => item.path === '/api/upload');
  assert.equal(uploaded?.fileName, '算法导论.pdf');
  assert.equal(uploaded?.mimeType, 'application/pdf');
  assert.equal(uploaded?.rawBytes?.toString('utf8'), '%PDF-1.7-test-ebook');

  const { targetId: popupTarget } = await cdp('Target.createTarget', { url: `chrome-extension://${extensionId}/popup.html` });
  const { sessionId: popupSession } = await cdp('Target.attachToTarget', { targetId: popupTarget, flatten: true });
  const popup = async (expression) => (await cdp('Runtime.evaluate', { expression, returnByValue: true }, popupSession)).result.value;
  await waitFor(() => popup("document.querySelector('#connection')?.textContent === 'Wi-Fi' && !document.querySelector('#fields')?.disabled"), 'toolbar popup initialized');
  const fakeToken = '0123456789abcdef0123456789abcdef';
  await popup(`document.querySelector('#token').value = '${fakeToken}'; document.querySelector('#host').value = '192.0.2.25'; document.querySelector('#save').click();`);
  await waitFor(() => popup("document.querySelector('#feedback')?.textContent === '已保存配对设置。'"), 'popup save');
  const configPost = requests.filter((call) => call.path === '/api/config' && call.method === 'POST').at(-1).body;
  assert.deepEqual(configPost, { token: fakeToken, manualPhoneHost: '192.0.2.25', preferTransport: 'wifi_first' });
  assert.equal(await popup("document.querySelector('#token').value"), '');
  assert.match(await popup("document.querySelector('#token-status').textContent"), /0123\.\.\.cdef/u);
  const refreshPopup = () => popup("document.querySelector('#refresh').click()");
  status = { ok: true, transport: null, queueLength: 0, diagnostic: {
    manualHost: '192.0.2.25', manualFailure: 'timeout',
  } };
  await refreshPopup();
  await waitFor(() => popup("document.querySelector('#connection').textContent === '未连接手机' && document.querySelector('#feedback').textContent.includes('192.0.2.25')"), 'manual address diagnostic');
  status = { ok: true, transport: 'wifi', queueLength: 0, paired: false };
  await refreshPopup();
  await waitFor(() => popup("document.querySelector('#connection').textContent === '未配对' && document.querySelector('#feedback').textContent.includes('配对令牌')"), 'unpaired diagnostic');
  status = { ok: false, code: 'RELAY_UNAVAILABLE' };
  await refreshPopup();
  await waitFor(() => popup("document.querySelector('#connection').textContent === '中继离线' && document.querySelector('#feedback').textContent.includes('PC Bridge')"), 'relay offline diagnostic');
  await cdp('Target.closeTarget', { targetId: popupTarget });
  await cdp('Page.bringToFront', {}, sessionId);
  await onNode('message', function () { this.dispatchEvent(new FocusEvent('focus')); });
  await waitFor(async () => (await text('pill-status')) === '中继离线', 'panel relay offline status');
  await Promise.all(paused);
  console.log("Chromium smoke passed strict CSP (frame-src 'self'), iframe focus, 0 host capture events, empty host composer, exact Chinese/ASCII relay text, IME, paste/base64, session, refresh, pairing and connection diagnostics.");
} catch (error) {
  console.error(error, stderr.join('').slice(0, 1500), requests.map((request) => `${request.method} ${request.path}`));
  process.exitCode = 1;
} finally {
  server.closeAllConnections();
  server.close();
  if (chrome.exitCode === null) {
    const exited = once(chrome, 'exit');
    chrome.kill();
    await exited;
  }
  if (path.dirname(path.resolve(profile)) === tempParent && path.basename(profile).startsWith('.smoke-')) {
    await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
  }
}
