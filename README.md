# ChatGPT Phone Bridge（ChatGPT 手机接力发送桥接）

> **在电脑浏览器里顺畅打字、粘贴截图，经由局域网或 USB 让桌面上的手机官方 ChatGPT App 自动发送；回复直接在电脑的 `chatgpt.com` 网页中阅读。**

零第三方 npm 依赖 · 零接口逆向 · 不碰账号凭据 · 支持中文长文本 / 最多 4 个图片或任意文件（单文件流式直传最高 **512 MiB**）/ 手机选图与电脑打字合并发送 / 简约模式。

---

## 一、前因后果：为什么要做这个工具？

### 1. 现实痛点

日常重度使用 ChatGPT 时，很多人会遇到一种很割裂的场景：

- **发送端更依赖手机官方 App**：例如某些网络环境下电脑网页端容易触发验证或限流、移动端官方 App 的发送链路更稳定，或者你正要用手机随手拍一张题目/纸质资料/实物照片发给 ChatGPT。
- **输入与阅读却离不开电脑**：实际写长提示词、粘贴几十行报错日志与代码片段、截取电脑屏幕上的图表、以及阅读长篇结构化回复，在电脑键鼠与大屏上效率远高于手机小屏。

如果靠人工在两台设备间来回倒腾，要么得用聊天软件给自己传文字/截图再切去手机 App 粘贴，要么硬着头皮在手机上敲长文本，体验非常打断思路。

### 2. 为什么不用「逆向 API」或「远程投屏」？

| 常见思路 | 核心问题 |
| :--- | :--- |
| **逆向/抓包模拟私有接口** | 容易触发风控与封号，客户端一更新就失效，且涉及账号 Cookie/Token 托管风险。 |
| **远程投屏 / 键鼠共享** | 延迟高、中文输入法容易吞字或焦点错乱、电脑截图依然不便直贴，且手机屏幕必须一直在视野里盯着点。 |
| **本项目：三段式无障碍桥接** | **完全不碰账号登录态与网络协议**，只用 Android 官方无障碍（Accessibility）与标准 Intent / MediaStore 接口，把你从电脑写好的文字和截图送进手机官方 ChatGPT App 并点击发送；回复走 OpenAI 官方账号云同步回到电脑网页阅读。 |

---

## 二、它有什么用？（核心能力）

- **电脑端浮动发送栏（Chrome / Edge）**
  - 直接悬浮在 `https://chatgpt.com` 页面内，采用独立 `chrome-extension://` `<iframe>` 隔离实现，彻底避免被网页全局按键监听劫持焦点，也兼容严格 CSP。
  - 完整支持中文输入法（IME 选词回车不误发）、多行代码、长提示词，以及 `Ctrl+V` 粘贴、拖拽或点选最多 **4 个附件**（支持图片 + PDF / Word / Excel / 代码 / 电子书 / ZIP 等任意文件混发；小图片直走 Base64，**任意文件走零缓冲二进制流直传，单文件最高支持 512 MiB 并带实时进度条**）。
  - 默认 `Enter` 发送、`Shift+Enter` 换行；可在扩展设置中切换为 `Ctrl+Enter` 发送、`Enter` 换行。
  - 支持 **简约模式 / 完整模式** 一键自由切换（并自动记住偏好）：简约模式仅保留 `300×100px` 紧凑输入框与精简操作行，不遮挡 ChatGPT 回复正文。
- **手机选图 + 电脑打字合成发送**
  - 先在手机 ChatGPT 里直接拍照或从相册选好待发图片（先不点发送），电脑浮窗会自动检测到「手机已选 N 张待发图」并默认勾选「合并发送」。
  - 在电脑端写好提示词（甚至再补充电脑截图）后一键发出，桥接会直接把文字与手机已选图片合成为同一条消息发送，不会重跳页面冲掉手机里的待发图。
- **自动会话对齐与防误发护栏**
  - 默认读取浏览器当前地址 `https://chatgpt.com/c/<id>`，通过官方 App Link 让手机端切到对应会话；也可一键切换「直发手机当前会话」。
  - **锁屏拒绝**：手机未解锁/息屏时直接拒绝并提示，绝不尝试绕过锁屏。
  - **草稿保护**：手机输入框已有未发送文字草稿时，主动中止发送以防覆盖你的内容。
  - **串行防撞车**：电脑中继内置 FIFO 串行队列，连续发送多条任务时按顺序排队执行。
- **高频快捷控制**
  - 一键 **新建会话**（控制手机端开启新对话）。
  - 一键 **停止生成**（走独立高优通道，即使发送队列有任务排队也能立即打断生成）。
  - 手动 **刷新网页** 按钮（默认关闭自动刷新，避免打断正在阅读的回复，也可在设置中按需开启）。
- **Wi-Fi / 手机热点 / USB 自动多通道**
  - 优先局域网 Wi-Fi 或**手机个人热点**直连：支持 UDP `19767` 自动发现、热点默认网关自动无令牌健康探测（即使 Windows 防火墙拦截热点广播包也能自动连上），以及手动填局域网 IP（适配拦截广播包的校园网/公司网）。
  - 在校园网和手机热点之间切换时**无需手动清空之前填过的 IP**：中继会自动对失效旧 IP 冷却避让并无缝切到当前可用通道，回到原网络再自动切回。
  - 当无线通道都不可用时，若插有已授权的 USB 数据线，自动无缝回退到 `adb forward` 通道。
- **隐私与清理机制**
  - 本机中继与手机端采用 32 位随机十六进制 Bearer Token 鉴权（常量时间比对），随时可在手机 App 中一键重置令牌。
  - 电脑发往手机的临时图片存放在 `Pictures/ChatGPTBridgeTemp/`（发送后约 25 秒自动删除）；临时文件存放在 `Download/ChatGPTBridgeTemp/`（小文件 45 秒后自动清理，大文件按体积自动延长至最多 15 分钟以便 ChatGPT 完成上传后自动删除），伴侣服务启动时也会自动清扫残留。
  - 伴侣 App 提供可选的「工作时暗屏防息屏」开关，方便手机放在桌面待命。

---

## 三、架构与工作原理

项目由三个解耦组件组成，全部通信只在**你的电脑与你的手机之间**完成，不经过任何第三方服务器：

```mermaid
flowchart LR
    PC["电脑浏览器 chatgpt.com\n(Chrome/Edge 浮动发送栏 iframe)"]
    Relay["本机 Node.js 中继\n127.0.0.1:19765\n(零依赖 · 队列 · 传输调度)"]
    Phone["Android 伴侣 App\n0.0.0.0:19765\n(HTTP 服务 + 无障碍服务)"]
    App["手机官方 ChatGPT App\n(com.openai.chatgpt)"]
    Cloud["OpenAI 云端会话同步"]

    PC -->|"localhost HTTP"| Relay
    Relay -->|"Wi-Fi HTTP (Bearer Token)\n或 USB adb forward :19766"| Phone
    Phone -->|"Accessibility + Intent\n+ MediaStore 临时图"| App
    App -->|"官方客户端正常发送"| Cloud
    Cloud -.->|"账号同步，网页直接阅读回复"| PC
```

| 组件 | 目录 | 核心职责 | 默认端口 |
| :--- | :--- | :--- | :--- |
| **浏览器扩展** | `chrome-extension/` | Chrome/Edge MV3 扩展，在 `chatgpt.com` 注入隔离浮窗与设置弹窗；只与本机中继通信 | 访问 `127.0.0.1:19765` |
| **电脑端中继** | `pc-bridge/` | 零第三方依赖 Node.js 守护进程；负责配置持久化、串行队列、UDP 自动发现、Wi-Fi/USB 故障切换 | HTTP `127.0.0.1:19765`<br>USB `127.0.0.1:19766`<br>UDP `19767` |
| **手机端伴侣 App** | `android-companion/` | Kotlin Android App；提供本地 HTTP 接口、无障碍自动化操作官方 ChatGPT App、临时图片自动清理 | HTTP `0.0.0.0:19765`<br>UDP 广播 `19767` |

完整的跨模块 HTTP / UDP 协议定义与错误码规范请参阅 [PROTOCOL.md](PROTOCOL.md)；三端实现细节、安全不变量与真机适配原理请参阅 [ARCHITECTURE.md](ARCHITECTURE.md)。

---

## 四、快速上手（怎么用）

### 环境要求

- **电脑端**：Windows 10/11、Node.js（建议 v18+）、Chrome 或 Edge 浏览器。
- **手机端**：Android 8.0+（API 26+），已安装并登录官方 **ChatGPT App**（`com.openai.chatgpt`）。
  - *实机完整验证环境*：小米 15 Pro（Android 17 / HyperOS OS4.0）+ ChatGPT `1.2026.321`。其他品牌安卓机型或更新版本的 ChatGPT 如遇界面元素变更，可按第五节说明快速校准。
- **运行前提**：手机放在桌面待命时需**保持解锁与亮屏**（可在伴侣 App 中开启「工作时暗屏防息屏」降低功耗）。

---

### 首次配置（四步完成）

#### 第 1 步：安装并配置手机端伴侣 App

1. **安装 APK**（任选一种方式）：
   - **直接下载**：从本仓库的 [Releases](../../releases) 下载预编译的 APK 安装包（如 `chatgpt-phone-bridge-v1.0.0-debug.apk`），传到手机点击安装即可（无需开启开发者模式）。
   - **源码编译 / USB 安装**：开启 USB 调试后，运行 `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-apk.ps1`（或进入 `android-companion` 执行 `.\gradlew.bat :app:assembleDebug` 自行构建）。
2. **开启服务与无障碍权限**：
   - 打开手机上的「**ChatGPT 手机桥接**」，点击启动本地服务。
   - 按提示进入系统无障碍设置，开启「ChatGPT 手机桥接」无障碍服务。
   - *若系统提示「受限设置 / 出于安全考虑当前无法使用」*（Android 13+ / HyperOS 常见安全提示）：进入 **设置 → 应用 → 应用管理 → ChatGPT 手机桥接**，点击右上角菜单选择 **「允许受限设置」**，再返回无障碍页面开启即可。
3. **防止后台被杀（推荐）**：
   - 将「ChatGPT 手机桥接」的省电策略设为 **无限制**，并在手机最近任务列表中将其**锁定**。
4. **复制配对令牌**：
   - 在伴侣 App 首页点击复制 32 位配对令牌（同时记下界面显示的手机局域网 IP，例如 `192.168.1.23`，备用）。

#### 第 2 步：启动电脑端本机中继

在项目根目录打开 PowerShell 运行（无需 `npm install`）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-bridge.ps1
```

保持该终端窗口开启即可（监听 `127.0.0.1:19765`）。

> **小技巧（一键启动）**：可以把以下目标做成 Windows 开始菜单快捷方式，日常点一下就启动：
> ```text
> powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<你的项目路径>\scripts\start-bridge.ps1"
> ```

#### 第 3 步：加载浏览器扩展并配对

1. 打开 Chrome 的 `chrome://extensions` 或 Edge 的 `edge://extensions`。
2. 打开右上角 **开发者模式**，点击 **加载已解压的扩展程序**，选择本项目的 `chrome-extension` 目录。
3. 点击浏览器工具栏的「ChatGPT 手机桥接」扩展图标：
   - 粘贴刚才从手机复制的 **32 位配对令牌** 并保存。
   - 电脑和手机在同一家庭 Wi-Fi 下会自动发现手机；若在校园网/公司网下未自动发现，在扩展弹窗的「手动手机地址」填入手机局域网 IP（如 `192.168.1.23` 或 `192.168.1.23:19765`）保存即可。

#### 第 4 步：开始使用

刷新已打开的 `https://chatgpt.com` 页面，右下角/页面内会出现浮动发送栏，状态显示已连接即可开始发送。

---

### 日常使用速查

| 场景 | 操作方式 |
| :--- | :--- |
| **电脑打字 / 贴图发送** | 保持电脑中继窗口开启、手机亮屏解锁 → 在 `chatgpt.com` 浮窗输入文字或 `Ctrl+V` 贴图（最多 4 张）→ 按 `Enter` 发送（`Shift+Enter` 换行）→ 点浮窗「刷新网页」或等网页自动同步看回复。 |
| **手机拍照选图 + 电脑打字合成** | 先在手机 ChatGPT 里拍好照/选好图（不要点发送）→ 电脑浮窗自动提示「手机已选 N 张待发图」并默认勾选「合并发送」→ 在电脑写完文字直接发送，自动合成为一条消息发出。 |
| **对齐指定会话 vs 直发当前会话** | 默认按电脑当前 `chatgpt.com/c/<id>` 对齐；若手机无法确认目标或刚新建对话，勾选「直发手机当前会话」直接发到手机当前停着的聊天窗口。 |
| **新建会话 / 停止生成** | 点击浮窗「新建会话」或「停止生成」按钮即可控制手机端；「停止生成」不受排队阻塞。 |

---

## 五、机型适配与常见问题排查（FAQ）

### 1. 同一 Wi-Fi 下电脑自动搜不到手机？

校园网、企业网或部分路由器会开启 AP 隔离 / 拦截 UDP `255.255.255.255:19767` 广播。只要电脑和手机之间 TCP 可达，在扩展弹窗的 **手动手机地址** 填入手机 App 显示的 IPv4 地址（如 `10.x.x.x:19765`）保存即可直连。

### 2. 启动中继时报 `EADDRINUSE`？

说明 `127.0.0.1:19765` 端口已被占用（通常是已经开着一个中继窗口）。可执行以下命令定位占用进程：

```powershell
netstat -ano | findstr :19765
```

扩展固定请求 `127.0.0.1:19765`，请关闭重复实例或释放该端口后重试。

### 3. 手机息屏或切后台后连不上 / 无障碍失效？

- 本工具设计上不绕过锁屏，手机息屏锁屏会返回 `PHONE_LOCKED`；待命时请解锁亮屏或开启伴侣 App 的「工作时暗屏防息屏」。
- 若无障碍服务被系统杀掉，请将伴侣 App 的电池/省电策略改为「无限制」并在多任务界面加锁。

### 4. 如何适配其他品牌安卓机或更新后的 ChatGPT App？

官方 ChatGPT Android App 使用 Jetpack Compose 渲染，部分可点击外框节点不含 `resource-id` 和 `content-desc`，文案位于不可点击的子节点，且附件菜单位于独立的 `PopupWindow` 中（需通过 `AccessibilityService.getWindows()` 遍历），系统照片选择器也可能随厂商 ROM 差异变化。

如果你在其他机型或新版 ChatGPT 上遇到 `UI_NODE_NOT_FOUND` 或选图失败，可用内置探针导出当前窗口的脱敏无障碍节点树进行校准：

1. 解锁手机并打开 ChatGPT 目标界面，连接 ADB 后运行：
   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\probe-xiaomi.ps1
   ```
   （可附加 `-ConversationUrl "https://chatgpt.com/c/<id>"` 测试 App Link 跳转。）
2. 或在已配对状态下直接访问本机中继的 `GET http://127.0.0.1:19765/api/probe/ui`。
3. 对照导出的节点树调整 `android-companion/app/src/main/java/.../ChatGptUiSelectors.kt` 与 `HyperOsPhotoPicker.kt` 中的选择器规则。

*注意：`probe-output/ui-dump.xml` 可能包含当前屏幕的聊天文字，仓库已通过 `.gitignore` 忽略该文件，校准完成后建议手动删除。*

---

## 六、项目结构与开发测试

```text
chatgpt-phone-bridge/
├── chrome-extension/          # Chrome / Edge Manifest V3 扩展
│   ├── content.js             # 页面注入与隔离 iframe / MessageChannel 桥接
│   ├── panel.html / panel.js  # 独立隔离的浮动发送栏界面与交互逻辑
│   ├── popup.html / popup.js  # 扩展配置弹窗（令牌、手动 IP、快捷键、状态）
│   └── test/                  # 单元测试与 Chrome/Edge 焦点劫持/CSP 冒烟测试
├── pc-bridge/                 # 零依赖 Node.js 本机中继服务
│   ├── src/                   # HTTP 服务、FIFO 队列、UDP 发现、ADB 兜底、配置存储
│   └── test/                  # 单元测试与 HTTP 端到端测试
├── android-companion/         # Kotlin Android 伴侣 App（Gradle / AGP）
│   └── app/src/               # 本地 HTTP 服务、无障碍执行器、UI 选择器、临时图管理、单元测试
├── scripts/                   # Windows PowerShell 辅助脚本
│   ├── start-bridge.ps1       # 启动本机中继
│   ├── install-apk.ps1        # USB 安装 APK 并建立 adb forward
│   └── probe-xiaomi.ps1       # 真机 UI 节点树探测校准脚本
├── ARCHITECTURE.md            # 三端底层实现细节、安全不变量与真机踩坑总结
└── PROTOCOL.md                # 跨模块 HTTP / UDP 协议与错误码规范
```

### 运行测试与构建

```powershell
# 1. 电脑端中继测试（Node.js 内置 test runner，无需 npm install）
node --test .\pc-bridge\test\*.test.js

# 2. 浏览器扩展校验测试
node --test .\chrome-extension\test\validate.test.mjs

# 3. Android 伴侣 App 单元测试 + 构建 Debug APK
cd .\android-companion
.\gradlew.bat :app:testDebugUnitTest :app:assembleDebug
```

---

## 七、安全提示与开源协议

- **仅在可信网络使用**：电脑中继与手机之间的局域网通信使用明文 HTTP（携带 Bearer Token 鉴权），**请仅在家庭/个人可信 Wi-Fi 或 USB 直连环境下使用**，不要在不可信公共 Wi-Fi 上开启服务。
- **合规声明**：本项目仅作为个人跨设备输入辅助工具，通过 Android 官方辅助功能与标准系统接口运行，不包含任何逆向协议、账号共享或自动化刷量功能。使用本工具时请自行遵守 OpenAI 服务条款与所在地区法律法规。
- **License**：[MIT License](LICENSE)
