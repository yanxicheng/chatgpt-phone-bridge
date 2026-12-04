# ChatGPT Phone Bridge 架构与实现详解

本文档面向维护者与二次开发者，系统梳理 **浏览器扩展（`chrome-extension/`）**、**电脑端中继（`pc-bridge/`）**、**Android 伴侣端（`android-companion/`）** 三个模块的关键设计取舍、底层机制、安全不变量与真机踩坑经验。

> 跨模块 HTTP / UDP 接口字段与错误码契约见 [PROTOCOL.md](PROTOCOL.md)；安装与使用说明见 [README.md](README.md)。

---

## 一、总体架构与核心不变量

### 1. 端到端时序

```mermaid
sequenceDiagram
    autonumber
    participant Web as chatgpt.com 宿主页
    participant Frame as 扩展 iframe (panel.js)
    participant BG as 扩展后台 (background.js / offscreen)
    participant Relay as PC Bridge (127.0.0.1:19765)
    participant Phone as Android 伴侣 (EmbeddedHttpServer / BridgePhoneApi)
    participant App as 官方 ChatGPT App

    Web->>Frame: MessageChannel 同步当前 URL (已通过 extension proof 鉴权)
    Frame->>BG: sendMessage(type="send", payload)
    BG->>BG: 创建 offscreen.html + 20s 保活 (突破 MV3 30s 限制)
    BG->>Relay: POST /api/send
    Relay->>Relay: 入 FIFO 串行队列 (queue.js)
    Relay->>Phone: POST /api/send (Bearer Token; Wi-Fi 优先, 连接前失败自动回退 USB)
    Phone->>Phone: ReentrantLock 排他写锁 + requestId 幂等查重
    Phone->>App: App Link 对齐会话 / 写入 MediaStore 临时图 / 无障碍选图填字点发送
    Phone-->>Relay: 200 OK (异步 25s 后清理临时图)
    Relay-->>BG: 200 OK (+ transportUsed)
    BG-->>Frame: 清空草稿并反馈状态 (排队清零后关闭 offscreen)

    Note over Frame,Phone: 停止生成 (POST /api/action/stop) 绕过 PC 队列与手机写锁，直接执行
```

### 2. 四个不可破坏的系统不变量

1. **单向发送，不抓取回复**：不读取、不回传、不持久化聊天回复内容；回复仅通过 OpenAI 官方账号云同步回到电脑端网页。
2. **零逆向与最小侵入**：不劫持登录态、不逆向私有接口、不绕过锁屏（锁屏一律返回 `PHONE_LOCKED`）、不覆盖手机输入框内已有的未发送文字草稿。
3. **发后绝不跨通道盲目重试**：电脑中继只允许在「尚未向手机写入请求体（TCP 建连失败）」时自动从 Wi-Fi 回退到 USB；一旦请求已发出但连接中断，绝不自动重发，防止把同一条消息重复发两次。
4. **宁可报错，绝不发错私人照片**：系统照片选择器无法可靠匹配本次暂存图片时直接中止并返回 `IMAGE_ATTACH_FAILED`，不兜底盲选相册第一张图。

---

## 二、浏览器扩展层（`chrome-extension/`）

### 1. 为什么采用隔离 `<iframe>` 而非 Shadow DOM？

早期采用 Closed Shadow DOM 注入浮窗时，`chatgpt.com` 在 `window` 捕获阶段注册了全局「随时打字」监听。由于 Shadow DOM 事件在跨边界冒泡/捕获时会将 `event.target` 重定向为宿主页面里的普通挂载 `<div>`，网页误以为焦点不在输入框内，直接把用户在浮窗里的击键劫持进了原网页的 `#prompt-textarea`；同时站点严格 CSP（如 `frame-src 'self'`）也会干扰宿主上下文脚本。

因此当前实现（`content.js` + `panel.html` + `panel.js`）采用**跨源 `<iframe>` 物理隔离**：
- `manifest.json` 将 `panel.html` 声明为 `web_accessible_resources`（仅限 `chatgpt.com` / `chat.openai.com`）。
- `content.js` 仅作为极薄挂载壳，在 `document.documentElement` 右下角挂载指向 `chrome-extension://<id>/panel.html` 的 `<iframe>`，并显式声明 `frame.allow = "clipboard-read; clipboard-write"`。
- 浮窗内的键盘事件、焦点、剪贴板粘贴全部被浏览器的跨源边界隔绝在扩展源内，宿主页面捕获到的按键事件数为 **0**（已由 `chrome-extension/test/chrome-smoke.mjs` 在真实 Chrome 中回归锁定）。

### 2. 防宿主页面伪造的 `MessageChannel` 认证握手

虽然 `<iframe>` 隔离了输入事件，但浮窗仍需要知道宿主标签页当前的 SPA 路由（用于对齐 `https://chatgpt.com/c/<id>`），并在用户点击「刷新网页」或展开/收起面板时通知外层调整 `<iframe>` 尺寸。直接监听普通 `window.postMessage` 会面临宿主页面伪造 `page-url` 或伪造 `resize` 的风险。

握手协议如下（`content.js:49-64`、`panel.js:48-77`）：
1. `content.js` 创建 `<iframe>` 时分配随机 `frameName = crypto.randomUUID()`。
2. `frame` 触发 `load` 后，`content.js` 生成一次性 `proof = crypto.randomUUID()`，通过 **扩展内部通道** `chrome.runtime.sendMessage({ target: "panel-channel", frameName, proof })` 发给 `panel.js`。宿主网页脚本即使能读到 `frame.name`，也**无法调用扩展内部 `runtime.sendMessage`**。
3. `panel.js` 校验 `sender.id === chrome.runtime.id`、`sender.origin === parentOrigin`（且 `location.ancestorOrigins[0]` 在白名单 `chatgpt.com` / `chat.openai.com` 内）后记录 `channelProof`。
4. `content.js` 创建 `MessageChannel`，将 `port2` 与初始 `page-url` 通过 `postMessage` 发给 `panelOrigin`，再经 `port1.postMessage(proof)` 发送凭证。
5. `panel.js` 仅接受首个在 `port` 上提交精确匹配 `channelProof` 的通道作为唯一 `controlPort`，随后立即注销 `window` `message` 监听并销毁 `channelProof`。
6. `content.js` 通过 `popstate`、`window.navigation` `currententrychange`、`focus` 以及 `500ms` 兜底轮询同步 SPA URL；所有 `resize`/`refresh` 控制帧均校验字段数量、类型与尺寸上下界（宽 `1..380`、高 `1..2048`）。

### 3. 绕过 MV3 Service Worker 30 秒超时（`background.js` + `offscreen.html`）

Manifest V3 的 Service Worker 存在约 30 秒的空闲/请求存活上限，但手机端排队等待前一条回复生成结束再发送、或上传 4 张大图时，单次 `/api/send` 可能超过 30 秒。

- **短请求直接走 Service Worker**：`status`、`getConfig`、`setConfig`、`stop`、`probe` 直接由 `background.js` 调用 `relay.js` 中的 `relayRequest()`。
- **长排队请求托管至 Offscreen Document**：`send` 和 `newChat` 进入 `runQueuedRequest()`：
  1. 通过串行化链 `manageDocument()` 检查并按需创建 `offscreen.html`（`reasons: ["WORKERS"]`），内部加载 `relay-worker.js` 执行实际长耗时 `fetch`。
  2. 请求在途期间每 `20_000ms` 调用一次 `chrome.runtime.getPlatformInfo()` 保活。
  3. 当并发计数 `queuedRequests` 归零时自动关闭 Offscreen Document，平时不额外占用常驻页面内存。

### 4. 中文输入法防误发与「手机选图 + 电脑打字」合并状态机

- **IME 保护**（`shared.js:41-47`、`panel.js:395-407`）：
  - `isSendShortcut()` 拒绝 `isComposing === true`、`composing === true`、`keyCode === 229` 以及带有 `Shift`/`Alt`/`Meta` 修饰键的 `Enter`。
  - 在 `compositionend` 后额外设置 `100ms` 缓冲窗口（`imeCommitUntil`），防止部分 Windows 中文输入法在确认候选词时紧跟着触发一次非 composing 的 `Enter` `keydown` 导致误发。
- **手机待发图自动感知与合并**（`panel.js:106-127, 223-241, 285-333`）：
  - 浮窗展开时每 `2.5s`（收起时每 `5s`）轮询 `/api/status`，读取 `phoneStatus.existingAttachments`。
  - 当检测到 `0 -> N` 且用户未主动取消（`!mergeUserOptOut`）时，自动显示「手机已选 N 张待发图」并勾选「合并发送」（`mergePhoneAttachments = true`）。
  - 合并发送生效时，`/api/send` 自动设置 `preserveExistingAttachments: true` 且强制 `alignSession: false`——因为 App Link 重跳会话会冲掉手机 ChatGPT 输入框里未发出的待发图。

---

## 三、电脑端本机中继层（`pc-bridge/`）

全模块仅使用 Node.js 内置模块（`node:http`、`node:dgram`、`node:crypto`、`node:child_process`、`node:fs`），零第三方 npm 依赖。

### 1. 本机 HTTP 安全边界（`server.js`、`config.js`）

- **防 DNS Rebinding 与跨站滥用**：拒绝 `Host` 不是 `127.0.0.1` / `localhost` 的请求；若带 `Origin`，仅放行 `chrome-extension://*` 与 loopback HTTP，并正确响应 Chrome Private Network Access 预检头 `Access-Control-Allow-Private-Network: true`。
- **严格输入校验**：`readJson()` 校验 `Content-Type` 为 UTF-8 JSON、实时累加字节流并在超过 `25 MiB` 时立即断开（`Connection: close`），使用 `new TextDecoder('utf-8', { fatal: true })` 拒绝非法 UTF-8 字节序列。
- **原子配置持久化与令牌脱敏**：`config.js` 更新 `pc-bridge/data/config.json` 时先以 `flag: 'wx', mode: 0o600` 写入随机临时文件再 `renameSync` 原子替换；`GET /api/config` 只返回 `hasToken` 和首尾各 4 位 `tokenPreview`，永不回传明文 token。

### 2. FIFO 串行队列与优先旁路（`queue.js`、`server.js:155-171`）

`createQueue()` 用 14 行 Promise 尾链实现严格 FIFO 串行执行：
- `POST /api/send` 与 `POST /api/action/new-chat` 进入队列，保证多条任务依次送达手机，不在 ChatGPT 输入框内互相覆盖。
- `POST /api/action/stop` **直接绕过队列**，即使队列中已有待发消息，也能立刻把停止信号送到手机端。
- 单条任务失败时 `tail = result.catch(() => {})` 吞掉链尾异常，防止队列卡死。

### 3. 多传输调度、防自环 SSRF 与防重发机制（`client.js`、`discovery.js`、`adb.js`）

- **目标优先级与无感切换**（`client.js`、`gateway.js`）：
  1. `manualPhoneHost`（若已配置手动 IP/端口，优先应对拦截广播包的校园网/企业网）。
  2. UDP `19767` 自动发现的 Wi-Fi / 热点目标（当 `preferTransport === 'wifi_first'` 且 12 秒内有活跃信标；`discovery.js` **只信任 UDP 包底层的 `rinfo.address`**，绝不信任 JSON 里自报的 IP）。
  3. **手机热点默认网关自动探测**（gateway.js）：Windows 按语言无关的五列数字路由解析网关，匹配本机接口 IPv4，过滤常见虚拟网卡并优先选择 Wi-Fi。Linux 与 macOS 使用原有路由来源。候选网关先做无令牌健康检查。
  4. USB 兜底通道（`adb.js` 检测唯一在线的物理 USB 设备，并幂等创建 `adb forward --no-rebind tcp:19766 tcp:19765`）。
  - **失效旧 IP 冷却避让**：手动地址失败后，在 30 秒内排到 UDP 发现、网关探测和 USB 之后。修改地址或同一地址连接成功会清除失败记录。
  - **无令牌预检**：每个新目标先通过 /api/health 的服务名和协议版本核验。认证请求复用通过预检的对端 IP，验证缓存最长 60 秒，连接失败立即清除。
  - **物理网卡出站绑定（`outbound.js`）**：对私网非回环 IPv4 目标（手动地址、UDP 发现、热点网关与流式上传），自动选取同网段或当前活跃物理默认路由的真实网卡 IPv4 作为 `localAddress` 发出，避免被本机代理 TUN（如 Clash `Meta`）劫持；绝不触碰回环 USB 通道（`127.0.0.1`），且建连前绑定失败会自动失效缓存并回退系统默认路由。
  - **连接诊断**：并发状态轮询共用一次探测，/api/status 可返回不含配对令牌的 diagnostic。
- **防自环保护**（`client.js:90-97`）：在 TCP `socket.once('connect')` 回调触发、尚未发送 HTTP 请求前，若检测到 `remoteAddress` 为回环地址且 `remotePort === ownPort()`，直接销毁连接，防止误配本机 `127.0.0.1:19765` 造成死循环。
- **已下发不重发（At-most-once across transports）**（`client.js:36, 71-141`）：
  - 连接阶段超时为 `2000ms`；此时 `dispatched === false`，若 Wi-Fi 连不上，循环会无缝切到下一个候选通道（如 USB）。
  - 一旦 TCP 建连成功并调用 `req.end(payload)`，`dispatched` 立刻置为 `true`（超时切为业务超时，如 `/api/send` 为 `timeoutMs + 5000ms`）。
  - 此后若连接断开或超时，或手机已经返回 `400`/`401`/`409`（`protectedErrors`），**绝不继续尝试下一个传输通道**，而是返回 `503`/`504` 并带上 `transportUsed`，前端据此提示「发送结果未知，请先在手机当前会话确认结果再重试」。

---

## 四、Android 伴侣端（`android-companion/`）

### 1. 轻量嵌入式 HTTP 服务（`EmbeddedHttpServer.kt`、`AuthManager.kt`）

为避免引入沉重的 HTTP 框架导致 APK 膨胀和后台开销，手机端直接基于原生 `ServerSocket` 实现了极简 HTTP/1.1 服务端：
- 监听 `0.0.0.0:19765`，`SynchronousQueue` + 最多 8 个后台工作线程（超出直接拒绝连接，避免线程爆炸）。
- 单连接读取超时 `soTimeout = 5s`、总读取截止 `20s`，严格限制请求头 `<= 16 KiB` / `<= 64` 个 header、拒绝重复 header、拒绝 `transfer-encoding` / `content-encoding`，请求体上限 `25 MiB`。
- 除 `GET /api/health` 之外的所有接口均由 `AuthManager` 用常量时间字节比较校验 `Authorization: Bearer <32位hex>`。
- 前台服务 `BridgeForegroundService` 采用带后台启动异常兜底的 `START_STICKY` 驱动 `EmbeddedHttpServer`、`LanBeaconSender`（仅在亮屏解锁且服务运行时每 3 秒发一次 UDP `19767` 发现信标，息屏自动暂停以降低后台唤醒）以及启动时清扫残留临时文件。
- **限定前台常亮（`ScreenPolicy.kt` + `ChatGptAccessibilityService.kt`）**：开启「桥接运行时，伴侣或 ChatGPT 在前台则保持亮屏」后，`MainActivity` 通过窗口 `FLAG_KEEP_SCREEN_ON` 保持常亮，切到 `com.openai.chatgpt`（或附件发送中的系统选择器）时由无障碍服务挂载 1×1 左上角透明不可触摸 `TYPE_ACCESSIBILITY_OVERLAY`（含 `FLAG_KEEP_SCREEN_ON`，无需额外悬浮窗权限，且忽略输入法/系统弹窗事件）；切去其他应用、手动锁屏或停止桥接时立即释放。

### 2. 线程模型、排他写锁与发送状态机（`BridgePhoneApi.kt`）

- **主线程调度**：Android `AccessibilityService` 窗口遍历与节点操作均通过 `onMain(deadline)` 投递 `FutureTask` 到 `Looper.getMainLooper()` 执行，每次等待循环以 `200ms` 间隔轮询直至满足条件或触达 `deadline`。
- **并发与幂等控制**：
  - `send()` 与 `newChat()` 通过 `ReentrantLock.tryLock()` 互斥，已有写操作执行中直接返回 `CHATGPT_BUSY`；`stop()` 不抢写锁，可即时执行。
  - `completed`（容量 128 的 `LinkedHashMap`）按 `requestId` 缓存近期已成功结果，防止同请求重试造成重复发送。
- **发送流程的五道校验护栏**（`BridgePhoneApi.kt:60-136`）：
  1. `waitUntilIdle`：若检测到「停止生成」按钮且 `queueIfBusy=true`，先等当前生成结束。
  2. `focus`：未在前台或需要对齐目标会话时通过 `launchChatGpt()` 唤起官方 App；若走了 App Link 会话跳转，须等输入框连续稳定存在 **`900ms`** 后才执行 `requireAlignment()`，防止跳转动画期间误读旧会话节点。
  3. **草稿与附件前置检查**：要求 `composer.text.isBlank()`（绝不覆盖手机已有文字草稿）；普通模式下要求 `existingAttachments == 0`，合并模式（`preserveExistingAttachments = true`）下记录当前已选图数量 `existingAttachments` 并保留。
  4. **贴图与填字**：若有电脑端上传图片，先全部写入 `MediaStore` 临时目录再经系统照片选择器一次性批量勾选；文字通过 `ACTION_FOCUS` / `ACTION_CLICK` + `ACTION_SET_TEXT` 写入（原生支持 UTF-8 中文、多行与 Emoji，无需剪贴板中转）。
  5. **点击发送前最终核对**：再次校验会话对齐、非 busy、输入框文本与目标 `inputs` 完全一致、附件预览数等于 `existingAttachments + staged.size`，全部吻合才对发送按钮执行 `ACTION_CLICK`。

### 3. Jetpack Compose 无障碍与多窗口适配（`ChatGptAccessibilityService.kt`、`ChatGptUiSelectors.kt`）

在小米 15 Pro（Android 17 / HyperOS OS4.0 + 官方 ChatGPT `1.2026.321`）真机探测中，发现 Jetpack Compose 渲染树存在四类典型陷阱，对应实现如下：

| 真机观察到的 Compose 行为 | 对应实现机制 |
| :--- | :--- |
| **可点击外框无 ID、无文案**：真正带「发送消息」「停止」「新聊天」「附件」文案的是不可点击子节点 | `ChatGptUiSelectors.buttonCandidates()` 扫描所有匹配文案的可见非点击子节点，沿 `parent` 链向上查找同窗口内**最近的可点击祖先节点**，再按顶层窗口优先与 resource-id 优先筛选唯一候选。 |
| **附件菜单是独立 `PopupWindow`**：点 `+` 后的「拍照 / 照片 / 文件」不在 `rootInActiveWindow` 中 | `ChatGptAccessibilityService.snapshot()` 遍历 `AccessibilityService.getWindows()` 并按 `window.layer` 降序抓取（每窗口最多 700 节点，按包名白名单隔离且强制清空密码节点文本）；`photos(popupOnly = true)` 优先识别包含「拍照」/「文件」标签的浮层窗口或高于输入框所在层的窗口。 |
| **已选图片缩略图与 `+` 按钮同名**：待发图缩略图是可点击 `ImageView`，`contentDescription` 同样叫「附件」 | `attachment()` 过滤掉 `android.widget.ImageView`，当仍有多个候选时按与输入框的垂直坐标距离选最近节点；`attachmentPreviews()` 则取「预览 ID 数」「`ImageView(附件)` 数」「移除按钮数」三者最大值。 |
| **App Link 跳转后 UI 不暴露 `conversation_id` 节点** | `launchChatGpt()` 严格校验 `https://chatgpt.com/c/<id>` 格式与 `resolveActivity` 归属 `com.openai.chatgpt`；`alignmentAllowed()` 拒绝「临时聊天选项」以及「找不到对话 / 无法加载对话」错误态，且在未来版本若暴露 metadata ID 节点时执行严格全等校验。 |

### 4. HyperOS 照片选择器三重防误选与临时图清理（`HyperOsPhotoPicker.kt`、`TempImageStore.kt`）

- **为什么不能按文件名选图？** HyperOS 4 系统照片选择器（`com.android.photopicker`）的网格项不暴露文件名或 MediaStore ID，只按时间倒序展示图片，并在每个 `FrameLayout` 瓦片的 `contentDescription` 上暴露中文时间戳（如 `照片，2026年11月29日 1:05:12`），勾选框 ID 为 `checkbox_touch_area`，确认按钮 ID 为 `confirm_button`。
- **三重防误选校验**（`HyperOsPhotoPicker.batchCheckboxes()`）：
  1. **新鲜度校验**：取顶层窗口前 `N` 张图片瓦片，解析时间戳，任意一张早于 `stageStartMillis - 90_000ms` 即拒绝。
  2. **秒级集合全等校验**：前 `N` 张瓦片的秒级时间戳排序后，必须**严格等于**本次刚写入的 `stagedMillis` 秒级集合。
  3. **边界防碰撞校验**：紧跟在后的第 `N+1` 张图（用户的历史私人照片）若与本次写入落在同一秒，立即拒绝选择，彻底杜绝「刚巧同一秒拍了照导致选错私人图」的边缘情况。
  - 若当前系统拉起的是传统 `DocumentsUI`（`com.android.documentsui` / `com.google.android.documentsui`），则自动走 `selectNamedPhoto()` 按唯一文件名 `cgb_<uuid>.<ext>` 精确匹配。
- **临时图发布与自动清理**（`TempImageStore.kt`）：
  - Android 10+ 通过 `MediaStore.Images.Media` 写入 `Pictures/ChatGPTBridgeTemp/cgb_<uuid>.<ext>`，使用 `IS_PENDING = 1` 写完字节流后再原子切为 `IS_PENDING = 0`，避免相册索引读到半截文件。
  - 无论发送成功还是失败，`finally` 均调用 `release()`：延迟 **25 秒**删除（给 ChatGPT App 充足时间读取上传），若删失败再间隔 5 秒重试一次。
  - 服务启动时执行 `sweep()`，仅按 `OWNER_PACKAGE_NAME = 本包名` + `cgb_<uuid>.<ext>` 正则清扫历史残留，绝不触碰用户的其他图片。

### 5. 512 MiB 大文件零缓冲流式传输与文件选择器适配（`TempFileStore.kt` + `EmbeddedHttpServer.kt` + `client.js`）

- **为什么大文件不走 Base64 JSON？** 200–500 MB 的电子书/PDF 若编成 Base64 塞进 JSON，在浏览器、Node 中继与 Android JVM 堆中会放大到 1 GB+ 直接 OOM 崩溃。
- **三段流式管道**：
  1. `panel.js` 通过 `XMLHttpRequest` 将原始 `File` 句柄直接 `POST` 到本机 `http://127.0.0.1:19765/api/upload`（`Content-Type: application/octet-stream` + `X-File-Name` / `X-File-Mime`），浏览器边读磁盘边发送并回调 `xhr.upload.onprogress` 展示实时百分比。
  2. `pc-bridge` 的 `client.streamUpload()` 先以 `GET /api/health` 确认当前活跃手机目标，再用 `incomingRequest.pipe(req)` 以纯流方式直连手机 `POST /api/stage-file`（Node 内存占用仅几十 KB）。
  3. 手机 `EmbeddedHttpServer` 鉴权通过后不走 `readBody()`，而是直接通过 64 KiB 缓冲循环将 socket 流写入 `MediaStore.Downloads`（`Download/ChatGPTBridgeTemp/<原文件名>`，`IS_PENDING = 1 -> 0`），再回查系统分配的真实 `DISPLAY_NAME` 并返回 `stagedId`；后续 `POST /api/send` 只带极小的 `stagedFiles: [stagedId]` JSON。
- **文件选择器与无 `×` 文件卡片确认**：
  - `BridgePhoneApi.attachFiles()` 走 `附件 → 文件 → 系统 DocumentsUI「最近」/ 小米文件管理`，按真实文件名（含长中文名省略号前缀回退、同名取最上方最新条目）点选并自动点击「添加 / 选择 / 确定」。
  - 官方 ChatGPT 附加上文件后卡片**没有 `×` 移除按钮**（点击卡片本身即取消），因此通过 `ChatGptUiSelectors.attachedFilePresent()` 匹配文件名/前缀确认已挂载，并放宽发送超时（按文件大小动态扩展至最高 10 分钟）等待 ChatGPT 上传完成、启用「发送」按钮后再点击发送。
  - 大文件清理由 `TempFileStore.release()` 按体积动态延迟（`<= 10 MB` 延迟 45 秒；大文件按 `3s/MB` 延迟、上限 15 分钟），未发送的孤儿文件 15 分钟后自动回收，服务启动时 `sweep()` 仅清理本包名在 `Download/ChatGPTBridgeTemp/` 的残留。

---

## 五、二次开发与维护速查

| 常见维护需求 | 优先查看的文件 | 验证方式 |
| :--- | :--- | :--- |
| 调整浮窗样式、快捷键、合并发送交互 | `chrome-extension/panel.html`<br>`chrome-extension/panel.js`<br>`chrome-extension/shared.js` | `node --test .\chrome-extension\test\validate.test.mjs`<br>`node .\chrome-extension\test\chrome-smoke.mjs` |
| 修改扩展与宿主页隔离/刷新/路由同步 | `chrome-extension/content.js`<br>`chrome-extension/background.js` | `node .\chrome-extension\test\chrome-smoke.mjs` |
| 调整端口、队列、Wi-Fi/USB 切换与配置项 | `pc-bridge/src/server.js`<br>`pc-bridge/src/client.js`<br>`pc-bridge/src/config.js` | `node --test .\pc-bridge\test\*.test.js` |
| 适配新版 ChatGPT UI 文案/按钮/弹窗结构 | `android-companion/.../ChatGptUiSelectors.kt`<br>`android-companion/.../ChatGptAccessibilityService.kt` | 先跑 `.\scripts\probe-xiaomi.ps1` 或 `GET /api/probe/ui`，再跑 `.\gradlew.bat :app:testDebugUnitTest :app:assembleDebug` |
| 适配其他品牌安卓 ROM 的系统照片选择器 | `android-companion/.../HyperOsPhotoPicker.kt`<br>`android-companion/.../BridgePhoneApi.kt` | 同上，并在 `HyperOsPhotoPickerTest.kt` 补充对应节点树单测 |
| 调整发送前护栏、超时、临时图清理周期 | `android-companion/.../BridgePhoneApi.kt`<br>`android-companion/.../TempImageStore.kt` | `.\gradlew.bat :app:testDebugUnitTest :app:assembleDebug` |
