import { request } from 'node:http';
import { usbTarget } from './adb.js';
import { manualTarget } from './config.js';

const connectionTimeoutMs = 2000;
export const maxBodyBytes = 25 * 1024 * 1024;
const protectedErrors = {
  400: 'INVALID_REQUEST',
  401: 'UNAUTHORIZED',
  409: 'INVALID_REQUEST',
};

function invalidResponse(statusCode) {
  return {
    statusCode: Object.hasOwn(protectedErrors, statusCode) ? statusCode : 503,
    body: {
      ok: false,
      code: protectedErrors[statusCode] ?? 'PHONE_DISCONNECTED',
      message: 'The target returned an invalid phone response.',
    },
  };
}

function phoneRequest({ method, path, target, token, payload, timeoutMs, ownPort }) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, target);
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    let timer;
    let statusCode;
    let dispatched = false;
    const req = request(url, { method, headers, agent: false }, response => {
      statusCode = response.statusCode;
      const chunks = [];
      let size = 0;
      // Once the phone has returned one of these statuses, even a truncated body must not trigger a retry.
      response.on('error', () => fail());
      response.on('data', chunk => {
        size += chunk.length;
        if (size > maxBodyBytes) {
          finish(invalidResponse(statusCode));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
          if (body && typeof body === 'object' && (path === '/api/probe/ui' || typeof body.ok === 'boolean')) {
            finish({ statusCode, body });
            return;
          }
        } catch {
          // The response is not a UTF-8 JSON phone result.
        }
        finish(invalidResponse(statusCode));
      });
    });

    function finish(result) {
      clearTimeout(timer);
      resolve(result);
    }

    function fail(timedOut = false) {
      if (Object.hasOwn(protectedErrors, statusCode)) {
        finish(invalidResponse(statusCode));
        return;
      }
      clearTimeout(timer);
      reject({ dispatched, timedOut });
    }

    function deadline(ms) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        fail(true);
        req.destroy();
      }, ms);
    }

    req.on('error', () => fail());
    req.on('socket', socket => {
      socket.once('connect', () => {
        const ip = socket.remoteAddress;
        const loopback = ip === '::1' || ip?.startsWith('127.') || ip?.startsWith('::ffff:127.');
        if (loopback && socket.remotePort === ownPort()) {
          fail();
          req.destroy();
          return;
        }
        deadline(timeoutMs);
        dispatched = true;
        req.end(payload);
      });
    });
    deadline(connectionTimeoutMs);
  });
}

export function createPhoneClient({ config, discovery, adb, ownPort = () => undefined }) {
  async function forward(method, path, body, settings = config.get(), discovered = discovery.getLatest()) {
    const targets = [];
    if (settings.manualPhoneHost) targets.push(['manual', manualTarget(settings.manualPhoneHost)]);
    if (settings.preferTransport === 'wifi_first' && discovered) {
      const wifiTarget = `http://${discovered.ip}:${discovered.port}`;
      if (wifiTarget !== targets[0]?.[1]) targets.push(['wifi', wifiTarget]);
    }
    targets.push(['usb', adb.target ?? usbTarget]);

    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload !== undefined && Buffer.byteLength(payload) > maxBodyBytes) {
      throw new TypeError('JSON body with send defaults exceeds 25 MiB.');
    }
    const timeoutMs = path === '/api/send' ? (body?.timeoutMs ?? 60_000) + 5000
      : path === '/api/action/new-chat' || path === '/api/action/stop' ? 20_000 : 4500;
    for (const [transport, target] of targets) {
      if (transport === 'usb' && !(await adb.prepare())) continue;
      try {
        const result = await phoneRequest({ method, path, target, token: settings.token, payload, timeoutMs, ownPort });
        return { ...result, transport, target };
      } catch (failure) {
        if (method !== 'POST' || !failure.dispatched) continue;
        // v1 request IDs do not provide idempotency across transports after a command reaches the phone.
        return {
          statusCode: failure.timedOut ? 504 : 503,
          body: {
            ok: false,
            code: failure.timedOut ? 'TIMEOUT' : 'PHONE_DISCONNECTED',
            message: 'The phone outcome is unknown. Check ChatGPT on the phone before retrying.',
          },
          transport,
          target,
        };
      }
    }

    return {
      statusCode: 503,
      body: { ok: false, code: 'PHONE_DISCONNECTED', message: 'The phone is unreachable.' },
      transport: null,
      target: null,
    };
  }

  return {
    forward,
    async status() {
      const settings = config.get();
      const discoveredWifi = discovery.getLatest();
      const status = await forward('GET', '/api/status', undefined, settings, discoveredWifi);
      return {
        transport: status.transport,
        activeTarget: status.target,
        discoveredWifi,
        usb: await adb.getStatus(),
        paired: Boolean(settings.token) && status.statusCode !== 401,
        phoneStatus: status.transport ? status.body : null,
      };
    },
  };
}
