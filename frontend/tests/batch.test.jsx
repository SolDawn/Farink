import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CommandBroadcast } from "../src/components/CommandBroadcast";
import { ConnectionBatch } from "../src/components/ConnectionBatch";

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(cleanup);

const click = (name) => fireEvent.click(screen.getByRole("button", { name }));

test.each([true, false])("broadcast checks selected session identities again, changed=%s", async (changed) => {
  const targets = [1, 2, 3].map((id) => ({
    id, title: "tab " + id, session: "session " + id,
    control: { promptSession: vi.fn(() => "session " + id), run: vi.fn(async () => {}) },
  }));
  const onClose = vi.fn();
  render(<CommandBroadcast host="test" targets={targets} onClose={onClose} onNotify={vi.fn()} />);
  const choices = screen.getAllByRole("checkbox");
  fireEvent.click(choices[0]);
  fireEvent.click(choices[2]);
  fireEvent.change(screen.getByLabelText("单行命令"), { target: { value: "pwd" } });
  click("核对命令与终端");
  expect(targets.every(({ control }) => !control.run.mock.calls.length)).toBe(true);
  if (changed) targets[2].control.promptSession.mockReturnValue("replacement");
  click("确认发送到 2 个终端");
  if (changed) {
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(targets.every(({ control }) => !control.run.mock.calls.length)).toBe(true);
  } else {
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(targets[0].control.run).toHaveBeenCalledWith("pwd", false);
    expect(targets[1].control.run).not.toHaveBeenCalled();
    expect(targets[2].control.run).toHaveBeenCalledWith("pwd", false);
  }
});

test("bulk removal requires a second confirmation and only keeps failures selected", async () => {
  const items = ["A", "B"].map((name) => ({ id: name, name, username: "demo", host: "host", port: 22, group: "original" }));
  const onApply = vi.fn(async (item) => { if (item.name === "B") throw new Error("in use"); });
  render(<ConnectionBatch items={items} groups={[]} onApply={onApply} onClose={vi.fn()} />);
  click("全选");
  click("移除…");
  expect(onApply).not.toHaveBeenCalled();
  click("确认移除 2 项");
  expect(await screen.findByText(/in use/)).toBeTruthy();
  expect(onApply.mock.calls).toEqual([[items[0], null], [items[1], null]]);
  expect(screen.getAllByRole("checkbox").map((box) => box.checked)).toEqual([false, true]);
});
