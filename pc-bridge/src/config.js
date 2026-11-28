import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const configFile = fileURLToPath(new URL('../data/config.json', import.meta.url));
const defaults = Object.freeze({
  token: '',
  manualPhoneHost: '',
  preferTransport: 'wifi_first',
  sendShortcut: 'enter',
  autoRefresh: false,
  alignSessionDefault: true,
});

export function manualTarget(value) {
  const authority = value.replace(/^http:\/\//i, '').replace(/\/$/, '');
  if (!authority || /[\s/@?#\\]/.test(authority) || authority.endsWith(':')) {
    throw new TypeError('Enter a phone hostname or IP address with an optional port.');
  }
  let url;
  try {
    url = new URL(`http://${authority}`);
  } catch {
    throw new TypeError('Enter a phone hostname or IP address with an optional port.');
  }
  const port = Number(/:(\d+)$/.exec(authority)?.[1] ?? 19765);
  if (port === 0) throw new TypeError('The phone port must be between 1 and 65535.');
  return `http://${url.hostname}:${port}`;
}

function validatePatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new TypeError('Config must be a JSON object.');
  }
  const fields = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(defaults, key)) throw new TypeError('Unknown config setting.');
    if (typeof value !== typeof defaults[key]) throw new TypeError(`Invalid ${key} setting.`);
    fields[key] = typeof value === 'string' ? value.trim() : value;
  }
  if (fields.token && !/^[0-9a-f]{32}$/.test(fields.token)) {
    throw new TypeError('The pairing token must contain 32 lowercase hexadecimal characters.');
  }
  if (fields.manualPhoneHost) manualTarget(fields.manualPhoneHost);
  if ('preferTransport' in fields && !['wifi_first', 'usb_first'].includes(fields.preferTransport)) {
    throw new TypeError('Unsupported transport preference.');
  }
  if ('sendShortcut' in fields && !['ctrl_enter', 'enter'].includes(fields.sendShortcut)) {
    throw new TypeError('Unsupported send shortcut.');
  }
  return fields;
}

export function createConfigStore(path = configFile) {
  let current = defaults;
  let stored;
  try {
    stored = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error('Could not read the bridge config.');
  }
  if (stored !== undefined) {
    try {
      current = Object.freeze({ ...defaults, ...validatePatch(JSON.parse(stored)) });
    } catch {
      throw new Error('The saved bridge config is invalid.');
    }
  }

  function publicConfig() {
    const { token, ...settings } = current;
    return {
      ok: true,
      hasToken: Boolean(token),
      tokenPreview: token ? `${token.slice(0, 4)}...${token.slice(-4)}` : '',
      ...settings,
    };
  }

  return {
    get: () => current,
    publicConfig,
    update(patch) {
      const next = Object.freeze({ ...current, ...validatePatch(patch) });
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
        renameSync(temporary, path);
      } finally {
        rmSync(temporary, { force: true });
      }
      current = next;
      return publicConfig();
    },
  };
}
