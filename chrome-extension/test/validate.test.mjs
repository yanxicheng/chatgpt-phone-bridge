import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { inflateSync } from "node:zlib";
import { isRelayCommand, relayRequest } from "../relay.js";

const directory = new URL("../", import.meta.url);
const source = (relative) => readFile(new URL(relative, directory), "utf8");
const manifest = JSON.parse(await source("manifest.json"));
const ui = runInNewContext(`${await source("shared.js")}\nPhoneBridge;`, { URL });

test("MV3 manifest bundles both ChatGPT matches, loopback permissions and every declared entry", async () => {
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1:19765/*", "http://localhost:19765/*"]);
  assert.deepEqual(manifest.content_scripts[0].matches, ["https://chatgpt.com/*", "https://chat.openai.com/*"]);
  assert.deepEqual(manifest.content_scripts[0].js, ["content.js"]);
  assert.deepEqual(manifest.web_accessible_resources, [{
    resources: ["panel.html"], matches: manifest.content_scripts[0].matches
  }]);
  const html = [manifest.action.default_popup, "offscreen.html", "panel.html"];
  const entries = [manifest.background.service_worker, ...manifest.content_scripts[0].js];
  for (const page of html) {
    const text = await source(page);
    entries.push(...Array.from(text.matchAll(/<script\s+src="([^"]+)"/g), ([, name]) => name));
  }
  for (const entry of entries) {
    assert.ok((await source(entry)).length > 0, `missing ${entry}`);
  }
  assert.deepEqual(manifest.action.default_icon, manifest.icons);
});

test("iframe panel owns the composer and loads only extension-local scripts", async () => {
  const host = await source("content.js");
  const panel = await source("panel.html");
  assert.match(host, /createElement\("iframe"\)/);
  assert.match(host, /chrome\.runtime\.getURL\("panel\.html"\)/);
  assert.match(host, /new MessageChannel\(\)/);
  assert.doesNotMatch(host, /attachShadow|createElement\("textarea"\)|\bkeydown\b|\bpaste\b/);
  assert.match(panel, /<textarea id="message"/);
  assert.deepEqual(Array.from(panel.matchAll(/<script\s+src="([^"]+)"/g), ([, script]) => script),
    ["shared.js", "panel.js"]);
  assert.match(await source("panel.js"), /event\.source !== parent \|\| event\.origin !== parentOrigin/);
});

test("each size has a decodable full RGBA PNG image", async () => {
  for (const size of [16, 48, 128]) {
    const png = await readFile(new URL(manifest.icons[size], directory));
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(png.toString("ascii", 12, 16), "IHDR");
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
    assert.equal(png[24], 8);
    assert.equal(png[25], 6);
    const data = [];
    for (let offset = 8; offset < png.length;) {
      const length = png.readUInt32BE(offset);
      const type = png.toString("ascii", offset + 4, offset + 8);
      assert.ok(offset + 12 + length <= png.length);
      if (type === "IDAT") data.push(png.subarray(offset + 8, offset + 8 + length));
      offset += 12 + length;
    }
    assert.equal(inflateSync(Buffer.concat(data)).length, size * (1 + size * 4));
    assert.equal(png.toString("ascii", png.length - 8, png.length - 4), "IEND");
  }
});

test("browser scripts have valid JavaScript syntax and source files use UTF-8 without a BOM", async () => {
  const files = await readdir(directory);
  const testFiles = (await readdir(new URL("test/", directory))).filter((file) => file.endsWith(".mjs"));
  for (const name of [...files.filter((file) => /\.(html|js|json)$/.test(file)), ...testFiles.map((file) => "test/" + file)]) {
    const contents = await readFile(new URL(name, directory));
    assert.notEqual(contents.subarray(0, 3).toString("hex"), "efbbbf", name);
    assert.doesNotThrow(() => new TextDecoder("utf-8", { fatal: true }).decode(contents), name);
    if (/\.(m?js)$/.test(name)) {
      const result = spawnSync(process.execPath, ["--check", fileURLToPath(new URL(name, directory))], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr || `${name} failed syntax check`);
    }
  }
});

test("alignment accepts only a canonical ChatGPT conversation path with a bounded ASCII ID", () => {
  assert.equal(ui.conversationUrl("https://chatgpt.com/c/a-z_09?param=1#part"), "https://chatgpt.com/c/a-z_09");
  assert.equal(ui.conversationUrl(`https://chatgpt.com/c/${"a".repeat(128)}`)?.length, 150);
  for (const invalid of [
    "https://chatgpt.com/", "https://chat.openai.com/c/x", "https://evil.example/c/x",
    "https://chatgpt.com.evil.example/c/x", "http://chatgpt.com/c/x", "https://chatgpt.com:4433/c/x",
    "https://user@chatgpt.com/c/x", "https://chatgpt.com/c/x/", "https://chatgpt.com/c/x/y",
    "https://chatgpt.com/c/a%2Fb", "https://chatgpt.com/c/中文", `https://chatgpt.com/c/${"a".repeat(129)}`
  ]) {
    assert.equal(ui.conversationUrl(invalid), null, invalid);
  }
});

test("send shortcuts preserve newlines and skip active IME or legacy composition Enter events", () => {
  const enter = { key: "Enter", ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
  assert.equal(ui.isSendShortcut(enter, "ctrl_enter", false), false);
  assert.equal(ui.isSendShortcut({ ...enter, ctrlKey: true }, "ctrl_enter", false), true);
  assert.equal(ui.isSendShortcut(enter, "enter", false), true);
  assert.equal(ui.isSendShortcut({ ...enter, shiftKey: true }, "enter", false), false);
  assert.equal(ui.isSendShortcut({ ...enter, ctrlKey: true }, "enter", false), false);
  assert.equal(ui.isSendShortcut({ ...enter, isComposing: true }, "enter", false), false);
  assert.equal(ui.isSendShortcut({ ...enter, keyCode: 229 }, "enter", false), false);
  assert.equal(ui.isSendShortcut(enter, "enter", true), false);
});

test("UI has Chinese feedback for protocol failures and renders Wi-Fi, USB and disconnection", () => {
  for (const code of ["PHONE_LOCKED", "ACCESSIBILITY_DISABLED", "SESSION_ALIGN_FAILED", "UNAUTHORIZED", "CHATGPT_BUSY", "PHONE_DISCONNECTED"]) {
    assert.match(ui.describeError({ code }), /[\u4e00-\u9fff]/u);
    assert.notEqual(ui.describeError({ code }), ui.describeError({ code: "OTHER" }));
  }
  assert.equal(ui.connectionLabel("wifi"), "Wi-Fi");
  assert.equal(ui.connectionLabel("manual"), "Wi-Fi");
  assert.equal(ui.connectionLabel("usb"), "USB");
  assert.equal(ui.connectionLabel(null), "未连接");
  assert.match(ui.describeError({ code: "PHONE_DISCONNECTED", transportUsed: "wifi" }), /确认结果再重试/u);
});

test("status feedback distinguishes relay, pairing and manual address failures", () => {
  for (const code of ["RELAY_UNAVAILABLE", "TIMEOUT"]) {
    const status = ui.connectionStatus({ ok: false, code });
    assert.equal(status.label, "中继离线");
    assert.equal(status.connected, false);
    assert.match(status.message, /启动本机 PC Bridge/u);
  }
  const unpaired = ui.connectionStatus({ ok: true, transport: "wifi", paired: false });
  assert.equal(unpaired.label, "未配对");
  assert.match(unpaired.message, /配对令牌/u);
  const disconnected = ui.connectionStatus({ ok: true, transport: null, diagnostic: {
    manualHost: "172.19.0.1:19765", manualFailure: "not_bridge"
  } });
  assert.equal(disconnected.label, "未连接");
  assert.match(disconnected.message, /172[.]19[.]0[.]1:19765.*健康响应.*手机 App 当前 IP.*TUN/u);
  assert.match(ui.connectionStatus({ ok: true, transport: null }).message, /桥接服务/u);
  assert.equal(ui.connectionStatus({ ok: true, transport: "usb", paired: true }).connected, true);
});

test("message router sends seven allowlisted operations only to the fixed relay, preserving UTF-8", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options });
    return new Response('{"ok":true}');
  });
  const expected = [
    ["status", "GET", "/api/status"], ["getConfig", "GET", "/api/config"],
    ["setConfig", "POST", "/api/config"], ["send", "POST", "/api/send"],
    ["newChat", "POST", "/api/action/new-chat"], ["stop", "POST", "/api/action/stop"],
    ["probeUi", "GET", "/api/probe/ui"]
  ];
  const body = { text: "空白保留\n 第二行 🚀", images: [{ name: "截图.png", mimeType: "image/png", dataBase64: "dGVzdA==" }] };
  for (const [operation, method, path] of expected) {
    assert.ok(isRelayCommand(operation));
    assert.equal((await relayRequest(operation, body)).ok, true);
    const { url, options } = calls.at(-1);
    assert.equal(url, `http://127.0.0.1:19765${path}`);
    assert.equal(options.method, method);
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    if (method === "POST") {
      assert.equal(options.headers["Content-Type"], "application/json; charset=utf-8");
      assert.deepEqual(JSON.parse(options.body), body);
    } else {
      assert.equal(options.body, undefined);
    }
  }
  assert.equal((await relayRequest("constructor")).code, "INVALID_REQUEST");
  assert.equal(calls.length, 7);
});

test("relay preserves phone error codes and rejects invalid responses, disconnects and oversized UTF-8 bodies", async (t) => {
  const responses = [new Response('{"ok":false,"code":"PHONE_LOCKED"}', { status: 409 }), new Response("not-json")];
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    if (responses.length === 0) throw new TypeError("disconnected");
    return responses.shift();
  });
  assert.equal((await relayRequest("stop")).code, "PHONE_LOCKED");
  assert.equal((await relayRequest("getConfig")).code, "RELAY_RESPONSE_INVALID");
  assert.equal((await relayRequest("status")).code, "RELAY_UNAVAILABLE");
  assert.equal((await relayRequest("send", { text: "测".repeat(9 * 1024 * 1024) })).code, "PAYLOAD_TOO_LARGE");
  assert.equal(fetch.mock.callCount(), 3);
});
