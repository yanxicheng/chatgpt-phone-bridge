(() => {
  const { call, connectionLabel, describeError } = PhoneBridge;
  const get = (id) => document.getElementById(id);
  const fields = get("fields");
  const host = get("host");
  const token = get("token");
  const preferTransport = get("prefer-transport");
  const refreshButton = get("refresh");
  const feedback = get("feedback");
  let configLoaded = false;

  function showFeedback(text, error = false) {
    feedback.textContent = text;
    feedback.classList.toggle("alert", error);
    feedback.hidden = !text;
  }

  function updateStatus(result) {
    const label = connectionLabel(result.ok ? result.transport : null);
    const connection = get("connection");
    connection.textContent = label;
    connection.classList.toggle("ok", label !== "未连接");
    get("queue").textContent = `排队 ${result.ok && Number.isInteger(result.queueLength) ? result.queueLength : "—"}`;
  }

  function updateConfig(result) {
    configLoaded = true;
    fields.disabled = false;
    host.value = typeof result.manualPhoneHost === "string" ? result.manualPhoneHost : "";
    preferTransport.value = result.preferTransport === "usb_first" ? "usb_first" : "wifi_first";
    token.value = "";
    get("token-status").textContent = result.hasToken
      ? `已保存 ${result.tokenPreview || "令牌"}，留空保留。`
      : "尚未保存令牌。";
  }

  async function refresh() {
    refreshButton.disabled = true;
    const [status, config] = await Promise.all([call("status"), configLoaded ? null : call("getConfig")]);
    updateStatus(status);
    if (config?.ok) updateConfig(config);
    const failure = [status, config].find((result) => result && !result.ok);
    showFeedback(failure ? describeError(failure) : "", Boolean(failure));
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
      showFeedback("已保存配对设置。");
      updateStatus(await call("status"));
    } else {
      showFeedback(describeError(result), true);
    }
    refreshButton.disabled = false;
  });

  refreshButton.addEventListener("click", () => void refresh());
  void refresh();
})();
