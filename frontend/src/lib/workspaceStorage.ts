import type { Connection } from "./types";

export function workspaceStorageKey(connection: Connection) {
  return JSON.stringify([connection.id, connection.host, connection.port, connection.username, connection.proxyJump ?? ""]);
}
