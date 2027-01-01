import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import ts from "typescript";

// Run the real, non-UI portion of the ArkTS host with in-memory system services.
const ets = name => readFileSync(new URL(
  "../../apps/harmonyos-desktop/entry/src/main/ets/" + name + ".ets", import.meta.url), "utf8");
const page = ets("pages/Index");
const source = ets("TransferActivity").replace("export class", "class") + "\n" +
  page.slice(page.indexOf("class TerminalBridge {"), page.indexOf("function resourceResponse("));
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function host(request, runJavaScript, fileIo = {}, permissions = {}, notifications = {}) {
  const create = new Function("TerminalService", "BackgroundWindow", "picker", "fileIo", "util", "canIUse", "abilityAccessCtrl", "notificationManager", "wantAgent",
    js + "; return { TerminalBridge, TransferActivity };");
  const { TerminalBridge, TransferActivity } = create(class {
    request = request;
    setLocalRoots() {}
  }, class {}, {
    DocumentSaveOptions: class {},
    DocumentViewPicker: class { async save() { return ["memory"]; } },
  }, fileIo, {
    TextEncoder: class { encodeInto(text) { return new TextEncoder().encode(text); } },
  }, () => false, { createAtManager: () => permissions }, notifications, {
    getWantAgent: async config => config, OperationType: { START_ABILITY: 1 }, WantAgentFlags: { UPDATE_PRESENT_FLAG: 1 },
  });
  return { bridge: new TerminalBridge({ filesDir: "memory", abilityInfo: { bundleName: "dev.farink.desktop" }, applicationInfo: {accessTokenId: 1} }, { runJavaScript }), TransferActivity };
}

test("HarmonyOS only requests notification access on demand and checks for revocation before publishing", async () => {
  let allowed = false, prompts = 0;
  const notices = [], replies = [];
  const { bridge } = host(undefined, undefined, {}, {}, {
    ContentType: { NOTIFICATION_CONTENT_BASIC_TEXT: 1 },
    isNotificationEnabled: async () => allowed,
    requestEnableNotification: async () => { prompts++; allowed = true; },
    publish: async notice => notices.push(notice),
  });
  bridge.deliver = async (_, reply) => replies.push(JSON.parse(reply).value);
  const show = JSON.stringify({ command: "show_system_notification", args: { text: "Upload complete", page: "transfers" } });
  await bridge.respond(1, show);
  assert.equal(prompts, 0);
  await bridge.respond(2, JSON.stringify({ command: "request_system_notifications" }));
  await bridge.respond(3, show);
  allowed = false;
  await bridge.respond(4, show);
  assert.equal(prompts, 1);
  assert.deepEqual(replies, [false, true, true, false]);
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0].wantAgent.wants[0].parameters, { farinkPage: "transfers" });
  assert.deepEqual(notices[0].content.normal, { title: "Farink", text: "Upload complete" });
});

test("pasteboard prompts once, respects denial and notices a system grant without restart", async () => {
  let granted = false, prompts = 0;
  const { bridge } = host(undefined, undefined, {}, {
    checkAccessTokenSync: () => granted ? 0 : -1,
    requestPermissionsFromUser: async () => { prompts++; return { authResults: [-1] }; },
  });
  assert.deepEqual(await Promise.all([bridge.ensurePasteboard(), bridge.ensurePasteboard()]), [false, false]);
  assert.equal(await bridge.ensurePasteboard(), false);
  assert.equal(prompts, 1);
  granted = true;
  assert.equal(await bridge.ensurePasteboard(), true);
  assert.equal(prompts, 1);
});

test("lost transfer replies recover after resume or on the timer without repeating work", async () => {
  let timer, suspended = true;
  const calls = [], activity = [];
  const { bridge, TransferActivity } = host(async payload => {
    calls.push(JSON.parse(payload).command);
    return JSON.stringify(calls.length === 1 ? { ok: true, value: "done" } : { ok: false, error: "failed" });
  }, async script => {
    if (suspended) throw new Error("suspended");
    return String(new Function("window", "return " + script)(window));
  });
  TransferActivity.onChange = active => activity.push(active);
  globalThis.window = Object.assign(new EventTarget(), {
    FarinkNative: bridge,
    setInterval(callback) { timer = callback; return 1; },
    clearInterval() { timer = undefined; },
  });
  try {
    const { harmonyRequest } = await import("../src/lib/harmonyBridge.ts");
    const first = harmonyRequest("upload_file");
    const second = harmonyRequest("download_dir");
    await setImmediate();
    assert.deepEqual(activity, [true, false]);
    assert.equal(bridge.completed.size, 2);
    suspended = false;
    const rejected = assert.rejects(second, e => e === "failed");
    window.farinkNativeResume();
    assert.equal(await first, "done");
    await rejected;
    await setImmediate();
    assert.equal(timer, undefined);
    assert.equal(bridge.completed.size, 0);
    suspended = true;
    const third = harmonyRequest("compress_path");
    await setImmediate();
    suspended = false;
    timer();
    await assert.rejects(third, e => e === "failed");
    assert.deepEqual(calls, ["upload_file", "download_dir", "compress_path"]);
    assert.equal(timer, undefined);
  } finally {
    delete globalThis.window;
  }
});

test("terminal logs use the local picker without forwarding output to the SSH service", async () => {
  const chunks = [];
  const calls = [];
  const io = {
    OpenMode: {}, open: async () => ({ fd: 2 }), close: async () => {},
    async write(fd, buffer) {
      const part = Buffer.from(buffer).subarray(0, 5);
      chunks.push(part);
      return part.length;
    },
    fsync: async () => {}, stat: async () => ({ size: Buffer.concat(chunks).length }),
  };
  const { bridge } = host(async payload => calls.push(payload), async () => "false", io);
  const text = "终端日志 example\\n";
  await bridge.respond(42, JSON.stringify({ command: "save_terminal_log", args: { text }, retainReply: true }));
  assert.equal(JSON.parse(bridge.completed.get(42)).ok, true);
  assert.equal(Buffer.concat(chunks).toString("utf8"), text);
  assert.deepEqual(calls, []);
});

test("backup handles short UTF-8 writes and never reports a stalled or truncated file as saved", async () => {
  const value = JSON.stringify({ name: "中文🗂".repeat(7200) });
  const chunks = [];
  let closes = 0;
  const io = {
    OpenMode: {}, open: async () => ({ fd: 1 }), close: async () => { closes++; },
    async write(fd, buffer) {
      const part = Buffer.from(buffer).subarray(0, 4093);
      chunks.push(part);
      return part.length;
    },
    fsync: async () => {}, stat: async () => ({ size: Buffer.concat(chunks).length }),
  };
  const { bridge } = host(async () => JSON.stringify({ ok: true, value }), undefined, io);
  const save = async () => JSON.parse(await bridge.exportConfig("{}"));
  assert.equal((await save()).ok, true);
  assert.equal(Buffer.concat(chunks).toString(), value);
  io.stat = async () => ({ size: 1 });
  assert.equal((await save()).ok, false);
  io.write = async () => 0;
  assert.equal((await save()).ok, false);
  assert.equal(closes, 3);
});

test("credential failures release the workspace and allow a later retry", async () => {
  const calls = [];
  const { bridge } = host(async payload => {
    const { command } = JSON.parse(payload);
    calls.push(command);
    return JSON.stringify({ ok: true, value: command === "workspace_credential_ids" ? ["hop"] : "ws" });
  }, async () => "true");
  let available = false;
  bridge.credential = async () => JSON.stringify({ ok: available, error: "locked" });
  const replies = [];
  bridge.deliver = async (_, reply) => replies.push(JSON.parse(reply));
  const payload = JSON.stringify({ command: "create_terminal_workspace" });
  await bridge.respond(1, payload);
  assert.equal(replies[0].error, "locked");
  assert.equal(calls.at(-1), "close_terminal_workspace");
  available = true;
  await bridge.respond(2, payload);
  assert.equal(replies[1].value, "ws");
});
