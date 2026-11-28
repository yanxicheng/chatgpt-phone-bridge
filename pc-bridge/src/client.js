import { request } from 'node:http';
import { usbTarget } from './adb.js';
import { manualTarget } from './config.js';

const connectionTimeoutMs = 2000;
const failedTargetCooldownMs = 30_000;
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

export function createPhoneClient({ config, discovery, adb, gateway = null, now = Date.now, ownPort = () => undefined }) {
  const failedAt = new Map();
  let lastManualHost = '';

  function isCooledDown(target) {
    const timestamp = failedAt.get(target);
    if (!timestamp) return false;
    if (now() - timestamp >= failedTargetCooldownMs) {
      failedAt.delete(target);
      return false;
    }
    return true;
  }

  function addUnique(list, seen, transport, target) {
    if (!target || seen.has(target)) return;
    seen.add(target);
    list.push([transport, target]);
  }

  async function forward(method, path, body, settings = config.get(), discovered = discovery.getLatest()) {
    if (settings.manualPhoneHost !== lastManualHost) {
      if (lastManualHost) failedAt.delete(manualTarget(lastManualHost));
      if (settings.manualPhoneHost) failedAt.delete(manualTarget(settings.manualPhoneHost));
      lastManualHost = settings.manualPhoneHost;
    }

    const candidates = [];
    const seen = new Set();
    const manualUrl = settings.manualPhoneHost ? manualTarget(settings.manualPhoneHost) : null;
    const wifiUrl = settings.preferTransport === 'wifi_first' && discovered
      ? `http://${discovered.ip}:${discovered.port}` : null;
    const cachedGatewayUrl = settings.preferTransport === 'wifi_first' ? gateway?.getCached() ?? null : null;

    const demoteManual = Boolean(manualUrl && isCooledDown(manualUrl) && (wifiUrl || cachedGatewayUrl));
    if (!demoteManual && manualUrl) addUnique(candidates, seen, 'manual', manualUrl);
    if (wifiUrl) addUnique(candidates, seen, 'wifi', wifiUrl);
    if (cachedGatewayUrl) addUnique(candidates, seen, 'wifi', cachedGatewayUrl);
    if (demoteManual && manualUrl) addUnique(candidates, seen, 'manual', manualUrl);

    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload !== undefined && Buffer.byteLength(payload) > maxBodyBytes) {
      throw new TypeError('JSON body with send defaults exceeds 25 MiB.');
    }
    const timeoutMs = path === '/api/send' ? (body?.timeoutMs ?? 60_000) + 5000
      : path === '/api/action/new-chat' || path === '/api/action/stop' ? 20_000 : 4500;

    async function tryTarget(transport, target) {
      try {
        const result = await phoneRequest({ method, path, target, token: settings.token, payload, timeoutMs, ownPort });
        failedAt.delete(target);
        return { outcome: 'done', response: { ...result, transport, target } };
      } catch (failure) {
        if (method === 'POST' && failure.dispatched) {
          // v1 request IDs do not provide idempotency across transports after a command reaches the phone.
          return {
            outcome: 'done',
            response: {
              statusCode: failure.timedOut ? 504 : 503,
              body: {
                ok: false,
                code: failure.timedOut ? 'TIMEOUT' : 'PHONE_DISCONNECTED',
                message: 'The phone outcome is unknown. Check ChatGPT on the phone before retrying.',
              },
              transport,
              target,
            },
          };
        }
        failedAt.set(target, now());
        if (target === cachedGatewayUrl) gateway?.invalidate(target);
        return { outcome: 'continue' };
      }
    }

    for (const [transport, target] of candidates) {
      const attempt = await tryTarget(transport, target);
      if (attempt.outcome === 'done') return attempt.response;
    }

    if (settings.preferTransport === 'wifi_first' && gateway) {
      const detectedGateway = await gateway.detect({ ownPort, exclude: seen });
      if (detectedGateway && !seen.has(detectedGateway)) {
        seen.add(detectedGateway);
        const attempt = await tryTarget('wifi', detectedGateway);
        if (attempt.outcome === 'done') return attempt.response;
        gateway.invalidate(detectedGateway);
      }
    }

    const usbUrl = adb.target ?? usbTarget;
    if (!seen.has(usbUrl) && await adb.prepare()) {
      const attempt = await tryTarget('usb', usbUrl);
      if (attempt.outcome === 'done') return attempt.response;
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
