(() => {
  const id = "chatgpt-phone-bridge-frame";
  if (document.getElementById(id)) return;

  const frame = document.createElement("iframe");
  const panelUrl = chrome.runtime.getURL("panel.html");
  const panelOrigin = new URL(panelUrl).origin;
  const frameName = crypto.randomUUID();
  frame.id = id;
  frame.name = frameName;
  frame.src = panelUrl;
  frame.title = "ChatGPT 手机接力";
  frame.allow = "clipboard-read; clipboard-write";
  Object.assign(frame.style, {
    position: "fixed", right: "max(16px, env(safe-area-inset-right))",
    bottom: "max(16px, env(safe-area-inset-bottom))", zIndex: "2147483646",
    border: "0", background: "transparent", colorScheme: "light dark",
    display: "block", margin: "0", padding: "0"
  });
  let size = { width: 156, height: 38 };
  let port;
  let lastHref = "";
  let loadCount = 0;

  function resize() {
    frame.style.width = Math.min(size.width, Math.max(1, window.innerWidth - 32)) + "px";
    frame.style.height = Math.min(size.height, Math.max(1, window.innerHeight - 32)) + "px";
  }

  function sendPageUrl() {
    if (!port || lastHref === location.href) return;
    lastHref = location.href;
    port.postMessage({ type: "page-url", href: lastHref });
  }

  function acceptControl(data) {
    if (!data || typeof data !== "object") return;
    if (data.type === "resize" && Object.keys(data).length === 4 && typeof data.expanded === "boolean" &&
        Number.isInteger(data.width) && data.width > 0 && data.width <= 380 &&
        Number.isInteger(data.height) && data.height > 0 && data.height <= 2048) {
      size = data;
      resize();
    } else if (data.type === "refresh" && Object.keys(data).length === 1) {
      if (lastHref === location.href) location.reload();
      else sendPageUrl();
    }
  }

  frame.addEventListener("load", async () => {
    const currentLoad = ++loadCount;
    port?.close();
    port = undefined;
    lastHref = "";
    const proof = crypto.randomUUID();
    // The website can see the iframe name, but it cannot send extension-internal messages.
    const ready = await chrome.runtime.sendMessage({ target: "panel-channel", frameName, proof }).catch(() => null);
    if (ready !== true || currentLoad !== loadCount || !frame.isConnected) return;
    const channel = new MessageChannel();
    channel.port1.onmessage = ({ data }) => acceptControl(data);
    lastHref = location.href;
    frame.contentWindow.postMessage({ type: "page-url", href: lastHref }, panelOrigin, [channel.port2]);
    port = channel.port1;
    port.postMessage(proof);
  });

  resize();
  document.documentElement.append(frame);
  window.addEventListener("resize", resize);
  window.addEventListener("popstate", sendPageUrl);
  window.navigation?.addEventListener("currententrychange", sendPageUrl);
  window.addEventListener("focus", sendPageUrl);
  setInterval(sendPageUrl, 500);
})();
