import { createAdb } from './adb.js';
import { createConfigStore } from './config.js';
import { createDiscovery } from './discovery.js';
import { createGatewayDetector } from './gateway.js';
import { createBridgeServer } from './server.js';

const host = '127.0.0.1';
const portText = process.env.BRIDGE_PORT ?? '19765';
const port = Number(portText);

try {
  if (!/^[1-9]\d{0,4}$/.test(portText) || port > 65535) {
    throw new Error('BRIDGE_PORT must be an integer from 1 to 65535.');
  }
  const config = createConfigStore();
  const discovery = createDiscovery({ onError: error => console.error(`LAN discovery error (${error.code}).`) });
  const server = createBridgeServer({ config, discovery, adb: createAdb(), gateway: createGatewayDetector() });
  server.once('error', error => {
    console.error(`Could not start the local HTTP bridge (${error.code}).`);
    process.exitCode = 1;
  });
  server.listen(port, host, async () => {
    console.log(`ChatGPT Phone Bridge listening on http://${host}:${port}`);
    try {
      await discovery.start();
    } catch (error) {
      discovery.close();
      console.error(`LAN discovery unavailable (${error.code}). Manual and USB transport are available.`);
    }
  });
  const shutdown = () => {
    discovery.close();
    server.close();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
