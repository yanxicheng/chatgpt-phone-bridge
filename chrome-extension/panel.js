(() => {
  const { call, connectionLabel, conversationUrl, describeError, isSendShortcut } = PhoneBridge;
  const imageTypes = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp", "image/heic", "image/heif", "image/avif"];
  const element = (id) => document.getElementById(id);
  const dialog = element("panel");
  const pill = element("open");
  const message = element("message");
  const sessionMode = element("session-mode");
  const picker = element("file-picker");
  picker.accept = imageTypes.join(",");
  const sendButton = element("send");
  const settings = element("settings");
  const settingsButton = element("settings-button");
  const feedback = element("feedback");
  const images = [];
  const MAX_IMAGE_COUNT = 4;
  const MAX_PAYLOAD_BYTES = 25 * 1024 * 1024;
  const COMPACT_STORAGE_KEY = "chatgpt-phone-bridge:compact";
  let preferences = { sendShortcut: "enter", autoRefresh: false, alignSessionDefault: true };
  let compactMode = false;
  let feedbackTimer;
  let composing = false;
  let imeCommitUntil = 0;
  let draftRevision = 0;
  let sessionOverride = null;
  let phoneExistingAttachments = 0;
  let mergePhoneAttachments = false;
  let mergeUserOptOut = false;
  let readingImages = 0;
  let sending = false;
  let imageAdditions = Promise.resolve();
  let statusRequest;
  let configRequest;
  let pageHref = "";
  let controlPort;
  let channelProof;
  const parentOrigin = location.ancestorOrigins[0];
  const allowedParent = ["https://chatgpt.com", "https://chat.openai.com"].includes(parentOrigin);

  function isPageUrl(data) {
    if (!data || data.type !== "page-url" || Object.keys(data).length !== 2 ||
        typeof data.href !== "string" || data.href.length > 65536) return false;
    try {
      const url = new URL(data.href);
      return url.origin === parentOrigin && !url.username && !url.password;
    } catch {
      return false;
    }
  }

  chrome.runtime.onMessage.addListener((data, sender, reply) => {
    if (!allowedParent || sender.id !== chrome.runtime.id || !sender.tab || sender.origin !== parentOrigin ||
        data?.target !== "panel-channel" || data.frameName !== window.name || typeof data.proof !== "string") return;
    channelProof = data.proof;
    reply(true);
  });

  function connect(event) {
    if (event.source !== parent || event.origin !== parentOrigin || !allowedParent ||
        event.ports.length !== 1 || !isPageUrl(event.data) || !channelProof) return;
    const [candidate] = event.ports;
    candidate.onmessage = ({ data }) => {
      if (controlPort || data !== channelProof) {
        candidate.close();
        return;
      }
      controlPort = candidate;
      channelProof = undefined;
      window.removeEventListener("message", connect);
      pageHref = event.data.href;
      updateSession();
      candidate.onmessage = ({ data: next }) => {
        if (!isPageUrl(next)) return;
        pageHref = next.href;
        updateSession();
      };
      reportSize();
    };
  }
  window.addEventListener("message", connect);

  function requestRefresh() {
    controlPort?.postMessage({ type: "refresh" });
  }

  function reportSize() {
    const expanded = !dialog.hidden;
    const box = (expanded ? element("panel-content") : pill).getBoundingClientRect();
    const expandedWidth = compactMode ? 300 : 380;
    controlPort?.postMessage({
      type: "resize", expanded,
      width: expanded ? expandedWidth : Math.min(380, Math.ceil(box.width)),
      height: Math.min(2048, Math.ceil(box.height) + (expanded ? 2 : 0))
    });
  }
  const sizing = new ResizeObserver(reportSize);
  sizing.observe(pill);
  sizing.observe(element("panel-content"));

  function setCompactMode(enabled, persist = true) {
    compactMode = Boolean(enabled);
    dialog.classList.toggle("compact", compactMode);
    element("add-image").textContent = compactMode ? "+图" : "添加图片";
    if (compactMode) {
      settings.hidden = true;
      settingsButton.setAttribute("aria-expanded", "false");
    }
    if (persist) {
      try { localStorage.setItem(COMPACT_STORAGE_KEY, compactMode ? "1" : "0"); } catch {}
    }
    reportSize();
  }

  function collapsePanel() {
    dialog.hidden = true;
    pill.hidden = false;
    pill.setAttribute("aria-expanded", "false");
    pill.focus();
  }

  function showFeedback(text, error = false) {
    clearTimeout(feedbackTimer);
    feedback.textContent = text;
    feedback.classList.toggle("alert", error);
    feedback.hidden = !text;
    if (text && !error && compactMode) {
      feedbackTimer = setTimeout(() => {
        if (!feedback.classList.contains("alert")) {
          feedback.textContent = "";
          feedback.hidden = true;
        }
      }, 3000);
    }
  }

  function requiresAlignment() {
    return sessionOverride ?? preferences.alignSessionDefault;
  }

  function mergingPhoneAttachments() {
    return phoneExistingAttachments > 0 && mergePhoneAttachments;
  }

  function updateSession() {
    const url = conversationUrl(pageHref);
    const session = element("session");
    const merging = mergingPhoneAttachments();
    const aligned = !merging && requiresAlignment();
    const modeText = merging ? "合并手机已选图" : aligned ? "对齐当前会话" : "直发手机当前会话";
    if (sessionMode.textContent !== modeText) {
      sessionMode.textContent = modeText;
      sessionMode.setAttribute("aria-checked", String(aligned));
    }
    const sessionText = merging
      ? `将保留手机已选的 ${phoneExistingAttachments} 张图，与电脑文字合并发到手机当前会话。`
      : aligned
        ? url ? `目标会话 ${url.slice(url.lastIndexOf("/") + 1)}` : "未找到网页会话，请打开已有会话。"
        : "将使用手机当前打开的会话。";
    if (session.textContent !== sessionText) session.textContent = sessionText;
    session.classList.toggle("alert", aligned && !url);
  }

  function updateButtons() {
    sendButton.disabled = sending || readingImages > 0;
    sendButton.textContent = sending ? "发送中…" : "发送";
    element("add-image").disabled = images.length >= MAX_IMAGE_COUNT;
    const count = element("image-count");
    count.textContent = `${images.length} / ${MAX_IMAGE_COUNT}`;
    count.dataset.empty = String(images.length === 0);
  }

  function renderImages() {
    const list = element("attachments");
    list.replaceChildren();
    for (const attachment of images) {
      const item = document.createElement("li");
      item.className = "attachment";
      const image = document.createElement("img");
      image.src = attachment.url;
      image.alt = attachment.name;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "×";
      remove.setAttribute("aria-label", `移除 ${attachment.name}`);
      remove.addEventListener("click", () => {
        images.splice(images.indexOf(attachment), 1);
        renderImages();
        element("add-image").focus();
      });
      item.append(image, remove);
      list.append(item);
    }
    list.hidden = images.length === 0;
    updateButtons();
  }

  function readImage(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error);
      reader.onload = () => {
        const url = reader.result;
        const separator = typeof url === "string" ? url.indexOf(";base64,") : -1;
        if (separator < 0) {
          reject(new Error("Image encoding failed"));
          return;
        }
        const name = file.name.slice(0, 255).replace(/[\uD800-\uDBFF]$/u, "").trim() || "image";
        resolve({ name, mimeType: file.type, url, encodedOffset: separator + 8 });
      };
      reader.readAsDataURL(file);
    });
  }

  function addImages(files) {
    readingImages += 1;
    updateButtons();
    imageAdditions = imageAdditions.then(async () => {
      let notice = "";
      for (const file of files) {
        if (images.length >= MAX_IMAGE_COUNT) {
          notice = "最多可添加 4 张图片。";
          break;
        }
        if (!imageTypes.includes(file.type) || file.size === 0) {
          notice = "请选择支持的图片格式，例如 PNG、JPEG 或 WebP。";
          continue;
        }
        const attachedBytes = images.reduce((sum, image) => sum + image.url.length - image.encodedOffset, 0);
        if (attachedBytes + 4 * Math.ceil(file.size / 3) > MAX_PAYLOAD_BYTES) {
          notice = describeError({ code: "PAYLOAD_TOO_LARGE" });
          continue;
        }
        try {
          images.push(await readImage(file));
        } catch {
          notice = "部分图片无法读取。";
        }
      }
      if (notice) showFeedback(notice, true);
    }).finally(() => {
      readingImages -= 1;
      renderImages();
    });
  }

  function renderStatus(result) {
    const label = connectionLabel(result.ok ? result.transport : null);
    for (const target of [element("connection-label"), element("pill-status")]) {
      const text = target.id === "pill-status" ? label : `${label}${result.ok && result.paired === false ? " · 未配对" : ""}`;
      if (target.textContent !== text) target.textContent = text;
      target.classList.toggle("ok", label !== "未连接");
    }
    element("compact-dot").classList.toggle("ok", label !== "未连接");
    element("toggle-full").title = `${label} · 切回完整模式`;
    const queue = result.ok && Number.isInteger(result.queueLength) ? result.queueLength : "—";
    const queueElement = element("queue");
    const queueText = `排队 ${queue}`;
    if (queueElement.textContent !== queueText) queueElement.textContent = queueText;

    const existing = result.ok && Number.isInteger(result.phoneStatus?.existingAttachments) &&
      result.phoneStatus.existingAttachments > 0 ? result.phoneStatus.existingAttachments : 0;
    const row = element("phone-attachments-row");
    const labelElement = element("phone-attachments-label");
    const checkbox = element("merge-phone-attachments");
    if (existing > 0) {
      if (phoneExistingAttachments === 0 && !mergeUserOptOut) mergePhoneAttachments = true;
      const text = `手机已选 ${existing} 张待发图`;
      if (labelElement.textContent !== text) labelElement.textContent = text;
      checkbox.checked = mergePhoneAttachments;
      row.hidden = false;
    } else {
      mergePhoneAttachments = false;
      mergeUserOptOut = false;
      checkbox.checked = false;
      row.hidden = true;
    }
    phoneExistingAttachments = existing;
  }

  function refreshStatus() {
    statusRequest ??= call("status").then((result) => {
      renderStatus(result);
      updateSession();
      return result;
    }).finally(() => { statusRequest = null; });
    return statusRequest;
  }

  function applyPreferences(result) {
    preferences = {
      sendShortcut: result.sendShortcut === "ctrl_enter" ? "ctrl_enter" : "enter",
      autoRefresh: result.autoRefresh === true,
      alignSessionDefault: result.alignSessionDefault !== false
    };
    updateSession();
  }

  function loadConfig() {
    configRequest ??= call("getConfig").then((result) => {
      if (result.ok) applyPreferences(result);
      return result;
    }).finally(() => { configRequest = null; });
    return configRequest;
  }

  function renderSettings() {
    element("send-shortcut").value = preferences.sendShortcut;
    element("align-default").checked = preferences.alignSessionDefault;
    element("auto-refresh").checked = preferences.autoRefresh;
  }

  async function send() {
    if (sending || composing || readingImages > 0) return;
    const text = message.value;
    if (!text.trim() && images.length === 0) {
      showFeedback("请先输入消息或添加图片。", true);
      return;
    }

    const preserveExistingAttachments = mergingPhoneAttachments();
    const alignSession = preserveExistingAttachments ? false : requiresAlignment();
    const submittedPage = pageHref;
    const url = conversationUrl(submittedPage);
    updateSession();
    if (alignSession && !url) {
      showFeedback("当前网页没有可对齐的会话。请打开已有会话，或切换到直发手机当前会话。", true);
      return;
    }

    const submittedImages = [...images];
    const submittedRevision = draftRevision;
    const payload = {
      requestId: `req-${crypto.randomUUID()}`,
      text,
      images: submittedImages.map(({ name, mimeType, url: data, encodedOffset }) => ({
        name, mimeType, dataBase64: data.slice(encodedOffset)
      })),
      alignSession,
      queueIfBusy: true,
      timeoutMs: 60000
    };
    if (preserveExistingAttachments) payload.preserveExistingAttachments = true;
    if (alignSession) payload.conversationUrl = url;
    sending = true;
    updateButtons();
    showFeedback("正在等待手机发送…");

    try {
      const result = await call("send", payload);
      if (!result.ok) {
        showFeedback(describeError(result), true);
        return;
      }
      if (draftRevision === submittedRevision && message.value === text) message.value = "";
      for (const attachment of submittedImages) {
        const index = images.indexOf(attachment);
        if (index !== -1) images.splice(index, 1);
      }
      renderImages();
      if (preserveExistingAttachments) {
        phoneExistingAttachments = 0;
        mergePhoneAttachments = false;
        mergeUserOptOut = false;
        element("merge-phone-attachments").checked = false;
        element("phone-attachments-row").hidden = true;
        updateSession();
      }
      showFeedback(preserveExistingAttachments ? "已与手机所选图片合并发送。" : "已发送到手机。");
      if (preferences.autoRefresh && pageHref === submittedPage && draftRevision === submittedRevision &&
          message.value === "" && images.length === 0 && readingImages === 0 && settings.hidden) {
        requestRefresh();
      }
    } finally {
      sending = false;
      updateButtons();
      void refreshStatus();
    }
  }

  async function runAction(id, type, success) {
    const button = element(id);
    button.disabled = true;
    try {
      const result = await call(type);
      if (result.ok) {
        showFeedback(success(result));
      } else {
        showFeedback(describeError(result), true);
      }
    } finally {
      button.disabled = false;
      void refreshStatus();
    }
  }

  pill.addEventListener("click", () => {
    pill.setAttribute("aria-expanded", "true");
    pill.hidden = true;
    dialog.hidden = false;
    message.focus({ preventScroll: true });
    updateSession();
    void refreshStatus();
    if (settings.hidden) void loadConfig();
  });
  element("collapse").addEventListener("click", collapsePanel);
  element("collapse-compact").addEventListener("click", collapsePanel);
  element("toggle-compact").addEventListener("click", () => {
    setCompactMode(true);
    message.focus({ preventScroll: true });
  });
  element("toggle-full").addEventListener("click", () => {
    setCompactMode(false);
    message.focus({ preventScroll: true });
  });
  sessionMode.addEventListener("click", () => {
    if (mergingPhoneAttachments()) {
      mergePhoneAttachments = false;
      mergeUserOptOut = true;
      element("merge-phone-attachments").checked = false;
    } else {
      sessionOverride = !requiresAlignment();
    }
    updateSession();
    showFeedback("");
  });
  element("merge-phone-attachments").addEventListener("change", (event) => {
    mergePhoneAttachments = event.target.checked;
    mergeUserOptOut = !mergePhoneAttachments;
    updateSession();
    showFeedback("");
  });
  message.addEventListener("focus", () => { void refreshStatus(); });
  message.addEventListener("input", () => { draftRevision += 1; });
  message.addEventListener("compositionstart", () => { composing = true; });
  message.addEventListener("compositionend", () => {
    composing = false;
    imeCommitUntil = performance.now() + 100;
  });
  message.addEventListener("keyup", (event) => {
    if (event.key === "Enter" && !composing) imeCommitUntil = 0;
  });
  message.addEventListener("keydown", (event) => {
    if (!isSendShortcut(event, preferences.sendShortcut, composing) || performance.now() < imeCommitUntil) return;
    event.preventDefault();
    if (!event.repeat) void send();
  });
  message.addEventListener("paste", (event) => {
    const items = Array.from(event.clipboardData?.items ?? []);
    const pasted = items.filter((item) => item.kind === "file" && item.type.startsWith("image/"))
      .map((item) => item.getAsFile()).filter(Boolean);
    if (pasted.length === 0) return;
    if (!items.some((item) => item.kind === "string" && item.type === "text/plain")) event.preventDefault();
    addImages(pasted);
  });
  element("add-image").addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => {
    const selected = Array.from(picker.files);
    picker.value = "";
    if (selected.length > 0) addImages(selected);
  });
  sendButton.addEventListener("click", () => void send());
  element("new-chat").addEventListener("click", () =>
    void runAction("new-chat", "newChat", () => "已在手机上新建会话。"));
  element("stop").addEventListener("click", () =>
    void runAction("stop", "stop", (result) => result.stopped ? "已停止手机上的生成。" : "手机当前没有可停止的生成。"));
  element("refresh").addEventListener("click", () => {
    if (message.value || images.length || readingImages || sending) {
      element("refresh-check").hidden = false;
      element("refresh-cancel").focus();
      reportSize();
    } else requestRefresh();
  });
  element("refresh-cancel").addEventListener("click", () => {
    element("refresh-check").hidden = true;
    element("refresh").focus();
  });
  element("refresh-confirm").addEventListener("click", requestRefresh);
  settingsButton.addEventListener("click", () => {
    settings.hidden = !settings.hidden;
    settingsButton.setAttribute("aria-expanded", String(!settings.hidden));
    if (!settings.hidden) renderSettings();
  });
  settings.addEventListener("submit", async (event) => {
    event.preventDefault();
    const save = element("save-settings");
    if (save.disabled) return;
    save.disabled = true;
    if (configRequest) await configRequest;
    const result = await call("setConfig", {
      sendShortcut: element("send-shortcut").value,
      alignSessionDefault: element("align-default").checked,
      autoRefresh: element("auto-refresh").checked
    });
    save.disabled = false;
    if (result.ok) {
      sessionOverride = null;
      applyPreferences(result);
      showFeedback("设置已保存。");
      void refreshStatus();
    } else {
      showFeedback(describeError(result), true);
    }
  });
  window.addEventListener("focus", () => {
    updateSession();
    if (settings.hidden) void loadConfig();
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void refreshStatus();
  });
  setInterval(() => {
    if (!document.hidden && !dialog.hidden) void refreshStatus();
  }, 2500);
  setInterval(() => {
    if (!document.hidden && dialog.hidden) void refreshStatus();
  }, 5000);
  try {
    if (localStorage.getItem(COMPACT_STORAGE_KEY) === "1") setCompactMode(true, false);
  } catch {}
  updateSession();
  void loadConfig();
  void refreshStatus();
})();
