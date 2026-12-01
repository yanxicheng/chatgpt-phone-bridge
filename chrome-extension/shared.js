(() => {
  const errorMessages = Object.freeze({
    RELAY_UNAVAILABLE: "无法连接本机中继。请确认 PC Bridge 已启动。",
    RELAY_RESPONSE_INVALID: "本机中继返回了无法读取的响应。",
    BRIDGE_INTERRUPTED: "浏览器中断了请求。请先在手机上确认结果再重试。",
    PHONE_LOCKED: "手机屏幕已锁定。请解锁手机后重试。",
    ACCESSIBILITY_DISABLED: "请在手机系统设置中启用手机接力的无障碍服务。",
    SESSION_ALIGN_FAILED: "未能确认目标会话，消息未发送。请在网页打开具体会话后重试。",
    UNAUTHORIZED: "配对令牌缺失或已变更。请在扩展弹窗中填入手机显示的令牌。",
    CHATGPT_BUSY: "手机 ChatGPT 正在生成，请稍后重试。",
    PHONE_DISCONNECTED: "未连接手机。请检查 Wi-Fi 或 USB 连接。",
    CHATGPT_NOT_INSTALLED: "手机上未安装 ChatGPT。",
    UI_NODE_NOT_FOUND: "手机上未找到需要的 ChatGPT 控件。",
    IMAGE_ATTACH_FAILED: "手机未能附加图片。请检查手机上的对话和图片。",
    FILE_ATTACH_FAILED: "手机未能附加文件。请检查手机上的 ChatGPT 和文件选择器。",
    FILE_TOO_LARGE: "单个文件超过 512 MiB 上限。",
    INVALID_REQUEST: "请求内容或设置无效。",
    PAYLOAD_TOO_LARGE: "消息和图片合计超过 25 MiB，请减少内容。",
    TIMEOUT: "请求超时。请先在手机上确认结果再重试。"
  });

  function describeError(response) {
    const code = response?.code;
    if (code === "PHONE_DISCONNECTED" && response.transportUsed) {
      return "手机连接中断，发送结果未知。请先在手机当前会话确认结果再重试。";
    }
    return Object.hasOwn(errorMessages, code) ? errorMessages[code] : "操作失败，请检查连接后重试。";
  }

  function conversationUrl(href) {
    try {
      const url = new URL(href);
      if (url.origin === "https://chatgpt.com" && !url.username && !url.password &&
          /^\/c\/[A-Za-z0-9_-]{1,128}$/.test(url.pathname)) {
        return `${url.origin}${url.pathname}`;
      }
    } catch {
      return null;
    }
    return null;
  }

  function isSendShortcut(event, shortcut, composing) {
    if (event.key !== "Enter" || event.isComposing || composing || event.keyCode === 229 ||
        event.shiftKey || event.altKey || event.metaKey) {
      return false;
    }
    return shortcut === "enter" ? !event.ctrlKey : event.ctrlKey;
  }

  function connectionLabel(transport) {
    if (transport === "wifi" || transport === "manual") return "Wi-Fi";
    if (transport === "usb") return "USB";
    return "未连接";
  }

  function connectionStatus(result, manualHost = "") {
    if (!result.ok) {
      if (result.code === "RELAY_UNAVAILABLE" || result.code === "TIMEOUT") {
        return { label: "中继离线", connected: false, message: "请启动本机 PC Bridge，并确认它能正常响应。" };
      }
      return { label: "未连接", connected: false, message: describeError(result) };
    }
    if (result.transport) {
      if (result.paired === false) {
        return { label: "未配对", connected: false, message: "手机已连通，请核对扩展保存的配对令牌是否与手机 App 一致。" };
      }
      return { label: connectionLabel(result.transport), connected: true, message: "" };
    }
    const address = result.diagnostic?.manualHost || manualHost;
    const reason = {
      timeout: "连接超时", refused: "拒绝连接", not_bridge: "未返回有效的桥接健康响应", network: "网络连接失败"
    }[result.diagnostic?.manualFailure];
    const message = address
      ? "手动地址 " + address + " " + (reason || "当前不可达") + "。请核对手机 App 当前 IP，或清空地址使用自动发现，并检查代理 TUN 的局域网路由。"
      : "请确认手机 App 的桥接服务正在运行，并检查 Wi-Fi 或 USB 连接。";
    return { label: "未连接", connected: false, message };
  }

  async function call(type, body) {
    try {
      const response = await chrome.runtime.sendMessage({ target: "bridge", type, body });
      return response ?? { ok: false, code: "BRIDGE_INTERRUPTED" };
    } catch {
      return { ok: false, code: "BRIDGE_INTERRUPTED" };
    }
  }

  globalThis.PhoneBridge = Object.freeze({ call, connectionLabel, connectionStatus, conversationUrl, describeError, isSendShortcut });
})();
