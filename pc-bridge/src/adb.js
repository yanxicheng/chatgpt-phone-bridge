import { execFile } from 'node:child_process';
import { join } from 'node:path';

const localPort = 'tcp:19766';
const phonePort = 'tcp:19765';
export const usbTarget = 'http://127.0.0.1:19766';

function runAdb(executable, args) {
  return new Promise((resolve, reject) => {
    execFile(executable, args, { windowsHide: true, timeout: 2500, maxBuffer: 128 * 1024 },
      (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

export function usbSerials(output) {
  return output.split(/\r?\n/).flatMap(line => {
    const [serial, state] = line.trim().split(/\s+/);
    if (state !== 'device' || /(?:^emulator-|:|_adb-(?:tls-)?(?:connect|pairing))/i.test(serial)) {
      return [];
    }
    return [serial];
  });
}

export function createAdb({
  execute = runAdb,
  executable = process.platform === 'win32' ? 'adb.exe' : 'adb',
  localAppData = process.env.LOCALAPPDATA,
} = {}) {
  const sdkExecutable = localAppData && join(localAppData, 'Android', 'Sdk', 'platform-tools', 'adb.exe');
  let inspection;
  let preparation;

  async function inspect() {
    let command = executable;
    let devices;
    try {
      devices = await execute(command, ['devices', '-l']);
    } catch (error) {
      if (!sdkExecutable || !['ENOENT', 'ENOTDIR'].includes(error.code)) return {};
      command = sdkExecutable;
      try {
        devices = await execute(command, ['devices', '-l']);
      } catch {
        return {};
      }
    }

    const serials = usbSerials(devices);
    if (serials.length === 0) return {};
    let forward;
    try {
      const forwards = await execute(command, ['forward', '--list']);
      forward = forwards.split(/\r?\n/).map(line => line.trim().split(/\s+/))
        .find(([, local]) => local === localPort);
    } catch {
      // A devices listing still identifies the connected phone.
    }
    const forwardReady = Boolean(forward && forward[2] === phonePort && serials.includes(forward[0]));
    return { command, serial: forwardReady ? forward[0] : serials[0], forwardReady };
  }

  function currentInspection() {
    inspection ??= inspect().finally(() => { inspection = undefined; });
    return inspection;
  }

  async function prepare() {
    const { command, serial, forwardReady } = await currentInspection();
    if (!serial) return false;
    if (forwardReady) return true;
    try {
      await execute(command, ['-s', serial, 'forward', '--no-rebind', localPort, phonePort]);
      return true;
    } catch {
      // Another local process may have reserved the port, or the cable may have disconnected.
      return false;
    }
  }

  return {
    async getStatus() {
      const { serial = null, forwardReady = false } = await currentInspection();
      return { connected: serial !== null, serial, forwardReady };
    },
    prepare() {
      preparation ??= prepare().finally(() => { preparation = undefined; });
      return preparation;
    },
  };
}
