import { createSocket } from 'node:dgram';

const ttlMs = 12_000;

function isIPv4(address) {
  const parts = typeof address === 'string' ? address.split('.') : [];
  return parts.length === 4 && parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
}

export function createDiscovery({ port = 19767, now = Date.now, onError = () => {} } = {}) {
  let latest;
  let receivedAt;
  let socket;

  function record(packet, sender) {
    if (!isIPv4(sender?.address) || packet.length > 4096) return false;
    let beacon;
    try {
      beacon = JSON.parse(packet.toString());
    } catch {
      return false;
    }
    if (beacon?.service !== 'chatgpt-phone-bridge' || beacon.version !== 1 || beacon.port !== 19765) {
      return false;
    }
    receivedAt = now();
    latest = Object.freeze({
      ip: sender.address,
      port: beacon.port,
      deviceModel: typeof beacon.deviceModel === 'string' ? beacon.deviceModel.slice(0, 120) : '',
      lastSeenAt: new Date(receivedAt).toISOString(),
    });
    return true;
  }

  return {
    record,
    getLatest: () => latest && now() - receivedAt < ttlMs ? latest : null,
    start() {
      return new Promise((resolve, reject) => {
        socket = createSocket('udp4');
        socket.on('message', record);
        socket.once('error', reject);
        socket.bind(port, '0.0.0.0', () => {
          socket.off('error', reject);
          socket.on('error', onError);
          resolve(socket.address());
        });
      });
    },
    close() {
      if (!socket) return;
      socket.close();
      socket = undefined;
    },
  };
}
