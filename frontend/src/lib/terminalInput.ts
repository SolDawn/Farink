// One pending SSH write per PTY. A rejected write may already have reached
// the shell. Never replay it or let a queued Return submit a partial line.
export function terminalInput(
  current: () => string | null,
  write: (session: string, data: string) => Promise<void>,
  failed: () => void,
) {
  let state: { session: string; pending: string; busy: boolean; blocked: boolean } | undefined;
  const valid = (item: typeof state) => !!item && item === state && current() === item.session;
  function stop(item: NonNullable<typeof state>) {
    item.pending = "";
    if (!valid(item) || item.blocked) return;
    item.blocked = true;
    failed();
  }
  async function drain(item: NonNullable<typeof state>) {
    item.busy = true;
    try {
      while (valid(item) && !item.blocked && item.pending) {
        const data = item.pending;
        item.pending = "";
        await write(item.session, data);
      }
    } catch {
      stop(item);
    } finally {
      item.busy = false;
    }
  }
  return {
    ready: () => !state || !valid(state) || (!state.busy && !state.blocked),
    reset: () => { state = undefined; },
    send(data: string) {
      const session = current();
      if (!session || !data) return false;
      if (!state || state.session !== session) state = { session, pending: "", busy: false, blocked: false };
      if (state.blocked) return false;
      if (state.pending.length + data.length > 4 * 1024 * 1024) {
        stop(state);
        return false;
      }
      state.pending += data;
      if (!state.busy) void drain(state);
      return true;
    },
  };
}
