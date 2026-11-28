const worker = new Worker(chrome.runtime.getURL("relay-worker.js"), { type: "module" });
const pending = new Map();
let lastId = 0;
let workerFailed = false;

worker.addEventListener("message", ({ data }) => {
  const sendResponse = pending.get(data.id);
  pending.delete(data.id);
  sendResponse?.(data.result);
});

worker.addEventListener("error", () => {
  workerFailed = true;
  for (const sendResponse of pending.values()) sendResponse({ ok: false, code: "BRIDGE_INTERRUPTED" });
  pending.clear();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || sender.tab || message?.target !== "relay-worker" ||
      (message.type !== "send" && message.type !== "newChat")) {
    return false;
  }
  if (workerFailed) {
    sendResponse({ ok: false, code: "BRIDGE_INTERRUPTED" });
    return false;
  }
  const id = ++lastId;
  pending.set(id, sendResponse);
  worker.postMessage({ id, type: message.type, body: message.body });
  return true;
});
