import { useEffect, useRef, useState } from "react";
import type { DirectoryTransfer } from "../components/DirectoryTransfers";
import type { DirListing, FsEntry } from "./types";
import { errorMessage } from "./error";
import { invoke } from "./platform";

function parent(path: string) {
  return path === "/" ? null : path.slice(0, path.lastIndexOf("/")) || "/";
}

export function useRemotePicker(request: DirectoryTransfer | null, sessionId: string | null) {
  const [listing, setListing] = useState<DirListing | null>(null);
  const [selected, setSelected] = useState<FsEntry[]>([]);
  const [selectionOnly, setSelectionOnly] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const sequence = useRef(0);

  const browse = async (path: string) => {
    if (!sessionId || !path) return;
    const id = ++sequence.current;
    setLoading(true);
    setError("");
    try {
      const result = await invoke<DirListing>("list_remote_dir", { sessionId, path, resolvePath: true });
      if (sequence.current !== id) return;
      setListing(result);
      setSelected([]);
      setSelectionOnly(false);
    } catch (reason) {
      if (sequence.current === id) setError(errorMessage(reason));
    } finally {
      if (sequence.current === id) setLoading(false);
    }
  };

  useEffect(() => {
    setError("");
    setLoading(false);
    setSelected([]);
    setListing(null);
    setSelectionOnly(false);
    if (!request || !sessionId) return;
    if (request.direction === "up") {
      setListing({ path: request.path, entries: [], parent: parent(request.path) });
      void browse(request.path);
    } else {
      // Downloading a known path need not require listing its parent.
      const path = parent(request.items[0]?.path ?? "/") ?? "/";
      setSelected(request.items);
      setListing({ path, parent: parent(path), entries: request.items });
      setSelectionOnly(true);
    }
    return () => { sequence.current++; };
  }, [request, sessionId]);

  return { listing, selected, setSelected, loading, error, browse, selectionOnly };
}
