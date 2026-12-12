import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import fc from "fast-check";
import { assertBatch, unreached } from "../helpers/seed.mjs";
import {
  connect,
  openChat,
  replies,
  tick,
  workspace,
} from "../helpers/sqlite.mjs";
import {
  chatBudget,
  CONTEXT_FLOOR,
  messageEstimate,
} from "../../src/features/chat/runtime/compaction.ts";
import { refusal } from "../../src/features/chat/runtime/machine.ts";
import { RecordingSession } from "../../src/device/recording/RecordingSession.ts";
import { createAudioArbiter } from "../../src/device/audio.ts";

// Nothing the person enters is lost or doubled. Whatever happens to a chat,
// every text they typed and every photo or recording they attached is in
// exactly one place: a chat's saved log, a chat's draft (its text, photos
// and recording as saved), or the composer's unsent clip; or it was removed by their own action: clearing
// or deleting text, removing a draft photo, dropping a clip or the draft's
// recording, deleting the chat.
//
// The workspace runs on real SQLite with the app's own draft and recording
// session around it, driven as the composer drives them. Each thing entered
// is one item, known by a mark no other item has, so two equal texts are
// two items: a text by a token typed into the draft, a photo or recording
// by its bytes. After every step the items are counted where they are; a
// restart disposes the workspace and opens the same database again, after
// which only the disk is counted. The open draft shows exactly what it has
// saved at every step, a message being sent from it included, and a message
// written from a draft names exactly the photos that draft lists.
//
// Storage can be held, as replies are: while it is, each call the store is
// asked parks, and parked calls run one at a time, oldest first, as the
// app's one connection runs them. An action whose storage call parks goes
// on without it, its outcome taken once the call runs. Items are counted
// only when nothing is parked. Each item is in the chat it was entered in:
// the open draft's chat as it was typed, attached or recorded.

const BUDGET = chatBudget(CONTEXT_FLOOR);
const SUMMARY_ASKED = "Stop here and don’t reply";
// A text this long nearly fills a message's share: a second one waits for
// room to be made.
const FILLER = (() => {
  const fits = (count) =>
    messageEstimate({ text: " w".repeat(count) }) <= BUDGET.message - 40;
  let low = 1;
  let high = BUDGET.message;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle;
  }
  return " w".repeat(low);
})();
const TOKEN = /⟦\d+⟧/g;
const typed = (text) => /⟦\d+⟧/.test(text);
// A recording as long as a message may be, for the same.
const LONG_RECORDING = (() => {
  let seconds = 1;
  const estimate = (s) =>
    messageEstimate({
      text: "",
      audio: { data: "", format: "m4a", durationMillis: s * 1000 },
    });
  while (estimate(seconds + 1) <= BUDGET.message - 40) seconds++;
  return seconds * 1000;
})();

// What the person is told for each storage failure the harness injects.
const DRAFT_UNSAVED =
  "Couldn’t save the message you were typing. Leaving the app will lose it.";

const directory = mkdtempSync(join(tmpdir(), "agyspeak-conservation-"));
process.on("exit", () => rmSync(directory, { recursive: true, force: true }));
let databases = 0;

// How often each path that moves something was taken, over every run.
const REACHED = {
  "Stop gives back text": 0,
  "Stop gives back photos": 0,
  "a failed compaction gives back text": 0,
  "a failed compaction gives back photos": 0,
  // Edits made while a message of the draft is sent, which it refuses.
  "typing refused while a message is sent": 0,
  "a photo refused while a message is sent": 0,
  "a photo removal refused while a message is sent": 0,
  "a recording removal refused while a message is sent": 0,
  "a recording sent with photos in the draft": 0,
  "a text message discarded": 0,
  "a photo message discarded": 0,
  "a recording discarded": 0,
  "a failed write": 0,
  "a restart": 0,
  // The app closed while a reply was written, by what asked for it.
  "closed on a first reply": 0,
  "closed on a retried reply": 0,
  "closed on a continuation": 0,
  "composer unmounted while a recording's send waits, then given back": 0,
  "app closed in that window, reopened": 0,
  "a send refused when its draft can't be saved": 0,
  "a file read finished after another chat opened, before its composer left": 0,
  "a sent recording's composer left before its file was read": 0,
};

// Counted for the record, not required: no order the app makes reaches it.
const SEEN = { "another chat opened while a send waited on storage": 0 };

// What the person does with the composer and the chat, which they can't
// while the composer of a chat no longer open is still to go.
const PERSON = new Set([
  "type",
  "type-long",
  "erase",
  "clear",
  "attach",
  "detach",
  "record",
  "drop-clip",
  "send",
  "stop",
  "discard",
  "retry",
  "compact",
  "model",
  "save-again",
  "switch",
  "delete",
]);

// The store's calls held while storage is: every call the app makes of it.
const STORE_CALLS = [
  "readNewChat",
  "readChats",
  "writeLog",
  "stageRecording",
  "removeRecordingDraft",
  "readMedia",
  "readPhoto",
  "addPhotoDraft",
  "removePhotoDraft",
  "readDraft",
  "saveDraft",
  "activate",
  "activateNew",
  "setSelectedModel",
  "remove",
];

const action = fc.oneof(
  { weight: 6, arbitrary: fc.constant({ t: "type" }) },
  { weight: 2, arbitrary: fc.constant({ t: "type-long" }) },
  {
    weight: 1,
    arbitrary: fc.record({ t: fc.constant("erase"), pick: fc.nat() }),
  },
  { weight: 1, arbitrary: fc.constant({ t: "clear" }) },
  { weight: 3, arbitrary: fc.constant({ t: "attach" }) },
  {
    weight: 1,
    arbitrary: fc.record({ t: fc.constant("detach"), pick: fc.nat() }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ t: fc.constant("record"), long: fc.boolean() }),
  },
  { weight: 1, arbitrary: fc.constant({ t: "drop-clip" }) },
  { weight: 8, arbitrary: fc.constant({ t: "send" }) },
  { weight: 3, arbitrary: fc.constant({ t: "stop" }) },
  { weight: 3, arbitrary: fc.constant({ t: "discard" }) },
  // A message sent in a new chat (see `fresh`), its reply failed and
  // discarded straight away.
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("give-up"),
      with: fc.constantFrom("text", "photo", "recording"),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ t: "retry" }) },
  { weight: 1, arbitrary: fc.constant({ t: "compact" }) },
  { weight: 1, arbitrary: fc.constant({ t: "model" }) },
  { weight: 8, arbitrary: fc.constant({ t: "answer" }) },
  { weight: 5, arbitrary: fc.constant({ t: "fail" }) },
  { weight: 1, arbitrary: fc.constant({ t: "disk-full" }) },
  // In a new chat (see `fresh`), the disk fills and a message is sent.
  { weight: 1, arbitrary: fc.constant({ t: "write-fails" }) },
  // In a new chat, the draft can't be saved as a message is sent.
  { weight: 1, arbitrary: fc.constant({ t: "fails-before" }) },
  { weight: 2, arbitrary: fc.constant({ t: "save-again" }) },
  {
    weight: 2,
    arbitrary: fc.record({ t: fc.constant("switch"), pick: fc.nat() }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ t: fc.constant("delete"), pick: fc.nat() }),
  },
  { weight: 1, arbitrary: fc.constant({ t: "restart" }) },
  // Storage held: what is asked of it from now parks, until released, and
  // so does a recording's file read, released on its own.
  { weight: 5, arbitrary: fc.constant({ t: "hold" }) },
  // The oldest parked call runs.
  { weight: 4, arbitrary: fc.constant({ t: "release" }) },
  // The oldest parked file read finishes.
  { weight: 3, arbitrary: fc.constant({ t: "read-file" }) },
  // The composer of a chat no longer open goes.
  { weight: 3, arbitrary: fc.constant({ t: "unmount" }) },
  // Storage no longer held, and every parked call and read runs.
  { weight: 1, arbitrary: fc.constant({ t: "release-all" }) },
  // The sequences below each run in a new chat too.
  // A message sent, retried or answered cut at the cut line, the app
  // closed while its reply is written, and the reply discarded.
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("close-mid-reply"),
      on: fc.constantFrom("first", "retry", "continuation"),
    }),
  },
  // Two long messages answered in a row: the second, with a photo or
  // not, waits for room, may have text typed, a photo attached or one
  // removed after it, which the draft refuses, and is stopped or has its
  // compaction fail.
  {
    weight: 4,
    arbitrary: fc.record({
      t: fc.constant("crowd"),
      photo: fc.boolean(),
      typed: fc.boolean(),
      end: fc.constantFrom("stop", "fail"),
    }),
  },
  // A long message answered and a long recording sent after it, which
  // waits for room; its composer goes before it is given back: another
  // chat opens and the compaction fails, or the chat opens again and is
  // stopped, or the app closes.
  {
    weight: 3,
    arbitrary: fc.record({
      t: fc.constant("away"),
      end: fc.constantFrom("fail", "stop", "restart"),
    }),
  },
  // A message answered, then with storage held a recording sent and
  // another chat opened: what is released next, and when the composer
  // goes, is left to the actions after it.
  // With `read`, the chat opens, and then the file read finishes before
  // the composer goes.
  {
    weight: 2,
    arbitrary: fc.record({ t: fc.constant("late-read"), read: fc.boolean() }),
  },
);
const crowd = ({ photo, typed, end }) =>
  [
    "type-long",
    "send",
    "answer",
    ...(photo ? ["attach"] : []),
    "type-long",
    "send",
    ...(typed ? ["type", "attach", "detach"] : []),
    end,
  ].map((t) => ({ t, pick: 0 }));

const closeMidReply = ({ on }) =>
  [
    "type",
    "send",
    ...{ first: [], retry: ["fail", "retry"], continuation: ["cut", "answer"] }[
      on
    ],
    "restart",
    "discard",
  ].map((t) => ({ t }));

// What an edit the draft refuses while a message is sent from it returns.
const REFUSED_SENDING = { ok: false, error: { kind: "sending" } };

const settle = async () => {
  for (let turn = 0; turn < 40; turn++) await tick();
};
const base64 = (text) => Buffer.from(text).toString("base64");

class Run {
  constructor() {
    this.file = join(directory, `${databases++}.db`);
    // Every item entered, by its mark: removed by the person, or "left"
    // when the composer holding it went away (see `leave`).
    this.items = new Map();
    this.marks = 0;
    this.byData = new Map();
    this.full = false;
    // The draft's text can't be saved.
    this.draftFull = false;
    // Messages written naming other photos than their draft listed.
    this.misnamed = [];
    // The last error storage was made to fail with.
    this.injected = null;
    // The composer's pending sends, by chat: what each message carried.
    this.pending = new Map();
    // The chats whose last message was retried since it was sent.
    this.retried = new Set();
    // Whether storage is held, and the calls parked, oldest first.
    this.holding = false;
    this.parked = [];
    // What actions do once their parked storage call has run.
    this.later = [];
    // The recording file reads parked, oldest first.
    this.reads = [];
    // A chat is being opened or deleted, and its composer can't be used.
    this.switching = false;
    // Another chat is open, and the composer of the one before is still to
    // go (see `unmount`).
    this.leaving = false;
    // The chats deleted: what was entered in one is removed with it.
    this.deleted = new Set();
    // How many times a chat was opened, and that count as each draft's
    // message was sent.
    this.opens = 0;
    this.sentAt = new Map();
    // The clips whose file was read for their send, and those whose save as
    // their draft's recording was asked of storage, by mark: from then on
    // the save goes on whatever closes.
    this.fileRead = new Set();
    this.staging = new Set();
  }

  // A call to the store that parks while storage is held, or while an
  // older call is parked, which it may not overtake.
  park(store, name) {
    const call = store[name].bind(store);
    store[name] = (...args) => {
      if (!this.holding && this.parked.length === 0) return call(...args);
      return new Promise((resolve) =>
        this.parked.push(() => {
          const done = call(...args);
          resolve(done);
          return done;
        }),
      );
    };
  }

  // Runs the oldest parked call to its end.
  async release() {
    const next = this.parked.shift();
    if (next === undefined) return;
    await next().then(
      () => {},
      () => {},
    );
    await settle();
  }

  // A recording's file read: parks while storage is held, or while an
  // older read is parked.
  readFile(mark, data) {
    if (!this.holding && this.reads.length === 0) {
      this.fileRead.add(mark);
      return Promise.resolve(data);
    }
    return new Promise((resolve) =>
      this.reads.push(() => {
        if (this.leaving)
          REACHED[
            "a file read finished after another chat opened, before its composer left"
          ]++;
        this.fileRead.add(mark);
        resolve(data);
      }),
    );
  }

  // The oldest parked file read finishes.
  async read() {
    const next = this.reads.shift();
    if (next === undefined) return;
    next();
    await settle();
  }

  // Whether something is parked or still to go, so an action doesn't wait.
  get stalled() {
    return (
      this.holding ||
      this.parked.length > 0 ||
      this.reads.length > 0 ||
      this.leaving
    );
  }

  // Another chat is open: the composer before it goes as React commits
  // that, which a parked file read may finish before.
  opened() {
    if (this.reads.length > 0) this.leaving = true;
    else this.unmount();
  }

  // The composer of a chat no longer open goes, and the open chat's comes.
  unmount() {
    if (!this.leaving && !this.switching) return;
    this.leaving = false;
    this.switching = false;
    this.leave(false);
    this.compose();
  }

  // `handle`s what `started` resolves with: now, or once storage runs it.
  async when(started, handle) {
    if (!this.stalled) return handle(await started);
    const handled = started.then(handle);
    handled.catch(() => {});
    this.later.push(handled);
  }

  // Storage no longer held: every parked call runs, and every action
  // waiting for one finishes, which may fail an assertion of its own. A
  // composer still to go goes before a parked read finishes.
  async quiesce() {
    this.holding = false;
    for (;;) {
      while (this.parked.length > 0) await this.release();
      await settle();
      const later = this.later.splice(0);
      if (later.length > 0) await Promise.all(later);
      else if (this.leaving) this.unmount();
      else if (this.reads.length > 0) await this.read();
      else if (this.parked.length === 0) return;
      await settle();
    }
  }

  // Waits for `promise`, running parked calls it may wait behind.
  async drain(promise) {
    this.holding = false;
    let done = false;
    const settled = promise.finally(() => {
      done = true;
    });
    for (let turn = 0; !done; turn++) {
      if (turn > 10_000) throw new Error("waits on something never released");
      if (this.parked.length > 0) await this.release();
      else if (this.reads.length > 0) await this.read();
      else await tick();
    }
    await settled;
    await this.quiesce();
  }

  // A storage call failed with an error of its own, kept to be found as
  // the cause of the failure told.
  inject(message) {
    this.injected = new Error(message);
    return Promise.reject(this.injected);
  }

  // The failure told is `message`, caused by the error injected last.
  told(message) {
    const failure = this.tellings.at(-1);
    assert.equal(failure?.kind, "failure");
    assert.equal(failure.message, message);
    assert.equal(failure.cause, this.injected);
  }

  async start(openAt) {
    const { store, sqlite } = connect(this.file);
    await store.initialize();
    const write = store.writeLog.bind(store);
    store.writeLog = (...args) => {
      if (this.full) {
        REACHED["a failed write"]++;
        return Promise.reject(new Error("disk full"));
      }
      const [chatId, , , sent] = args;
      const draft = [...this.held].find(
        (held) => held.chatId === chatId && held.sending,
      );
      // A message written from a draft whose send began before another
      // chat opened.
      if (sent !== null && draft && this.sentAt.get(draft) !== this.opens)
        SEEN["another chat opened while a send waited on storage"]++;
      if (sent !== null && sent.audio === null) {
        const named = sent.photos.map((photo) => photo.key).join();
        const listed = draft
          ?.getPhotos()
          .map((photo) => photo.key)
          .join();
        if (named !== listed) this.misnamed.push({ chatId, named, listed });
      }
      if (sent?.audio && draft?.getPhotos().length)
        REACHED["a recording sent with photos in the draft"]++;
      return write(...args);
    };
    const saveDraft = store.saveDraft.bind(store);
    store.saveDraft = (...args) =>
      this.draftFull ? this.inject("disk full") : saveDraft(...args);
    for (const name of STORE_CALLS) this.park(store, name);
    // Asked, a recording's save goes on, parked or not.
    const stage = store.stageRecording;
    store.stageRecording = (...args) => {
      this.staging.add(this.byData.get(args[1]));
      return stage(...args);
    };
    const port = replies();
    this.store = store;
    this.sqlite = sqlite;
    this.requests = port.requests;
    // What the workspace told, oldest first.
    this.tellings = [];
    this.controller = await workspace({
      store,
      openAt: null,
      reply: port.reply,
      models: { contextLength: () => CONTEXT_FLOOR },
      tell: (told) => this.tellings.push(told),
    });
    this.controller.state.subscribe((state, previous) => {
      if (state.open !== previous.open) this.opens++;
    });
    if (openAt !== null) await this.controller.select(openAt);
    this.held = new Set();
    this.compose();
  }

  // The composer for the open chat: the app makes one each time a chat
  // opens, with that chat's session and its draft, which lives as long as
  // the session does.
  compose() {
    this.shown = this.controller.state.getState().open;
    this.draft = this.shown.draft;
    this.held.add(this.draft);
    this.clips = new Map();
    this.session = new RecordingSession({
      permission: async () => true,
      prepare: async () => {},
      record: () => {},
      stop: async () => {},
      status: () => ({ isRecording: false, durationMillis: 0 }),
      uri: () => null,
      remove: () => {},
      audio: createAudioArbiter(),
      refused: () => {},
      failed: () => {},
      stoppedAtLimit: () => {},
    });
  }

  // The composer goes, as it does when another chat opens or the app
  // closes. A clip never sent goes with it: that is the app's choice, not
  // the person's, so it is kept apart: a clip left so may be in the log
  // once, if a send of it was saved, and nowhere else. One the person sent
  // is still theirs, to end in its chat's draft or log, unless the app
  // `closing` takes it before it is saved: until then it is only a file
  // in the cache, which nothing durable names.
  leave(closing) {
    const { clip, phase } = this.session.getSnapshot();
    if (clip) {
      const item = this.items.get(clip.uri);
      const saving = phase === "sending" && this.staging.has(clip.uri);
      if (item.sent && phase === "sending" && !this.fileRead.has(clip.uri))
        REACHED["a sent recording's composer left before its file was read"]++;
      if (!item.sent || (closing && !saving)) item.fate = "left";
    }
    void this.session.discard();
  }

  // An item entered in the open draft's chat.
  mark(kind) {
    const id = `${++this.marks}`;
    this.items.set(id, { kind, fate: null, chat: this.draft.chatId });
    return id;
  }

  get openId() {
    return this.controller.state.getState().open.id;
  }
  // The open chat's session, which the conversation's commands go to.
  get open() {
    return this.controller.state.getState().open;
  }

  // Where every item is now: a list of places by mark.
  async census() {
    for (const draft of this.held) await draft.flush();
    await settle();
    const places = new Map();
    const at = (mark, place) => {
      if (!places.has(mark)) places.set(mark, []);
      places.get(mark).push(place);
    };
    const tokens = (text, place) => {
      for (const token of text.match(TOKEN) ?? [])
        at(token.slice(1, -1), place);
    };
    const media = (key, place) => {
      const row = this.sqlite
        .prepare("SELECT data FROM media WHERE id = ?")
        .get(Number(key));
      const mark = row && this.byData.get(row.data);
      if (mark) at(mark, place);
    };
    for (const row of this.sqlite
      .prepare("SELECT chat_id, body FROM entries")
      .all()) {
      const entry = JSON.parse(row.body);
      if (entry.kind !== "user") continue;
      const place = `log:${row.chat_id}`;
      tokens(entry.text, place);
      for (const photo of entry.photos) media(photo.key, place);
      if (entry.audio) media(entry.audio.key, place);
    }
    for (const row of this.sqlite
      .prepare("SELECT chat_key, text FROM drafts")
      .all())
      tokens(row.text, `draft:${row.chat_key}`);
    for (const row of this.sqlite
      .prepare("SELECT chat_key, media_id FROM draft_photos")
      .all())
      media(row.media_id, `draft:${row.chat_key}`);
    for (const row of this.sqlite
      .prepare("SELECT chat_key, media_id FROM draft_recordings")
      .all())
      media(row.media_id, `draft:${row.chat_key}`);
    const clip = this.session.getSnapshot().clip;
    if (clip) at(clip.uri, "clip");
    return places;
  }

  // History lists the open draft as it holds it, once nothing of it is
  // being sent. Listing the chats is slow, so this is asked only where a
  // run ends.
  async checkListed(when) {
    if (this.draft.sending) return;
    const { chats } = await this.store.readChats();
    assert.deepEqual(
      this.draft.summary,
      chats.find((chat) => chat.id === this.draft.chatId).draft,
      `${when}: History lists the draft as it holds it`,
    );
  }

  async check(when) {
    const places = await this.census();
    assert.deepEqual(this.misnamed, [], `${when}: a message names its photos`);
    // The open draft shows the photos it has saved.
    assert.deepEqual(
      this.draft.getPhotos().map((photo) => photo.key),
      this.sqlite
        .prepare(
          "SELECT media_id FROM draft_photos WHERE chat_key = ? ORDER BY media_id",
        )
        .all(this.draft.chatId)
        .map((row) => String(row.media_id)),
      `${when}: the draft shows its saved photos`,
    );
    // And the recording it has saved, sent or not.
    assert.equal(
      this.draft.getRecording()?.key ?? null,
      this.sqlite
        .prepare("SELECT media_id FROM draft_recordings WHERE chat_key = ?")
        .all(this.draft.chatId)
        .map((row) => String(row.media_id))[0] ?? null,
      `${when}: the draft shows its saved recording`,
    );
    for (const [mark, item] of this.items) {
      const found = places.get(mark) ?? [];
      // Gone with the chat it was entered in.
      if (found.length === 0 && this.deleted.has(item.chat))
        item.fate = "removed";
      const expected =
        item.fate === "removed"
          ? found.length === 0
          : item.fate === "left"
            ? found.length <= 1 && found.every((p) => p.startsWith("log:"))
            : found.length === 1;
      assert.ok(
        expected,
        `${when}: ${item.kind} ${mark} ${item.fate ? `(${item.fate}) ` : ""}is in [${found.join(", ")}]`,
      );
      const chat = item.chat;
      assert.ok(
        found.every((p) =>
          [`log:${chat}`, `draft:${chat}`, "clip"].includes(p),
        ),
        `${when}: ${item.kind} ${mark}, entered in ${chat}, is in [${found.join(", ")}]`,
      );
    }
  }

  // The oldest request still waiting, and whether it asks for a summary.
  waiting() {
    const request = this.requests.find(
      (request) => !request.settled && !request.signal.aborted,
    );
    if (!request) return null;
    request.summary = request.messages.at(-1).text.includes(SUMMARY_ASKED);
    return request;
  }

  // What a give-back of the open chat's waiting message would take.
  givingBack(path) {
    const chat = openChat(this.controller);
    const pending = this.pending.get(this.openId);
    if (chat.phase.kind !== "making-room" || chat.phase.retry || !pending)
      return;
    if (pending.text) REACHED[`${path} text`]++;
    if (pending.photos) REACHED[`${path} photos`]++;
  }

  // Sends as the composer does, to the chat it shows: the draft's
  // recording, or the clip, handed to the chat as Send is pressed, if
  // there is one, else the draft.
  send() {
    const chatId = this.openId;
    const draft = this.draft;
    const shown = this.shown;
    const snapshot = this.session.getSnapshot();
    const clip = snapshot.clip && snapshot.phase === "ready";
    if (clip || draft.getRecording()) {
      if (draft.sending || draft.suspended) return;
      const data = clip && this.clips.get(snapshot.clip.uri);
      // Sent by the person: theirs to keep from now (see `leave`).
      if (clip) this.items.get(snapshot.clip.uri).sent = true;
      const pending = { text: false, photos: false, recording: true };
      this.pending.set(chatId, pending);
      this.retried.delete(chatId);
      this.sentAt.set(draft, this.opens);
      void (async () => {
        // As the composer does: the clip handed over, its file read by the
        // chat, which says whether it saved it.
        let sent = Promise.resolve("refused");
        if (clip)
          await this.session.send(
            (handed) =>
              new Promise((settled) => {
                sent = shown.sendRecording({
                  format: handed.format,
                  durationMillis: handed.durationMillis,
                  levels: handed.levels,
                  read: () => this.readFile(handed.uri, data),
                  // Not saved, the clip is the composer's again, unsent.
                  settled: (saved) => {
                    if (!saved) this.items.get(handed.uri).sent = false;
                    settled(saved);
                  },
                });
              }),
          );
        else sent = shown.sendRecording(null);
        const result = await sent;
        if (result === "refused" && pending.away)
          REACHED[
            "composer unmounted while a recording's send waits, then given back"
          ]++;
      })().finally(() => {
        if (this.pending.get(chatId) === pending) this.pending.delete(chatId);
      });
      return;
    }
    if (draft.sending || draft.suspended) return;
    this.retried.delete(chatId);
    const photos = draft.getPhotos().length > 0;
    const text = typed(draft.value.text);
    this.pending.set(chatId, { text, photos });
    this.sentAt.set(draft, this.opens);
    void shown.send().finally(() => this.pending.delete(chatId));
  }

  async act(next) {
    const { controller } = this;
    const draft = this.draft;
    const chat = openChat(controller);
    if (this.leaving && PERSON.has(next.t)) return;
    switch (next.t) {
      case "type":
      case "type-long": {
        if (draft.suspended) break;
        const mark = this.mark("text");
        const words = next.t === "type" ? " words" : FILLER;
        const before = draft.value.text;
        draft.edit(`${before} ⟦${mark}⟧${words}`);
        if (draft.sending) {
          assert.equal(draft.value.text, before, "typing is refused");
          this.items.get(mark).fate = "removed";
          REACHED["typing refused while a message is sent"]++;
        }
        break;
      }
      case "erase": {
        const found = draft.value.text.match(TOKEN) ?? [];
        if (!found.length || draft.suspended || draft.sending) break;
        const token = found[next.pick % found.length];
        draft.edit(draft.value.text.replace(token, ""));
        this.items.get(token.slice(1, -1)).fate = "removed";
        break;
      }
      case "clear":
        if (draft.suspended || draft.sending) break;
        for (const token of draft.value.text.match(TOKEN) ?? [])
          this.items.get(token.slice(1, -1)).fate = "removed";
        draft.edit("");
        break;
      case "attach": {
        // Discarding the recording stands where adding a photo would.
        if (draft.suspended || draft.getRecording()) break;
        const mark = this.mark("photo");
        const data = base64(`photo ${mark}.`);
        this.byData.set(data, mark);
        const shown = draft.getPhotos();
        const sending = draft.sending;
        const adding = draft.addPhotos([
          { data, thumbnail: "/9j/", width: 10, height: 10 },
        ]);
        await this.when(adding, (added) => {
          if (sending) {
            assert.deepEqual(added, REFUSED_SENDING, "a photo is refused");
            assert.equal(
              draft.getPhotos(),
              shown,
              "a refused photo isn't shown",
            );
            REACHED["a photo refused while a message is sent"]++;
          }
          // Past the draft's limit, or refused: never entered.
          if (!added.ok || sending) this.items.get(mark).fate = "removed";
        });
        break;
      }
      case "detach": {
        const photos = draft.getPhotos();
        if (!photos.length || draft.suspended) break;
        const photo = photos[next.pick % photos.length];
        const row = this.sqlite
          .prepare("SELECT data FROM media WHERE id = ?")
          .get(Number(photo.key));
        const sending = draft.sending;
        await this.when(draft.removePhoto(photo.key), (removed) => {
          if (sending) {
            assert.deepEqual(removed, REFUSED_SENDING, "a removal is refused");
            assert.equal(draft.getPhotos(), photos, "a refused removal");
            REACHED["a photo removal refused while a message is sent"]++;
          } else if (removed.ok && row)
            this.items.get(this.byData.get(row.data)).fate = "removed";
        });
        break;
      }
      case "record": {
        // The draft's recording stands where the record button would.
        if (
          this.switching ||
          this.session.getSnapshot().phase !== "idle" ||
          draft.getRecording()
        )
          break;
        const mark = this.mark("recording");
        const data = base64(`recording ${mark}.`);
        this.byData.set(data, mark);
        this.clips.set(mark, data);
        await this.session.pick(async () => ({
          uri: mark,
          format: "m4a",
          durationMillis: next.long ? LONG_RECORDING : 1000,
        }));
        break;
      }
      case "drop-clip": {
        const recording = draft.getRecording();
        if (recording) {
          if (draft.suspended) break;
          const row = this.sqlite
            .prepare("SELECT data FROM media WHERE id = ?")
            .get(Number(recording.key));
          const sending = draft.sending;
          await this.when(draft.removeRecording(), (removed) => {
            if (sending) {
              assert.deepEqual(
                removed,
                REFUSED_SENDING,
                "a removal is refused",
              );
              assert.equal(
                draft.getRecording(),
                recording,
                "a refused removal",
              );
              REACHED["a recording removal refused while a message is sent"]++;
            } else if (removed.ok)
              this.items.get(this.byData.get(row.data)).fate = "removed";
          });
          break;
        }
        if (this.switching) break;
        const snapshot = this.session.getSnapshot();
        if (snapshot.phase !== "ready") break;
        this.items.get(snapshot.clip.uri).fate = "removed";
        await this.session.discard();
        break;
      }
      case "send":
        this.send();
        break;
      case "stop":
        this.givingBack("Stop gives back");
        this.open.command({ kind: "stop" });
        break;
      case "discard": {
        const last = chat.log.findLast((entry) => entry.kind === "user");
        const text = draft.value.text;
        const photos = draft.getPhotos();
        if (this.open.command({ kind: "discard" }) !== null) break;
        await settle();
        // Only the failed reply goes: the message stays, the draft as it was.
        assert.equal(openChat(controller).log.at(-1), last);
        assert.equal(draft.value.text, text);
        assert.deepEqual(draft.getPhotos(), photos);
        if (last.audio) REACHED["a recording discarded"]++;
        else if (last.photos.length) REACHED["a photo message discarded"]++;
        else REACHED["a text message discarded"]++;
        break;
      }
      case "retry":
        if (this.open.command({ kind: "retry" }) === null)
          this.retried.add(this.openId);
        break;
      case "compact":
        this.open.command({ kind: "compact" });
        break;
      case "model": {
        const choosing = this.open
          .chooseModel(chat.model.id === "test/model" ? "other" : "test/model")
          .catch(() => {});
        await this.when(choosing, () => {});
        break;
      }
      case "answer": {
        const request = this.waiting();
        if (!request) break;
        request.settled = true;
        request.answer(request.summary ? "the record" : "ok");
        break;
      }
      // A reply that reached its length limit, with paragraphs to cut at.
      case "cut": {
        const request = this.waiting();
        if (!request || request.summary) break;
        request.settled = true;
        request.answer(
          "A first paragraph.\n\nA second paragraph.\n\nA third",
          request.settings.model,
          "length",
        );
        break;
      }
      case "fail": {
        const request = this.waiting();
        if (!request) break;
        if (request.summary && request.settings.sessionId === this.openId)
          this.givingBack("a failed compaction gives back");
        request.settled = true;
        request.fail(new Error("Offline"));
        break;
      }
      case "disk-full":
        this.full = true;
        break;
      case "save-again":
        this.full = false;
        this.open.command({ kind: "save-again" });
        break;
      case "switch": {
        if (this.switching) break;
        const ids = this.chats();
        const target = next.pick % (ids.length + 1);
        const pending = this.pending.get(this.openId);
        if (pending?.recording) pending.away = true;
        this.switching = true;
        const selecting = controller.select(
          target === ids.length ? null : ids[target],
        );
        await this.when(selecting, () => this.opened());
        break;
      }
      case "delete": {
        if (this.switching) break;
        const ids = this.chats();
        const id = ids[next.pick % ids.length];
        const opened = id === this.openId;
        this.switching = opened;
        await this.when(controller.remove(id), (removed) => {
          if (!removed) {
            this.switching = false;
            return;
          }
          // What was entered in it goes with it (see `check`).
          this.deleted.add(id);
          for (const held of this.held)
            if (held.chatId === id) this.held.delete(held);
          if (opened) this.opened();
        });
        break;
      }
      case "write-fails":
        await this.quiesce();
        await this.fresh();
        for (const t of ["disk-full", "type", "send"]) await this.step({ t });
        break;
      case "give-up":
        await this.quiesce();
        await this.fresh();
        for (const part of [
          next.with === "recording"
            ? { t: "record", long: false }
            : { t: next.with === "photo" ? "attach" : "type" },
          { t: "send" },
          { t: "fail" },
          { t: "discard" },
        ])
          await this.step(part);
        break;
      case "crowd":
        await this.quiesce();
        await this.fresh();
        for (const part of crowd(next)) await this.step(part);
        break;
      case "close-mid-reply":
        await this.quiesce();
        await this.fresh();
        for (const part of closeMidReply(next)) await this.step(part);
        break;
      case "away":
        await this.quiesce();
        await this.away(next);
        break;
      case "fails-before":
        await this.quiesce();
        await this.failsBefore();
        break;
      case "late-read":
        await this.quiesce();
        await this.fresh();
        for (const t of ["type", "send", "answer"]) await this.step({ t });
        await this.step({ t: "record", long: false });
        for (const t of ["hold", "send"]) await this.act({ t });
        await this.act({ t: "switch", pick: this.chats().length });
        if (next.read)
          for (const t of ["release", "read-file"]) await this.act({ t });
        break;
      case "restart":
        REACHED["a restart"]++;
        await this.restart();
        break;
      case "hold":
        this.holding = true;
        break;
      case "release":
        await this.release();
        break;
      case "read-file":
        await this.read();
        break;
      case "unmount":
        if (this.leaving) this.unmount();
        break;
      case "release-all":
        await this.quiesce();
        break;
    }
    await settle();
  }

  // One action of several, checked as each is.
  async step(part) {
    await this.act(part);
    await this.check(`within: ${part.t}`);
  }

  // The disk has room again, a new chat opens, and what other chats wait
  // for is answered, so the answers and failures of a sequence after it
  // are that chat's. The new chat may be one whose message failed to be
  // written: it is saved again, its draft no longer sending.
  async fresh() {
    if (this.full) await this.step({ t: "save-again" });
    await this.step({ t: "switch", pick: this.chats().length });
    if (openChat(this.controller).phase.kind === "unsaved")
      await this.step({ t: "save-again" });
    for (let turn = 0; turn < 100 && this.waiting(); turn++)
      await this.step({ t: "answer" });
  }

  async away({ end }) {
    await this.fresh();
    for (const t of ["type-long", "send", "answer"]) await this.step({ t });
    await this.step({ t: "record", long: true });
    await this.step({ t: "send" });
    // Removing the recording being sent is refused.
    await this.step({ t: "drop-clip" });
    if (end === "restart") return await this.step({ t: "restart" });
    const chatId = this.openId;
    await this.step({ t: "switch", pick: this.chats().length });
    if (end === "stop")
      await this.step({ t: "switch", pick: this.chats().indexOf(chatId) });
    await this.step({ t: end });
  }

  // Typed in a new chat, the draft can't be saved as its message is sent:
  // nothing is sent, the text stays, and the failure is told.
  async failsBefore() {
    await this.fresh();
    assert.ok(!this.draft.sending);
    await this.step({ t: "clear" });
    for (let left = this.draft.getPhotos().length; left > 0; left--)
      await this.step({ t: "detach", pick: 0 });
    const draft = this.draft;
    // Typed without the check, whose census saves the draft.
    await this.act({ t: "type" });
    assert.ok(draft.unsaved);
    const text = draft.value.text;
    const requests = this.requests.length;
    const log = openChat(this.controller).log;
    this.draftFull = true;
    assert.equal(await this.shown.send(), "refused");
    assert.equal(openChat(this.controller).log, log, "nothing is sent");
    assert.equal(this.requests.length, requests);
    assert.equal(draft.value.text, text);
    this.told(DRAFT_UNSAVED);
    REACHED["a send refused when its draft can't be saved"]++;
    this.draftFull = false;
    await this.check("a send refused unsaved, then saved");
  }

  chats() {
    return this.sqlite
      .prepare("SELECT id FROM chats ORDER BY id")
      .all()
      .map((row) => row.id);
  }

  // The app closes and opens again. A reply whose write was saved with its
  // request out opens failed because the app closed, to be retried or
  // discarded; one compacted to go on opens cut off, to be continued.
  async restart() {
    const openAt = this.openId;
    const recording = this.pending.get(openAt)?.recording ?? false;
    const chat = openChat(this.controller);
    const { phase } = chat;
    const interrupted = chat.saving === null && phase.kind === "writing";
    const makingRoom = chat.saving === null && phase.kind === "continuing";
    const on =
      phase.kind === "continuing" || chat.log.at(-1)?.kind === "compaction"
        ? "a continuation"
        : this.retried.has(openAt)
          ? "a retried reply"
          : "a first reply";
    this.leaving = false;
    this.switching = false;
    this.leave(true);
    await this.drain(this.controller.dispose());
    this.sqlite.close();
    this.full = false;
    this.draftFull = false;
    this.pending.clear();
    this.retried.clear();
    await this.start(openAt);
    // A recording whose send was given back as the app closed is the
    // draft's, and shows there.
    if (recording && this.draft.getRecording())
      REACHED["app closed in that window, reopened"]++;
    if (makingRoom) {
      const reopened = openChat(this.controller);
      assert.equal(reopened.phase.kind, "ready");
      assert.equal(refusal(reopened, "continue"), null);
    }
    if (!interrupted) return;
    REACHED[`closed on ${on}`]++;
    const reopened = openChat(this.controller);
    assert.equal(reopened.phase.kind, "failed");
    assert.deepEqual(reopened.log.at(-1), {
      kind: "reply",
      status: "failed",
      text: "",
      ending: "closed",
      providerMessage: null,
      model: null,
      usage: null,
      maxTokens: null,
      compaction: null,
      postedAt: null,
      elapsedMillis: null,
    });
    assert.equal(refusal(reopened, "retry"), null);
    assert.equal(refusal(reopened, "discard"), null);
  }

  async end() {
    this.leave(true);
    await this.drain(this.controller.dispose());
    this.sqlite.close();
    rmSync(this.file, { force: true });
  }
}

test("nothing the person enters is lost or doubled, whatever happens", async (t) => {
  const property = fc.asyncProperty(
    fc.array(action, { minLength: 10, maxLength: 50, size: "max" }),
    async (actions) => {
      const run = new Run();
      await run.start(null);
      try {
        for (const [index, next] of actions.entries()) {
          await run.act(next);
          // Counted only with nothing parked.
          if (!run.stalled) {
            await run.quiesce();
            await run.check(`after ${index}: ${next.t}`);
          }
        }
        await run.quiesce();
        await run.check("released at the end");
        await run.checkListed("at the end");
        await run.restart();
        await run.check("after a restart at the end");
        await run.checkListed("after a restart at the end");
      } finally {
        await run.end();
      }
    },
  );
  // Runs again while a path is never reached, which is rare.
  let batch = 0;
  for (; batch < 5 && Object.values(REACHED).includes(0); batch++)
    await assertBatch(property, 40, batch);
  for (const [path, count] of Object.entries(REACHED))
    assert.ok(count > 0, unreached(path, batch));
  t.diagnostic(`reached: ${JSON.stringify(REACHED)}`);
  t.diagnostic(`seen: ${JSON.stringify(SEEN)}`);
});
