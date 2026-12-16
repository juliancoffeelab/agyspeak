import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appendTurn,
  connect,
  openChat,
  readLatest,
  replies,
  startAt,
  tick,
  workspace as startWorkspace,
  sendAudio,
  say,
} from "../../../helpers/sqlite.mjs";
import { NOT_CONNECTED } from "../../../../src/features/chat/runtime/chatRuntime.ts";
import {
  UNSAVED,
  refusal,
  testExports as machineTests,
} from "../../../../src/features/chat/runtime/machine.ts";
import { completeReply } from "../../../../src/providers/openrouter/transport.ts";
import {
  CONTEXT_FLOOR,
  RECORDING_TOO_LONG,
  chatBudget,
  messageEstimate,
} from "../../../../src/features/chat/runtime/compaction.ts";

const { MODEL_IN_USE, NOTHING_RUNNING, REASONING_IN_USE } = machineTests;

// A chat's workspace against real SQLite, with a reply port the test
// answers by hand.
async function setup(options = {}) {
  const { store, sqlite, failRead } = connect();
  await store.initialize();
  const port = replies();
  // What the workspace told, oldest first.
  const told = [];
  const opened = await startWorkspace({
    store,
    openAt: null,
    reply: port.reply,
    tell: (shown) => told.push(shown),
    ...options,
  });
  return { store, sqlite, failRead, told, ...port, workspace: opened };
}
const saved = async (store, id = "chat") => (await startAt(store, id)).log;
const shape = (log) =>
  log.map((entry) =>
    entry.kind === "reply"
      ? [entry.kind, entry.status, entry.text]
      : [entry.kind, entry.text ?? null],
  );

test("a message is saved before its request; a failed reply is last, and a retry replaces it", async () => {
  const { store, sqlite, requests, workspace } = await setup();
  try {
    const sending = say(workspace, "Hello");
    assert.equal(requests.length, 0, "the request waits for the write");
    assert.equal(await sending, "saved");
    await tick();
    // While its reply is written, it is saved as one the app closed on.
    assert.deepEqual(shape(await saved(store)), [
      ["user", "Hello"],
      ["reply", "failed", ""],
    ]);
    assert.equal((await saved(store))[1].ending, "closed");
    assert.equal(requests.length, 1);
    requests[0].onText("Hal");
    requests[0].fail(new Error("Offline"));
    await tick();
    assert.equal(openChat(workspace).phase.kind, "failed");
    assert.deepEqual(shape(await saved(store)), [
      ["user", "Hello"],
      ["reply", "failed", "Hal"],
    ]);
    // The entry keeps how it ended; what was thrown stays in the phase.
    const failed = (await saved(store))[1];
    assert.equal(failed.ending, "request-failed");
    assert.equal(failed.providerMessage, null);
    assert.equal(openChat(workspace).phase.fault.cause.message, "Offline");
    assert.equal(requests.length, 1, "there is no automatic retry");
    assert.equal(
      workspace.state.getState().open.command({ kind: "retry" }),
      null,
    );
    await tick();
    assert.deepEqual(shape(await saved(store)), [
      ["user", "Hello"],
      ["reply", "failed", ""],
    ]);
    requests[1].answer("Hi!", "actual/model");
    await tick();
    const log = await saved(store);
    assert.deepEqual(shape(log), [
      ["user", "Hello"],
      ["reply", "complete", "Hi!"],
    ]);
    assert.equal(log[1].model, "actual/model");
    // A finished reply is asked again in its place, too.
    assert.equal(
      workspace.state.getState().open.command({ kind: "retry" }),
      null,
    );
    await tick();
    requests[2].answer("Hi again!");
    await tick();
    assert.deepEqual(shape(await saved(store)), [
      ["user", "Hello"],
      ["reply", "complete", "Hi again!"],
    ]);
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

test("a reply that throws something that isn't an Error fails as a bug, to retry or discard", async () => {
  const { sqlite, requests, workspace } = await setup();
  try {
    assert.equal(await say(workspace, "Hello"), "saved");
    await tick();
    requests[0].fail("not an error");
    await tick();
    const { phase } = openChat(workspace);
    assert.equal(phase.kind, "failed");
    assert.equal(phase.fault.cause.message, "Only an Error is thrown.");
    assert.equal(phase.fault.cause.cause, "not an error");
    assert.equal(
      workspace.state.getState().open.command({ kind: "retry" }),
      null,
    );
    await tick();
    requests[1].answer("Hi!");
    await tick();
    assert.equal(openChat(workspace).log.at(-1).text, "Hi!");
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

test("Stop reaches only the open chat; a stopped reply keeps what it wrote and late results are ignored", async () => {
  const { store, sqlite, requests, workspace } = await setup();
  try {
    await say(workspace, "Wait");
    await tick();
    requests[0].onText("Part");
    assert.equal(await workspace.select(null), true);
    assert.deepEqual(workspace.state.getState().running, ["chat"]);
    assert.equal(
      workspace.state.getState().open.command({ kind: "stop" }),
      NOTHING_RUNNING,
    );
    assert.equal(requests[0].signal.aborted, false);
    await workspace.select("chat");
    assert.equal(
      workspace.state.getState().open.command({ kind: "stop" }),
      null,
    );
    assert.equal(requests[0].signal.aborted, true);
    requests[0].onText("Part and late");
    requests[0].answer("Too late");
    await tick();
    const log = await saved(store);
    assert.deepEqual(shape(log), [
      ["user", "Wait"],
      ["reply", "stopped", "Part"],
    ]);
    assert.equal(log[1].ending, "stopped");
    assert.deepEqual(workspace.state.getState().running, []);
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

test("a delete whose store throws something that isn't an Error fails as a bug, and leaves the workspace free and the draft editable", async () => {
  const { store, sqlite, told, workspace } = await setup();
  try {
    const draft = workspace.state.getState().open.draft;
    store.remove = async () => {
      throw "not an error";
    };
    assert.equal(await workspace.remove(draft.chatId), false);
    const { cause } = told.at(-1);
    assert.equal(cause.message, "Only an Error is thrown.");
    assert.equal(cause.cause, "not an error");
    assert.equal(workspace.state.getState().busy, false);
    assert.equal(draft.suspended, false);
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

test("deleting a chat that is writing stops it, and nothing it was doing writes it again", async () => {
  const { store, sqlite, requests, workspace } = await setup();
  try {
    await say(workspace, "Wait");
    await tick();
    assert.equal(await workspace.remove("chat"), true);
    assert.equal(requests[0].signal.aborted, true);
    requests[0].answer("Too late");
    await tick();
    assert.deepEqual((await readLatest(store)).chats, []);
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS count FROM entries").get().count,
      0,
    );
    assert.notEqual(workspace.state.getState().open.view.getState().id, "chat");
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

test("without a key nothing is saved or sent; a failed save sends nothing until it is saved again", async () => {
  let key = null;
  const { store, sqlite, requests, told, workspace } = await setup({
    apiKey: () => key,
  });
  try {
    assert.equal(await say(workspace, "Hello"), "refused");
    assert.deepEqual(told, [
      { kind: "notice", title: "Couldn’t send", reason: NOT_CONNECTED },
    ]);
    assert.equal((await readLatest(store)).chats.length, 0);
    key = "test-key";
    sqlite.exec(`CREATE TRIGGER fail_write BEFORE INSERT ON entries
      BEGIN SELECT RAISE(ABORT, 'simulated disk failure'); END;`);
    const sending = say(workspace, "Hello");
    await tick();
    assert.equal(openChat(workspace).phase.kind, "unsaved");
    assert.equal(refusal(openChat(workspace), "begin-send"), UNSAVED);
    assert.equal(requests.length, 0);
    assert.equal((await readLatest(store)).chats.length, 0);
    sqlite.exec("DROP TRIGGER fail_write");
    assert.equal(
      workspace.state.getState().open.command({ kind: "save-again" }),
      null,
    );
    assert.equal(await sending, "saved");
    await tick();
    assert.deepEqual(shape(await saved(store)), [
      ["user", "Hello"],
      ["reply", "failed", ""],
    ]);
    assert.equal(requests.length, 1);
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

test("a reply whose save fails is kept and closes only its chat; saving it again writes it", async () => {
  const { store, sqlite, requests, told, workspace } = await setup();
  try {
    await say(workspace, "Hello");
    await tick();
    sqlite.exec(`CREATE TRIGGER fail_reply BEFORE INSERT ON entries
      WHEN json_extract(NEW.body, '$.status') = 'complete'
      BEGIN SELECT RAISE(ABORT, 'disk'); END;`);
    requests[0].answer("Kept reply");
    await tick();
    const chat = openChat(workspace);
    assert.equal(chat.phase.kind, "unsaved");
    assert.equal(chat.log.at(-1).text, "Kept reply");
    assert.deepEqual(told, []);
    assert.equal(await say(workspace, "Blocked?"), "refused");
    assert.equal(told.at(-1)?.reason, UNSAVED);
    // Another chat goes on meanwhile.
    assert.equal(await workspace.select(null), true);
    assert.equal(await say(workspace, "Elsewhere"), "saved");
    await tick();
    assert.equal(requests.length, 2);
    sqlite.exec("DROP TRIGGER fail_reply");
    await workspace.select("chat");
    assert.equal(openChat(workspace).log.at(-1).text, "Kept reply");
    assert.equal(
      workspace.state.getState().open.command({ kind: "save-again" }),
      null,
    );
    await tick();
    assert.deepEqual(shape(await saved(store)), [
      ["user", "Hello"],
      ["reply", "complete", "Kept reply"],
    ]);
    assert.equal(openChat(workspace).phase.kind, "ready");
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

test("a send while one is sent is refused; a reply in another chat is saved while this one is open", async () => {
  const { store, sqlite, requests, workspace } = await setup();
  try {
    const results = await Promise.all([
      say(workspace, "First"),
      say(workspace, "Second"),
    ]);
    assert.deepEqual(results, ["saved", "refused"]);
    await tick();
    await workspace.select(null);
    const fresh = workspace.state.getState().open.view.getState().id;
    assert.notEqual(fresh, "chat");
    requests[0].answer("Done");
    await tick();
    assert.equal(workspace.state.getState().open.view.getState().id, fresh);
    assert.deepEqual(openChat(workspace).log, []);
    assert.deepEqual(shape(await saved(store)), [
      ["user", "First"],
      ["reply", "complete", "Done"],
    ]);
    await workspace.select("chat");
    assert.equal(openChat(workspace).log.at(-1).text, "Done");
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

test("disposing while the message is written sends no request; it opens failed, to retry or discard", async () => {
  const { store, sqlite, requests, workspace } = await setup();
  const write = store.writeLog.bind(store);
  let release, entered;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const writing = new Promise((resolve) => (entered = resolve));
  store.writeLog = async (...args) => {
    const list = await write(...args);
    entered();
    await gate;
    return list;
  };
  try {
    // Its send is answered by the write, which disposing stops waiting for.
    void say(workspace, "Save first");
    await writing;
    const disposing = workspace.dispose();
    release();
    await disposing;
    await tick();
    assert.equal(requests.length, 0);
    store.writeLog = write;
    const again = await startWorkspace({
      store,
      openAt: "chat",
      reply: replies().reply,
    });
    assert.equal(openChat(again).phase.kind, "failed");
    assert.equal(refusal(openChat(again), "retry"), null);
    assert.equal(refusal(openChat(again), "discard"), null);
    await again.dispose();
  } finally {
    sqlite.close();
  }
});

test("a recording and its levels are sent and survive a failure and its retry", async () => {
  const audio = {
    data: "UklGRg==",
    format: "m4a",
    durationMillis: 2300,
    levels: [0.1, 0.8, 0.2],
  };
  const { store, sqlite, requests, workspace } = await setup();
  try {
    assert.equal(await sendAudio(workspace, audio), "saved");
    await tick();
    assert.deepEqual(requests[0].messages[0].media, [
      { kind: "audio", data: audio.data, format: audio.format },
    ]);
    requests[0].fail(new Error("Offline"));
    await tick();
    workspace.state.getState().open.command({ kind: "retry" });
    await tick();
    assert.deepEqual(requests[1].messages, requests[0].messages);
    requests[1].answer("Hej!");
    await tick();
    const { chats, log } = await startAt(store, "chat");
    assert.equal(chats[0].title, "Voice message");
    assert.deepEqual(
      { ...log[0].audio, key: null },
      {
        key: null,
        format: audio.format,
        encodedLength: audio.data.length,
        durationMillis: audio.durationMillis,
        levels: audio.levels,
      },
    );
    assert.deepEqual(shape(log).at(-1), ["reply", "complete", "Hej!"]);
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

test("a file too long for the model, its length unknown, is kept in the draft and its send refused", async () => {
  // Its size is what its length is taken from: a little over the share.
  const { message } = chatBudget(CONTEXT_FLOOR);
  let data = "AAAA";
  while (messageEstimate({ text: "", audio: { data } }) <= message)
    data += data;
  const { sqlite, requests, told, workspace } = await setup();
  try {
    assert.equal(
      await sendAudio(workspace, {
        data,
        format: "mp3",
        durationMillis: null,
        levels: null,
      }),
      "refused",
    );
    assert.deepEqual(told, [
      { kind: "notice", title: "Couldn’t send", reason: RECORDING_TOO_LONG },
    ]);
    const { draft } = workspace.state.getState().open;
    assert.equal(draft.getRecording()?.audio.encodedLength, data.length);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM media").get().n, 1);
    assert.equal(requests.length, 0);
    // Theirs to send to another model, or to discard.
    assert.equal((await draft.removeRecording()).ok, true);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM media").get().n, 0);
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

test("a chunk changes only the reply's streamed text: the chat's snapshot and storage stay as they were", async () => {
  const { store, sqlite, requests, workspace } = await setup();
  try {
    await say(workspace, "Stream");
    await tick();
    const view = workspace.state.getState().open.view;
    const before = view.getState();
    requests[0].onText("First");
    requests[0].onText("First second");
    // What the chat shows is the same snapshot: only its stream moved.
    const after = view.getState();
    assert.equal(after, before);
    assert.equal(after.stream.latest, "First second");
    assert.deepEqual(shape(await saved(store)), [
      ["user", "Stream"],
      ["reply", "failed", ""],
    ]);
    workspace.state.getState().open.command({ kind: "stop" });
    await tick();
    assert.deepEqual(shape(await saved(store)).at(-1), [
      "reply",
      "stopped",
      "First second",
    ]);
    assert.equal(view.getState().stream, null);
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

test("a reply cut short by the model's limit or a timeout ends with why", async () => {
  for (const ending of ["length", "timeout"]) {
    // The model's own limit is below the chat's room, so it is the one hit.
    const { store, sqlite, requests, workspace } = await setup({
      models: { contextLength: () => null, maxOutput: () => 1 },
    });
    try {
      await say(workspace, "Question");
      await tick();
      requests[0].answer("Half an ans", "test/model", ending);
      await tick();
      const reply = (await saved(store)).at(-1);
      assert.equal(reply.status, "stopped");
      assert.equal(reply.text, "Half an ans");
      assert.equal(reply.ending, ending);
    } finally {
      await workspace.dispose();
      sqlite.close();
    }
  }
});

test("a reply's time is what its request took, on the runtime's monotonic clock", async (t) => {
  // The wall clock jumps about; a duration is read from the monotonic one.
  let now = 1000;
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const { store, sqlite, requests, workspace } = await setup({
    now: () => now,
  });
  try {
    await say(workspace, "Hello");
    await tick();
    now = 900;
    clock = 1250;
    requests[0].answer("Complete");
    await tick();
    assert.equal((await saved(store)).at(-1).elapsedMillis, 1250);
    assert.equal((await saved(store)).at(-1).postedAt, 900);
    now = 50_000;
    await say(workspace, "Again");
    await tick();
    now = 3400;
    clock = 1650;
    workspace.state.getState().open.command({ kind: "stop" });
    await tick();
    assert.equal((await saved(store)).at(-1).elapsedMillis, 400);
    workspace.state.getState().open.command({ kind: "retry" });
    await tick();
    clock = 2300;
    requests[2].fail(new Error("offline"));
    await tick();
    const failed = (await saved(store)).at(-1);
    assert.equal(failed.status, "failed");
    assert.equal(failed.elapsedMillis, 650);
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

test("a chat keeps its model while it replies; a switch after it keeps the draft and the next send uses it", async () => {
  let defaultModel = "alpha";
  const { store, sqlite, requests, told, workspace } = await setup({
    defaultModel: () => defaultModel,
  });
  try {
    await workspace.state.getState().open.chooseModel("alpha");
    assert.equal(await say(workspace, "hello"), "saved");
    await tick();
    const draft = workspace.state.getState().open.draft;
    draft.edit("next message");
    await draft.flush();
    assert.equal(
      await workspace.state.getState().open.chooseModel("beta"),
      false,
    );
    assert.deepEqual(told.at(-1), { kind: "note", text: MODEL_IN_USE });
    assert.equal(openChat(workspace).model.id, "alpha");
    requests[0].answer("done", "routed/model");
    await tick();
    await workspace.state.getState().open.chooseModel("beta");
    assert.equal(workspace.state.getState().open.draft, draft);
    assert.equal(draft.value.text, "next message");
    assert.equal(openChat(workspace).model.id, "beta");
    assert.equal(openChat(workspace).log.at(-1).model, "routed/model");
    sqlite.exec(`CREATE TRIGGER fail_model BEFORE UPDATE OF selected_model ON chats
      BEGIN SELECT RAISE(ABORT, 'disk'); END;`);
    await assert.rejects(
      workspace.state.getState().open.chooseModel("failed"),
      /disk/,
    );
    sqlite.exec("DROP TRIGGER fail_model");
    assert.equal(openChat(workspace).model.id, "beta");
    assert.equal(workspace.state.getState().busy, false);
    assert.equal((await readLatest(store)).selectedModel, "beta");
    // The default model is for chats with nothing in them.
    defaultModel = "new-global-default";
    workspace.inputsChanged();
    assert.equal(await say(workspace, "next"), "saved");
    await tick();
    assert.deepEqual(
      requests.map((request) => request.settings.model),
      ["alpha", "beta"],
    );
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

test("a chat keeps its reasoning level, which can't change while it replies", async () => {
  const { store, sqlite, requests, told, workspace } = await setup({
    models: {
      reasoning: () => ({ kind: "efforts", efforts: ["high", "low", "none"] }),
    },
  });
  const open = () => workspace.state.getState().open;
  const level = async () => (await store.activate("chat")).chat.reasoningLevel;
  try {
    assert.equal(openChat(workspace).reasoning, null);
    assert.equal(await open().chooseReasoning("high"), true);
    assert.equal(openChat(workspace).reasoning, "high");
    assert.equal(await say(workspace, "hello"), "saved");
    await tick();
    assert.equal(await open().chooseReasoning("low"), false);
    assert.deepEqual(told.at(-1), { kind: "note", text: REASONING_IN_USE });
    assert.equal(openChat(workspace).reasoning, "high");
    assert.deepEqual(requests[0].settings.reasoning, { effort: "high" });
    requests[0].answer("done");
    await tick();
    assert.equal(await level(), "high");
    sqlite.exec(`CREATE TRIGGER fail_level BEFORE UPDATE OF reasoning_level ON chats
      BEGIN SELECT RAISE(ABORT, 'disk'); END;`);
    await assert.rejects(open().chooseReasoning("none"), /disk/);
    sqlite.exec("DROP TRIGGER fail_level");
    // The chat took the level before its save failed, and keeps it until
    // it is opened again.
    assert.equal(openChat(workspace).reasoning, "none");
    assert.equal(await level(), "high");
    assert.equal(workspace.state.getState().busy, false);
    // A message sent while a level is being saved asks for that level.
    const choosing = open().chooseReasoning("low");
    assert.equal(await say(workspace, "again"), "saved");
    assert.equal(await choosing, true);
    await tick();
    assert.equal(await level(), "low");
    assert.deepEqual(requests[1].settings.reasoning, { effort: "low" });
    requests[1].answer("done");
    await tick();
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

test("a failed open keeps the open chat and its draft; deleting the open chat opens the new chat", async () => {
  const { store, sqlite, failRead, requests, workspace } = await setup();
  await appendTurn(store, "b", "B", "reply B", 1);
  try {
    await say(workspace, "A");
    await tick();
    const draft = workspace.state.getState().open.draft;
    draft.edit("private A draft");
    await draft.flush();
    failRead();
    assert.equal(await workspace.select("b"), false);
    assert.equal(workspace.state.getState().openFailure.id, "b");
    requests[0].answer("reply A");
    await tick();
    assert.equal(workspace.state.getState().open.view.getState().id, "chat");
    assert.equal(workspace.state.getState().open.draft, draft);
    assert.equal(draft.value.text, "private A draft");
    assert.equal(openChat(workspace).log.at(-1).text, "reply A");
    assert.equal(await workspace.select("b"), true);
    assert.equal(workspace.state.getState().open.draft.value.text, "");
    assert.equal(await store.readDraft("chat"), "private A draft");
    assert.equal(await workspace.remove("b"), true);
    const opened = workspace.state.getState().open.view.getState();
    assert.ok(!["b", "chat"].includes(opened.id), "a new chat");
    assert.deepEqual(opened.chat.log, []);
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

const MOCK_PHOTO = { data: "/9j/", thumbnail: "/9j/", width: 100, height: 80 };
const count = (sqlite, table) =>
  sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const draftText = (sqlite) =>
  sqlite.prepare("SELECT text FROM drafts WHERE chat_key = 'chat'").get()
    ?.text ?? "";

test("a message whose write fails stays the draft until a write takes it, and the draft takes no edit meanwhile", async () => {
  const { store, sqlite, requests, workspace } = await setup();
  const write = store.writeLog.bind(store);
  store.writeLog = async () => {
    throw new Error("disk full");
  };
  try {
    const draft = workspace.state.getState().open.draft;
    await draft.addPhotos([MOCK_PHOTO]);
    draft.edit("Keep me");
    let result = null;
    const sending = workspace.state.getState().open.send();
    sending.then((value) => (result = value));
    for (let turn = 0; turn < 5; turn++) await tick();
    assert.equal(openChat(workspace).phase.kind, "unsaved");
    assert.equal(requests.length, 0);
    draft.edit("Typed after");
    assert.equal(draft.value.text, "Keep me");
    // The database as the app would find it opened again now.
    assert.equal(count(sqlite, "entries"), 0);
    assert.equal(draftText(sqlite), "Keep me");
    assert.equal(count(sqlite, "draft_photos"), 1);
    assert.equal(result, null, "the send isn't done before its message is");
    store.writeLog = write;
    assert.equal(
      workspace.state.getState().open.command({ kind: "save-again" }),
      null,
    );
    assert.equal(await sending, "saved");
    const [message] = await saved(store);
    assert.equal(message.text, "Keep me");
    assert.equal(message.photos.length, 1);
    assert.equal(draftText(sqlite), "");
    assert.equal(count(sqlite, "draft_photos"), 0);
    assert.equal(draft.value.text, "");
    assert.deepEqual(draft.getPhotos(), []);
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

test("the write of a message takes it from the draft in the same transaction", async () => {
  const { store, sqlite, workspace } = await setup();
  const write = store.writeLog.bind(store);
  const after = [];
  store.writeLog = async (...args) => {
    const list = await write(...args);
    after.push({
      entries: count(sqlite, "entries"),
      text: draftText(sqlite),
      photos: count(sqlite, "draft_photos"),
    });
    return list;
  };
  try {
    const draft = workspace.state.getState().open.draft;
    await draft.addPhotos([MOCK_PHOTO]);
    draft.edit("Hello");
    await draft.flush();
    assert.equal(await workspace.state.getState().open.send(), "saved");
    // The message, and its reply saved as one the app closed on.
    assert.deepEqual(after[0], { entries: 2, text: "", photos: 0 });
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

// Numbers a provider may send where a token count or a cost belongs.
const BAD_COUNTS = [-1, 2.5, "3", 1e300, 2 ** 60, null, {}, -0.01];
const BAD_COSTS = [-1, "3", null, {}, -0.01];

test("a reply whose usage the provider misreports is saved with those counts unknown, and the chat opens again", async () => {
  let turn = 0;
  const { store, sqlite, workspace } = await setup({
    reply: (messages, settings, signal, onText, onThinking) =>
      completeReply(
        messages,
        settings,
        signal,
        onText,
        onThinking,
        async () => {
          const count = BAD_COUNTS[turn % BAD_COUNTS.length];
          const cost = BAD_COSTS[turn % BAD_COSTS.length];
          turn++;
          // The latest report of each number counts; one left out keeps its
          // earlier report.
          const events = [
            {
              usage: {
                cost: 0.002,
                prompt_tokens: 7,
                completion_tokens: 3,
                prompt_tokens_details: {
                  cached_tokens: 1,
                  cache_write_tokens: 2,
                },
              },
            },
            {
              model: "m",
              choices: [{ delta: { content: "Hi!" } }],
              usage: {
                cost,
                completion_tokens: count,
                prompt_tokens_details: {
                  cached_tokens: count,
                  cache_write_tokens: count,
                },
              },
            },
          ];
          return new Response(
            events
              .map((event) => `data: ${JSON.stringify(event)}\n\n`)
              .join("") + "data: [DONE]\n\n",
            { headers: { "Content-Type": "text/event-stream" } },
          );
        },
      ),
  });
  try {
    const turns = Math.max(BAD_COUNTS.length, BAD_COSTS.length);
    for (let sent = 0; sent < turns; sent++) {
      assert.equal(await say(workspace, `Hello ${sent}`), "saved");
      for (let step = 0; step < 5; step++) await tick();
      assert.equal(openChat(workspace).phase.kind, "ready");
    }
    const log = (await startAt(store, "chat")).log;
    const replies = log.filter((entry) => entry.kind === "reply");
    assert.equal(replies.length, turns);
    for (const reply of replies)
      assert.deepEqual(reply.usage, {
        costUSD: null,
        promptTokens: 7,
        completionTokens: null,
        cachedPromptTokens: null,
        cacheWritePromptTokens: null,
      });
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});

test("an entry the app couldn't read back is never written: its write fails and the chat stays openable", async () => {
  const { store, sqlite, workspace } = await setup({
    reply: async () => ({
      text: "Hi!",
      model: "m",
      usage: {
        costUSD: null,
        promptTokens: null,
        completionTokens: null,
        cachedPromptTokens: -1,
        cacheWritePromptTokens: null,
      },
      reasoningTokens: null,
      thinking: null,
      stopped: null,
    }),
  });
  try {
    assert.equal(await say(workspace, "Hello"), "saved");
    for (let turn = 0; turn < 5; turn++) await tick();
    const { phase } = openChat(workspace);
    assert.equal(phase.kind, "unsaved");
    assert.ok(phase.cause instanceof Error, "why is kept");
    assert.deepEqual(shape(await saved(store)), [
      ["user", "Hello"],
      ["reply", "failed", ""],
    ]);
  } finally {
    await workspace.dispose();
    sqlite.close();
  }
});
