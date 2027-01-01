import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AcceleratorPanel } from "../src/components/AcceleratorPanel";
import { invoke } from "../src/lib/platform";

vi.mock("../src/lib/platform", () => ({ invoke: vi.fn() }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const chips = Array.from({ length: 8 }, (_, i) => ({
  id: i + ".0", name: "910B", health: "OK", util: 50, power: 200, temp: 60,
  memoryUsed: 32768, memoryTotal: 65536, hbm: true,
}));
const show = (cards = chips) => render(<AcceleratorPanel kind="NPU" chips={cards} history={{}} times={[]}
  sessionId="ssh" threshold={95} />);
const click = name => fireEvent.click(screen.getByRole("button", { name }));

test("eight chips start collapsed, allow individual and bulk expansion without querying processes", () => {
  show();
  expect(screen.getByText("256 / 512 GB")).toBeTruthy();
  expect(screen.getAllByRole("button", { expanded: false })).toHaveLength(8);
  click("NPU 2.0 910B");
  expect(screen.getAllByRole("button", { expanded: true })).toHaveLength(1);
  click("全部展开");
  expect(screen.getAllByRole("button", { expanded: true })).toHaveLength(8);
  click("全部收起");
  expect(screen.getAllByRole("button", { expanded: false })).toHaveLength(8);
  expect(invoke).not.toHaveBeenCalled();
});

test("invalid NPU counters cannot inflate the total or show negative available memory", () => {
  show([chips[0], { ...chips[1], memoryUsed: 70000 }, { ...chips[2], memoryUsed: -1 }]);
  expect(screen.getByText("32 / 64 GB")).toBeTruthy();
  expect(screen.getByText("已统计 1/3")).toBeTruthy();
  expect(screen.queryByText("107%")).toBeNull();
});

test("unknown and DDR readings do not inflate HBM capacity", () => {
  show([chips[0], { ...chips[1], memoryUsed: null }, { ...chips[2], hbm: false, health: "Warning" }]);
  expect(screen.getByText("32 / 64 GB")).toBeTruthy();
  expect(screen.getByText("已统计 1/3")).toBeTruthy();
  expect(screen.getByText("Warning")).toBeTruthy();
});

test("process requests are manual, filterable and distinguish errors from empty responses", async () => {
  HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
  HTMLDialogElement.prototype.close ??= function () { this.open = false; };
  invoke.mockResolvedValueOnce([
    { chipId: "1.0", pid: 123, name: "worker", memoryMb: 60 },
    { chipId: "2.0", pid: 124, name: "python", memoryMb: null },
  ]).mockRejectedValueOnce(new Error()).mockResolvedValueOnce([]);
  show();
  click("NPU 进程");
  expect(await screen.findByText("worker")).toBeTruthy();
  expect(invoke).toHaveBeenCalledWith("list_npu_processes", { sessionId: "ssh" });
  fireEvent.change(screen.getByLabelText("选择芯片"), { target: { value: "2.0" } });
  expect(screen.queryByText("worker")).toBeNull();
  expect(screen.getByText("python")).toBeTruthy();
  click("刷新");
  expect(await screen.findByText(/读取失败/)).toBeTruthy();
  click("刷新");
  expect(await screen.findByText("暂无 NPU 进程")).toBeTruthy();
});

const gpus = Array.from({ length: 8 }, (_, index) => ({
  index, name: "H100", util: 83, temp: 62, vramUsed: 48, vramTotal: 80, power: 510, fan: 36,
}));
const showGpu = (cards = gpus, extended = true) => render(<AcceleratorPanel kind="GPU" chips={cards} extended={extended}
  history={{}} times={[]} sessionId="gpu-host" threshold={95} />);

test("NVIDIA shares collapse behavior, totals GB and retains optional driver details", () => {
  showGpu();
  expect(screen.getByText("384 / 640 GB")).toBeTruthy();
  expect(screen.getByText("可用 256 GB")).toBeTruthy();
  expect(screen.getAllByRole("button", { expanded: false })).toHaveLength(8);
  click("GPU 7 H100");
  expect(screen.getByText("510 W")).toBeTruthy();
  expect(screen.getByText("风扇 36%")).toBeTruthy();
  click("全部展开");
  expect(screen.getAllByRole("button", { expanded: true })).toHaveLength(8);
  click("全部收起");
  expect(screen.queryByText("510 W")).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
});

test("unknown capacity and missing readings are excluded and optional details stay hidden", () => {
  showGpu([gpus[2], { ...gpus[7], vramUsed: null }, { ...gpus[4], vramTotal: 0 }], false);
  expect(screen.getByText("已统计 1/3")).toBeTruthy();
  expect(screen.getByText("48 / 80 GB")).toBeTruthy();
  click("GPU 2 H100");
  expect(screen.queryByText("510 W")).toBeNull();
});

test("GPU processes use driver IDs and retain the user, command and MB values", async () => {
  HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
  HTMLDialogElement.prototype.close ??= function () { this.open = false; };
  invoke.mockResolvedValueOnce([
    { gpuIndex: 2, pid: 101, user: "alice", command: "train", usedMemory: 32768 },
    { gpuIndex: 7, pid: 102, user: "bob", command: "serve", usedMemory: 4096 },
  ]).mockRejectedValueOnce(new Error()).mockResolvedValueOnce([]);
  showGpu([gpus[2], gpus[7]]);
  click("GPU 进程");
  expect(await screen.findByText("alice")).toBeTruthy();
  expect(invoke).toHaveBeenCalledWith("list_gpu_processes", { sessionId: "gpu-host" });
  fireEvent.change(screen.getByLabelText("选择显卡"), { target: { value: "7" } });
  expect(screen.queryByText("alice")).toBeNull();
  expect(screen.getByText("bob")).toBeTruthy();
  expect(screen.getByText("serve")).toBeTruthy();
  expect(screen.getByText("4096")).toBeTruthy();
  click("刷新");
  expect(await screen.findByText(/读取失败/)).toBeTruthy();
  click("刷新");
  expect(await screen.findByText("暂无 GPU 计算进程")).toBeTruthy();
});

test("aggregate readings and expanded chips are scoped to one host", () => {
  const view = id => <AcceleratorPanel hostId={id} kind="NPU" chips={chips} history={{}} times={[]} sessionId="ssh" threshold={95} />;
  const first = render(view("one"));
  expect(screen.getByText("1600 W")).toBeTruthy();
  click("NPU 1.0 910B");
  first.unmount();
  const second = render(view("two"));
  expect(screen.getAllByRole("button", { expanded: false })).toHaveLength(8);
  second.unmount();
  render(view("one"));
  expect(screen.getByRole("button", { expanded: true }).textContent).toContain("1.0");
});

test("collapsed accelerator summaries keep per-device readings and peak IDs", () => {
  const cards = [{ ...gpus[2], util: 0 }, { ...gpus[7], util: 84 }];
  const props = { kind: "GPU", chips: cards, extended: false, times: [], history: {}, sessionId: "x", threshold: 95 };
  const { container, rerender } = render(<AcceleratorPanel {...props} />);
  expect(screen.getByText("84% · #7")).toBeTruthy();
  expect(container.querySelectorAll("button.accelerator-row .metric-bar")).toHaveLength(4);
  rerender(<AcceleratorPanel {...props} compact />);
  expect(container.querySelectorAll(".chip-mini-pair i")).toHaveLength(4);
  expect(screen.getByText(/平均利用率 42%/)).toBeTruthy();
  expect(screen.getByText(/显存 60%/)).toBeTruthy();
  rerender(<AcceleratorPanel {...props} kind="NPU" chips={chips} compact />);
  expect(container.querySelectorAll(".chip-mini-pair")).toHaveLength(8);
  expect(invoke).not.toHaveBeenCalled();
});
