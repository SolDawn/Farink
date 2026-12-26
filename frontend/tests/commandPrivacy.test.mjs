import assert from "node:assert/strict";
import test from "node:test";
import {
  clearCompletionCommands, containsCommandCredential, listCompletionCommands, recordCommand,
  saveCompletionCommand, suggestCommands,
} from "../src/lib/commandHistory.ts";
import { collectBackupPreferences, planSnippetImport, readBackupPreferences, restoreBackupPreferences } from "../src/lib/configBackup.ts";
import { MAX_SNIPPETS, readSnippets, writeSnippets } from "../src/lib/snippets.ts";

test("explicit credentials are distinguished from reusable shell commands", () => {
  const basicAuth = ["demo", "fixture"].join(":");
  const sensitive = [
    "export DEPLOY_TOKEN=fixture",
    "run --api-key 'literal value'",
    "curl -H 'Authorization: Bearer fixture' https://example.test",
    `curl --user '${basicAuth}' https://example.test`,
    `"/usr/bin/curl" -u ${basicAuth} https://example.test`,
    "sudo /usr/bin/sshpass -p fixture ssh host",
    "curl -d '{\"password\":\"fixture\"}' https://example.test",
    "git clone https://demo:fixture@example.test/project",
    "docker build --build-arg=DB_PASSWORD=fixture .",
    "docker login -p fixture",
    "redis-cli -a fixture ping",
    "mysql -pfixture",
    "MYSQL_PWD=fixture mysql -e 'select 1'",
  ];
  for (const command of sensitive) assert.equal(containsCommandCredential(command), true, command);
  const reusable = [
    "ls", "docker compose down", "echo $TOKEN", "ssh -p 2222 host", "mysql -p",
    'run --api-key "$API_KEY"', 'curl -H "Authorization: Bearer $TOKEN" https://example.test',
    "echo http://localhost:8080", "docker login --password-stdin",
    '/usr/bin/curl -u "demo:$PASSWORD" https://example.test',
  ];
  for (const command of reusable) assert.equal(containsCommandCredential(command), false, command);
});

function installStorage() {
  const data = new Map();
  const storage = {
    get length() { return data.size; },
    key: (index) => [...data.keys()][index] ?? null,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => { data.delete(key); },
  };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  globalThis.window = { localStorage: storage };
  return storage;
}

test("learning, loading legacy records and restoring backups all enforce the same boundary", () => {
  const storage = installStorage();
  const hostKey = "demo@example.test:22";
  const credential = "export DEPLOY_TOKEN=fixture";
  const key = "farink.cmdhistory.v1:" + hostKey;
  const old = { command: credential, hostKey, updatedAt: 1 };
  storage.setItem(key, JSON.stringify([old, { ...old, manual: true }, { ...old, command: "ls -l" }]));
  const localSnippet = { id: "private", name: "Demo", command: credential };
  const sharedSnippet = { id: "disk", name: "Disk", command: "df -h" };
  writeSnippets([localSnippet, sharedSnippet]);

  assert.deepEqual(listCompletionCommands().map((item) => item.command), ["ls -l"]);
  assert.ok(!storage.getItem(key).includes("fixture"));
  recordCommand(hostKey, credential);
  recordCommand(hostKey, " ls -a");
  recordCommand(hostKey, "echo $TOKEN");
  recordCommand(hostKey, "echo $TOKEN");
  assert.equal(saveCompletionCommand(credential), false);
  assert.deepEqual(suggestCommands(hostKey, "export DEPLOY"), []);
  assert.deepEqual(suggestCommands(hostKey, "echo $T"), ["echo $TOKEN"]);
  const prefs = collectBackupPreferences();
  assert.ok(!JSON.stringify(prefs).includes("fixture"));
  assert.ok(!prefs.completion.some((item) => item.command === "ls -a"));
  const oldPrefs = {
    ...prefs, completion: [old, { ...old, command: " ls -private" }, { ...old, command: "df -k" }],
    settings: { ...prefs.settings, "farink.snippets": JSON.stringify([
      { ...localSnippet, id: "other" }, { ...sharedSnippet, id: localSnippet.id }, sharedSnippet,
    ]) },
  };
  const backup = readBackupPreferences(JSON.stringify({ version: 1, connections: [], preferences: oldPrefs }));
  restoreBackupPreferences(backup);
  assert.deepEqual(new Set(listCompletionCommands().map((item) => item.command)), new Set(["ls -l", "echo $TOKEN", "df -k"]));
  assert.deepEqual(readSnippets(), [localSnippet, sharedSnippet]);
});

function backupWithCommands(snippets) {
  return readBackupPreferences(JSON.stringify({
    version: 1, connections: [],
    preferences: { settings: { "farink.snippets": JSON.stringify(snippets) }, completion: [] },
  }));
}

test("import merges by ID, preserves local order, and replaces only a reviewed version", () => {
  installStorage();
  const local = { id: "old", name: "Local only", command: "uptime" };
  const before = { id: "edit", name: "Disk", command: "df" };
  const replacement = { id: "edit", name: "Disk usage", command: "df -h" };
  const added = { id: "new", name: "Files", command: "ls -l" };
  writeSnippets([local, before]);
  const backup = backupWithCommands([replacement, added, added]);
  const plan = planSnippetImport(backup.snippets);
  assert.deepEqual(plan.additions, [added]);
  assert.deepEqual(plan.conflicts, [{ local: before, backup: replacement }]);
  assert.deepEqual(readSnippets(), [local, before]);
  restoreBackupPreferences(backup);
  assert.deepEqual(readSnippets(), [local, before, added]);
  const choices = { add: new Set(), replace: new Map([[before.id, before]]) };
  restoreBackupPreferences(backup, choices);
  restoreBackupPreferences(backup, choices);
  assert.deepEqual(readSnippets(), [local, replacement, added]);
  const changed = { ...before, command: "df -i" };
  writeSnippets([local, changed]);
  restoreBackupPreferences(backup, choices);
  assert.deepEqual(readSnippets(), [local, changed]);
  restoreBackupPreferences(backupWithCommands([]));
  assert.deepEqual(readSnippets(), [local, changed]);
  assert.equal(readBackupPreferences("[]"), null);
});

test("a nearly full list can import a selected addition without evicting local commands", () => {
  installStorage();
  const item = (id) => ({ id: String(id), name: String(id), command: "ls" });
  const local = Array.from({ length: MAX_SNIPPETS - 1 }, (_, index) => item(index));
  writeSnippets(local);
  const incoming = [item("first"), item("last")];
  const backup = backupWithCommands(incoming);
  const plan = planSnippetImport(backup.snippets);
  assert.equal(plan.slots, 1);
  assert.deepEqual(plan.additions, incoming);
  restoreBackupPreferences(backup, { add: new Set(["last"]), replace: new Map() });
  assert.deepEqual(readSnippets(), [...local, incoming[1]]);
});

test("a command typed once stays out of the list until it is used again", () => {
  const storage = installStorage();
  const hostKey = "twice@example.test:22";
  recordCommand(hostKey, "gti status");
  assert.deepEqual(suggestCommands(hostKey, "gti"), []);
  assert.equal(listCompletionCommands().some((item) => item.hostKey === hostKey), false);
  recordCommand(hostKey, "gti status");
  assert.deepEqual(suggestCommands(hostKey, "gti"), ["gti status"]);
  assert.ok(!storage.getItem("farink.cmdhistory.pending.v1:" + hostKey).includes("gti status"));
});

test("a reported success learns the command on its first use", () => {
  installStorage();
  const hostKey = "hook@example.test:22";
  recordCommand(hostKey, "docker compose up -d", true);
  assert.deepEqual(suggestCommands(hostKey, "docker compose up"), ["docker compose up -d"]);
});

test("retyping a learned command keeps it at the top of the list", () => {
  installStorage();
  const hostKey = "recent@example.test:22";
  const learned = () => listCompletionCommands()
    .filter((item) => item.hostKey === hostKey)
    .map((item) => item.command);
  recordCommand(hostKey, "git status", true);
  recordCommand(hostKey, "docker ps", true);
  assert.deepEqual(learned(), ["docker ps", "git status"]);
  recordCommand(hostKey, "git status");
  assert.deepEqual(learned(), ["git status", "docker ps"]);
  assert.equal(globalThis.localStorage.getItem("farink.cmdhistory.pending.v1:" + hostKey), null);
});

test("clearing the list also forgets commands seen only once", () => {
  const storage = installStorage();
  const hostKey = "clear@example.test:22";
  recordCommand(hostKey, "kubectl get pods");
  recordCommand(hostKey, "kubectl get pods");
  clearCompletionCommands();
  assert.equal(storage.getItem("farink.cmdhistory.v1:" + hostKey), null);
  assert.equal(storage.getItem("farink.cmdhistory.pending.v1:" + hostKey), null);
  recordCommand(hostKey, "kubectl get pods");
  assert.deepEqual(suggestCommands(hostKey, "kubectl get"), []);
});

test("a failed snippet read cannot replace the local list with defaults during import", () => {
  const storage = installStorage();
  const local = [{ id: "mine", name: "Mine", command: "pwd" }];
  writeSnippets(local);
  const getItem = storage.getItem;
  storage.getItem = () => { throw new Error("storage unavailable"); };
  assert.throws(() => restoreBackupPreferences({
    snippets: [{ id: "new", name: "New", command: "date" }], values: new Map(), completion: [],
  }), /storage unavailable/);
  storage.getItem = getItem;
  assert.deepEqual(readSnippets(), local);
});
