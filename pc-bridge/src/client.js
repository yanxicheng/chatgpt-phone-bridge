import { usbTarget } from './adb.js';
import { manualTarget } from './config.js';
import { isPrivateIPv4, probeBridgeHealth } from './gateway.js';
import { openPhoneRequest } from './outbound.js';

const connectionTimeoutMs = 2000;
const failedTargetCooldownMs = 30_000;
const verifiedTargetTtlMs = 60_000;
export const maxBodyBytes = 25 * 1024 * 1024;
export const maxUploadBytes = 512 * 1024 * 1024;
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

function phoneRequest({ method, path, target, address, token, payload, timeoutMs, ownPort, openRequest = openPhoneRequest }) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, target);
    const headers = { Accept: 'application/json', Host: url.host };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    let timer;
    let statusCode;
    let dispatched = false;
    let settled = false;

    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    }

    function fail(reason = 'network') {
      if (settled) return;
      if (Object.hasOwn(protectedErrors, statusCode)) {
        finish(invalidResponse(statusCode));
        return;
      }
      settled = true;
      clearTimeout(timer);
      reject({ dispatched, reason, timedOut: reason === 'timeout' });
    }

    let handle;
    handle = openRequest(url, { hostname: address, method, headers }, {
      onConnect(req, socket) {
        const ip = socket.remoteAddress;
        const loopback = ip === '::1' || ip?.startsWith('127.') || ip?.startsWith('::ffff:127.');
        if (loopback && socket.remotePort === ownPort()) {
          fail();
          handle?.destroy();
          return;
        }
        deadline(timeoutMs);
        dispatched = true;
        req.end(payload);
      },
      onResponse(response) {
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
      },
      onError(error) {
        fail(error.code === 'ECONNREFUSED' ? 'refused' : 'network');
      },
    });

    function deadline(ms) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!dispatched) handle.invalidate();
        fail('timeout');
        handle.destroy();
      }, ms);
    }

    deadline(connectionTimeoutMs);
  });
}

export function createPhoneClient({
  config, discovery, adb, gateway = null, now = Date.now, ownPort = () => undefined, openRequest = openPhoneRequest,
}) {
  const failures = new Map();
  const verifiedTargets = new Map();
  const pendingHealth = new Map();
  let lastManualHost = '';
  let pendingStatus;

  function isCooledDown(target) {
    const failure = failures.get(target);
    return Boolean(failure && now() - failure.at < failedTargetCooldownMs);
  }

  function recordFailure(target, reason, manualUrl) {
    verifiedTargets.delete(target);
    gateway?.invalidate(target);
    if (target === manualUrl && lastManualHost && manualTarget(lastManualHost) === target) {
      failures.set(target, { reason, at: now() });
    }
  }

  function verifyTarget(target) {
    const time = now();
    for (const [url, verified] of verifiedTargets) {
      if (time >= verified.expiresAt) verifiedTargets.delete(url);
    }
    if (verifiedTargets.has(target)) return Promise.resolve(verifiedTargets.get(target));

    function remember(address) {
      const verified = { address, expiresAt: now() + verifiedTargetTtlMs };
      verifiedTargets.set(target, verified);
      return verified;
    }

    const gatewayHealth = gateway?.getVerified?.(target);
    if (gatewayHealth?.address) return Promise.resolve(remember(gatewayHealth.address));

    if (pendingHealth.has(target)) return pendingHealth.get(target);
    let reason = 'network';
    const pending = probeBridgeHealth(target, {
      ownPort,
      openRequest,
      onFailure: failure => { reason = failure; },
    }).then(health => health?.address ? remember(health.address) : { reason })
      .finally(() => pendingHealth.delete(target));
    pendingHealth.set(target, pending);
    return pending;
  }

  function addUnique(list, seen, transport, target) {
    if (!target || seen.has(target)) return;
    seen.add(target);
    list.push([transport, target]);
  }

  async function forward(method, path, body, settings = config.get(), discovered = discovery.getLatest()) {
    if (settings.manualPhoneHost !== lastManualHost) {
      if (lastManualHost) failures.delete(manualTarget(lastManualHost));
      if (settings.manualPhoneHost) failures.delete(manualTarget(settings.manualPhoneHost));
      lastManualHost = settings.manualPhoneHost;
    }

    const candidates = [];
    const seen = new Set();
    const manualUrl = settings.manualPhoneHost ? manualTarget(settings.manualPhoneHost) : null;
    const wifiUrl = settings.preferTransport === 'wifi_first' && discovered
      ? `http://${discovered.ip}:${discovered.port}` : null;
    const cachedGatewayUrl = settings.preferTransport === 'wifi_first' ? gateway?.getCached() ?? null : null;

    const demoteManual = Boolean(manualUrl && isCooledDown(manualUrl));
    if (!demoteManual && manualUrl) addUnique(candidates, seen, 'manual', manualUrl);
    if (!demoteManual || wifiUrl !== manualUrl) addUnique(candidates, seen, 'wifi', wifiUrl);
    if (!demoteManual || cachedGatewayUrl !== manualUrl) addUnique(candidates, seen, 'wifi', cachedGatewayUrl);

    const payload = body === undefined ? undefined : JSON.stringify(body);
    if (payload !== undefined && Buffer.byteLength(payload) > maxBodyBytes) {
      throw new TypeError('JSON body with send defaults exceeds 25 MiB.');
    }
    const timeoutMs = path === '/api/send' ? (body?.timeoutMs ?? 60_000) + 10_000
      : path === '/api/action/new-chat' || path === '/api/action/stop' ? 20_000 : 4500;

    async function tryTarget(transport, target) {
      const verified = await verifyTarget(target);
      if (!verified.address) {
        recordFailure(target, verified.reason, manualUrl);
        return { outcome: 'continue' };
      }
      const { address } = verified;
      try {
        // Reuse the verified peer address even when the target was specified as a hostname.
        const result = path === '/api/health'
          ? { statusCode: 200, body: { ok: true } }
          : await phoneRequest({ method, path, target, address, token: settings.token, payload, timeoutMs, ownPort, openRequest });
        failures.delete(target);
        return { outcome: 'done', response: { ...result, transport, target, address } };
      } catch (failure) {
        recordFailure(target, failure.reason, manualUrl);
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
        return { outcome: 'continue' };
      }
    }

    for (const [transport, target] of candidates) {
      const attempt = await tryTarget(transport, target);
      if (attempt.outcome === 'done') return attempt.response;
    }

    if (settings.preferTransport === 'wifi_first' && gateway) {
      const exclude = demoteManual ? new Set([...seen, manualUrl]) : seen;
      const detectedGateway = await gateway.detect({ ownPort, exclude });
      if (detectedGateway && !exclude.has(detectedGateway)) {
        seen.add(detectedGateway);
        const attempt = await tryTarget('wifi', detectedGateway);
        if (attempt.outcome === 'done') return attempt.response;
      }
    }

    const usbUrl = adb.target ?? usbTarget;
    if (!seen.has(usbUrl) && await adb.prepare()) {
      seen.add(usbUrl);
      const attempt = await tryTarget('usb', usbUrl);
      if (attempt.outcome === 'done') return attempt.response;
    }
    if (demoteManual && !seen.has(manualUrl)) {
      const attempt = await tryTarget('manual', manualUrl);
      if (attempt.outcome === 'done') return attempt.response;
    }

    return {
      statusCode: 503,
      body: { ok: false, code: 'PHONE_DISCONNECTED', message: 'The phone is unreachable.' },
      transport: null,
      target: null,
    };
  }

  async function resolveTarget(settings = config.get(), discovered = discovery.getLatest()) {
    const probe = await forward('GET', '/api/health', undefined, settings, discovered);
    return probe.transport && probe.target ? probe : null;
  }

  async function streamUpload(incomingRequest, { fileName, mimeType, contentLength }, settings = config.get(), discovered = discovery.getLatest()) {
    const resolved = await resolveTarget(settings, discovered);
    if (!resolved) {
      incomingRequest.resume();
      return {
        statusCode: 503,
        body: { ok: false, code: 'PHONE_DISCONNECTED', message: 'The phone is unreachable.' },
        transport: null,
        target: null,
      };
    }

    const { transport, target, address } = resolved;
    const manualUrl = settings.manualPhoneHost ? manualTarget(settings.manualPhoneHost) : null;
    const url = new URL('/api/stage-file', target);
    const headers = {
      Accept: 'application/json',
      Host: url.host,
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(contentLength),
      'X-File-Name': encodeURIComponent(fileName),
      'X-File-Mime': mimeType,
    };
    if (settings.token) headers.Authorization = `Bearer ${settings.token}`;
    const timeoutMs = Math.max(120_000, Math.min(600_000, 30_000 + Math.ceil(contentLength / (512 * 1024)) * 1000));

    return new Promise(resolve => {
      let settled = false;
      let timer;
      let activeReq = null;
      const done = result => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      let handle;
      function resetDeadline(ms) {
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (!activeReq) handle?.invalidate();
          recordFailure(target, 'timeout', manualUrl);
          if (activeReq) incomingRequest.unpipe(activeReq);
          handle?.destroy();
          done({
            statusCode: 504,
            body: { ok: false, code: 'TIMEOUT', message: 'File upload to phone timed out.' },
            transport,
            target,
          });
        }, ms);
      }

      handle = openRequest(url, { hostname: address, method: 'POST', headers }, {
        onConnect(req, socket) {
          const ip = socket.remoteAddress;
          const loopback = ip === '::1' || ip?.startsWith('127.') || ip?.startsWith('::ffff:127.');
          if (loopback && socket.remotePort === ownPort()) {
            handle?.destroy();
            done({
              statusCode: 503,
              body: { ok: false, code: 'PHONE_DISCONNECTED', message: 'Refused loopback self-upload.' },
              transport: null,
              target: null,
            });
            return;
          }
          activeReq = req;
          resetDeadline(timeoutMs);
          incomingRequest.pipe(req);
        },
        onResponse(response) {
          const statusCode = response.statusCode ?? 503;
          const chunks = [];
          let size = 0;
          response.on('error', () => {
            if (!settled) recordFailure(target, 'network', manualUrl);
            done({
              statusCode: 503,
              body: { ok: false, code: 'PHONE_DISCONNECTED', message: 'Phone disconnected during file upload.' },
              transport,
              target,
            });
          });
          response.on('data', chunk => {
            size += chunk.length;
            if (size > 64 * 1024) {
              response.destroy();
              done({ ...invalidResponse(statusCode), transport, target });
              return;
            }
            chunks.push(chunk);
          });
          response.on('end', () => {
            try {
              const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
              if (body && typeof body === 'object' && typeof body.ok === 'boolean') {
                done({ statusCode, body, transport, target });
                return;
              }
            } catch {
              // Non-JSON response.
            }
            done({ ...invalidResponse(statusCode), transport, target });
          });
        },
        onError(error) {
          if (!settled) recordFailure(target, error.code === 'ECONNREFUSED' ? 'refused' : 'network', manualUrl);
          if (activeReq) incomingRequest.unpipe(activeReq);
          done({
            statusCode: 503,
            body: { ok: false, code: 'PHONE_DISCONNECTED', message: 'Phone disconnected during file upload.' },
            transport,
            target,
          });
        },
      });

      const abortUpload = () => {
        if (activeReq) incomingRequest.unpipe(activeReq);
        handle?.destroy();
        done({
          statusCode: 503,
          body: { ok: false, code: 'PHONE_DISCONNECTED', message: 'Upload aborted before completion.' },
          transport,
          target,
        });
      };
      incomingRequest.on('aborted', abortUpload);
      incomingRequest.on('error', abortUpload);

      resetDeadline(connectionTimeoutMs);
    });
  }

  async function inspectStatus(settings) {
    const discoveredWifi = discovery.getLatest();
    const status = await forward('GET', '/api/status', undefined, settings, discoveredWifi);
    const paired = Boolean(settings.token) && status.statusCode !== 401;
    const manualHost = settings.manualPhoneHost;
    const manualFailure = manualHost ? failures.get(manualTarget(manualHost))?.reason ?? null : null;
    const code = status.transport ? paired ? 'CONNECTED' : 'UNAUTHORIZED'
      : manualFailure ? 'MANUAL_UNREACHABLE' : 'PHONE_UNREACHABLE';
    return {
      transport: status.transport,
      activeTarget: status.target,
      discoveredWifi,
      usb: await adb.getStatus(),
      paired,
      phoneStatus: status.transport ? status.body : null,
      diagnostic: {
        code,
        manualHost: settings.token ? manualHost.replaceAll(settings.token, '[redacted]') : manualHost,
        manualFailure,
        gatewayChecked: (gateway?.getCheckedGateways?.() ?? []).filter(isPrivateIPv4),
      },
    };
  }

  return {
    forward,
    streamUpload,
    status() {
      const settings = config.get();
      if (pendingStatus?.settings === settings) return pendingStatus.promise;
      const promise = inspectStatus(settings).finally(() => {
        if (pendingStatus?.promise === promise) pendingStatus = undefined;
      });
      pendingStatus = { settings, promise };
      return promise;
    },
  };
}
