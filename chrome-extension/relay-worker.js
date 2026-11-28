import { relayRequest } from "./relay.js";

self.addEventListener("message", async ({ data }) => {
  let result;
  try {
    result = await relayRequest(data.type, data.body);
  } catch {
    result = { ok: false, code: "BRIDGE_INTERRUPTED" };
  }
  self.postMessage({ id: data.id, result });
});
