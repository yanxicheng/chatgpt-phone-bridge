import { execFile } from 'node:child_process';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { isIP } from 'node:net';
import { networkInterfaces as osNetworkInterfaces } from 'node:os';
import { urlToHttpOptions } from 'node:url';

export function isPrivateIPv4(address) {
  if (typeof address !== 'string' || isIP(address) !== 4) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

const virtualInterface = /clash|mihomo|sing[\s-]?box|nekobox|vEthernet|hyper[\s-]?v|tailscale|wireguard|zerotier|loopback|wintun|virtualbox|vmware|\b(?:meta|tun|tap|wsl|tunnel|vpn)(?=\b|\d)|^(?:utun|tun|tap|wg|docker|veth|br-)/i;
const wifiInterface = /\b(?:wi[\s-]?fi|wlan|wireless)(?=\b|\d)|无线|^(?:wlp|wlx)/i;

export function interfacePriority(name) {
  return virtualInterface.test(name) ? 3 : wifiInterface.test(name) ? 0 : 1;
}

function ipv4Number(address) {
  return address.split('.').reduce((number, octet) => number * 256 + Number(octet), 0);
}

function maskPrefix(netmask) {
  if (typeof netmask !== 'string' || isIP(netmask) !== 4) return undefined;
  const bits = ipv4Number(netmask).toString(2).padStart(32, '0');
  if (/^1*0*$/.test(bits)) return bits.lastIndexOf('1') + 1;
}

function inSubnet(address, network, prefix) {
  return prefix === 0 || address >>> (32 - prefix) === network >>> (32 - prefix);
}

export function windowsRouteEntries(output) {
  const entries = [];
  for (const line of String(output ?? '').split(/\r?\n/)) {
    // Active rows include the interface address, even when the gateway is a localized on-link label.
    const match = /^\s*([\d.]+)\s+([\d.]+)\s+(.+?)\s+([\d.]+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const [, destination, netmask, gateway, interfaceIp, metric] = match;
    const prefix = maskPrefix(netmask);
    if (isIP(destination) === 4 && prefix !== undefined && isPrivateIPv4(interfaceIp)) {
      entries.push({ destination, prefix, gateway, interfaceIp, metric: Number(metric) });
    }
  }
  return entries.sort((left, right) => left.metric - right.metric);
}

export function runRouteCommand(command, args, timeout = 1500) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { windowsHide: true, timeout, maxBuffer: 256 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function physicalSources(interfaces) {
  const sources = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    const priority = interfacePriority(name);
    if (priority === 3) continue;
    for (const { address, internal, family, netmask, cidr } of addresses ?? []) {
      if (internal || (family !== 'IPv4' && family !== 4) || !isPrivateIPv4(address)) continue;
      const [cidrAddress, cidrPrefix] = (cidr ?? '').split('/');
      const prefix = cidrAddress === address && /^(?:[1-9]|[12]\d|3[0-2])$/.test(cidrPrefix)
        ? Number(cidrPrefix) : maskPrefix(netmask);
      sources.push({ address, prefix, priority });
    }
  }
  return sources.sort((left, right) => left.priority - right.priority || (right.prefix ?? 0) - (left.prefix ?? 0));
}

export function createSourceRouter({
  platform = process.platform,
  networkInterfaces = osNetworkInterfaces,
  exec = (command, args) => runRouteCommand(command, args, 800),
  now = Date.now,
  ttlMs = 5000,
} = {}) {
  let cached;

  function activeWindowsRoutes() {
    if (cached && now() < cached.expiresAt) return cached.routes;
    const lookup = { expiresAt: Infinity };
    lookup.routes = Promise.resolve()
      .then(() => exec('route', ['PRINT', '-4']))
      .then(windowsRouteEntries, () => [])
      .then(routes => {
        lookup.expiresAt = now() + ttlMs;
        return routes;
      });
    cached = lookup;
    return lookup.routes;
  }

  return {
    async select(address) {
      if (!isPrivateIPv4(address)) return undefined;
      const sources = physicalSources(networkInterfaces());
      if (sources.length === 0) return undefined;
      const destination = ipv4Number(address);
      const onLink = sources.find(source =>
        source.prefix > 0 && inSubnet(destination, ipv4Number(source.address), source.prefix));
      if (onLink) return onLink.address;
      if (platform === 'win32') {
        const byAddress = new Map(sources.map(source => [source.address, source]));
        const matchingRoutes = (await activeWindowsRoutes()).filter(route =>
          byAddress.has(route.interfaceIp) && inSubnet(destination, ipv4Number(route.destination), route.prefix));
        // Among visible physical routes, prefer a more specific route, then the lower metric.
        matchingRoutes.sort((left, right) => right.prefix - left.prefix || left.metric - right.metric ||
          byAddress.get(left.interfaceIp).priority - byAddress.get(right.interfaceIp).priority);
        if (matchingRoutes.length > 0) return matchingRoutes[0].interfaceIp;
      }
      return sources[0].address;
    },
    invalidate() {
      cached = undefined;
    },
  };
}

const bindErrors = new Set([
  'EACCES', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EHOSTDOWN', 'EHOSTUNREACH',
  'EINVAL', 'ENETDOWN', 'ENETUNREACH', 'ENODEV', 'EPERM',
]);

export function createPhoneRequester({
  router = createSourceRouter(), request = httpRequest, lookup = dnsLookup,
} = {}) {
  return function openRequest(url, { hostname = urlToHttpOptions(url).hostname, method, headers },
    { onConnect, onResponse, onError }) {
    let active;
    let destroyed = false;
    let privateDestination = false;

    function invalidate() {
      if (privateDestination) router.invalidate();
    }

    function attempt(address, localAddress) {
      if (destroyed) return;
      let connected = false;
      let handledError = false;
      function failed(error) {
        if (destroyed || handledError) return;
        handledError = true;
        invalidate();
        if (localAddress && !connected && bindErrors.has(error.code)) {
          attempt(hostname, undefined);
          return;
        }
        onError(error);
      }

      try {
        active = request(url, {
          hostname: address,
          method,
          headers: { Host: url.host, ...headers },
          agent: false,
          ...(localAddress ? { localAddress } : {}),
        }, response => {
          if (destroyed) {
            response.destroy();
            return;
          }
          onResponse(response);
        });
      } catch (error) {
        failed(error);
        return;
      }
      const req = active;
      req.on('error', failed);
      req.once('socket', socket => {
        socket.once('connect', () => {
          if (destroyed) return;
          connected = true;
          onConnect(req, socket);
        });
      });
    }

    async function prepare() {
      let address = hostname;
      if (!isIP(hostname) && !/^localhost\.?$/i.test(hostname)) {
        // Keep Node's normal hostname connection behavior when no source address can be bound.
        address = (await lookup(hostname)).address;
      }
      if (destroyed) return;
      privateDestination = isPrivateIPv4(address);
      const source = privateDestination ? await router.select(address) : undefined;
      attempt(source ? address : hostname, source);
    }

    prepare().catch(error => {
      if (destroyed) return;
      invalidate();
      onError(error);
    });
    return {
      invalidate,
      destroy() {
        destroyed = true;
        active?.destroy();
      },
    };
  };
}

export const openPhoneRequest = createPhoneRequester();
