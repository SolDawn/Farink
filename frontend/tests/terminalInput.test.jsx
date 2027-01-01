import { test, expect, vi } from "vitest";
import { terminalInput } from "../src/lib/terminalInput";
import { parseProfile } from "../src/components/ConsoleTools";

test("failed input blocks queued Enter and requires acknowledgement", async () => {
  const first = Promise.withResolvers();
  const write = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
  const failed = vi.fn();
  const input = terminalInput(() => "pty", write, failed);
  input.send("echo");
  input.send(" hello");
  input.send("\r");
  expect(input.ready()).toBe(false);
  first.reject(new Error("disconnect"));
  await Promise.resolve();
  expect(failed).toHaveBeenCalledOnce();
  expect(input.send("x")).toBe(false);
  expect(write).toHaveBeenCalledTimes(1);
  input.reset();
  input.send("new");
  expect(write).toHaveBeenLastCalledWith("pty", "new");
});

test("reconnect isolates late errors and coalesces input in order", async () => {
  let id = "old";
  const first = Promise.withResolvers();
  const write = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
  const failed = vi.fn();
  const input = terminalInput(() => id, write, failed);
  input.send("one");
  input.send("stale");
  id = "new";
  input.send("a");
  input.send("b");
  input.send("c");
  first.reject(new Error("old"));
  await Promise.resolve();
  await Promise.resolve();
  expect(write.mock.calls).toEqual([["old","one"],["new","a"],["new","bc"]]);
  expect(input.ready()).toBe(true);
  expect(failed).not.toHaveBeenCalled();
});

test("corrupt appearance settings preserve compatible preferences", () => {
  expect(parseProfile('{"scheme":"constructor","spacing":-30,"cursor":"bad","blink":true,"padding":8}'))
    .toMatchObject({scheme:"auto",spacing:0,cursor:"block",blink:true,padding:8});
});
