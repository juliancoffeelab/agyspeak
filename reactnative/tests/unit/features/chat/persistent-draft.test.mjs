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
// Nothing is sent from them.
const noneHeld = () => null;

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
    noneHeld,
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

test("while its chat holds a message the draft takes no edit, and shows what the write left", async () => {
  const writes = [];
  let held = null;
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
    () => held,
  );
  try {
    draft.edit("original edited");
    await draft.flush();
    held = "text";
    draft.changed();
    assert.equal(draft.sending, true);
    assert.equal(draft.editable, false);
    assert.equal(draft.summary, null, "the message isn't the draft's");
    draft.edit("typed meanwhile");
    assert.equal(draft.value.text, "original edited");
    assert.equal(draft.unsaved, false);
    assert.deepEqual(await draft.addPhotos([]), {
      ok: false,
      error: { kind: "sending" },
    });
    draft.show({ text: "left", photos: [], recording: null });
    held = null;
    draft.changed();
    assert.equal(draft.sending, false);
    assert.equal(draft.value.text, "left");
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
    noneHeld,
  );
  draft.edit("kept");
  const failed = await draft.flush();
  assert.equal(failed.ok, false);
  assert.equal(failed.error.length, 1);
  assert.equal(failed.error[0].operation, "save");
  assert.match(failed.error[0].cause.message, /disk/);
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
    snapshot.open.draft.edit("New chat draft");
    assert.equal(controller.state.getState(), snapshot);
    assert.equal(await controller.flushDrafts(), true);
    assert.deepEqual(
      (await savedChats(store)).map((chat) => chat.id),
      ["existing"],
    );
    assert.equal(await controller.select("existing"), true);
    assert.equal(controller.state.getState().open.draft.value.text, "");
    controller.state.getState().open.draft.edit("Existing draft");
    await controller.select(null);
    assert.equal(
      controller.state.getState().open.draft.value.text,
      "New chat draft",
    );
    await controller.select("existing");
    assert.equal(
      controller.state.getState().open.draft.value.text,
      "Existing draft",
    );
    await controller.remove("existing");
    assert.equal(await store.readDraft("existing"), "");
    await store.saveDraft("existing", "late");
    assert.equal(await store.readDraft("existing"), "");
    assert.equal(
      controller.state.getState().open.draft.value.text,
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
        const draft = controller.state.getState().open.draft;
        draft.edit("typed");
        await draft.flush();
        const sending =
          kind === "text"
            ? controller.state.getState().open.send()
            : sendAudio(controller, {
                data: "UklGRg==",
                format: "wav",
                durationMillis: null,
                levels: null,
              });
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
          controller.state.getState().open.view.getState().chat.phase.kind;
        if (outcome === "rollback") {
          assert.equal(phase(), "unsaved");
          assert.equal(result, null, "the send waits for its message");
          assert.deepEqual(await savedChats(store), []);
          assert.equal(await store.readDraft("chat"), "typed");
          assert.equal(
            controller.state.getState().open.command({ kind: "save-again" }),
            null,
          );
        }
        assert.equal(await sending, "saved");
        assert.equal(draft.sending, false);
        assert.equal(
          controller.state.getState().open.draft,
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
    const draft = controller.state.getState().open.draft;
    draft.edit("text for later");
    await draft.flush();
    await sendAudio(controller, {
      data: "UklGRg==",
      format: "wav",
      durationMillis: null,
      levels: null,
    });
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
    const draft = controller.state.getState().open.draft;
    draft.edit("still here");
    failRead();
    assert.equal(await controller.select(null), false);
    assert.ok(controller.state.getState().openFailure.error instanceof Error);
    assert.equal(controller.state.getState().open.draft, draft);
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
    const draft = controller.state.getState().open.draft;
    draft.edit("unsaved scratch");
    store.saveDraft = async () => {
      throw new Error("disk");
    };
    assert.equal(await controller.select("existing"), true);
    let state = controller.state.getState();
    assert.equal(told.at(-1)?.kind, "failure");
    assert.match(told.at(-1)?.message, /typing in that chat/);
    assert.equal(told.at(-1)?.cause.message, "disk");
    assert.equal(state.open.view.getState().id, "existing");
    store.saveDraft = save;
    assert.equal(await controller.select(null), true);
    state = controller.state.getState();
    assert.equal(state.open.draft, draft, "returning reuses the kept draft");
    assert.equal(state.open.draft.value.text, "unsaved scratch");
    state.open.draft.edit("unsaved scratch, edited");
    assert.equal(await controller.flushDrafts(), true);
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
