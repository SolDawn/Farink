import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { makeHighlighter } from "../src/lib/terminalHighlight.ts";
import { decorateTerminal } from "../src/lib/terminalDecorations.ts";
import { readColors, terminalPalette, keywordForeground, MAX_KEYWORDS } from "../src/lib/terminalColors.ts";

const { Terminal } = createRequire(import.meta.url)("@xterm/xterm");
const palette = terminalPalette("farink", "dark");
function tokens(line, options) {
  const spans = makeHighlighter(readColors(options), "dark")(line);
  return Object.fromEntries(spans.map(({ start, end, color }) => [line.slice(start, end), color]));
}

test("rich highlighting assigns colors by context, including shell, HTTP, config, git and container output", () => {
  const { command, option, path, time, ok, warn, error, number } = palette;
  assert.deepEqual(tokens("dev@web-01:/srv/api$ tail -n 4 logs/api.log"), {
    "dev@web-01": ok, "/srv/api": path, tail: command, "-n": option, 4: number, "logs/api.log": path,
  });
  assert.deepEqual(tokens("14:32:12 ERROR POST /v1/orders 503 2.4s timeout"), {
    "14:32:12": time, ERROR: error, POST: command, "/v1/orders": path, 503: error, "2.4s": number, timeout: error,
  });
  assert.deepEqual(tokens("WARN 92% limit=85% 503 bytes"), { WARN: warn, "92%": warn, limit: command, "85%": number, 503: number });
  assert.deepEqual(tokens('{"active":true,"port":22}'), { '"active"': command, true: option, '"port"': command, 22: number });
  assert.deepEqual(tokens("INFO 192.0.2.18:8080 [::1]:22"), { INFO: command, "192.0.2.18": option, 8080: number, "[::1]": option, 22: number });
  assert.equal(tokens("On branch feature/ssh")["feature/ssh"], option);
  assert.equal(tokens("abc Up 3 hours (healthy)").Up, ok);
  assert.equal(tokens("中文 失败").失败, error);
});

test("input, focus, disabled, and credential prompts", () => {
  assert.deepEqual(tokens("root@host:~# git status", { input: false }), {});
  assert.deepEqual(tokens("ERROR 42", { enabled: false }), {});
  assert.deepEqual(tokens("Password: 123 ERROR"), {});
  assert.deepEqual(tokens("12:30:00 WARN GET /orders 404 5ms", { mode: "focus" }), { WARN: palette.warn, 404: palette.warn });
  assert.deepEqual(tokens("HTTP/1.1 200 OK", { mode: "focus" }), { 200: palette.ok, OK: palette.ok });
});

test("literal custom rules take priority, malformed or excessive rules are ignored", () => {
  const color = "#ffcc88";
  const keywords = [{ text: "[ERR].*", color }, { text: "error", color }, { text: "ERROR", color: "#ff3333" },
    null, { text: "x", color: "url(file)" }, { text: "\x1b[32m", color }];
  assert.equal(readColors({ keywords }).keywords.length, 2);
  assert.deepEqual(tokens("[err].* ERROR 42", { keywords }), { "[err].*": color, ERROR: color, 42: palette.number });
  assert.notEqual(keywordForeground("#ffffff", "light"), "#ffffff");
  assert.notEqual(keywordForeground("#000000", "dark"), "#000000");
  assert.equal(readColors({ keywords: Array.from({ length: 100 }, (_, i) => ({ text: String(i), color })) }).keywords.length, MAX_KEYWORDS);
  assert.deepEqual(tokens("ERROR ".repeat(1000)), {});
});

// Exercise xterm's real parser, scrollback and marker lifetimes without opening an SSH session.
function harness(t, cols = 80, rows = 6) {
  const term = new Terminal({ allowProposedApi: true, convertEol: true, cols, rows, scrollback: 100 });
  const live = new Set();
  const register = term.registerDecoration.bind(term);
  let count = 0;
  term.registerDecoration = (options) => {
    const decoration = register(options);
    count++;
    live.add(options);
    decoration.onDispose(() => live.delete(options));
    return decoration;
  };
  const frames = new Map();
  let now = 0;
  let id = 0;
  globalThis.requestAnimationFrame = (fn) => { frames.set(++id, fn); return id; };
  globalThis.cancelAnimationFrame = (key) => frames.delete(key);
  let secret = false;
  const stop = decorateTerminal(term, readColors(), "dark", () => secret);
  t.after(() => {
    stop();
    term.dispose();
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  });
  const draw = () => {
    assert.ok(frames.size <= 1);
    now += 100;
    for (const [key, fn] of [...frames]) { frames.delete(key); fn(now); }
    return [...live].map(({ marker, x, width, foregroundColor }) => [marker.line, x, width, foregroundColor])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  };
  const write = (s) => new Promise((resolve) => {
    const event = term.onWriteParsed(() => { event.dispose(); resolve(); });
    term.write(s);
  });
  return { term, draw, write, stop, count: () => count, setSecret: (value) => { secret = value; } };
}

test("xterm keeps existing ANSI, backgrounds, inverse and hidden cells, maps CJK and combined text", async (t) => {
  const { term, draw, write, count } = harness(t);
  await write("中文 e\u0301 ERROR\n\x1b[32mERROR\x1b[0m WARN\n\x1b[41mOK\x1b[0m \x1b[7mWARN\x1b[0m \x1b[8mERROR\x1b[0m");
  assert.deepEqual(draw(), [[0, 7, 5, palette.error], [1, 6, 4, palette.warn]]);
  assert.equal(term.buffer.active.getLine(0).translateToString(true), "中文 e\u0301 ERROR");
  assert.equal(term.buffer.active.getLine(0).getCell(7).isFgDefault(), true);
  await write("\r\x1b[2K");
  draw();
  assert.equal(count(), 2);
  await write("\x1b[H\x1b[2K");
  assert.deepEqual(draw(), [[1, 6, 4, palette.warn]]);
});

test("wraps, secret prompts, alternate buffer and returning to normal", async (t) => {
  const { draw, write, setSecret, term } = harness(t, 10);
  await write("1234567 ERROR");
  assert.deepEqual(draw().filter((s) => s[3] === palette.error), [[0, 8, 2, palette.error], [1, 0, 3, palette.error]]);
  setSecret(true);
  await write(" ");
  assert.deepEqual(draw(), []);
  setSecret(false);
  await write("\x1b[?1049h\x1b[HERROR");
  assert.deepEqual(draw(), []);
  await write("\x1b[?1049l");
  assert.equal(draw().length, 3);
  term.resize(20, 6);
  assert.deepEqual(draw().filter((s) => s[3] === palette.error), [[0, 8, 2, palette.error], [1, 0, 3, palette.error]]);
  // A completed line, unlike the cursor row, can reflow in xterm.
  await write("\x1b[2J\x1b[H1234567 ERROR\n");
  term.resize(10, 6);
  assert.equal(draw().filter((s) => s[3] === palette.error).length, 2);
  term.resize(24, 6);
  assert.ok(draw().some(([row, x, width]) => row === 0 && x === 8 && width === 5));
});

test("bursts coalesce, only visible rows retain markers, cleanup preserves other decorations", async (t) => {
  const { term, write, draw, stop, count } = harness(t, 80, 32);
  for (let i = 0; i < 5; i++) await write(("1 ".repeat(37) + "\n").repeat(300));
  assert.equal(count(), 0);
  assert.equal(draw().length, 384);
  assert.ok(term.markers.length <= term.rows);
  assert.ok(term.markers.some((m) => m.line === term.buffer.active.length - 2));
  term.scrollToTop();
  assert.equal(draw().length, 384);
  assert.ok(term.markers.every((m) => m.line < term.rows));
  const other = term.registerMarker(0);
  term.registerDecoration({ marker: other, x: 1, width: 2, backgroundColor: "#ffcc00" });
  term.scrollToBottom();
  stop();
  assert.equal(draw().length, 1);
  assert.equal(other.isDisposed, false);
  assert.equal(term.markers.length, 1);
});
