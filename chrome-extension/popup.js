(() => {
  const { call, connectionStatus, describeError } = PhoneBridge;
  const get = (id) => document.getElementById(id);
  const fields = get("fields");
  const host = get("host");
  const token = get("token");
  const preferTransport = get("prefer-transport");
  const refreshButton = get("refresh");
  const feedback = get("feedback");
  let configLoaded = false;
  let savedManualHost = "";

  function showFeedback(text, error = false) {
    feedback.textContent = text;
    feedback.classList.toggle("alert", error);
    feedback.hidden = !text;
  }

  function updateStatus(result) {
    const status = connectionStatus(result, savedManualHost);
    const connection = get("connection");
    connection.textContent = result.ok && !result.transport ? "未连接手机" : status.label;
    connection.classList.toggle("ok", status.connected);
    get("queue").textContent = "排队 " + (result.ok && Number.isInteger(result.queueLength) ? result.queueLength : "—");
    return status.message;
  }

  function updateConfig(result) {
    configLoaded = true;
    fields.disabled = false;
    savedManualHost = typeof result.manualPhoneHost === "string" ? result.manualPhoneHost : "";
    host.value = savedManualHost;
    preferTransport.value = result.preferTransport === "usb_first" ? "usb_first" : "wifi_first";
    token.value = "";
    get("token-status").textContent = result.hasToken
      ? `已保存 ${result.tokenPreview || "令牌"}，留空保留。`
      : "尚未保存令牌。";
  }

  async function refresh() {
    refreshButton.disabled = true;
    const [status, config] = await Promise.all([call("status"), configLoaded ? null : call("getConfig")]);
    if (config?.ok) updateConfig(config);
    const statusMessage = updateStatus(status);
    const message = statusMessage || (config && !config.ok ? describeError(config) : "");
    showFeedback(message, Boolean(message));
    refreshButton.disabled = false;
  }

  get("pairing").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!configLoaded || fields.disabled) return;
    const value = token.value.trim();
    if (value && !/^[a-f0-9]{32}$/.test(value)) {
      showFeedback("配对令牌应为 32 位小写十六进制字符。", true);
      token.focus();
      return;
    }
    const updates = { manualPhoneHost: host.value.trim(), preferTransport: preferTransport.value };
    if (value) updates.token = value;
    fields.disabled = true;
    refreshButton.disabled = true;
    const result = await call("setConfig", updates);
    fields.disabled = false;
    if (result.ok) {
      updateConfig(result);
      const message = updateStatus(await call("status"));
      showFeedback(message || "已保存配对设置。", Boolean(message));
    } else {
      showFeedback(describeError(result), true);
    }
    refreshButton.disabled = false;
  });

  refreshButton.addEventListener("click", () => void refresh());
  void refresh();
})();
