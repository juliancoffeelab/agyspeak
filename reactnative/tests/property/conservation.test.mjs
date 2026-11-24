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
  draftPhotos,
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
// and recording as saved, and what is typed while a message of it is being
// sent, which the draft holds until the send is answered), or the
// composer's unsent clip; or it was removed by their own action: clearing
// or deleting text, removing a draft photo, dropping a clip or the draft's
// recording, deleting the chat.
//
// The workspace runs on real SQLite with the app's own draft and recording
// session around it, driven as the composer drives them. Each thing entered
// is one item, known by a mark no other item has, so two equal texts are
// two items: a text by a token typed into the draft, a photo or recording
// by its bytes. After every step the items are counted where they are; a
// restart disposes the workspace and opens the same database again, after
// which only the disk is counted.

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
const PHOTOS_UNSHOWN =
  "Couldn’t show the photos given back to the message you were typing. They are still saved with it.";
const RECORDING_UNSHOWN =
  "Couldn’t show the recording given back to the message you were typing. It is still saved with it.";

const directory = mkdtempSync(join(tmpdir(), "agyspeak-conservation-"));
process.on("exit", () => rmSync(directory, { recursive: true, force: true }));
let databases = 0;

// How often each path that moves something was taken, over every run.
const REACHED = {
  "Stop gives back with text typed since": 0,
  "Stop gives back photos": 0,
  "a failed compaction gives back with text typed since": 0,
  "a failed compaction gives back photos": 0,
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
  // After a send's turn ended: the draft's save failed, or its photos or
  // recording couldn't be read after a refusal.
  "draft unsaved after a send": 0,
  "photos unread after a refusal": 0,
  "recording unread after a refusal": 0,
  "a send refused when its draft can't be saved": 0,
};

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
  // In a new chat (see `fresh`), storage fails as a send's turn ends.
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("fails-after"),
      fault: fc.constantFrom("flush", "list", "recording"),
    }),
  },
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
  // not, waits for room, may have text typed after it, and is stopped or
  // has its compaction fail.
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
);
const crowd = ({ photo, typed, end }) =>
  [
    "type-long",
    "send",
    "answer",
    ...(photo ? ["attach"] : []),
    "type-long",
    "send",
    ...(typed ? ["type"] : []),
    end,
  ].map((t) => ({ t }));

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

const settle = async () => {
  for (let turn = 0; turn < 40; turn++) await tick();
};
// A message of the draft's text, not of its recording, is being sent.
const sendingText = (draft) => draft.sending && !draft.sendingRecording;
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
    // The draft's text can't be saved, or its photos or recording read
    // once.
    this.draftFull = false;
    this.listFails = false;
    this.recordingFails = false;
    // The last error storage was made to fail with.
    this.injected = null;
    // The composer's pending sends, by chat: what each message carried.
    this.pending = new Map();
    // The chats whose last message was retried since it was sent.
    this.retried = new Set();
  }

  // A storage call failed with an error of its own, kept to be found as
  // the cause of the failure told.
  inject(message) {
    this.injected = new Error(message);
    return Promise.reject(this.injected);
  }

  // The failure told is `message`, caused by the error injected last.
  told(message) {
    const { error } = this.controller.state.getState();
    assert.equal(error?.message, message);
    assert.equal(error.cause, this.injected);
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
      return write(...args);
    };
    const saveDraft = store.saveDraft.bind(store);
    store.saveDraft = (...args) =>
      this.draftFull ? this.inject("disk full") : saveDraft(...args);
    const readPhotoDraft = store.readPhotoDraft.bind(store);
    store.readPhotoDraft = (...args) => {
      if (!this.listFails) return readPhotoDraft(...args);
      this.listFails = false;
      return this.inject("unreadable");
    };
    const readRecordingDraft = store.readRecordingDraft.bind(store);
    store.readRecordingDraft = (...args) => {
      if (!this.recordingFails) return readRecordingDraft(...args);
      this.recordingFails = false;
      return this.inject("unreadable");
    };
    const port = replies();
    this.store = store;
    this.sqlite = sqlite;
    this.requests = port.requests;
    this.controller = await workspace({
      store,
      openAt: null,
      reply: port.reply,
      models: { contextLength: () => CONTEXT_FLOOR },
    });
    if (openAt !== null) await this.controller.select(openAt);
    this.held = new Set();
    this.compose();
  }

  // The composer for the open draft: the app makes one per draft.
  compose() {
    this.draft = this.controller.state.getState().draft;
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
    });
  }

  // The composer goes, as it does when another chat opens or the app
  // closes: its clip goes with it. That is the app's choice, not the
  // person's, so it is kept apart: a clip left so may be in the log once,
  // if a send of it was saved, and nowhere else.
  leave() {
    const { clip, phase } = this.session.getSnapshot();
    // One being sent is the draft's once saved there.
    if (clip && phase !== "sending") this.items.get(clip.uri).fate = "left";
    void this.session.discard();
  }

  mark(kind) {
    const id = `${++this.marks}`;
    this.items.set(id, { kind, fate: null });
    return id;
  }

  get openId() {
    return this.controller.state.getState().open.getState().id;
  }

  // Where every item is now: a list of places by mark.
  async census() {
    for (const draft of this.held) if (!sendingText(draft)) await draft.flush();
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
    for (const draft of this.held)
      if (sendingText(draft)) tokens(draft.value.text, `typed:${draft.chatId}`);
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
    // The open draft shows the photos it has saved.
    if (!sendingText(this.draft))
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
    if (typed(this.draft.value.text) && pending.text)
      REACHED[`${path} with text typed since`]++;
    if (pending.photos) REACHED[`${path} photos`]++;
  }

  // Sends as the composer does: the draft's recording, or the clip saved
  // as it, if there is one, else the draft.
  send() {
    const chatId = this.openId;
    const draft = this.draft;
    const snapshot = this.session.getSnapshot();
    const clip = snapshot.clip && snapshot.phase === "ready";
    if (clip || draft.getRecording()) {
      if (draft.sending || draft.suspended) return;
      const data = clip && this.clips.get(snapshot.clip.uri);
      const pending = { text: false, photos: false, recording: true };
      this.pending.set(chatId, pending);
      this.retried.delete(chatId);
      void (async () => {
        const staged =
          !clip ||
          (await this.session.send((clip) =>
            this.controller.stageRecording({
              data,
              format: clip.format,
              durationMillis: clip.durationMillis,
            }),
          ));
        // The composer that saved it may be gone by then.
        if (!staged || this.draft !== draft || draft.suspended) return;
        const result = await this.controller.sendRecording();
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
    void (async () => {
      const inputs = photos ? await draftPhotos(draft) : [];
      await draft.submit(
        (typed) => this.controller.send(typed, inputs),
        () => {},
        photos,
      );
    })().finally(() => this.pending.delete(chatId));
  }

  async act(next) {
    const { controller } = this;
    const draft = this.draft;
    const chat = openChat(controller);
    switch (next.t) {
      case "type":
      case "type-long": {
        if (draft.suspended) break;
        const mark = this.mark("text");
        const words = next.t === "type" ? " words" : FILLER;
        draft.edit(`${draft.value.text} ⟦${mark}⟧${words}`);
        break;
      }
      case "erase": {
        const found = draft.value.text.match(TOKEN) ?? [];
        if (!found.length || draft.suspended) break;
        const token = found[next.pick % found.length];
        draft.edit(draft.value.text.replace(token, ""));
        this.items.get(token.slice(1, -1)).fate = "removed";
        break;
      }
      case "clear":
        if (draft.suspended) break;
        for (const token of draft.value.text.match(TOKEN) ?? [])
          this.items.get(token.slice(1, -1)).fate = "removed";
        draft.edit("");
        break;
      case "attach": {
        // Discarding the recording stands where adding a photo would.
        if (draft.sending || draft.suspended || draft.getRecording()) break;
        const mark = this.mark("photo");
        const data = base64(`photo ${mark}.`);
        this.byData.set(data, mark);
        try {
          await draft.addPhotos([
            { data, thumbnail: "/9j/", width: 10, height: 10 },
          ]);
        } catch {
          // Past the draft's limit: never entered.
          this.items.get(mark).fate = "removed";
        }
        break;
      }
      case "detach": {
        const photos = draft.getPhotos();
        if (!photos.length || draft.sending || draft.suspended) break;
        const photo = photos[next.pick % photos.length];
        const row = this.sqlite
          .prepare("SELECT data FROM media WHERE id = ?")
          .get(Number(photo.key));
        await draft.removePhoto(photo.key);
        if (row) this.items.get(this.byData.get(row.data)).fate = "removed";
        break;
      }
      case "record": {
        // The draft's recording stands where the record button would.
        if (this.session.getSnapshot().phase !== "idle" || draft.getRecording())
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
          if (draft.sending || draft.suspended) break;
          const row = this.sqlite
            .prepare("SELECT data FROM media WHERE id = ?")
            .get(Number(recording.key));
          await draft.removeRecording();
          this.items.get(this.byData.get(row.data)).fate = "removed";
          break;
        }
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
        controller.command({ kind: "stop" });
        break;
      case "discard": {
        const last = chat.log.findLast((entry) => entry.kind === "user");
        const text = draft.value.text;
        const photos = draft.getPhotos();
        if (controller.command({ kind: "discard" }) !== null) break;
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
        if (controller.command({ kind: "retry" }) === null)
          this.retried.add(this.openId);
        break;
      case "compact":
        controller.command({ kind: "compact" });
        break;
      case "model":
        await controller
          .chooseModel(chat.model.id === "test/model" ? "other" : "test/model")
          .catch(() => {});
        break;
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
        controller.command({ kind: "save-again" });
        break;
      case "switch": {
        const ids = this.chats();
        const target = next.pick % (ids.length + 1);
        const pending = this.pending.get(this.openId);
        if (pending?.recording) pending.away = true;
        this.leave();
        // A draft left unsent is closed; one with a message being sent is
        // kept for its chat.
        if (!draft.sending) this.held.delete(draft);
        await controller.select(target === ids.length ? null : ids[target]);
        this.compose();
        break;
      }
      case "delete": {
        const ids = this.chats();
        const id = ids[next.pick % ids.length];
        const places = await this.census();
        const opened = id === this.openId;
        if (opened) this.leave();
        if (!(await controller.remove(id))) break;
        for (const held of this.held)
          if (held.chatId === id) this.held.delete(held);
        for (const [mark, found] of places)
          if (found.some((place) => place.endsWith(`:${id}`)))
            this.items.get(mark).fate = "removed";
        if (opened) this.compose();
        break;
      }
      case "write-fails":
        await this.fresh();
        for (const t of ["disk-full", "type", "send"]) await this.step({ t });
        break;
      case "give-up":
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
        await this.fresh();
        for (const part of crowd(next)) await this.step(part);
        break;
      case "close-mid-reply":
        await this.fresh();
        for (const part of closeMidReply(next)) await this.step(part);
        break;
      case "away":
        await this.away(next);
        break;
      case "fails-after":
        await this.failsAfter(next);
        break;
      case "fails-before":
        await this.failsBefore();
        break;
      case "restart":
        REACHED["a restart"]++;
        await this.restart();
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
    if (end === "restart") return await this.step({ t: "restart" });
    const chatId = this.openId;
    await this.step({ t: "switch", pick: this.chats().length });
    if (end === "stop")
      await this.step({ t: "switch", pick: this.chats().indexOf(chatId) });
    await this.step({ t: end });
  }

  // A message sent as the composer sends one; as its turn ends, something
  // is typed and storage fails: the draft's save for "flush", or the read
  // of its photos for "list", whose message is refused while the chat's
  // first reply is written. The result still comes, the failure is told,
  // and once the disk is back nothing is lost. The draft is emptied first,
  // so what is sent is no longer than the sequence means.
  async failsAfter({ fault }) {
    await this.fresh();
    assert.ok(!this.draft.sending);
    await this.step({ t: "clear" });
    for (let left = this.draft.getPhotos().length; left > 0; left--)
      await this.step({ t: "detach", pick: 0 });
    if (fault === "recording") return await this.recordingFailsAfter();
    await this.step({ t: "type" });
    if (fault === "list")
      for (const t of ["send", "attach", "type"]) await this.step({ t });
    const draft = this.draft;
    const chatId = this.openId;
    const photos = draft.getPhotos().length > 0;
    const inputs = photos ? await draftPhotos(draft) : [];
    this.pending.set(chatId, { text: true, photos });
    this.retried.delete(chatId);
    const result = await draft.submit(
      async (text) => {
        const result = await this.controller.send(text, inputs);
        await this.act({ t: "type" });
        if (fault === "flush") this.draftFull = true;
        else this.listFails = true;
        return result;
      },
      () => {},
      photos,
    );
    this.pending.delete(chatId);
    assert.equal(result, fault === "flush" ? "saved" : "refused");
    this.told(fault === "flush" ? DRAFT_UNSAVED : PHOTOS_UNSHOWN);
    assert.equal(this.listFails, false);
    REACHED[
      fault === "flush"
        ? "draft unsaved after a send"
        : "photos unread after a refusal"
    ]++;
    this.draftFull = false;
    await this.check("storage failed after a send, then came back");
  }

  // A long recording saved as the draft's waits for room to be made after
  // a long exchange, and Stop gives it back; the draft's recording can't
  // be read after: the one shown stays, which is the one saved, and the
  // failure is told.
  async recordingFailsAfter() {
    for (const t of ["type-long", "send", "answer"]) await this.step({ t });
    await this.step({ t: "record", long: true });
    const draft = this.draft;
    const staged = await this.session.send((clip) =>
      this.controller.stageRecording({
        data: this.clips.get(clip.uri),
        format: clip.format,
        durationMillis: clip.durationMillis,
      }),
    );
    assert.ok(staged);
    const recording = draft.getRecording();
    assert.notEqual(recording, null);
    const chatId = this.openId;
    this.pending.set(chatId, { text: false, photos: false, recording: true });
    const sent = this.controller.sendRecording();
    await settle();
    assert.equal(openChat(this.controller).phase.kind, "making-room");
    this.recordingFails = true;
    await this.act({ t: "stop" });
    const result = await sent;
    this.pending.delete(chatId);
    assert.equal(result, "refused");
    assert.equal(this.recordingFails, false);
    assert.equal(draft.getRecording(), recording);
    this.told(RECORDING_UNSHOWN);
    REACHED["recording unread after a refusal"]++;
    await this.check("a recording unread after a refusal, then read");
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
    this.draftFull = true;
    let saved = false;
    const result = await draft.submit(
      async () => {
        saved = true;
        return "saved";
      },
      () => {},
      false,
    );
    assert.equal(result, "refused");
    assert.equal(saved, false, "nothing is sent");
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
    this.leave();
    await this.controller.dispose();
    this.sqlite.close();
    this.full = false;
    this.draftFull = false;
    this.listFails = false;
    this.recordingFails = false;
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
    this.leave();
    await this.controller.dispose();
    this.sqlite.close();
    rmSync(this.file, { force: true });
  }
}

test("nothing the person enters is lost or doubled, whatever happens", async () => {
  const property = fc.asyncProperty(
    fc.array(action, { minLength: 10, maxLength: 50, size: "max" }),
    async (actions) => {
      const run = new Run();
      await run.start(null);
      try {
        for (const [index, next] of actions.entries()) {
          await run.act(next);
          await run.check(`after ${index}: ${next.t}`);
        }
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
});
