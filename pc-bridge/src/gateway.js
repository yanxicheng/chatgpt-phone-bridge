import { execFile } from 'node:child_process';
import { readFile as fsReadFile } from 'node:fs/promises';
import { request } from 'node:http';

const healthTimeoutMs = 800;
const maxHealthBytes = 16 * 1024;

export function isPrivateIPv4(address) {
  const parts = typeof address === 'string' ? address.split('.') : [];
  if (parts.length !== 4 || !parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)) {
    return false;
  }
  const [a, b] = parts.map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function parseWindowsRouteGateways(output) {
  const entries = [];
  let inActive = false;
  for (const rawLine of String(output ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^Active Routes:/i.test(line)) {
      inActive = true;
      continue;
    }
    if (inActive && (/^Persistent Routes:/i.test(line) || /^={5,}$/.test(line))) {
      inActive = false;
      continue;
    }
    if (!inActive) continue;
    const match = /^0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s+\d+\.\d+\.\d+\.\d+\s+(\d+)$/.exec(line);
    if (!match) continue;
    const [, gateway, metricText] = match;
    if (isPrivateIPv4(gateway)) {
      entries.push({ gateway, metric: Number(metricText) });
    }
  }
  entries.sort((left, right) => left.metric - right.metric);
  return [...new Set(entries.map(item => item.gateway))];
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

function runCommand(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { windowsHide: true, timeout: 1500, maxBuffer: 256 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

export async function listDefaultGateways({
  platform = process.platform,
  exec = runCommand,
  readFile = path => fsReadFile(path, 'utf8'),
} = {}) {
  try {
    if (platform === 'win32') {
      return parseWindowsRouteGateways(await exec('route', ['PRINT', '0.0.0.0']));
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

export function probeBridgeHealth(target, { timeoutMs = healthTimeoutMs, ownPort = () => undefined } = {}) {
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    let url;
    try {
      url = new URL('/api/health', target);
    } catch {
      finish(null);
      return;
    }

    // Never send Authorization headers while probing unverified gateway candidates.
    const req = request(url, { method: 'GET', headers: { Accept: 'application/json' }, agent: false }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        finish(null);
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('error', () => finish(null));
      response.on('data', chunk => {
        size += chunk.length;
        if (size > maxHealthBytes) {
          response.destroy();
          finish(null);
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
              deviceModel: typeof body.deviceModel === 'string' ? body.deviceModel.slice(0, 120) : '',
            });
            return;
          }
        } catch {
          // Ignore non-bridge responses.
        }
        finish(null);
      });
    });

    const timer = setTimeout(() => {
      req.destroy();
      finish(null);
    }, timeoutMs);

    req.on('error', () => finish(null));
    req.on('socket', socket => {
      socket.once('connect', () => {
        const ip = socket.remoteAddress;
        const loopback = ip === '::1' || ip?.startsWith('127.') || ip?.startsWith('::ffff:127.');
        if (loopback && socket.remotePort === ownPort()) {
          req.destroy();
          finish(null);
          return;
        }
        req.end();
      });
    });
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
  let lastMissAt = 0;
  let pending = null;

  function getCached() {
    return cached && now() - cachedAt < ttlMs ? cached : null;
  }

  return {
    getCached,
    invalidate(target) {
      if (!target || cached === target) {
        cached = null;
        cachedAt = 0;
      }
    },
    async detect({ ownPort = () => undefined, exclude = new Set() } = {}) {
      const fresh = getCached();
      if (fresh && !exclude.has(fresh)) return fresh;
      if (lastMissAt && now() - lastMissAt < missCooldownMs) return null;
      if (pending) return pending;

      pending = (async () => {
        const gateways = (await listGateways()).slice(0, 3);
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
