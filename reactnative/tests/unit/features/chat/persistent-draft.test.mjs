import assert from "node:assert/strict";
import test from "node:test";
import { PersistentDraft } from "../../../../src/features/chat/runtime/PersistentDraft.ts";
import {
  connect,
  workspace,
  appendTurn,
  savedChats,
  replies,
  tick,
  sendAudio,
  say,
} from "../../../helpers/sqlite.mjs";

// These drafts hold text only.
const noPhotos = { initial: [], add: async () => [], remove: async () => [] };
const noRecording = { initial: null, remove: async () => {} };
const unsent = {
  send: async () => assert.fail("nothing is sent"),
  sendRecording: async () => assert.fail("nothing is sent"),
};

test("typing saves once it pauses; explicit flush persists the latest text without trimming", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writes = [];
  const draft = new PersistentDraft(
    1,
    "chat",
    "",
    async (text) => {
      writes.push(text);
    },
    () => assert.fail("write failed"),
    noPhotos,
    noRecording,
    unsent,
  );
  try {
    // Each edit restarts the wait: one write, 400 ms after the last.
    draft.edit("a");
    t.mock.timers.tick(399);
    draft.edit("ab");
    t.mock.timers.tick(399);
    draft.edit("  ab\n");
    t.mock.timers.tick(399);
    assert.deepEqual(writes, []);
    t.mock.timers.tick(1);
    assert.deepEqual(writes, ["  ab\n"]);
    t.mock.timers.tick(10_000);
    assert.deepEqual(writes, ["  ab\n"]);
    draft.edit("latest");
    void draft.flush();
    assert.deepEqual(writes, ["  ab\n", "latest"]);
    t.mock.timers.tick(10_000);
    assert.equal(writes.length, 2, "flush cancels the pending timer");
  } finally {
    draft.close();
  }
});

test("a send saves the message as the draft first, and the draft takes no edit until it is answered", async () => {
  const writes = [];
  const sent = [];
  let finish;
  const draft = new PersistentDraft(
    1,
    "chat",
    "original",
    async (text) => {
      writes.push(text);
    },
    () => {},
    noPhotos,
    noRecording,
    {
      send: (message) => {
        sent.push(message);
        return new Promise((resolve) => (finish = resolve));
      },
      sendRecording: unsent.sendRecording,
    },
  );
  try {
    draft.edit("original edited");
    const sending = draft.send();
    assert.equal(draft.sending, true);
    assert.equal(await draft.send(), "refused");
    await tick();
    assert.deepEqual(writes, ["original edited"]);
    assert.deepEqual(sent, [{ text: "original edited", photos: [] }]);
    draft.edit("typed meanwhile");
    assert.equal(draft.value.text, "original edited");
    assert.equal(draft.unsaved, false);
    finish({ kind: "refused" });
    assert.equal(await sending, "refused");
    // Refused, it never left the draft, saved as shown.
    assert.equal(draft.sending, false);
    assert.equal(draft.value.text, "original edited");
    assert.deepEqual(writes, ["original edited"]);
  } finally {
    draft.close();
  }
});

test("failed writes retain a dirty draft for retry; closed sessions cannot write late", async () => {
  let fail = true;
  const writes = [];
  const draft = new PersistentDraft(
    1,
    "chat",
    "",
    async (text) => {
      if (fail) throw new Error("disk");
      writes.push(text);
    },
    () => {},
    noPhotos,
    noRecording,
    unsent,
  );
  draft.edit("kept");
  const failed = await draft.flush();
  assert.equal(failed.ok, false);
  assert.equal(failed.error.operation, "save");
  assert.match(failed.error.cause.message, /disk/);
  fail = false;
  await draft.flush();
  draft.close();
  draft.edit("late");
  await draft.flush();
  assert.deepEqual(writes, ["kept"]);
});

test("drafts stay isolated per chat, and a draft alone does not make the new chat a saved one", async () => {
  const { store, sqlite } = connect();
  await store.initialize();
  await appendTurn(store, "existing", "hello", "hi", 1);
  const controller = await workspace({
    store,
    openAt: null,
    reply: replies().reply,
  });
  try {
    const snapshot = controller.state.getState();
    snapshot.draft.edit("New chat draft");
    assert.equal(controller.state.getState(), snapshot);
    await controller.flushDraft();
    assert.deepEqual(
      (await savedChats(store)).map((chat) => chat.id),
      ["existing"],
    );
    assert.equal(await controller.select("existing"), true);
    assert.equal(controller.state.getState().draft.value.text, "");
    controller.state.getState().draft.edit("Existing draft");
    await controller.select(null);
    assert.equal(
      controller.state.getState().draft.value.text,
      "New chat draft",
    );
    await controller.select("existing");
    assert.equal(
      controller.state.getState().draft.value.text,
      "Existing draft",
    );
    await controller.remove("existing");
    assert.equal(await store.readDraft("existing"), "");
    await store.saveDraft("existing", "late");
    assert.equal(await store.readDraft("existing"), "");
    assert.equal(
      controller.state.getState().draft.value.text,
      "New chat draft",
    );
  } finally {
    await controller.dispose();
    sqlite.close();
  }
});

// The new chat's first message is held while it is written. Until the
// write commits the saved draft holds the message, so it survives a failed
// write, and the draft takes no edit and no second send meanwhile.
for (const kind of ["text", "audio"])
  for (const outcome of ["commit", "rollback"])
    test(`a held first ${kind} send keeps the draft as it was until its outcome (${outcome})`, async () => {
      const { store, sqlite, failRead } = connect();
      await store.initialize();
      let release, entered;
      const held = new Promise((resolve) => (release = resolve));
      const writing = new Promise((resolve) => (entered = resolve));
      const writeLog = store.writeLog.bind(store);
      let writes = 0;
      store.writeLog = async (...args) => {
        entered();
        await held;
        if (outcome === "rollback" && writes++ === 0) failRead();
        return writeLog(...args);
      };
      const controller = await workspace({
        store,
        openAt: null,
        reply: replies().reply,
      });
      try {
        const draft = controller.state.getState().draft;
        draft.edit("typed");
        await draft.flush();
        const sending =
          kind === "text"
            ? controller.send()
            : sendAudio(controller, { data: "UklGRg==", format: "wav" });
        let result = null;
        sending.then((value) => (result = value));
        await writing;
        assert.equal(draft.sending, true);
        // A second send and an edit are refused while the first is held.
        assert.equal(await say(controller, "refused"), "refused");
        assert.equal(draft.value.text, "typed");
        assert.equal(await store.readDraft("chat"), "typed");
        release();
        for (let turn = 0; turn < 5; turn++) await tick();
        const phase = () =>
          controller.state.getState().open.getState().chat.phase.kind;
        if (outcome === "rollback") {
          assert.equal(phase(), "unsaved");
          assert.equal(result, null, "the send waits for its message");
          assert.deepEqual(await savedChats(store), []);
          assert.equal(await store.readDraft("chat"), "typed");
          assert.equal(controller.command({ kind: "save-again" }), null);
        }
        assert.equal(await sending, "saved");
        assert.equal(draft.sending, false);
        assert.equal(
          controller.state.getState().draft,
          draft,
          "the first send does not remount the composer",
        );
        const left = kind === "text" ? "" : "typed";
        assert.equal(draft.value.text, left);
        assert.equal(await store.readDraft("chat"), left);
        assert.deepEqual(
          (await savedChats(store)).map((chat) => chat.id),
          ["chat"],
        );
        assert.equal(phase(), "writing");
      } finally {
        await controller.dispose();
        sqlite.close();
      }
    });

test("audio Send keeps a text draft instead of consuming it", async () => {
  const { store, sqlite } = connect();
  await store.initialize();
  const controller = await workspace({
    store,
    openAt: null,
    reply: replies().reply,
  });
  try {
    const draft = controller.state.getState().draft;
    draft.edit("text for later");
    await draft.flush();
    await sendAudio(controller, { data: "UklGRg==", format: "wav" });
    assert.deepEqual(
      (await savedChats(store)).map((chat) => chat.id),
      [draft.chatId],
    );
    assert.equal(draft.value.text, "text for later");
    assert.equal(await store.readDraft(draft.chatId), "text for later");
  } finally {
    await controller.dispose();
    sqlite.close();
  }
});

test("failed navigation keeps the current composer and its persisted text", async () => {
  const { store, sqlite, failRead } = connect();
  await store.initialize();
  const controller = await workspace({
    store,
    openAt: null,
    reply: replies().reply,
  });
  try {
    const draft = controller.state.getState().draft;
    draft.edit("still here");
    failRead();
    assert.equal(await controller.select(null), false);
    assert.ok(controller.state.getState().openFailure.error instanceof Error);
    assert.equal(controller.state.getState().draft, draft);
    assert.equal(draft.suspended, false);
    assert.equal(await store.readDraft(draft.chatId), "still here");
  } finally {
    await controller.dispose();
    sqlite.close();
  }
});

test("a draft whose save fails is kept across navigation and reused on return", async () => {
  const { store, sqlite } = connect();
  await store.initialize();
  await appendTurn(store, "existing", "hello", "hi", 1);
  const told = [];
  const controller = await workspace({
    store,
    openAt: null,
    reply: replies().reply,
    tell: (shown) => told.push(shown),
  });
  const save = store.saveDraft.bind(store);
  try {
    const draft = controller.state.getState().draft;
    draft.edit("unsaved scratch");
    store.saveDraft = async () => {
      throw new Error("disk");
    };
    assert.equal(await controller.select("existing"), true);
    let state = controller.state.getState();
    assert.equal(told.at(-1)?.kind, "failure");
    assert.match(told.at(-1)?.message, /typing in that chat/);
    assert.equal(told.at(-1)?.cause.message, "disk");
    assert.equal(state.open.getState().id, "existing");
    store.saveDraft = save;
    assert.equal(await controller.select(null), true);
    state = controller.state.getState();
    assert.equal(state.draft, draft, "returning reuses the kept draft");
    assert.equal(state.draft.value.text, "unsaved scratch");
    state.draft.edit("unsaved scratch, edited");
    await controller.flushDraft();
    assert.equal(
      await store.readDraft(draft.chatId),
      "unsaved scratch, edited",
    );
  } finally {
    store.saveDraft = save;
    await controller.dispose();
    sqlite.close();
  }
});
