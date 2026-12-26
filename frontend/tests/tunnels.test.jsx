import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TunnelPanel } from "../src/components/TunnelPanel";
import { invoke } from "../src/lib/platform";

vi.mock("../src/lib/platform", () => ({ hasNativeHost: true, invoke: vi.fn() }));
afterEach(cleanup);

const definition = { id: "tn", name: "web", kind: "local", listenHost: "127.0.0.1", listenPort: 8000,
  destHost: "old", destPort: 80, autoStart: false };

test("an edited destination shows the actual forward until the user applies the new one", async () => {
  const edited = { ...definition, destHost: "new" };
  let status = { id: "tn", state: "running", definition };
  invoke.mockImplementation(async (command) => {
    if (command === "list_tunnels") return [status];
    if (command === "stop_tunnel") status = { ...status, state: "stopped" };
    if (command === "start_tunnel") status = { ...status, state: "running", definition: edited };
    return status;
  });
  render(<TunnelPanel connectionId="demo" workspace={Promise.resolve("ws")} connected
    tunnels={[edited]} active agentForward={false} onNotify={vi.fn()} />);
  const apply = await screen.findByRole("button", { name: "重启并应用" });
  screen.getByText(/old:80/);
  screen.getByText(/新配置.*new:80/);
  expect(invoke.mock.calls.map(([name]) => name)).toEqual(["list_tunnels"]);
  fireEvent.click(apply);
  await waitFor(() => expect(screen.queryByText(/old:80/)).toBeNull());
  expect(invoke.mock.calls.slice(1, 3).map(([name]) => name)).toEqual(["stop_tunnel", "start_tunnel"]);
  expect(screen.queryByText("重启并应用")).toBeNull();
  screen.getByText(/new:80/);
});
