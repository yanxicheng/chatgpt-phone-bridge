(() => {
  const { call, connectionLabel, conversationUrl, describeError, isSendShortcut } = PhoneBridge;
  const imageTypes = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp", "image/heic", "image/heif", "image/avif"];
  const element = (id) => document.getElementById(id);
  const dialog = element("panel");
  const pill = element("open");
  const message = element("message");
  const sessionMode = element("session-mode");
  const picker = element("file-picker");
  const sendButton = element("send");
  const settings = element("settings");
  const settingsButton = element("settings-button");
  const feedback = element("feedback");
  const attachments = [];
  const RELAY_ROOT = "http://127.0.0.1:19765";
  const MAX_ATTACHMENT_COUNT = 4;
  const MAX_INLINE_IMAGE_BYTES = 15 * 1024 * 1024;
  const MAX_PAYLOAD_BYTES = 25 * 1024 * 1024;
  const MAX_FILE_BYTES = 512 * 1024 * 1024;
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
    element("add-image").textContent = compactMode ? "+附件" : "添加附件";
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

  function formatBytes(bytes) {
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes >= 100 * 1024 * 1024 ? 0 : 1)} MB`;
    if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${bytes} B`;
  }

  function cancelStagedIds(stagedIds) {
    if (!stagedIds.length) return;
    void fetch(`${RELAY_ROOT}/api/stage-file/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ stagedIds }),
      credentials: "omit",
      redirect: "error",
      cache: "no-store"
    }).catch(() => {});
  }

  function uploadFileToBridge(file, index, total) {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${RELAY_ROOT}/api/upload`);
      xhr.responseType = "text";
      xhr.timeout = Math.max(120_000, Math.min(600_000, 30_000 + Math.ceil(file.size / (512 * 1024)) * 1000));
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name || "upload.bin"));
      xhr.setRequestHeader("X-File-Mime", file.type || "application/octet-stream");
      xhr.upload.onprogress = (event) => {
        if (!event.lengthComputable || event.total <= 0) return;
        const pct = Math.min(99, Math.round((event.loaded / event.total) * 100));
        showFeedback(`正在传输文件 (${index + 1}/${total}) ${pct}%…`);
      };
      xhr.onload = () => {
        try {
          const parsed = JSON.parse(xhr.responseText);
          if (typeof parsed?.ok === "boolean") {
            resolve(parsed);
            return;
          }
        } catch {}
        resolve({ ok: false, code: "RELAY_RESPONSE_INVALID" });
      };
      xhr.onerror = () => resolve({ ok: false, code: "RELAY_UNAVAILABLE" });
      xhr.ontimeout = () => resolve({ ok: false, code: "TIMEOUT" });
      xhr.send(file);
    });
  }

  function updateButtons() {
    sendButton.disabled = sending || readingImages > 0;
    sendButton.textContent = sending ? "发送中…" : "发送";
    element("add-image").disabled = attachments.length >= MAX_ATTACHMENT_COUNT;
    const count = element("image-count");
    count.textContent = `${attachments.length} / ${MAX_ATTACHMENT_COUNT}`;
    count.dataset.empty = String(attachments.length === 0);
  }

  function renderAttachments() {
    const list = element("attachments");
    list.replaceChildren();
    for (const attachment of attachments) {
      const item = document.createElement("li");
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "×";
      remove.setAttribute("aria-label", `移除 ${attachment.name}`);
      remove.addEventListener("click", () => {
        const index = attachments.indexOf(attachment);
        if (index !== -1) attachments.splice(index, 1);
        if (attachment.stagedId) cancelStagedIds([attachment.stagedId]);
        renderAttachments();
        element("add-image").focus();
      });
      if (attachment.kind === "image") {
        item.className = "attachment";
        const image = document.createElement("img");
        image.src = attachment.url;
        image.alt = attachment.name;
        item.append(image, remove);
      } else {
        item.className = "attachment-file";
        const label = document.createElement("span");
        label.className = "file-name";
        label.textContent = attachment.name;
        label.title = attachment.name;
        const size = document.createElement("span");
        size.className = "file-size";
        size.textContent = formatBytes(attachment.size);
        item.append(label, size, remove);
      }
      list.append(item);
    }
    list.hidden = attachments.length === 0;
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
        resolve({ kind: "image", name, mimeType: file.type, size: file.size, url, encodedOffset: separator + 8 });
      };
      reader.readAsDataURL(file);
    });
  }

  function addAttachments(files) {
    readingImages += 1;
    updateButtons();
    imageAdditions = imageAdditions.then(async () => {
      let notice = "";
      for (const file of files) {
        if (attachments.length >= MAX_ATTACHMENT_COUNT) {
          notice = "最多可添加 4 个附件。";
          break;
        }
        if (file.size === 0) {
          notice = "不能发送空文件（0 字节）。";
          continue;
        }
        if (file.size > MAX_FILE_BYTES) {
          notice = describeError({ code: "FILE_TOO_LARGE" });
          continue;
        }
        const inlineImageBytes = attachments
          .filter((item) => item.kind === "image")
          .reduce((sum, image) => sum + image.url.length - image.encodedOffset, 0);
        const asInlineImage = imageTypes.includes(file.type) &&
          file.size <= MAX_INLINE_IMAGE_BYTES &&
          inlineImageBytes + 4 * Math.ceil(file.size / 3) <= MAX_PAYLOAD_BYTES;
        if (asInlineImage) {
          try {
            attachments.push(await readImage(file));
          } catch {
            notice = "部分图片无法读取。";
          }
        } else {
          const name = (file.name || "upload.bin").slice(0, 180).replace(/[\uD800-\uDBFF]$/u, "").trim() || "upload.bin";
          attachments.push({
            kind: "file",
            name,
            mimeType: file.type || "application/octet-stream",
            size: file.size,
            file,
            stagedId: null
          });
        }
      }
      if (notice) showFeedback(notice, true);
    }).finally(() => {
      readingImages -= 1;
      renderAttachments();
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
    if (!text.trim() && attachments.length === 0) {
      showFeedback("请先输入消息或添加图片/文件。", true);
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

    const submittedAttachments = [...attachments];
    const submittedImages = submittedAttachments.filter((item) => item.kind === "image");
    const submittedFiles = submittedAttachments.filter((item) => item.kind === "file");
    const submittedRevision = draftRevision;
    sending = true;
    updateButtons();

    try {
      const stagedIds = [];
      let totalFileBytes = 0;
      for (let i = 0; i < submittedFiles.length; i += 1) {
        const entry = submittedFiles[i];
        totalFileBytes += entry.size;
        if (entry.stagedId) {
          stagedIds.push(entry.stagedId);
          continue;
        }
        showFeedback(`正在传输文件 (${i + 1}/${submittedFiles.length}) 0%…`);
        const uploaded = await uploadFileToBridge(entry.file, i, submittedFiles.length);
        if (!uploaded.ok || !uploaded.stagedId) {
          showFeedback(describeError(uploaded), true);
          return;
        }
        entry.stagedId = uploaded.stagedId;
        stagedIds.push(uploaded.stagedId);
      }

      const timeoutMs = stagedIds.length > 0
        ? Math.min(600_000, Math.max(180_000, 90_000 + Math.ceil(totalFileBytes / (1024 * 1024)) * 2_000))
        : 60_000;
      const payload = {
        requestId: `req-${crypto.randomUUID()}`,
        text,
        images: submittedImages.map(({ name, mimeType, url: data, encodedOffset }) => ({
          name, mimeType, dataBase64: data.slice(encodedOffset)
        })),
        alignSession,
        queueIfBusy: true,
        timeoutMs
      };
      if (stagedIds.length > 0) payload.stagedFiles = stagedIds;
      if (preserveExistingAttachments) payload.preserveExistingAttachments = true;
      if (alignSession) payload.conversationUrl = url;
      showFeedback(stagedIds.length > 0 ? "正在等待手机附加文件并发送…" : "正在等待手机发送…");

      const result = await call("send", payload);
      if (!result.ok) {
        if (result.code === "FILE_ATTACH_FAILED") {
          for (const entry of submittedFiles) entry.stagedId = null;
        }
        showFeedback(describeError(result), true);
        return;
      }
      if (draftRevision === submittedRevision && message.value === text) message.value = "";
      for (const attachment of submittedAttachments) {
        const index = attachments.indexOf(attachment);
        if (index !== -1) attachments.splice(index, 1);
      }
      renderAttachments();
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
          message.value === "" && attachments.length === 0 && readingImages === 0 && settings.hidden) {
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
    const pasted = items.filter((item) => item.kind === "file")
      .map((item) => item.getAsFile()).filter(Boolean);
    if (pasted.length === 0) return;
    if (!items.some((item) => item.kind === "string" && item.type === "text/plain")) event.preventDefault();
    addAttachments(pasted);
  });
  let dragDepth = 0;
  dialog.addEventListener("dragenter", (event) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    dragDepth += 1;
    dialog.classList.add("drag-over");
  });
  dialog.addEventListener("dragover", (event) => {
    if (!event.dataTransfer?.types?.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  });
  dialog.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dialog.classList.remove("drag-over");
  });
  dialog.addEventListener("drop", (event) => {
    dragDepth = 0;
    dialog.classList.remove("drag-over");
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    if (dropped.length === 0) return;
    event.preventDefault();
    addAttachments(dropped);
  });
  element("add-image").addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => {
    const selected = Array.from(picker.files);
    picker.value = "";
    if (selected.length > 0) addAttachments(selected);
  });
  sendButton.addEventListener("click", () => void send());
  element("new-chat").addEventListener("click", () =>
    void runAction("new-chat", "newChat", () => "已在手机上新建会话。"));
  element("stop").addEventListener("click", () =>
    void runAction("stop", "stop", (result) => result.stopped ? "已停止手机上的生成。" : "手机当前没有可停止的生成。"));
  element("refresh").addEventListener("click", () => {
    if (message.value || attachments.length || readingImages || sending) {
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
