const ROOT = "http://127.0.0.1:19765";
const MAX_BODY_BYTES = 25 * 1024 * 1024;
const ROUTES = Object.freeze({
  status: ["GET", "/api/status"],
  getConfig: ["GET", "/api/config"],
  setConfig: ["POST", "/api/config"],
  send: ["POST", "/api/send"],
  newChat: ["POST", "/api/action/new-chat"],
  stop: ["POST", "/api/action/stop"],
  probeUi: ["GET", "/api/probe/ui"]
});

export function isRelayCommand(type) {
  return Object.hasOwn(ROUTES, type);
}

export async function relayRequest(type, body) {
  if (!isRelayCommand(type)) return { ok: false, code: "INVALID_REQUEST" };
  const [method, path] = ROUTES[type];
  const timeoutMs = type === "send"
    ? Math.min(660_000, Math.max(120_000, (body?.timeoutMs ?? 60_000) + 15_000))
    : type === "newChat" ? 120_000 : 12_000;
  const options = {
    method,
    signal: AbortSignal.timeout(timeoutMs),
    credentials: "omit",
    redirect: "error",
    cache: "no-store"
  };
  if (method === "POST") {
    options.headers = { "Content-Type": "application/json; charset=utf-8" };
    options.body = JSON.stringify(body ?? {});
    if (type === "send" && new TextEncoder().encode(options.body).length > MAX_BODY_BYTES) {
      return { ok: false, code: "PAYLOAD_TOO_LARGE" };
    }
  }

  let response;
  try {
    response = await fetch(`${ROOT}${path}`, options);
  } catch (error) {
    return { ok: false, code: error?.name === "TimeoutError" ? "TIMEOUT" : "RELAY_UNAVAILABLE" };
  }

  try {
    const result = await response.json();
    if (typeof result?.ok === "boolean" && (response.ok || !result.ok)) return result;
  } catch {
    if (options.signal.aborted) return { ok: false, code: "TIMEOUT" };
  }
  return { ok: false, code: "RELAY_RESPONSE_INVALID" };
}
