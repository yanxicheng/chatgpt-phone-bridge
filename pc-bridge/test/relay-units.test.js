import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAdb, usbSerials } from '../src/adb.js';
import { createConfigStore, manualTarget } from '../src/config.js';
import { createDiscovery } from '../src/discovery.js';
import {
  createGatewayDetector,
  isPrivateIPv4,
  listDefaultGateways,
  parseLinuxProcRouteGateways,
  parseMacRouteGateways,
  parseWindowsRouteGateways,
  probeBridgeHealth,
} from '../src/gateway.js';
import { createPhoneRequester, createSourceRouter } from '../src/outbound.js';
import { createQueue } from '../src/queue.js';

const testDirectory = fileURLToPath(new URL('./', import.meta.url));

test('configuration persists all preferences, applies atomic patches and masks the pairing token', t => {
  const temporary = mkdtempSync(join(testDirectory, '.config-test-'));
  t.after(() => rmSync(temporary, { recursive: true }));
  const file = join(temporary, 'data', 'config.json');
  const config = createConfigStore(file);
  assert.deepEqual(config.publicConfig(), {
    ok: true, hasToken: false, tokenPreview: '', manualPhoneHost: '', preferTransport: 'wifi_first',
    sendShortcut: 'enter', autoRefresh: false, alignSessionDefault: true,
  });
  const token = randomUUID().replaceAll('-', '');
  const settings = {
    manualPhoneHost: '192.168.0.14:18000', preferTransport: 'usb_first', sendShortcut: 'ctrl_enter',
    autoRefresh: true, alignSessionDefault: false,
  };
  assert.deepEqual(config.update({ token, ...settings }), {
    ok: true, hasToken: true, tokenPreview: `${token.slice(0, 4)}...${token.slice(-4)}`, ...settings,
  });
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { token, ...settings });
  assert.deepEqual(createConfigStore(file).get(), { token, ...settings });
  assert.throws(() => config.update({ autoRefresh: false, token: 'x' }), /32 lowercase/);
  assert.throws(() => config.update(JSON.parse('{"__proto__":{}}')), /Unknown config/);
  assert.deepEqual(config.get(), { token, ...settings });
  assert.equal(config.update({ token: '', sendShortcut: 'enter' }).hasToken, false);
  assert.equal(createConfigStore(file).get().token, '');
});

test('manual target normalizes host, optional port and HTTP syntax', () => {
  assert.equal(manualTarget('phone.local'), 'http://phone.local:19765');
  assert.equal(manualTarget('http://127.0.0.1:80/'), 'http://127.0.0.1:80');
  assert.equal(manualTarget('[::1]:20401'), 'http://[::1]:20401');
  for (const invalid of ['http://me@phone.local', 'phone.local/p', 'https://phone.local', 'phone.local:0',
    'phone.local:65536', 'phone.local#fragment', 'phone.local?query', 'phone.local:']) {
    assert.throws(() => manualTarget(invalid), TypeError);
  }
});

const beacon = { service: 'chatgpt-phone-bridge', version: 1, port: 19765, deviceModel: 'Xiaomi', ip: '10.0.0.5' };

test('discovery ignores invalid and incompatible packets and expires by receiver time', () => {
  let now = 1000;
  const discovery = createDiscovery({ now: () => now });
  const sender = { address: '192.168.0.42' };
  const pack = value => Buffer.from(JSON.stringify(value));
  assert.equal(discovery.getLatest(), null);
  assert.equal(discovery.record(Buffer.from('{'), sender), false);
  assert.equal(discovery.record(pack({ ...beacon, service: 'other' }), sender), false);
  assert.equal(discovery.record(pack({ ...beacon, version: '1' }), sender), false);
  assert.equal(discovery.record(pack({ ...beacon, port: 19766 }), sender), false);
  assert.equal(discovery.record(pack(beacon), { address: '::1' }), false);
  assert.equal(discovery.record(pack(beacon), sender), true);
  assert.deepEqual(discovery.getLatest(), {
    ip: sender.address, port: 19765, deviceModel: 'Xiaomi', lastSeenAt: new Date(now).toISOString(),
  });
  now += 11_999;
  assert.ok(discovery.getLatest());
  now++;
  assert.equal(discovery.getLatest(), null);
});

test('discovery listens for real IPv4 UDP datagrams', { timeout: 3000 }, async t => {
  let received;
  const discovery = createDiscovery({ port: 0, now: () => { received?.(); return 1000; } });
  t.after(() => discovery.close());
  const { port } = await discovery.start();
  const client = createSocket('udp4');
  t.after(() => client.close());
  const arrived = new Promise(resolve => { received = resolve; });
  client.send(Buffer.from(JSON.stringify(beacon)), port, '127.0.0.1');
  await arrived;
  assert.equal(discovery.getLatest().ip, '127.0.0.1');
});

const deviceOutput = [
  'List of devices attached', 'emulator-5554 device', '192.168.1.10:5555 device',
  'adb-1234z._adb-tls-connect._tcp. device', 'USB_DENIED unauthorized', 'USB_OFFLINE offline',
  'USB_VALID device product:xiaomi model:2410DPN6CC', '',
].join('\r\n');

test('ADB detects only online USB devices and creates a non-clobbering forward once for concurrent callers', async () => {
  assert.deepEqual(usbSerials(deviceOutput), ['USB_VALID']);
  let forwards = '';
  const calls = [];
  const adb = createAdb({
    executable: 'adb.exe',
    localAppData: 'test-local-app-data',
    execute: async (command, args) => {
      calls.push([command, ...args]);
      if (command === 'adb.exe') throw Object.assign(new Error(), { code: 'ENOENT' });
      if (args[0] === 'devices') return deviceOutput;
      if (args[0] === 'forward') return forwards;
      forwards = 'USB_VALID tcp:19766 tcp:19765\r\n';
      return '';
    },
  });
  assert.deepEqual(await adb.getStatus(), { connected: true, serial: 'USB_VALID', forwardReady: false });
  assert.deepEqual(await Promise.all([adb.prepare(), adb.prepare()]), [true, true]);
  assert.deepEqual(await adb.getStatus(), { connected: true, serial: 'USB_VALID', forwardReady: true });
  assert.equal(await adb.prepare(), true);
  const mutations = calls.filter(([, arg]) => arg === '-s');
  assert.deepEqual(mutations, [[join('test-local-app-data', 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
    '-s', 'USB_VALID', 'forward', '--no-rebind', 'tcp:19766', 'tcp:19765']]);
});

test('ADB reports missing and conflicting USB forwards without rewiring another process', async () => {
  const unavailable = createAdb({ execute: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); } });
  assert.deepEqual(await unavailable.getStatus(), { connected: false, serial: null, forwardReady: false });
  assert.equal(await unavailable.prepare(), false);
  const conflicting = createAdb({ execute: async (_command, args) => {
    if (args[0] === 'devices') return deviceOutput;
    if (args[0] === 'forward') return 'some_other_serial tcp:19766 tcp:1';
    assert.ok(args.includes('--no-rebind'));
    throw new Error('cannot rebind');
  } });
  assert.deepEqual(await conflicting.getStatus(), { connected: true, serial: 'USB_VALID', forwardReady: false });
  assert.equal(await conflicting.prepare(), false);
});

test('the FIFO queue exposes outstanding work and advances after a rejected job', async () => {
  const events = [];
  const queue = createQueue();
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const failed = queue.enqueue(async () => {
    events.push('first');
    await pending;
    throw new Error('first failed');
  });
  const success = queue.enqueue(() => events.push('second'));
  assert.equal(queue.length, 2);
  await Promise.resolve();
  assert.deepEqual(events, ['first']);
  release();
  await assert.rejects(failed, /first failed/);
  await success;
  assert.deepEqual(events, ['first', 'second']);
  assert.equal(queue.length, 0);
});

test('gateway route parsers extract active private IPv4 gateways and ignore persistent or public routes', () => {
  assert.equal(isPrivateIPv4('192.168.43.1'), true);
  assert.equal(isPrivateIPv4('10.195.111.254'), true);
  assert.equal(isPrivateIPv4('172.20.10.1'), true);
  assert.equal(isPrivateIPv4('127.0.0.1'), false);
  assert.equal(isPrivateIPv4('8.8.8.8'), false);
  assert.equal(isPrivateIPv4('172.32.0.1'), false);

  const windowsOutput = [
    'IPv4 Route Table',
    '===========================================================================',
    'Active Routes:',
    'Network Destination        Netmask          Gateway       Interface  Metric',
    '          0.0.0.0          0.0.0.0   10.195.111.254    10.195.103.94     55',
    '          0.0.0.0          0.0.0.0     192.168.43.1   192.168.43.100     25',
    '          0.0.0.0          0.0.0.0          8.8.8.8        1.2.3.4       10',
    '===========================================================================',
    'Persistent Routes:',
    '  Network Address          Netmask  Gateway Address  Metric',
    '          0.0.0.0          0.0.0.0    10.100.23.254  Default',
  ].join('\r\n');
  assert.deepEqual(parseWindowsRouteGateways(windowsOutput), ['192.168.43.1', '10.195.111.254']);

  const linuxProc = [
    'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask',
    'wlan0\t00000000\t012BA8C0\t0003\t0\t0\t600\t00000000',
    'eth0\t00000000\t0100A8C0\t0003\t0\t0\t100\t00000000',
    'wlan0\t002BA8C0\t00000000\t0001\t0\t0\t600\t00FFFFFF',
  ].join('\n');
  assert.deepEqual(parseLinuxProcRouteGateways(linuxProc), ['192.168.0.1', '192.168.43.1']);
  assert.deepEqual(parseMacRouteGateways('   route to: default\n    gateway: 172.20.10.1\n'), ['172.20.10.1']);
});

test('Windows routing ignores localized labels and ranks real LAN interfaces above virtual adapters', async () => {
  const output = [
    '活动路由:',
    '0.0.0.0 0.0.0.0 198.18.0.2 198.18.0.1 0',
    '0.0.0.0 0.0.0.0 10.5.0.1 10.5.0.2 1',
    '0.0.0.0 0.0.0.0 10.6.0.1 10.6.0.2 2',
    '0.0.0.0 0.0.0.0 192.168.43.1 192.168.43.4 35',
    '0.0.0.0 0.0.0.0 10.7.0.1 127.0.0.1 3',
    '0.0.0.0 0.0.0.0 10.8.0.1 9.8.7.6 4',
    '永久路由:',
    '0.0.0.0 0.0.0.0 10.0.0.1 5',
  ].join('\r\n');
  assert.deepEqual(parseWindowsRouteGateways(output), ['10.5.0.1', '10.6.0.1', '192.168.43.1']);
  const options = {
    platform: 'win32',
    exec: async (command, args) => {
      assert.equal(command, 'route');
      assert.deepEqual(args, ['PRINT', '0.0.0.0']);
      return output;
    },
  };
  assert.deepEqual(await listDefaultGateways({
    ...options,
    networkInterfaces: () => ({
      'Meta Tunnel': [{ address: '10.5.0.2' }],
      Ethernet: [{ address: '10.6.0.2' }],
      WLAN: [{ address: '192.168.43.4' }],
    }),
  }), ['192.168.43.1', '10.6.0.1']);
  assert.deepEqual(await listDefaultGateways({ ...options, networkInterfaces: () => ({}) }),
    ['10.5.0.1', '10.6.0.1', '192.168.43.1']);
  assert.deepEqual(await listDefaultGateways({
    ...options,
    networkInterfaces: () => ({ WireGuard: ['10.5.0.2', '10.6.0.2', '192.168.43.4'].map(address => ({ address })) }),
  }), []);
});

test('gateway detector caches verified hotspot bridges, respects miss cooldown and invalidates on disconnect', async () => {
  let now = 10_000;
  let probes = 0;
  let reachable = true;
  const detector = createGatewayDetector({
    now: () => now,
    listGateways: async () => ['192.168.43.1'],
    probe: async target => {
      probes += 1;
      return reachable ? { target, deviceModel: 'Xiaomi 15 Pro' } : null;
    },
  });
  assert.equal(detector.getCached(), null);
  assert.equal(await detector.detect(), 'http://192.168.43.1:19765');
  assert.equal(probes, 1);
  assert.equal(await detector.detect(), 'http://192.168.43.1:19765');
  assert.equal(probes, 1);

  detector.invalidate('http://192.168.43.1:19765');
  assert.equal(detector.getCached(), null);
  reachable = false;
  assert.equal(await detector.detect(), null);
  assert.equal(probes, 2);
  assert.equal(await detector.detect(), null);
  assert.equal(probes, 2);

  now += 5000;
  reachable = true;
  assert.equal(await detector.detect(), 'http://192.168.43.1:19765');
  assert.equal(probes, 3);
});

test('source router selects same-subnet or active physical route IPv4 and skips virtual/loopback/public targets', async () => {
  let routeCalls = 0;
  let now = 10_000;
  const interfaces = {
    Meta: [{ address: '198.18.0.1', netmask: '255.255.255.252', family: 'IPv4', internal: false, cidr: '198.18.0.1/30' }],
    'vEthernet (WSL)': [{ address: '172.24.0.1', netmask: '255.255.240.0', family: 'IPv4', internal: false, cidr: '172.24.0.1/20' }],
    utun0: [{ address: '10.196.122.1', netmask: '255.255.255.0', family: 'IPv4', internal: false, cidr: '10.196.122.1/24' }],
    Ethernet: [{ address: '192.168.10.20', netmask: '255.255.255.0', family: 'IPv4', internal: false, cidr: '192.168.10.20/24' }],
    WLAN: [{ address: '10.196.176.15', netmask: '255.255.240.0', family: 'IPv4', internal: false, cidr: '10.196.176.15/20' }],
    Loopback: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true, cidr: '127.0.0.1/8' }],
  };
  const routeOutput = [
    '活动路由:',
    '网络目标        网络掩码          网关       接口   跃点数',
    '          0.0.0.0          0.0.0.0       198.18.0.2       198.18.0.1      0',
    '          0.0.0.0          0.0.0.0   10.196.191.254    10.196.176.15     45',
    '          0.0.0.0          0.0.0.0     192.168.10.1    192.168.10.20     60',
    '       10.196.0.0      255.255.0.0   10.196.191.254    10.196.176.15     45',
    '    192.168.10.0    255.255.255.0            在链路上    192.168.10.20    281',
  ].join('\r\n');
  const router = createSourceRouter({
    platform: 'win32',
    networkInterfaces: () => interfaces,
    exec: async (command, args) => {
      assert.equal(command, 'route');
      assert.deepEqual(args, ['PRINT', '-4']);
      routeCalls += 1;
      return routeOutput;
    },
    now: () => now,
    ttlMs: 5000,
  });

  // Loopback and public destinations never bind a physical LAN source address.
  assert.equal(await router.select('127.0.0.1'), undefined);
  assert.equal(await router.select('::1'), undefined);
  assert.equal(await router.select('8.8.8.8'), undefined);
  assert.equal(routeCalls, 0);

  // Same-subnet match hits physical adapter immediately without invoking route.
  assert.equal(await router.select('192.168.10.99'), '192.168.10.20');
  assert.equal(await router.select('10.196.180.5'), '10.196.176.15');
  assert.equal(routeCalls, 0);

  // Cross-subnet campus Wi-Fi target ignores virtual Meta/utun0 and resolves physical WLAN route, then caches.
  assert.equal(await router.select('10.196.122.85'), '10.196.176.15');
  assert.equal(await router.select('10.196.122.86'), '10.196.176.15');
  assert.equal(routeCalls, 1);

  router.invalidate();
  assert.equal(await router.select('10.196.122.85'), '10.196.176.15');
  assert.equal(routeCalls, 2);
});

test('phone requester binds physical localAddress for private IPv4 and falls back cleanly on pre-connect bind error', async () => {
  let invalidated = 0;
  const attempts = [];
  const openRequest = createPhoneRequester({
    router: {
      select: async address => (address === '10.196.122.85' ? '10.196.176.15' : undefined),
      invalidate: () => { invalidated += 1; },
    },
    request: (_url, options, onResponse) => {
      attempts.push({ hostname: options.hostname, localAddress: options.localAddress });
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.destroy = () => {};
        onResponse(res);
        queueMicrotask(() => {
          res.emit('data', Buffer.from(JSON.stringify({ ok: true, service: 'chatgpt-phone-bridge', version: 1, deviceModel: 'Xiaomi' })));
          res.emit('end');
        });
      };
      if (options.localAddress) {
        queueMicrotask(() => req.emit('error', Object.assign(new Error('cannot bind'), { code: 'EADDRNOTAVAIL' })));
      } else {
        queueMicrotask(() => {
          const socket = new EventEmitter();
          socket.remoteAddress = '10.196.122.85';
          socket.remotePort = 19765;
          req.emit('socket', socket);
          socket.emit('connect');
        });
      }
      return req;
    },
  });

  const health = await probeBridgeHealth('http://10.196.122.85:19765', { openRequest });
  assert.deepEqual(health, { target: 'http://10.196.122.85:19765', address: '10.196.122.85', deviceModel: 'Xiaomi' });
  assert.equal(invalidated, 1);
  assert.deepEqual(attempts, [
    { hostname: '10.196.122.85', localAddress: '10.196.176.15' },
    { hostname: '10.196.122.85', localAddress: undefined },
  ]);

  // Post-connect errors must never retry even if localAddress was bound.
  const postConnectAttempts = [];
  const openPostConnect = createPhoneRequester({
    router: { select: async () => '10.196.176.15', invalidate: () => {} },
    request: (_url, options) => {
      postConnectAttempts.push(options.localAddress);
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () => {
        queueMicrotask(() => req.emit('error', Object.assign(new Error('reset after connect'), { code: 'EADDRNOTAVAIL' })));
      };
      queueMicrotask(() => {
        const socket = new EventEmitter();
        socket.remoteAddress = '10.196.122.85';
        socket.remotePort = 19765;
        req.emit('socket', socket);
        socket.emit('connect');
      });
      return req;
    },
  });
  let failureReason = null;
  const failed = await probeBridgeHealth('http://10.196.122.85:19765', {
    openRequest: openPostConnect,
    onFailure: reason => { failureReason = reason; },
  });
  assert.equal(failed, null);
  assert.equal(failureReason, 'network');
  assert.deepEqual(postConnectAttempts, ['10.196.176.15']);
});
