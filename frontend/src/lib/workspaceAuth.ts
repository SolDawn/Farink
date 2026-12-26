import { tr } from "./i18n.ts";
import { Channel, invoke } from "./platform";
import { formatSshEndpoint } from "./sshAddress";
import type { Connection, OpenSessionResponse, SessionEvent } from "./types";

export function connectionAddress(connection: Connection) {
  return `${connection.username}@${formatSshEndpoint(connection.host, connection.port)}`;
}

export function sameDestination(a: Connection, b: Connection) {
  return a.username === b.username && a.host === b.host && a.port === b.port &&
    (a.proxyJump ?? "") === (b.proxyJump ?? "");
}

export interface CredentialChallenge {
  address: string;
  kind: string;
  hop: boolean;
  rejected: boolean;
  target: string;
}

// Serialize writes for one saved profile, including an editor clearing the old
// credential when a profile is reassigned while a workspace is reconnecting.
const credentialWrites = new Map<string, Promise<void>>();

function queueCredential<T>(id: string, run: () => Promise<T>) {
  const result = (credentialWrites.get(id) ?? Promise.resolve()).then(run);
  const done = result.then(() => {}, () => {});
  credentialWrites.set(id, done);
  void done.then(() => { if (credentialWrites.get(id) === done) credentialWrites.delete(id); });
  return result;
}

export function updateCredential(connectionId: string, secret: string | null, workspaceId?: string) {
  return queueCredential(connectionId, async () => {
    if (workspaceId && !await invoke<boolean>("workspace_credential_current", { workspaceId, connectionId })) {
      throw new Error(tr("连接配置已更改，凭据仅用于当前会话"));
    }
    if (secret === null) await invoke("delete_secret", { connectionId });
    else await invoke("save_secret", { connectionId, secret });
  });
}

export function reassignCredential<T>(connectionId: string, saveProfile: () => Promise<T>) {
  return queueCredential(connectionId, async () => {
    const old = await invoke<string | null>("get_secret", { connectionId });
    if (old === null) return saveProfile();
    await invoke("delete_secret", { connectionId });
    try {
      return await saveProfile();
    } catch (error) {
      await invoke("save_secret", { connectionId, secret: old });
      throw error;
    }
  });
}

export class WorkspaceAuth {
  private jumps = new Map<string, string>();
  private pending = new Map<string, string>();
  private revision = 0;

  constructor(public connection: Connection, private secret?: string) {}

  answer(challenge: CredentialChallenge, value: string, remember: boolean) {
    if (challenge.hop) this.jumps.set(challenge.target, value);
    else this.secret = value;
    if (remember) this.pending.set(challenge.target, value);
    else this.pending.delete(challenge.target);
    this.revision++;
  }

  async open(
    args: { workspaceId: string; cols: number; rows: number; initialDirectory?: string; tmuxName?: string; onEvent: Channel<SessionEvent> },
    onSaveError: (error: unknown) => void,
    active: () => boolean,
  ) {
    const revision = this.revision;
    const response = await invoke<OpenSessionResponse>("open_session", {
      ...args, secret: this.secret ?? null, jumpSecrets: Object.fromEntries(this.jumps),
    });
    if (response.status === "secretRequired") {
      const challenge: CredentialChallenge = {
        kind: response.kind ?? "password",
        target: response.target ?? this.connection.id,
        address: response.address ?? response.target ?? connectionAddress(this.connection),
        hop: Boolean(response.target),
        rejected: Boolean(response.target ? this.jumps.has(response.target) : this.secret),
      };
      return { challenge, revision };
    }
    if (!response.session?.id || !response.session.transportId) throw new Error(tr("无法创建终端会话"));
    if (active() && revision === this.revision) {
      for (const [id, value] of this.pending) void updateCredential(id, value, args.workspaceId).catch(onSaveError);
      this.pending.clear();
    }
    return { session: response.session };
  }

  isCurrent(revision: number) { return revision === this.revision; }
}
