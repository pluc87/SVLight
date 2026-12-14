import { test } from "node:test";
import assert from "node:assert/strict";
import { windowConversations } from "./active-conversations.js";
import { conversationDraft } from "./conversation-draft.js";
import { threadLocked } from "./thread-lock.js";
import { rememberProjects } from "./startup-preferences.js";

test("projects without an agent are remembered across launches", async (context) => {
  const saved = new Map();
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key) => saved.get(key), setItem: (key, value) => saved.set(key, value),
  } });
  context.after(() => {
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else delete globalThis.localStorage;
  });
  await rememberProjects({ startupId: "first", root: "A" }, "main");
  await Promise.all(["B", "C"].map((root) => rememberProjects({ startupId: "first", root }, root)));
  const previous = await rememberProjects({ startupId: "second", root: "C" }, "main");
  assert.deepEqual(previous.sort(), ["A", "B", "C"]);
});

test("session locks are distinguished from unrelated file and history errors", () => {
  for (const reason of ["thread already has an active writer", "Session is locked",
    "Cette session est déjà ouverte dans une autre fenêtre.", "Ce fil Codex est en cours d’utilisation ailleurs."]) {
    assert.equal(threadLocked(new Error(reason)), true);
  }
  assert.equal(threadLocked(new Error("thread not found")), false);
  assert.equal(threadLocked(new Error("database is locked")), false);
});

const scope = () => '["fixture","default"]';
const six = (prefix) => Array.from({ length: 6 }, (_, index) =>
  ({ agent: "codex", id: prefix + index, selected: index === 2 }));

function fixture(disk, window, initial = [], resumeAll = (records) => records) {
  let tabs = initial;
  const controller = windowConversations({
    scope,
    snapshot: () => tabs,
    async resume(records) { tabs = resumeAll(records); },
    async api(route, data) {
      if (route === "conversations/load") return structuredClone(disk.get(window) ?? []);
      disk.set(window, structuredClone(data.records));
    },
  });
  return { controller, get tabs() { return tabs; }, set tabs(value) { tabs = value; } };
}

test("declining agent startup preserves the previous threads for a future launch", async () => {
  const disk = new Map([["A", six("A")]]);
  const declined = fixture(disk, "A", [], () => []);
  await declined.controller.load();
  await declined.controller.checkpoint();
  assert.deepEqual(declined.tabs, []);
  const next = fixture(disk, "A");
  await next.controller.load();
  assert.deepEqual(next.tabs, six("A"));
});

test("two six-tab windows recover separate ordered snapshots after losing their JS state", async () => {
  for (const order of [["A", "B"], ["B", "A"]]) {
    const disk = new Map();
    const windows = order.map((name) => fixture(disk, name, six(name)));
    for (const { controller } of windows) controller.track();
    for (const { controller } of windows) await controller.checkpoint();
    const restored = order.map((name) => fixture(disk, name));
    await Promise.all(restored.map(({ controller }) => controller.load()));
    assert.deepEqual(restored[0].tabs, six(order[0]));
    assert.deepEqual(restored[1].tabs, six(order[1]));
  }
});

test("failed and paused restores retain their position until explicitly forgotten", async () => {
  const withFailure = (records) => records.filter(({ id }) => id !== "A1" && id !== "A4");
  const disk = new Map([["A", six("A")]]);
  const first = fixture(disk, "A", [], withFailure);
  await first.controller.load();
  assert.deepEqual(disk.get("A"), six("A"));
  await first.controller.forget({ agent: "codex", id: "A1" });
  first.tabs = first.tabs.filter(({ id }) => id !== "A0");
  await first.controller.forget({ agent: "codex", id: "A0" });

  const restored = fixture(disk, "A");
  await restored.controller.load();
  assert.deepEqual(restored.tabs, six("A").slice(2));
});

test("a delayed checkpoint cannot overwrite a later close", async () => {
  let complete;
  let begin;
  const started = new Promise((resolve) => { begin = resolve; });
  let tabs = six("A");
  const saves = [];
  const controller = windowConversations({
    scope, snapshot: () => tabs, resume() {},
    async api(route, { records, scope: savedScope }) {
      assert.equal(route, "conversations/save");
      assert.equal(savedScope, scope());
      if (!saves.length) await new Promise((resolve) => { complete = resolve; begin(); });
      saves.push(records);
    },
  });
  controller.track();
  await started;
  tabs = tabs.slice(1);
  const closed = controller.forget({ agent: "codex", id: "A0" });
  complete();
  await closed;
  assert.deepEqual(saves, [six("A"), six("A").slice(1)]);
});

test("forgetting a missing thread during restoration keeps it out of the checkpoint", async () => {
  let release;
  let paused;
  let saved;
  const started = new Promise((resolve) => { paused = resolve; });
  const controller = windowConversations({
    scope, snapshot: () => [],
    async resume() { await new Promise((resolve) => { release = resolve; paused(); }); },
    async api(route, body) {
      if (route === "conversations/load") return six("A");
      saved = body.records;
    },
  });
  const restore = controller.load();
  await started;
  const forgotten = controller.forget({ agent: "codex", id: "A1" });
  release();
  await Promise.all([restore, forgotten]);
  assert.deepEqual(saved, six("A").filter(({ id }) => id !== "A1"));
});

function mockStorage() {
  const data = new Map();
  return {
    get length() { return data.size; },
    key: (index) => [...data.keys()][index],
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: (key) => data.delete(key),
  };
}

function composer(storage, customScope = scope) {
  const prompt = new EventTarget();
  const errors = [];
  prompt.value = "";
  const draft = conversationDraft({ agent: "codex", scope: customScope, prompt, report: (error) => errors.push(error), storage });
  return {
    prompt, draft, errors,
    select(id) { prompt.value = draft.activate(id); },
    type(text) { prompt.value = text; prompt.dispatchEvent(new Event("input")); },
  };
}

test("first launch can suspend a composer before it has a thread", () => {
  const storage = mockStorage();
  const fresh = composer(storage);
  fresh.select(undefined);
  assert.equal(fresh.prompt.value, "");
  assert.equal(fresh.draft.missingAttachment(), undefined);
  assert.equal(storage.length, 0);
});

test("a folder without conversations can alternate between a new and a suspended composer", () => {
  const storage = mockStorage();
  const empty = composer(storage);
  assert.equal(empty.draft.activate(null, "texte en mémoire"), "texte en mémoire");
  empty.select(undefined);
  empty.select(undefined);
  assert.equal(empty.prompt.value, "");
  assert.equal(storage.length, 0);
});

test("closing the last thread keeps its draft and lets the composer suspend again", () => {
  const storage = mockStorage();
  const open = composer(storage);
  open.select("last-thread");
  open.type("brouillon du dernier fil");
  open.select(undefined);
  open.select(undefined);
  assert.equal(open.prompt.value, "");
  assert.equal(storage.length, 1);
  open.select("last-thread");
  assert.equal(open.prompt.value, "brouillon du dernier fil");
});

test("changing profiles with no selected thread clears the binding without mixing drafts", () => {
  const storage = mockStorage();
  let profile = "first";
  const open = composer(storage, () => JSON.stringify(["fixture", profile]));
  open.select("same-thread");
  open.type("premier profil");
  open.select(undefined);

  profile = "second";
  open.select(undefined);
  open.select("same-thread");
  assert.equal(open.prompt.value, "");
  open.type("second profil");
  open.select(undefined);

  profile = "first";
  open.select("same-thread");
  assert.equal(open.prompt.value, "premier profil");
  assert.equal(storage.length, 2);
});

test("drafts and image references survive restart with profile and thread isolation", () => {
  const storage = mockStorage();
  const original = composer(storage);
  original.select("fictitious-thread");
  original.type("texte jamais envoyé");
  original.draft.attach({ name: "fixture.png", type: "image/png", data: "pixels" });
  assert.equal(original.draft.canSend("live attachment"), true);
  assert.ok(!storage.getItem(storage.key(0)).includes("pixels"));

  const restored = composer(storage);
  restored.select("other-thread");
  assert.equal(restored.prompt.value, "");
  assert.equal(restored.draft.missingAttachment(), undefined);
  restored.select("fictitious-thread");
  assert.equal(restored.prompt.value, "texte jamais envoyé");
  assert.deepEqual(restored.draft.missingAttachment(), { name: "fixture.png", type: "image/png" });
  assert.equal(restored.draft.canSend("unrelated image"), false);
  restored.draft.clearAttachment();
  assert.equal(restored.draft.canSend(), true);

  const otherProfile = composer(storage, () => '["fixture","other-account"]');
  otherProfile.select("fictitious-thread");
  assert.equal(otherProfile.prompt.value, "");
  restored.type("");
  assert.equal(storage.length, 0);
});

test("an oversized draft leaves the last saved value intact and reports the failure", () => {
  const storage = mockStorage();
  const open = composer(storage);
  open.select("fictitious-thread");
  open.type("dernier brouillon sauvegardé");
  open.type("x".repeat(16_385));
  assert.equal(open.errors.length, 1);
  const reopened = composer(storage);
  reopened.select("fictitious-thread");
  assert.equal(reopened.prompt.value, "dernier brouillon sauvegardé");
});
