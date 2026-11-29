import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createConfigStore } from '../src/config.js';
import { createGatewayDetector, probeBridgeHealth } from '../src/gateway.js';
import { createBridgeServer } from '../src/server.js';

const token = '00112233445566778899aabbccddeeff';
const testDirectory = fileURLToPath(new URL('./', import.meta.url));
const disconnected = { connected: false, serial: null, forwardReady: false };
const usbReady = { connected: true, serial: 'MOCK_PHONE', forwardReady: true };
const limit = 25 * 1024 * 1024;

async function listen(t, server) {
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function makePhone(t, handle) {
  const requests = [];
  const url = await listen(t, createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    const call = { path: req.url, method: req.method, authorization: req.headers.authorization, payload };
    requests.push(call);
    if (handle && await handle(call, res)) return;
    const body = req.url === '/api/action/stop' ? { ok: true, stopped: true }
      : req.url === '/api/status' ? { ok: true, deviceModel: 'Xiaomi mock' }
      : req.url === '/api/probe/ui' ? { ok: true, nodes: [{ className: 'Mock' }] }
      : { ok: true, requestId: payload?.requestId };
    phoneJson(res, 200, body);
  }));
  return { url, requests };
}

function phoneJson(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function makeBridge(t, settings = {}, { wifi, usb, gateway = null, now = Date.now } = {}) {
  const directory = mkdtempSync(join(testDirectory, '.http-test-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const config = createConfigStore(join(directory, 'data', 'config.json'));
  if (Object.keys(settings).length) config.update(settings);
  const discoveredWifi = wifi ? {
    ip: '127.0.0.1', port: Number(new URL(wifi).port), deviceModel: 'Xiaomi mock',
    lastSeenAt: '2026-11-29T00:00:00.000Z',
  } : null;
  let prepares = 0;
  const url = await listen(t, createBridgeServer({
    config, discovery: { getLatest: () => discoveredWifi },
    adb: { target: usb, getStatus: async () => usb ? usbReady : disconnected,
      prepare: async () => { prepares++; return Boolean(usb); } },
    gateway, now,
  }));
  return { url, config, discoveredWifi, get prepares() { return prepares; } };
}

async function call(bridge, path, body = undefined, options = {}) {
  const { headers, ...init } = options;
  const response = await fetch(`${bridge.url}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    ...init,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
  });
  return { status: response.status, headers: response.headers, body: response.status === 204 ? null : await response.json() };
}

test('loopback relay masks pairing config and forwards UTF-8 text, images, status and probe on the manual route', async t => {
  const phone = await makePhone(t);
  const bridge = await makeBridge(t);
  const saved = await call(bridge, '/api/config', { token, manualPhoneHost: phone.url, alignSessionDefault: false });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.hasToken, true);
  assert.equal(saved.body.tokenPreview, '0011...eeff');
  assert.equal(JSON.stringify(saved.body).includes(token), false);
  assert.deepEqual((await call(bridge, '/api/config')).body, saved.body);

  const payload = { text: '解释下面的代码\nconst 测试 = 1;', images: [{ name: '截图.png', mimeType: 'image/png', dataBase64: 'aW1hZ2U=' }],
    conversationUrl: 'https://chatgpt.com/c/example', queueIfBusy: true, timeoutMs: 60000 };
  const sent = await call(bridge, '/api/send', payload);
  assert.equal(sent.status, 200);
  assert.equal(sent.body.transportUsed, 'manual');
  assert.match(sent.body.requestId, /^[a-f0-9-]{36}$/);
  assert.deepEqual(phone.requests[0], { path: '/api/send', method: 'POST', authorization: `Bearer ${token}`,
    payload: { ...payload, requestId: sent.body.requestId, alignSession: false } });
  const status = await call(bridge, '/api/status');
  assert.deepEqual(status.body, {
    ok: true, bridgeVersion: 1, transport: 'manual', activeTarget: phone.url, discoveredWifi: null,
    usb: disconnected, paired: true, phoneStatus: { ok: true, deviceModel: 'Xiaomi mock' }, queueLength: 0,
  });
  assert.deepEqual((await call(bridge, '/api/probe/ui')).body, { ok: true, nodes: [{ className: 'Mock' }] });
  assert.ok(phone.requests.every(item => item.authorization === `Bearer ${token}`));
});

test('loopback accepts trusted extension and loopback origins, denies bad origins and blocks rebinding Host', async t => {
  const bridge = await makeBridge(t);
  for (const origin of ['chrome-extension://test-extension', 'http://127.0.0.1:9050', 'http://localhost:4444']) {
    const preflight = await call(bridge, '/api/send', undefined, {
      method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type', 'Access-Control-Request-Private-Network': 'true' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
    assert.equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type, X-File-Name, X-File-Mime');
    assert.equal(preflight.headers.get('access-control-allow-private-network'), 'true');
  }
  for (const origin of ['https://localhost:19765', 'null', 'http://localhost:19765.example.com',
    'http://127.0.0.1:19765/', 'http://127.0.0.1:65536', 'chrome-extension://allowed.example',
    'chrome-extension://test-extension/path']) {
    const denied = await call(bridge, '/api/config', { autoRefresh: true }, { headers: { Origin: origin } });
    assert.equal(denied.status, 403, origin);
    assert.equal(denied.headers.get('access-control-allow-origin'), null);
  }
  const hostStatus = await new Promise((resolve, reject) => {
    const req = request(`${bridge.url}/api/config`, { headers: { Host: 'local-service.example' } }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(hostStatus, 403);
  assert.equal(bridge.config.get().autoRefresh, false);
});

test('malformed, empty, too-many-images and oversized JSON requests return protocol INVALID_REQUEST', { timeout: 8000 }, async t => {
  const phone = await makePhone(t);
  const bridge = await makeBridge(t, { token, manualPhoneHost: phone.url });
  for (const body of [
    { text: '  \n' },
    { text: 'x', images: Array(5).fill({}) },
    [],
    { text: 'ok', alignSession: 'yes' },
    { text: 'ok', preserveExistingAttachments: 'yes' },
  ]) {
    const invalid = await call(bridge, '/api/send', body);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, 'INVALID_REQUEST');
  }
  const malformed = await fetch(`${bridge.url}/api/send`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: Buffer.from([123, 34, 255]),
  });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).code, 'INVALID_REQUEST');

  const oversized = await new Promise((resolve, reject) => {
    const req = request(`${bridge.url}/api/send`, { method: 'POST', headers: { 'Content-Type': 'application/json',
      'Content-Length': limit + 1 } }, async res => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks)) });
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(oversized.status, 400);
  assert.match(oversized.body.message, /25 MiB/);

  const streamed = await new Promise((resolve, reject) => {
    const req = request(`${bridge.url}/api/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    const chunk = Buffer.alloc(limit / 25, 65);
    for (let index = 0; index < 26; index++) req.write(chunk);
    req.end();
  });
  assert.equal(streamed, 400);
  assert.equal(phone.requests.length, 0);
});

test('the relay forwards exactly 25 MiB of valid UTF-8 JSON', { timeout: 8000 }, async t => {
  const phone = await makePhone(t);
  const bridge = await makeBridge(t, { token, manualPhoneHost: phone.url });
  const body = { requestId: 'boundary', alignSession: false, text: '中' };
  const padding = limit - Buffer.byteLength(JSON.stringify(body));
  body.text += 'x'.repeat(padding);
  const result = await call(bridge, '/api/send', body);
  assert.equal(result.status, 200);
  assert.equal(result.body.requestId, 'boundary');
  assert.equal(Buffer.byteLength(JSON.stringify(phone.requests[0].payload)), limit);
});

test('new chat and sends execute FIFO; stop executes while a send is pending', { timeout: 8500 }, async t => {
  let markStarted;
  let release;
  const started = new Promise(resolve => { markStarted = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const phone = await makePhone(t, async (item, res) => {
    if (item.payload?.requestId !== 'first') return false;
    markStarted();
    await pending;
    phoneJson(res, 200, { ok: true, requestId: 'first' });
    return true;
  });
  const bridge = await makeBridge(t, { token, manualPhoneHost: phone.url });
  const awaitQueue = async expected => {
    for (let attempts = 0; attempts < 50; attempts++) {
      if ((await call(bridge, '/api/status')).body.queueLength === expected) return;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.fail(`queue did not reach length ${expected}`);
  };

  const first = call(bridge, '/api/send', { requestId: 'first', text: 'Hello' });
  await started;
  const newChat = call(bridge, '/api/action/new-chat', undefined, { method: 'POST' });
  await awaitQueue(2);
  const second = call(bridge, '/api/send', { requestId: 'second', text: 'Next' });
  await awaitQueue(3);
  assert.equal((await call(bridge, '/api/action/stop', {})).body.stopped, true);
  assert.deepEqual(phone.requests.filter(item => item.method === 'POST').map(item => item.path),
    ['/api/send', '/api/action/stop']);
  release();
  assert.deepEqual((await Promise.all([first, newChat, second])).map(result => result.status), [200, 200, 200]);
  assert.deepEqual(phone.requests.filter(item => item.method === 'POST').map(item => item.path),
    ['/api/send', '/api/action/stop', '/api/action/new-chat', '/api/send']);
  await awaitQueue(0);
});

test('manual self-target is never forwarded; unavailable Wi-Fi falls back to USB before sending', async t => {
  const usb = await makePhone(t);
  const bridge = await makeBridge(t, { token }, { usb: usb.url });
  bridge.config.update({ manualPhoneHost: bridge.url });
  const status = (await call(bridge, '/api/status')).body;
  assert.equal(status.activeTarget, usb.url);
  assert.equal(status.transport, 'usb');
  assert.deepEqual(status.usb, usbReady);
  assert.equal((await call(bridge, '/api/send', { text: 'From a self target' })).body.transportUsed, 'usb');

  const closedServer = createServer();
  const closedUrl = await listen(t, closedServer);
  await new Promise(resolve => closedServer.close(resolve));
  const unavailableWifi = await makeBridge(t, { token }, { wifi: closedUrl, usb: usb.url });
  assert.equal((await call(unavailableWifi, '/api/send', { text: 'From a failed Wi-Fi connection' })).body.transportUsed, 'usb');
  assert.equal(usb.requests.filter(item => item.path === '/api/send').length, 2);
});

test('beacon is preferred by default; USB preference and discovery state are independent', async t => {
  const wifi = await makePhone(t);
  const usb = await makePhone(t);
  const bridge = await makeBridge(t, { token }, { wifi: wifi.url, usb: usb.url });
  assert.equal((await call(bridge, '/api/send', { text: 'Wi-Fi' })).body.transportUsed, 'wifi');
  assert.equal(bridge.prepares, 0);
  bridge.config.update({ preferTransport: 'usb_first' });
  const status = (await call(bridge, '/api/status')).body;
  assert.equal(status.transport, 'usb');
  assert.deepEqual(status.discoveredWifi, bridge.discoveredWifi);
  assert.equal((await call(bridge, '/api/send', { text: 'USB' })).body.transportUsed, 'usb');
  assert.equal(wifi.requests.length, 1);
});

test('phone business results and a lost response after dispatch never trigger duplicate sends', async t => {
  const codes = new Map([[400, 'INVALID_REQUEST'], [401, 'UNAUTHORIZED'], [409, 'PHONE_LOCKED'], [500, 'IMAGE_ATTACH_FAILED']]);
  const wifi = await makePhone(t, (item, res) => {
    if (item.path === '/api/probe/ui') {
      res.writeHead(401, { 'Content-Length': 100 });
      res.write('{');
      res.end();
      return true;
    }
    const status = Number(item.payload?.requestId);
    if (codes.has(status)) phoneJson(res, status, { ok: false, code: codes.get(status), message: 'mock phone result' });
    else res.destroy();
    return true;
  });
  const usb = await makePhone(t);
  const bridge = await makeBridge(t, { token }, { wifi: wifi.url, usb: usb.url });
  for (const [status, code] of codes) {
    const result = await call(bridge, '/api/send', { text: 'Test business failure', requestId: String(status) });
    assert.equal(result.status, status);
    assert.deepEqual(result.body, { ok: false, code, message: 'mock phone result', transportUsed: 'wifi' });
  }
  assert.equal((await call(bridge, '/api/probe/ui')).status, 401);
  const ambiguous = await call(bridge, '/api/send', { text: 'Possible successful send' });
  assert.equal(ambiguous.status, 503);
  assert.match(ambiguous.body.message, /outcome is unknown/);
  assert.equal(bridge.prepares, 0);
  assert.equal(usb.requests.length, 0);
});

test('unreachable targets expose a disconnected status and protocol 503', async t => {
  const bridge = await makeBridge(t);
  assert.deepEqual((await call(bridge, '/api/status')).body, {
    ok: true, bridgeVersion: 1, transport: null, activeTarget: null, discoveredWifi: null, usb: disconnected,
    paired: false, queueLength: 0, phoneStatus: null,
  });
  const sent = await call(bridge, '/api/send', { text: 'No phone' });
  assert.equal(sent.status, 503);
  assert.equal(sent.body.code, 'PHONE_DISCONNECTED');
});

test('stale manual host cools down automatically and falls through to verified hotspot gateway without leaking token', async t => {
  const closedServer = createServer();
  const staleManualUrl = await listen(t, closedServer);
  await new Promise(resolve => closedServer.close(resolve));

  const hotspotPhone = await makePhone(t, (item, res) => {
    if (item.path === '/api/health') {
      phoneJson(res, 200, { ok: true, service: 'chatgpt-phone-bridge', version: 1, deviceModel: 'Xiaomi Hotspot' });
      return true;
    }
    return false;
  });
  const hotspotPort = Number(new URL(hotspotPhone.url).port);
  let now = 50_000;
  let healthProbes = 0;
  const gateway = createGatewayDetector({
    port: hotspotPort,
    now: () => now,
    listGateways: async () => ['127.0.0.1'],
    probe: async (target, options) => {
      healthProbes += 1;
      return probeBridgeHealth(target, options);
    },
  });

  const bridge = await makeBridge(t, { token, manualPhoneHost: staleManualUrl }, { gateway, now: () => now });
  const first = await call(bridge, '/api/send', { text: 'Via phone hotspot' });
  assert.equal(first.status, 200);
  assert.equal(first.body.transportUsed, 'wifi');
  assert.equal(healthProbes, 1);
  assert.equal(hotspotPhone.requests[0].path, '/api/health');
  assert.equal(hotspotPhone.requests[0].authorization, undefined);
  assert.equal(hotspotPhone.requests[1].path, '/api/send');
  assert.equal(hotspotPhone.requests[1].authorization, `Bearer ${token}`);

  // Subsequent requests reuse cached hotspot target without re-probing or retrying cooled-down manual host.
  const second = await call(bridge, '/api/status');
  assert.equal(second.status, 200);
  assert.equal(second.body.transport, 'wifi');
  assert.equal(second.body.activeTarget, hotspotPhone.url);
  assert.equal(healthProbes, 1);
});

test('streaming /api/upload pipes raw bytes to phone /api/stage-file and /api/send forwards stagedFiles', async t => {
  let receivedRaw = Buffer.alloc(0);
  let receivedHeaders = null;
  let canceledIds = null;
  const sentPayloads = [];
  const phoneUrl = await listen(t, createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const buf = Buffer.concat(chunks);
    if (req.url === '/api/health') {
      phoneJson(res, 200, { ok: true, service: 'chatgpt-phone-bridge', version: 1 });
      return;
    }
    if (req.url === '/api/stage-file') {
      receivedRaw = buf;
      receivedHeaders = req.headers;
      phoneJson(res, 200, { ok: true, stagedId: 'staged-book-1', displayName: decodeURIComponent(req.headers['x-file-name']), sizeBytes: buf.length });
      return;
    }
    if (req.url === '/api/stage-file/cancel') {
      canceledIds = JSON.parse(buf.toString('utf8')).stagedIds;
      phoneJson(res, 200, { ok: true });
      return;
    }
    if (req.url === '/api/send') {
      const payload = JSON.parse(buf.toString('utf8'));
      sentPayloads.push(payload);
      phoneJson(res, 200, { ok: true, requestId: payload.requestId, fileCount: payload.stagedFiles?.length ?? 0 });
      return;
    }
    phoneJson(res, 200, { ok: true });
  }));

  const bridge = await makeBridge(t, { token, manualPhoneHost: phoneUrl });
  const samplePdf = Buffer.from('%PDF-1.7 深入理解计算机系统 binary-data-0123456789', 'utf8');
  const uploadRes = await fetch(`${bridge.url}/api/upload`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(samplePdf.length),
      'X-File-Name': encodeURIComponent('深入理解计算机系统.pdf'),
      'X-File-Mime': 'application/pdf',
    },
    body: samplePdf,
  });
  assert.equal(uploadRes.status, 200);
  const uploaded = await uploadRes.json();
  assert.equal(uploaded.ok, true);
  assert.equal(uploaded.stagedId, 'staged-book-1');
  assert.equal(uploaded.displayName, '深入理解计算机系统.pdf');
  assert.equal(uploaded.transportUsed, 'manual');
  assert.deepEqual(receivedRaw, samplePdf);
  assert.equal(receivedHeaders.authorization, `Bearer ${token}`);
  assert.equal(receivedHeaders['x-file-mime'], 'application/pdf');

  const sent = await call(bridge, '/api/send', { text: '', stagedFiles: ['staged-book-1'], alignSession: false });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.fileCount, 1);
  assert.deepEqual(sentPayloads[0].stagedFiles, ['staged-book-1']);

  const canceled = await call(bridge, '/api/stage-file/cancel', { stagedIds: ['staged-book-1'] });
  assert.equal(canceled.status, 200);
  assert.deepEqual(canceledIds, ['staged-book-1']);
});
