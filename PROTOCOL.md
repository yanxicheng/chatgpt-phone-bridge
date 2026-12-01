# ChatGPT Phone Bridge Cross-Module Protocol (v1)

This document defines the exact wire contract shared across:
1. `chrome-extension/` (Chrome/Edge Manifest V3)
2. `pc-bridge/` (Node.js local relay daemon, zero third-party npm dependencies)
3. `android-companion/` (Kotlin Android Accessibility companion APK)

All JSON payloads use UTF-8 encoding.

---

## 1. Ports & Network Topology

| Component | Bind / Port | Purpose |
| :--- | :--- | :--- |
| PC Bridge HTTP API | `127.0.0.1:19765` (override via `BRIDGE_PORT`) | Single stable endpoint for the Chrome/Edge extension |
| Phone Companion HTTP API | `0.0.0.0:19765` on phone | Receives authenticated commands from PC Bridge |
| USB `adb forward` Local Port | `127.0.0.1:19766` -> `tcp:19765` on phone | Automatic USB fallback tunnel (does not collide with PC Bridge port) |
| UDP LAN Discovery Beacon | UDP port `19767` | Phone broadcasts presence every 3 seconds so PC Bridge discovers LAN IP changes automatically |

### UDP Discovery Beacon Packet (Phone -> LAN Broadcast `255.255.255.255:19767`)
```json
{
  "service": "chatgpt-phone-bridge",
  "version": 1,
  "port": 19765,
  "deviceModel": "Xiaomi 15 Pro",
  "instanceId": "uuid-v4"
}
```
The PC Bridge extracts the phone's IPv4 address from the UDP packet's `rinfo.address` (never trusts a self-reported IP inside the JSON) and expires stale beacons after 12 seconds.

---

## 2. Authentication (PC Bridge <-> Phone Companion)

- The Phone Companion generates a persistent 32-char lowercase hex token on first launch (stored in app private `SharedPreferences`, with UI actions to Copy or Regenerate).
- Every Phone Companion endpoint **except** `GET /api/health` MUST verify `Authorization: Bearer <token>` using constant-time comparison.
- Invalid or missing token returns HTTP `401`:
  ```json
  { "ok": false, "code": "UNAUTHORIZED", "message": "Invalid or missing Bearer token." }
  ```

---

## 3. Standard Error Codes

| Code | HTTP | Meaning |
| :--- | :---: | :--- |
| `UNAUTHORIZED` | 401 | Missing or mismatched Bearer token |
| `INVALID_REQUEST` | 400 | Malformed JSON, empty text+images, or oversized payload |
| `PHONE_DISCONNECTED` | 503 | Neither Wi-Fi nor USB transport can reach the phone |
| `PHONE_LOCKED` | 409 | Screen is off or keyguard is locked (user must unlock phone) |
| `ACCESSIBILITY_DISABLED` | 409 | Companion AccessibilityService is not enabled |
| `CHATGPT_NOT_INSTALLED` | 409 | `com.openai.chatgpt` is not installed on the phone |
| `SESSION_ALIGN_FAILED` | 409 | Failed to open/confirm target `chatgpt.com/c/<id>` conversation (aborted to avoid sending to wrong chat) |
| `CHATGPT_BUSY` | 409 | ChatGPT is currently generating and `queueIfBusy` was false or timed out |
| `UI_NODE_NOT_FOUND` | 500 | Expected ChatGPT UI element could not be located (capture `/api/probe/ui` to calibrate) |
| `IMAGE_ATTACH_FAILED` | 500 | Failed to attach one or more images into ChatGPT |
| `FILE_ATTACH_FAILED` | 500 | Failed to attach one or more staged files into ChatGPT |
| `FILE_TOO_LARGE` | 413 | Staged file upload exceeded 512 MiB per-file limit |
| `TIMEOUT` | 504 | Operation exceeded timeout |

---

## 4. Phone Companion HTTP API (`:19765` on Phone)

### `GET /api/health` (No auth)
```json
{
  "ok": true,
  "service": "chatgpt-phone-bridge",
  "version": 1,
  "deviceModel": "2410DPN6CC",
  "accessibilityEnabled": true,
  "screenUnlocked": true,
  "foregroundPackage": "com.openai.chatgpt"
}
```

### `GET /api/status` (Auth required)
```json
{
  "ok": true,
  "deviceModel": "2410DPN6CC",
  "accessibilityEnabled": true,
  "screenUnlocked": true,
  "chatgptInstalled": true,
  "chatgptForeground": true,
  "chatgptBusy": false,
  "keepScreenOn": false,
  "pendingTempImages": 0,
  "pendingTempFiles": 0,
  "existingAttachments": 0
}
```

### `POST /api/stage-file` (Auth required, raw binary stream)
Streams an arbitrary file (up to **512 MiB** per file) directly into phone `Download/ChatGPTBridgeTemp/` via `MediaStore.Downloads` without Base64 or full-file RAM buffering.
- Required headers: `Authorization: Bearer <token>`, `Content-Type: application/octet-stream`, `Content-Length: <bytes>`, `X-File-Name: <encodeURIComponent(filename)>`, `X-File-Mime: <mime-type>`.
- Response (`200`):
  ```json
  {
    "ok": true,
    "stagedId": "uuid",
    "displayName": "算法导论.pdf",
    "mimeType": "application/pdf",
    "sizeBytes": 234567890
  }
  ```

### `POST /api/stage-file/cancel` (Auth required)
Deletes one or more unused staged files immediately: `{ "stagedIds": ["uuid"] }` -> `{ "ok": true }`.

### `POST /api/send` (Auth required)
Max JSON body size: 25 MiB (supports up to 4 total attachments combining inline `images` and streamed `stagedFiles`).
```json
{
  "requestId": "req-uuid",
  "text": "Explain this error trace...",
  "images": [
    {
      "name": "screenshot-1.png",
      "mimeType": "image/png",
      "dataBase64": "iVBORw0KGgo..."
    }
  ],
  "stagedFiles": ["uuid"],
  "conversationUrl": "https://chatgpt.com/c/673a...",
  "alignSession": true,
  "preserveExistingAttachments": false,
  "queueIfBusy": true,
  "timeoutMs": 180000
}
```
Response (`200`):
```json
{
  "ok": true,
  "requestId": "req-uuid",
  "aligned": true,
  "imageCount": 1,
  "fileCount": 1,
  "existingImageCount": 0,
  "elapsedMs": 640
}
```

### `POST /api/action/new-chat` (Auth required)
Launches/focuses ChatGPT and starts a fresh conversation.
Response (`200`): `{ "ok": true, "elapsedMs": 220 }`

### `POST /api/action/stop` (Auth required)
Clicks the Stop Generating button if present.
Response (`200`): `{ "ok": true, "stopped": true, "elapsedMs": 95 }`

### `GET /api/probe/ui` (Auth required)
Returns a sanitized JSON snapshot of the active AccessibilityNodeInfo window tree (viewIdResourceName, className, contentDescription, text truncated to 120 chars, clickable, editable, enabled, bounds) for live selector calibration on Xiaomi 15 Pro.

---

## 5. PC Bridge HTTP API (`http://127.0.0.1:19765`)

CORS allows `chrome-extension://*`, `http://127.0.0.1:*`, `http://localhost:*` (and handles `OPTIONS` preflight).

### `GET /api/status`
```json
{
  "ok": true,
  "bridgeVersion": 1,
  "transport": "wifi",
  "activeTarget": "http://192.168.1.23:19765",
  "discoveredWifi": {
    "ip": "192.168.1.23",
    "port": 19765,
    "deviceModel": "2410DPN6CC",
    "lastSeenAt": "2026-11-29T00:30:00.000Z"
  },
  "usb": {
    "connected": false,
    "serial": null,
    "forwardReady": false
  },
  "paired": true,
  "queueLength": 0,
  "phoneStatus": { "...phone /api/status payload..." },
  "diagnostic": {
    "code": "CONNECTED",
    "manualHost": "",
    "manualFailure": null,
    "gatewayChecked": ["192.168.1.1"]
  }
}
```

The optional diagnostic object contains the configured manual host (or an empty
string), the last manual failure (timeout, refused, not_bridge, network, or
null), and the latest private IPv4 gateway candidates. Its code is CONNECTED,
UNAUTHORIZED, MANUAL_UNREACHABLE, or PHONE_UNREACHABLE. It contains no pairing
token. Concurrent status requests for the same configuration share a probe.
The relay checks the unauthenticated phone health response before sending a
Bearer token to a new target. Successful health checks are cached for up to
60 seconds and invalidated on connection failure.

### `GET /api/config`
Returns persisted preferences (never exposes full raw token; returns `hasToken: boolean`, `tokenPreview: "ab12...ef89"`):
```json
{
  "ok": true,
  "hasToken": true,
  "tokenPreview": "ab12...ef89",
  "manualPhoneHost": "",
  "preferTransport": "wifi_first",
  "sendShortcut": "enter",
  "autoRefresh": false,
  "alignSessionDefault": true
}
```

### `POST /api/config`
Accepts any subset of `{ token, manualPhoneHost, preferTransport, sendShortcut, autoRefresh, alignSessionDefault }`, persists to `pc-bridge/data/config.json`, and returns updated sanitized config.

### `POST /api/upload`
Streams a raw binary file (`1 B..512 MiB`, headers `Content-Length`, `X-File-Name`, `X-File-Mime`) directly pipe-to-pipe to the active reachable phone target's `POST /api/stage-file` with zero in-memory buffering, returning `{ ok, stagedId, displayName, mimeType, sizeBytes, transportUsed }`.

### `POST /api/stage-file/cancel`
Forwards `{ stagedIds }` to phone `POST /api/stage-file/cancel` to delete unsubmitted staged files immediately.

### `POST /api/send`
- Enqueues the send job into an in-memory **FIFO serial queue** so concurrent sends never collide in ChatGPT's input box.
- Selects transport automatically:
  1. Manual phone host, when configured and outside its 30-second failure cooldown.
  2. Discovered Wi-Fi target, cached hotspot gateway, then live gateway detection in Wi-Fi priority mode.
  3. USB ADB forwarding on local TCP port 19766.
  4. Manual phone host during its failure cooldown, if no automatic route worked.
  A request that may already have reached the phone is never retried across transports.
- Returns phone response augmented with `transportUsed: "wifi" | "usb" | "manual"`.

### `POST /api/action/new-chat`
Enqueues via serial queue and forwards to phone `/api/action/new-chat`.

### `POST /api/action/stop`
**Bypasses the send queue** (priority control signal) and forwards immediately to phone `/api/action/stop`.

### `GET /api/probe/ui`
Forwards directly to phone `/api/probe/ui`.
