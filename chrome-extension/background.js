import { isRelayCommand, relayRequest } from "./relay.js";

const offscreenPage = "offscreen.html";
let documentOperation = Promise.resolve();
let queuedRequests = 0;

function manageDocument(operation) {
  const result = documentOperation.then(operation);
  documentOperation = result.catch(() => {});
  return result;
}

async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL(offscreenPage)]
  });
  return contexts.length > 0;
}

async function runQueuedRequest(type, body) {
  queuedRequests += 1;
  // Leave long-running HTTP work outside the service worker's 30-second fetch limit.
  const keepAlive = setInterval(() => void chrome.runtime.getPlatformInfo().catch(() => {}), 20_000);
  try {
    await manageDocument(async () => {
      if (!(await hasOffscreenDocument())) {
        await chrome.offscreen.createDocument({
          url: offscreenPage,
          reasons: ["WORKERS"],
          justification: "等待本机中继完成手机上的排队命令。"
        });
      }
    });
    return await chrome.runtime.sendMessage({ target: "relay-worker", type, body });
  } finally {
    clearInterval(keepAlive);
    queuedRequests -= 1;
    if (queuedRequests === 0) {
      void manageDocument(async () => {
        if (queuedRequests === 0 && (await hasOffscreenDocument()) && queuedRequests === 0) {
          await chrome.offscreen.closeDocument();
        }
      }).catch(() => {});
    }
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || message?.target !== "bridge" || !isRelayCommand(message.type)) {
    return false;
  }
  const { type, body } = message;
  const request = type === "send" || type === "newChat" ? runQueuedRequest : relayRequest;
  request(type, body).then(
    (result) => sendResponse(result ?? { ok: false, code: "BRIDGE_INTERRUPTED" }),
    () => sendResponse({ ok: false, code: "BRIDGE_INTERRUPTED" })
  );
  return true;
});
