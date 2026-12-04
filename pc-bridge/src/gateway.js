import { readFile as fsReadFile } from 'node:fs/promises';
import { networkInterfaces as osNetworkInterfaces } from 'node:os';
import {
  interfacePriority,
  isPrivateIPv4,
  openPhoneRequest,
  runRouteCommand,
  windowsRouteEntries as parseActiveWindowsRoutes,
} from './outbound.js';

export { isPrivateIPv4 };

const healthTimeoutMs = 800;
const maxHealthBytes = 16 * 1024;

function windowsDefaultRouteEntries(output) {
  return parseActiveWindowsRoutes(output).filter(
    entry => entry.destination === '0.0.0.0' && entry.prefix === 0 && isPrivateIPv4(entry.gateway),
  );
}

function uniqueGateways(entries) {
  return [...new Set(entries.map(item => item.gateway))];
}

export function parseWindowsRouteGateways(output) {
  return uniqueGateways(windowsDefaultRouteEntries(output));
}

function windowsInterfaceGateways(entries, interfaces) {
  const byAddress = new Map();
  for (const [name, addresses] of Object.entries(interfaces)) {
    const rank = interfacePriority(name);
    for (const { address } of addresses ?? []) {
      byAddress.set(address, Math.min(rank, byAddress.get(address) ?? rank));
    }
  }
  const rankOf = entry => byAddress.get(entry.interfaceIp) ?? 2;
  // Unknown aliases are safe to probe. Known virtual-only routes have no physical fallback.
  return uniqueGateways(entries.filter(entry => rankOf(entry) < 3)
    .sort((left, right) => rankOf(left) - rankOf(right)));
}

export function parseLinuxProcRouteGateways(content) {
  const entries = [];
  for (const rawLine of String(content ?? '').split(/\r?\n/).slice(1)) {
    const fields = rawLine.trim().split(/\s+/);
    if (fields.length < 7 || fields[1] !== '00000000') continue;
    const hex = fields[2];
    if (!/^[0-9a-fA-F]{8}$/.test(hex)) continue;
    const octets = [6, 4, 2, 0].map(offset => parseInt(hex.slice(offset, offset + 2), 16));
    const gateway = octets.join('.');
    if (isPrivateIPv4(gateway)) {
      entries.push({ gateway, metric: Number(fields[6]) || 0 });
    }
  }
  entries.sort((left, right) => left.metric - right.metric);
  return [...new Set(entries.map(item => item.gateway))];
}

export function parseMacRouteGateways(output) {
  const match = /^\s*gateway:\s*(\d+\.\d+\.\d+\.\d+)\s*$/m.exec(String(output ?? ''));
  return match && isPrivateIPv4(match[1]) ? [match[1]] : [];
}

export async function listDefaultGateways({
  platform = process.platform,
  exec = runRouteCommand,
  readFile = path => fsReadFile(path, 'utf8'),
  networkInterfaces = osNetworkInterfaces,
} = {}) {
  try {
    if (platform === 'win32') {
      const entries = windowsDefaultRouteEntries(await exec('route', ['PRINT', '0.0.0.0']));
      return windowsInterfaceGateways(entries, networkInterfaces());
    }
    if (platform === 'linux') {
      return parseLinuxProcRouteGateways(await readFile('/proc/net/route'));
    }
    if (platform === 'darwin') {
      return parseMacRouteGateways(await exec('route', ['-n', 'get', 'default']));
    }
  } catch {
    // Route inspection is best-effort only.
  }
  return [];
}

export function probeBridgeHealth(target, {
  timeoutMs = healthTimeoutMs, ownPort = () => undefined, onFailure = () => {}, openRequest = openPhoneRequest,
} = {}) {
  return new Promise(resolve => {
    let settled = false;
    let timer;
    let address;
    const finish = (value, reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (reason) onFailure(reason);
      resolve(value);
    };

    let url;
    try {
      url = new URL('/api/health', target);
    } catch {
      finish(null, 'not_bridge');
      return;
    }

    if (url.protocol !== 'http:' || url.username || url.password) {
      finish(null, 'not_bridge');
      return;
    }

    // Health probes never send Authorization headers.
    let handle;
    handle = openRequest(url, { method: 'GET', headers: { Accept: 'application/json' } }, {
      onConnect(req, socket) {
        const ip = socket.remoteAddress;
        const loopback = ip === '::1' || ip?.startsWith('127.') || ip?.startsWith('::ffff:127.');
        if (loopback && socket.remotePort === ownPort()) {
          handle?.destroy();
          finish(null, 'not_bridge');
          return;
        }
        address = ip;
        req.end();
      },
      onResponse(response) {
        if (response.statusCode !== 200) {
          finish(null, 'not_bridge');
          response.destroy();
          return;
        }
        const chunks = [];
        let size = 0;
        response.on('error', () => finish(null, 'network'));
        response.on('data', chunk => {
          size += chunk.length;
          if (size > maxHealthBytes) {
            finish(null, 'not_bridge');
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          try {
            const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
            if (body?.ok === true && body.service === 'chatgpt-phone-bridge' && body.version === 1) {
              finish({
                target: url.origin,
                address,
                deviceModel: typeof body.deviceModel === 'string' ? body.deviceModel.slice(0, 120) : '',
              });
              return;
            }
          } catch {
            // Ignore non-bridge responses.
          }
          finish(null, 'not_bridge');
        });
      },
      onError(error) {
        finish(null, error.code === 'ECONNREFUSED' ? 'refused' : 'network');
      },
    });

    timer = setTimeout(() => {
      handle.invalidate();
      finish(null, 'timeout');
      handle.destroy();
    }, timeoutMs);
  });
}

export function createGatewayDetector({
  port = 19765,
  ttlMs = 15_000,
  missCooldownMs = 5_000,
  now = Date.now,
  listGateways = listDefaultGateways,
  probe = probeBridgeHealth,
} = {}) {
  let cached = null;
  let cachedAt = 0;
  let cachedHealth = null;
  let lastMissAt = 0;
  let pending = null;
  let checkedGateways = [];

  function getCached() {
    return cached && now() - cachedAt < ttlMs ? cached : null;
  }

  return {
    getCached,
    getVerified: target => getCached() === target ? cachedHealth : null,
    getCheckedGateways: () => [...checkedGateways],
    invalidate(target) {
      if (!target || cached === target) {
        cached = null;
        cachedAt = 0;
        cachedHealth = null;
      }
    },
    async detect({ ownPort = () => undefined, exclude = new Set() } = {}) {
      const fresh = getCached();
      if (fresh && !exclude.has(fresh)) return fresh;
      if (lastMissAt && now() - lastMissAt < missCooldownMs) return null;
      if (pending) return pending;

      pending = (async () => {
        const gateways = (await listGateways()).slice(0, 3);
        checkedGateways = gateways.filter(isPrivateIPv4);
        const candidates = gateways
          .map(ip => `http://${ip}:${port}`)
          .filter(target => !exclude.has(target));
        if (candidates.length === 0) {
          lastMissAt = now();
          return null;
        }
        const results = await Promise.all(candidates.map(target => probe(target, { ownPort })));
        const verified = results.find(Boolean);
        if (verified) {
          cached = verified.target;
          cachedHealth = verified;
          cachedAt = now();
          lastMissAt = 0;
          return cached;
        }
        lastMissAt = now();
        return null;
      })().finally(() => {
        pending = null;
      });
      return pending;
    },
  };
}
