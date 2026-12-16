import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import { recoverRecordings } from "../../src/features/chat/runtime/recordings.ts";
import { summarizeDraft } from "../../src/features/chat/storage/contracts.ts";
import { RecordingSession } from "../../src/device/recording/RecordingSession.ts";
import { createAudioArbiter } from "../../src/device/audio.ts";

// Nothing the person enters is lost or doubled. Whatever happens to a chat,
// every text they typed and every photo or recording they attached is in
// exactly one place: a chat's saved log, a chat's draft (its text, photos
// and recording as saved, or text and a recording it holds that no save has
// made durable yet); or it was removed by their own action: clearing or
// deleting text, removing a draft photo, discarding the draft's recording,
// deleting the chat. A finished recording is its draft's from the moment it
// ends, whatever the composer does: its file and the draft's row naming it
// hold it until its bytes are saved, and once the app has closed it is in
// its chat's draft or log. Only what the app never took is not counted: an
// edit it refused, a photo past the draft's limit. Every Send and Discard
// pressed ends done or told.
//
// The workspace runs on real SQLite with the app's own draft and recording
// session around it, driven as the composer drives them. Each thing entered
// is one item, known by a mark no other item has, so two equal texts are
// two items: a text by a token typed into the draft, a photo or recording
// by its bytes. After every step the items are counted where they are, as
// the app left them: what is on disk is what it saved, and a draft's text
// is counted as the draft holds it. A draft with nothing unsaved holds the
// text it saved. A restart disposes the workspace and opens the same
// database again, after which everything is on disk. The open draft shows
// exactly the photos and recording it has saved at every step, a message
// being sent from it included, and a message written from a draft names
// exactly the photos that draft lists.
//
// The process can also die: nothing closes, and the app opens again on
// the disk as it was. That is the one loss allowed, and only of what, as
// it died, had never been on disk and was text a live draft held unsaved,
// carried by a storage call not yet committed, or a recording whose file
// no row names yet (see `crash`). Text erased since its draft's last save
// is there again. The disk is the database file and the recordings'
// files, and each durable effect on it, a transaction committed or a file
// written or deleted, is a point the process may die at: a recording is on
// disk while a draft's row names its file and the file is there, or its
// bytes are saved. SQLite is
// trusted to be atomic, a transaction not committed as the process died
// being as if never begun, so there are no others. At every point, what
// dying there would keep is checked; some points are opened as the app
// opens after dying (see `probe`), and a `kill` dies at one of the last
// step's points or now, and the run goes on from there.
//
// Any commit can fail, as a full disk fails it: each step says which of
// its commits does, the app closing included. What it carried stays where
// it was, and the failure is told; a save that fails as the app closes
// may lose what it carried, once told. Time passes as a run says.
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
// The marks of the items typed into `text`.
const marksIn = (text) =>
  (text.match(TOKEN) ?? []).map((token) => token.slice(1, -1));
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

// Time, which moves only as a run says, after each step: the draft's
// autosave, the app's clock and a reply's frames run on it, from 0 at each
// run's start.
let clock = null;
const TIMED = ["setTimeout", "Date"];

// How many of a run's durable effects are opened as the app opens after
// dying there, drawn from all of them: every one in a run with no more.
const PROBES = 6;
// The error a failed commit throws, as a full disk fails it.
const FULL = "database or disk is full";
// The store's calls that remove what they carry: the person's removals.
const REMOVING = new Set([
  "removePhotoDraft",
  "removeRecordingDraft",
  "remove",
]);
// The way a run opens first.
const FIRST = {
  openAt: null,
  recording: false,
  interrupted: false,
  makingRoom: false,
  on: "a first reply",
};

// Numbers drawn from `seed`, the same each time.
const drawn = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// Whether `value` holds `error`, as a property or a cause, at any depth.
const holds = (value, error, seen = new Set()) => {
  if (value === error) return true;
  if (value === null || typeof value !== "object" || seen.has(value))
    return false;
  seen.add(value);
  if (value instanceof Error && holds(value.cause, error, seen)) return true;
  return Object.values(value).some((inner) => holds(inner, error, seen));
};

// The database file `file` as it is, to be put back with `restore`.
const snapshot = (file) => ({
  db: readFileSync(file),
  wal: existsSync(`${file}-wal`) ? readFileSync(`${file}-wal`) : null,
});
// Removes database `file` with its write-ahead log and shared memory.
const removed = (file) => {
  for (const suffix of ["", "-wal", "-shm"])
    rmSync(`${file}${suffix}`, { force: true });
};
const restore = (taken, file) => {
  removed(file);
  writeFileSync(file, taken.db);
  if (taken.wal) writeFileSync(`${file}-wal`, taken.wal);
};
const copied = (items) =>
  new Map([...items].map(([mark, item]) => [mark, { ...item }]));

const directory = mkdtempSync(join(tmpdir(), "agyspeak-conservation-"));
process.on("exit", () => rmSync(directory, { recursive: true, force: true }));
// A run stopped by a signal goes by its exit too, so leaves no files.
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => process.exit(1));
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
  "a sent recording's composer left before its file was read": 0,
  "a recording still in its file, its composer left as another chat opened": 0,
  "a recording still in its file as the app closed": 0,
  "a recording's save failed as its chat was left": 0,
  "a recording saved from its file as the app opened": 0,
  "a draft's save failed": 0,
  // The process killed, by what it lost or was doing.
  "killed with typing unsaved": 0,
  "killed with a storage call parked": 0,
  "killed with a recording no row names yet": 0,
  "killed as a message is made ready to send": 0,
  "killed while a reply is written": 0,
  "dying with a photo's save not yet committed": 0,
  "killed between two durable effects of one step": 0,
  "a crash's disk reopened": 0,
  "a commit failed": 0,
  "a commit failed as the app closed": 0,
  "two drafts unsaved as the app closed, a save of them failing": 0,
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
  "drop-recording",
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
  "keepRecording",
  "saveRecording",
  "dropKeptRecording",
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
  { weight: 1, arbitrary: fc.constant({ t: "drop-recording" }) },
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
  // The process dies, at a durable effect of the step before or now, and
  // the app opens again.
  {
    weight: 2,
    arbitrary: fc.record({ t: fc.constant("kill"), at: fc.nat() }),
  },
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
  // Opening it waits for the recording's file written as the draft's, then
  // its save, its file read first. Then they are released ("read"), the app
  // closes as they wait ("restart"), or the process dies ("kill"). With
  // `fail`, every save of it fails until another chat opens.
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("late-read"),
      then: fc.constantFrom("read", "restart", "kill"),
      fail: fc.boolean(),
    }),
  },
  // A message answered, text typed after it, and a new chat opened with
  // that draft's save failing: the draft is kept unsaved with its chat, to
  // be saved again as the app closes. Two of them leave two chats so.
  { weight: 4, arbitrary: fc.constant({ t: "strand" }) },
);
// A commit that fails, by its order among the writes of a step, or none.
const failing = (none) =>
  fc.nat({ max: none + 5 }).map((n) => (n >= none ? n - none : null));
// A step: what is done, how long passes after it, and which of its
// commits fails.
const step = fc.record({
  do: action,
  wait: fc.oneof(fc.constant(0), fc.nat({ max: 1000 })),
  fails: failing(42),
});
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
  constructor(seed) {
    clock.reset();
    clock.enable({ apis: TIMED, now: 0 });
    this.file = join(directory, `${databases++}.db`);
    // Every item entered, by its mark: "removed" once the person removed
    // it, or the app never took it.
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
    // What each chat being deleted held as its deletion ran, by chat:
    // removed with it (see `delete`).
    this.removing = new Map();
    // How many times a chat was opened, and that count as each draft's
    // message was sent.
    this.opens = 0;
    this.sentAt = new Map();
    // The recordings whose file was read for their send, by mark.
    this.fileRead = new Set();
    // The next save of a recording's bytes fails.
    this.saveFails = false;
    // The recordings' files on disk: their data, by mark, which is each
    // file's name.
    this.files = new Map();
    // The recordings whose Discard is pressed and hasn't ended, by mark:
    // removed by the person, unless it fails.
    this.discarding = new Set();
    // Sends and Discards pressed that ended neither done nor told.
    this.silent = [];
    // The store's calls not yet settled, each with what it carries; the
    // one being made, and the one whose storage runs.
    this.calls = new Set();
    // What removals committed took off the disk, by mark: removed, though
    // the call that did may have settled before its answer is seen.
    this.removed = new Set();
    this.calling = null;
    this.running = null;
    // The durable effects so far, the current step's and the one's before
    // it, each with what dying just after it would leave (see `effect`).
    this.effects = 0;
    this.thisStep = [];
    this.lastStep = [];
    this.snapshots = true;
    // The effects to open as the app opens after dying there.
    this.sample = [];
    this.random = drawn(seed);
    // The chat ids issued.
    this.issued = 0;
    // What the app opens as, while it opens.
    this.starting = null;
    // What dying at an effect would lose that it may not.
    this.violations = [];
    // The step, and which of its commits fails, counting them.
    this.stepAt = "start";
    this.failAt = null;
    this.writes = 0;
    // Commits failed and not yet found told, and the errors the composer,
    // as the app's screens do, told from what it was given back.
    this.unseen = [];
    this.heard = new Set();
    // What the commits that failed as the app closed carried, by mark.
    this.closing = false;
    // The chats whose draft's save failed as the app closed.
    this.failedDrafts = new Set();
    this.failedMarks = new Set();
  }

  // A call to the store that parks while storage is held, or while an
  // older call is parked, which it may not overtake.
  // A call to a store of a process killed never ends (see `kill`).
  // Each call is known until it settles, with what it carries.
  park(store, name, life) {
    const call = store[name].bind(store);
    store[name] = (...args) => {
      if (life.dead) return new Promise(() => {});
      const issued = {
        name,
        marks: this.carried(name, args),
        // The chat whose draft it saves.
        draft: name === "saveDraft" ? args[0] : null,
        committed: false,
      };
      this.calls.add(issued);
      const made = () => {
        this.calling = issued;
        try {
          return call(...args);
        } finally {
          this.calling = null;
        }
      };
      const done =
        !this.holding && this.parked.length === 0
          ? made()
          : new Promise((resolve) =>
              this.parked.push(() => {
                const ran = made();
                resolve(ran);
                return ran;
              }),
            );
      const settled = () => this.calls.delete(issued);
      done.then(settled, settled);
      return done;
    };
  }

  // The mark of the media saved under `key`, if an item's.
  markOf(key) {
    const row = this.query.media.get(Number(key));
    return row ? this.byData.get(row.data) : undefined;
  }

  // What store call `name` with `args` carries, as of when it is asked:
  // the marks of the text, photos and recordings in it. A removal carries
  // what it removes; a chat's deletion, what the chat holds as it runs.
  carried(name, args) {
    if (name === "remove") return () => this.removing.get(args[0]) ?? [];
    const marks = new Set();
    const keyed = (key) => {
      const mark = this.markOf(key);
      if (mark) marks.add(mark);
    };
    const visit = (value) => {
      if (typeof value === "string") {
        for (const mark of marksIn(value)) marks.add(mark);
        if (this.byData.has(value)) marks.add(this.byData.get(value));
      } else if (Array.isArray(value)) value.forEach(visit);
      else if (value !== null && typeof value === "object")
        for (const [field, inner] of Object.entries(value))
          if (field === "key") keyed(inner);
          else visit(inner);
    };
    if (name === "removePhotoDraft") keyed(args[1]);
    else if (name === "removeRecordingDraft") {
      const row = this.query.recording.get(args[0]);
      if (row?.media_id !== null && row?.media_id !== undefined)
        keyed(row.media_id);
      else if (row) marks.add(row.file);
    } else if (name === "keepRecording") marks.add(args[1].file);
    else visit(args);
    return () => marks;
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
  // older read is parked. It fails as a read does if the file is gone.
  readFile(mark) {
    const read = () => {
      if (!this.files.has(mark)) throw new Error("No such file");
      this.fileRead.add(mark);
      return this.files.get(mark);
    };
    if (!this.holding && this.reads.length === 0)
      return new Promise((resolve) => resolve(read()));
    return new Promise((resolve, reject) =>
      this.reads.push(() => {
        try {
          resolve(read());
        } catch (error) {
          reject(error);
        }
      }),
    );
  }

  // A recording's file deleted, by the composer of a process alive.
  unlink(uri) {
    if (this.files.delete(uri)) this.effect("a recording's file deleted");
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
  // that, which a parked file read may finish before. The chat open still,
  // as when it couldn't be left or was opened again, keeps its composer.
  opened() {
    this.saveFails = false;
    if (this.controller.state.getState().open === this.shown) {
      this.switching = false;
      return;
    }
    if (this.reads.length > 0) this.leaving = true;
    else this.unmount();
  }

  // The composer of a chat no longer open goes, and the open chat's comes.
  unmount() {
    if (!this.leaving && !this.switching) return;
    this.leaving = false;
    this.switching = false;
    this.leave("opened");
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
  // composer still to go goes before a parked read finishes, and the reads
  // finish before the actions are waited for: an action may wait for a
  // recording's save, which waits for its file's read.
  async quiesce() {
    this.holding = false;
    for (;;) {
      while (this.parked.length > 0) await this.release();
      await settle();
      if (this.leaving) this.unmount();
      else if (this.reads.length > 0) await this.read();
      else if (this.later.length > 0) await Promise.all(this.later.splice(0));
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

  // The app opens at the chat `stopped` names, as it stopped (see
  // `stopping`). Its own writes as it opens don't fail.
  async start(stopped) {
    this.starting = stopped;
    this.held = new Set();
    this.session = null;
    this.calls.clear();
    const failAt = this.failAt;
    this.failAt = null;
    const { store, sqlite } = connect(this.file);
    await store.initialize();
    // As the app's random ids, no id is issued twice in a run: the test
    // store's count starts again with each connection, and would give a
    // new chat the id of one deleted, whose late writes would land in it.
    const taken = sqlite.prepare("SELECT 1 FROM chats WHERE id = ?");
    store.createId = () => {
      for (;;) {
        const id = ++this.issued === 1 ? "chat" : `chat-${this.issued}`;
        if (!taken.get(id)) return id;
      }
    };
    this.sqlite = sqlite;
    // What is on disk is read as another connection sees it: committed,
    // not what the app's open transaction has written so far.
    const reader = new DatabaseSync(this.file, { readOnly: true });
    this.reader = reader;
    this.query = {
      chat: reader.prepare("SELECT 1 FROM chats WHERE id = ?"),
      entries: reader.prepare("SELECT chat_id, body FROM entries"),
      drafts: reader.prepare("SELECT chat_key, text FROM drafts"),
      photos: reader.prepare("SELECT chat_key, media_id FROM draft_photos"),
      recordings: reader.prepare(
        "SELECT chat_key, file, media_id FROM draft_recordings",
      ),
      recording: reader.prepare(
        "SELECT file, media_id FROM draft_recordings WHERE chat_key = ?",
      ),
      media: reader.prepare("SELECT data FROM media WHERE id = ?"),
      changes: sqlite.prepare("SELECT total_changes() AS n"),
    };
    const life = { dead: false };
    this.journal(store, sqlite, life);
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
    store.saveDraft = (...args) => {
      if (this.draftFull) return this.inject("disk full");
      return saveDraft(...args);
    };
    const save = store.saveRecording.bind(store);
    store.saveRecording = (...args) => {
      if (!this.saveFails) return save(...args);
      if (this.switching && this.shown.id === args[0])
        REACHED["a recording's save failed as its chat was left"]++;
      return this.inject("disk full");
    };
    // What the chat holds as its deletion runs, read in storage's order
    // just before it.
    const remove = store.remove.bind(store);
    store.remove = (id) => {
      void store.db.run(async () => this.removing.set(id, this.within(id)));
      return remove(id);
    };
    for (const name of STORE_CALLS) this.park(store, name, life);
    this.life = life;
    const port = replies();
    this.store = store;
    this.requests = port.requests;
    // What the workspace told, oldest first.
    this.tellings = [];
    const tell = (told) => this.tellings.push(told);
    // The recordings' files, as the app reads and deletes them.
    const files = {
      exists: (file) => this.files.has(file),
      read: (file) => this.readFile(file),
      remove: (file) => {
        if (!life.dead) this.unlink(file);
      },
    };
    // As the app opens, the recordings still in their files are saved.
    const unsaved = "SELECT 1 FROM draft_recordings WHERE file IS NOT NULL";
    if (sqlite.prepare(unsaved).get())
      REACHED["a recording saved from its file as the app opened"]++;
    await recoverRecordings(store, files, tell);
    this.controller = await workspace({
      store,
      openAt: null,
      reply: port.reply,
      models: { contextLength: () => CONTEXT_FLOOR },
      tell,
      files,
    });
    // A failure shown, however briefly, is told.
    const heard = new WeakSet();
    const listen = (state) => {
      this.notice([state.openFailure, state.chatsFailure]);
      for (const session of this.controller.sessions.values())
        if (!heard.has(session)) {
          heard.add(session);
          this.notice(session.view.getState().chat.phase);
          session.view.subscribe((view) => this.notice(view.chat.phase));
        }
    };
    this.controller.state.subscribe((state, previous) => {
      if (state.open !== previous.open) this.opens++;
      listen(state);
    });
    listen(this.controller.state.getState());
    if (stopped.openAt !== null) await this.controller.select(stopped.openAt);
    this.compose();
    this.failAt = failAt;
    this.starting = null;
  }

  // Every commit goes through here: one that fails, as its step says, or
  // a durable effect. Each is known by the store call whose storage runs
  // it. A transaction that changed nothing is no write.
  journal(store, sqlite, life) {
    const exec = sqlite.exec.bind(sqlite);
    const changes = () => this.query.changes.get().n;
    let seen = changes();
    sqlite.exec = (sql) => {
      if (sql === "ROLLBACK") {
        exec(sql);
        seen = changes();
        return;
      }
      if (sql !== "COMMIT") {
        if (sql.includes("BEGIN") && changes() !== seen)
          this.violations.push(`a write outside a transaction, before ${sql}`);
        return exec(sql);
      }
      if (changes() === seen || life.dead) return exec(sql);
      const call = this.running;
      if (this.failAt !== null && this.writes++ === this.failAt) {
        this.failAt = null;
        const error = new Error(FULL);
        this.unseen.push({ error, call: call?.name ?? "unknown" });
        REACHED["a commit failed"]++;
        if (this.closing) {
          REACHED["a commit failed as the app closed"]++;
          for (const mark of call?.marks() ?? []) this.failedMarks.add(mark);
          if (call?.draft) this.failedDrafts.add(call.draft);
        }
        if (call?.name === "saveDraft") REACHED["a draft's save failed"]++;
        throw error;
      }
      exec(sql);
      seen = changes();
      if (call) call.committed = true;
      if (call && REMOVING.has(call.name))
        for (const mark of call.marks()) this.removed.add(mark);
      this.effect(`${call?.name ?? "unknown"} committed`);
    };
    const run = store.db.run.bind(store.db);
    store.db.run = (action) => {
      const owner = this.calling;
      return run(async (db) => {
        this.running = owner;
        try {
          return await action(db);
        } finally {
          this.running = null;
        }
      });
    };
  }

  // Where every item on disk is, by mark.
  onDisk() {
    const disk = new Map();
    this.stored((mark, place) => {
      if (!disk.has(mark)) disk.set(mark, []);
      disk.get(mark).push(place);
    });
    return disk;
  }

  // A durable effect, `what`: the process may die just after it. What
  // that would leave of each item is kept with the disk as it is, and what
  // it would lose that it may not is a violation, found at the next check.
  effect(what) {
    try {
      const disk = this.onDisk();
      for (const mark of disk.keys()) {
        const item = this.items.get(mark);
        if (item) item.durable = true;
      }
      const crash = this.crash(disk);
      const at = `effect ${this.effects} (${what}) in step ${this.stepAt}`;
      for (const problem of crash.problems)
        this.violations.push(`dying after ${at}: ${problem}`);
      this.effects++;
      if (crash.lost.photo)
        REACHED["dying with a photo's save not yet committed"]++;
      if (!this.snapshots) return;
      const entry = {
        at,
        ...crash,
        files: new Map(this.files),
        stopped: this.stopping(),
        flags: this.flags(),
        disk: snapshot(this.file),
      };
      this.thisStep.push(entry);
      // Drawn so each effect is as likely to be opened.
      if (this.sample.length < PROBES) this.sample.push(entry);
      else {
        const slot = Math.floor(this.random() * this.effects);
        if (slot < PROBES) this.sample[slot] = entry;
      }
    } catch (error) {
      this.violations.push(`the journal failed: ${error.stack}`);
    }
  }

  // A step begins: the effects of the one before are where a kill in it
  // may die, and its commit `fails` fails, counting from 0.
  begin(at, fails) {
    this.stepAt = at;
    this.failAt = fails;
    this.writes = 0;
    this.lastStep = this.thisStep;
    this.thisStep = [];
  }

  // What dying now, the disk as `disk` has it, would leave of each item,
  // and what it would lose that it may not: anything on disk stays, in one
  // place, in its chat, and text erased since its draft's last save there
  // is there again. What isn't on disk is lost only if it never was and
  // was text a live draft held unsaved, carried by a storage call not yet
  // committed, or a recording in its file that no row names yet. What a
  // removal running carries, or a Discard pressed, goes with it.
  crash(disk) {
    const typing = new Set();
    for (const draft of this.held)
      for (const mark of marksIn(draft.value.text)) typing.add(mark);
    const carried = new Set();
    const removing = new Set();
    for (const call of this.calls)
      for (const mark of call.marks())
        if (REMOVING.has(call.name)) removing.add(mark);
        else if (!call.committed) carried.add(mark);
    const items = copied(this.items);
    const problems = [];
    const lost = { text: false, photo: false, recording: false };
    for (const [mark, item] of items) {
      const found = disk.get(mark) ?? [];
      const at = (p) => p === `log:${item.chat}` || p === `draft:${item.chat}`;
      if (found.length > 1 || !found.every(at))
        problems.push(
          `${item.kind} ${mark}, entered in ${item.chat}, is on disk in [${found.join(", ")}]`,
        );
      if (found.length > 0) {
        if (item.fate === "removed" && item.kind === "text") item.fate = null;
        continue;
      }
      if (item.fate !== null) continue;
      if (
        removing.has(mark) ||
        this.removed.has(mark) ||
        this.discarding.has(mark)
      ) {
        item.fate = "removed";
        continue;
      }
      const kept =
        typing.has(mark) ||
        carried.has(mark) ||
        (item.kind === "recording" && this.files.has(mark));
      if (item.durable)
        problems.push(`${item.kind} ${mark} was on disk, and is on none`);
      else if (!kept)
        problems.push(
          `${item.kind} ${mark}, on no disk, was neither unsaved typing, carried by a storage call not yet committed, nor a recording in its file`,
        );
      item.fate = "killed";
      lost[item.kind] = true;
    }
    return { items, problems, lost };
  }

  // What was going on, for what a kill reached.
  flags() {
    if (this.starting) return { parked: false, sending: false, writing: false };
    return {
      parked: this.parked.length > 0,
      sending: this.open.sending,
      writing: openChat(this.controller).phase.kind === "writing",
    };
  }

  // A failure the person is shown: each failed commit it holds is told.
  notice(shown) {
    for (const { error } of this.unseen)
      if (holds(shown, error)) this.heard.add(error);
  }

  // Each failed commit is to be told: by the workspace, shown in its
  // state or a chat's (see `start`), or by the composer from what it was
  // given back.
  hear(when) {
    this.unseen = this.unseen.filter(
      ({ error }) => !this.heard.has(error) && !holds(this.tellings, error),
    );
    assert.deepEqual(
      this.unseen.map(({ call }) => call),
      [],
      `${when}: a commit that failed is told`,
    );
  }

  // The composer for the open chat: the app makes one each time a chat
  // opens, with that chat's session and its draft, which lives as long as
  // the session does.
  compose() {
    this.shown = this.controller.state.getState().open;
    this.draft = this.shown.draft;
    this.held.add(this.draft);
    const { life } = this;
    this.session = new RecordingSession({
      permission: async () => true,
      prepare: async () => {},
      record: () => {},
      stop: async () => {},
      status: () => ({ isRecording: false, durationMillis: 0 }),
      uri: () => null,
      remove: (uri) => {
        if (!life.dead) this.unlink(uri);
      },
      audio: createAudioArbiter(),
      refused: () => {},
      // The composer tells what failed.
      failed: (message, cause) => this.heard.add(cause),
      stoppedAtLimit: () => {},
    });
  }

  // The composer goes, `as` another chat "opened" or the app closes (a
  // "restart", or the run's "end"). A recording of its draft's, sent or
  // not, is the draft's still, to be in its draft or log.
  leave(as) {
    for (const draft of this.held) {
      const recording = draft.getRecording();
      if (recording?.kind !== "file") continue;
      const mark = recording.kept.file;
      // As the app closes, a recording of any draft's is to be saved.
      if (as === "restart")
        REACHED["a recording still in its file as the app closed"]++;
      if (draft !== this.draft) continue;
      if (this.items.get(mark).sent && !this.fileRead.has(mark))
        REACHED["a sent recording's composer left before its file was read"]++;
      if (as === "opened")
        REACHED[
          "a recording still in its file, its composer left as another chat opened"
        ]++;
    }
    this.session.setActive(false);
  }

  // An item entered in the open draft's chat.
  mark(kind) {
    const id = `${++this.marks}`;
    this.items.set(id, {
      kind,
      fate: null,
      chat: this.draft.chatId,
    });
    return id;
  }

  get openId() {
    return this.controller.state.getState().open.id;
  }
  // The open chat's session, which the conversation's commands go to.
  get open() {
    return this.controller.state.getState().open;
  }

  // Where every item is now: a list of places by mark. A live draft's text
  // is counted as the draft holds it: in "draft:" its chat where it holds
  // it as saved, in "unsaved:" where no save has made it durable yet. Text
  // saved that it no longer holds, erased since, is in "erased:".
  async census() {
    await settle();
    const places = new Map();
    const add = (mark, place) => {
      if (!places.has(mark)) places.set(mark, []);
      places.get(mark).push(place);
    };
    const live = new Map([...this.held].map((draft) => [draft.chatId, draft]));
    const saved = new Map();
    this.stored((mark, place, text) => {
      const chat = place.slice(place.indexOf(":") + 1);
      if (!text || !live.has(chat)) return add(mark, place);
      if (!saved.has(chat)) saved.set(chat, new Set());
      saved.get(chat).add(mark);
    });
    for (const [chat, draft] of live) {
      const kept = saved.get(chat) ?? new Set();
      const holds = new Set(marksIn(draft.value.text));
      for (const mark of holds)
        add(mark, kept.has(mark) ? `draft:${chat}` : `unsaved:${chat}`);
      for (const mark of kept)
        if (!holds.has(mark)) add(mark, `erased:${chat}`);
      // A recording in its file that no row of its draft's names yet.
      const recording = draft.getRecording();
      if (recording?.kind === "file") {
        const mark = recording.kept.file;
        if (!places.get(mark)?.includes(`draft:${chat}`))
          add(mark, `unsaved:${chat}`);
      }
    }
    return places;
  }

  // The marks chat `id` holds: in its log and draft as saved, and in its
  // draft as typed and recorded.
  within(id) {
    const marks = new Set();
    this.stored((mark, place) => {
      if (place === `log:${id}` || place === `draft:${id}`) marks.add(mark);
    });
    for (const draft of this.held)
      if (draft.chatId === id) {
        for (const mark of marksIn(draft.value.text)) marks.add(mark);
        const recording = draft.getRecording();
        if (recording?.kind === "file") marks.add(recording.kept.file);
      }
    return marks;
  }

  // Each mark saved, `at` its place, and whether it is a draft's text.
  stored(at) {
    const tokens = (text, place, draft) => {
      for (const mark of marksIn(text)) at(mark, place, draft);
    };
    const media = (key, place) => {
      const mark = this.markOf(key);
      if (mark) at(mark, place);
    };
    for (const row of this.query.entries.all()) {
      const entry = JSON.parse(row.body);
      if (entry.kind !== "user") continue;
      const place = `log:${row.chat_id}`;
      tokens(entry.text, place, false);
      for (const photo of entry.photos) media(photo.key, place);
      if (entry.audio) media(entry.audio.key, place);
    }
    for (const row of this.query.drafts.all())
      tokens(row.text, `draft:${row.chat_key}`, true);
    for (const row of this.query.photos.all())
      media(row.media_id, `draft:${row.chat_key}`);
    // A recording in its file is on disk while its file is there.
    for (const row of this.query.recordings.all())
      if (row.media_id !== null) media(row.media_id, `draft:${row.chat_key}`);
      else if (this.files.has(row.file)) at(row.file, `draft:${row.chat_key}`);
  }

  // History lists the open draft as saved, which is as it holds it once
  // nothing of it is unsaved or being sent. Listing the chats is slow, so
  // this is asked only where a run ends.
  // A recording whose file a failed write left unwritten as the draft's is
  // held and shown all the same, and written by the draft's next save: it is
  // listed once it is.
  async checkListed(when) {
    if (this.draft.sending || this.draft.unsaved) return;
    const { chats } = await this.store.readChats();
    const listed = chats.find((chat) => chat.id === this.draft.chatId).draft;
    const unwritten =
      this.draft.getRecording()?.kind === "file" &&
      !this.sqlite
        .prepare("SELECT 1 FROM draft_recordings WHERE chat_key = ?")
        .get(this.draft.chatId);
    assert.deepEqual(
      unwritten
        ? summarizeDraft({ ...this.draft.summary, recording: false })
        : this.draft.summary,
      listed,
      `${when}: History lists the draft as it holds it`,
    );
  }

  // The text chat `id`'s draft has saved.
  savedText(id) {
    const row = this.sqlite
      .prepare("SELECT text FROM drafts WHERE chat_key = ?")
      .get(id);
    return row?.text ?? "";
  }

  async check(when) {
    assert.deepEqual(
      this.violations,
      [],
      `${when}: dying at any durable effect keeps what it may`,
    );
    this.hear(when);
    const places = await this.census();
    for (const draft of this.held)
      if (!draft.unsaved)
        assert.equal(
          draft.value.text,
          this.savedText(draft.chatId),
          `${when}: the draft of ${draft.chatId}, with nothing unsaved, holds the text it saved`,
        );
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
    // And the recording it has saved, sent or not: its bytes, or its file
    // while they are only there, which it shows before a row names it.
    const row = this.sqlite
      .prepare("SELECT file, media_id FROM draft_recordings WHERE chat_key = ?")
      .get(this.draft.chatId);
    const shown = this.draft.getRecording();
    assert.deepEqual(
      shown === null
        ? null
        : shown.kind === "saved"
          ? { key: shown.audio.key }
          : { file: shown.kept.file },
      row === undefined
        ? shown?.kind === "file"
          ? { file: shown.kept.file }
          : null
        : row.media_id === null
          ? { file: row.file }
          : { key: String(row.media_id) },
      `${when}: the draft shows its saved recording`,
    );
    assert.deepEqual(
      this.silent,
      [],
      `${when}: every Send and Discard pressed ends done or told`,
    );
    for (const [mark, item] of this.items) {
      const found = places.get(mark) ?? [];
      // Erased, and still in its draft as saved until the next save.
      const erased = found.filter((place) => place.startsWith("erased:"));
      const expected =
        item.fate === null
          ? found.length === 1 && erased.length === 0
          : erased.length === found.length;
      assert.ok(
        expected,
        `${when}: ${item.kind} ${mark} ${item.fate ? `(${item.fate}) ` : ""}is in [${found.join(", ")}]`,
      );
      const chat = item.chat;
      assert.ok(
        found.every((p) =>
          ["log", "draft", "unsaved", "erased"].some(
            (at) => p === `${at}:${chat}`,
          ),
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
    pending.givenBack = true;
    if (pending.text) REACHED[`${path} text`]++;
    if (pending.photos) REACHED[`${path} photos`]++;
  }

  // Sends as the composer does, to the chat it shows: the draft's
  // recording if it holds one, else the draft. It ends done or told: saved,
  // or refused with something told as it was sent, given back by Stop or
  // a failed compaction, which the chat shows, or ended as the chat closed.
  send() {
    const chatId = this.openId;
    const draft = this.draft;
    const shown = this.shown;
    if (draft.sending || draft.suspended) return;
    const recording = draft.getRecording();
    if (recording?.kind === "file")
      this.items.get(recording.kept.file).sent = true;
    const pending = {
      text: recording === null && typed(draft.value.text),
      photos: recording === null && draft.getPhotos().length > 0,
      recording: recording !== null,
      givenBack: false,
      closed: false,
    };
    this.pending.set(chatId, pending);
    this.retried.delete(chatId);
    this.sentAt.set(draft, this.opens);
    const told = this.tellings.length;
    const sending = recording ? shown.sendRecording() : shown.send();
    void sending
      .then((result) => {
        if (result === "saved" || pending.closed) return;
        if (pending.givenBack) {
          if (pending.away)
            REACHED[
              "composer unmounted while a recording's send waits, then given back"
            ]++;
        } else if (this.tellings.length === told)
          this.silent.push(`a Send in ${chatId} refused, nothing told`);
      })
      .finally(() => {
        if (this.pending.get(chatId) === pending) this.pending.delete(chatId);
      });
  }

  // The app closes, or chat `id` is deleted: its sends end with it.
  endSends(id) {
    for (const [chat, pending] of this.pending)
      if (id === null || chat === id) pending.closed = true;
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
          this.edited(added);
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
          this.edited(removed);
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
        // Its file written, then picked.
        this.files.set(mark, data);
        this.effect("a recording's file written");
        // Picked, it is handed to the chat shown by its file, the draft's
        // from now.
        const { shown } = this;
        let keeping = null;
        await this.session.pick(
          async () => ({
            uri: mark,
            format: "m4a",
            durationMillis: next.long ? LONG_RECORDING : 1000,
          }),
          (clip) => {
            keeping = shown.keepRecording({
              file: clip.uri,
              format: clip.format,
              durationMillis: clip.durationMillis,
              levels: null,
            });
          },
        );
        if (keeping !== null) await this.when(keeping, () => {});
        break;
      }
      case "drop-recording": {
        // Discard stands where the recording does, and the composer is
        // locked while its chat changes.
        const recording = draft.getRecording();
        if (!recording || draft.suspended) break;
        const mark =
          recording.kind === "saved"
            ? this.markOf(recording.audio.key)
            : recording.kept.file;
        const sending = draft.sending;
        this.discarding.add(mark);
        await this.when(draft.removeRecording(), (removed) => {
          this.discarding.delete(mark);
          this.edited(removed);
          if (sending) {
            assert.deepEqual(removed, REFUSED_SENDING, "a removal is refused");
            assert.equal(draft.getRecording(), recording, "a refused removal");
            REACHED["a recording removal refused while a message is sent"]++;
          } else if (removed.ok) {
            this.items.get(mark).fate = "removed";
            if (draft.getRecording() !== null)
              this.silent.push(
                `a Discard in ${draft.chatId} left its recording`,
              );
          }
        });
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
          // The model picker tells a failed save.
          .catch((error) => this.heard.add(error));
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
        // Given back, the failure shows in its chat.
        const pending = this.pending.get(request.settings.sessionId);
        if (request.summary && pending) pending.givenBack = true;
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
        this.endSends(id);
        await this.when(controller.remove(id), (removed) => {
          if (!removed) {
            this.switching = false;
            return;
          }
          // What it held as it was deleted goes with it; what it didn't
          // hold was lost before.
          for (const mark of this.removing.get(id))
            this.items.get(mark).fate = "removed";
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
        this.saveFails = next.fail;
        await this.act({ t: "hold" });
        await this.step({ t: "record", long: false });
        await this.act({ t: "send" });
        await this.act({ t: "switch", pick: this.chats().length });
        if (next.then === "read")
          for (const t of ["release", "read-file"]) await this.act({ t });
        else await this.act({ t: next.then, at: 0 });
        break;
      case "strand":
        await this.quiesce();
        await this.fresh();
        for (const t of ["type", "send", "answer", "type"])
          await this.step({ t });
        // The next commit, the draft's save as its chat is left, fails.
        this.failAt = this.writes;
        await this.step({ t: "switch", pick: this.chats().length });
        break;
      case "restart":
        REACHED["a restart"]++;
        await this.restart();
        break;
      case "kill":
        await this.kill(next);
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

  // An edit of the draft given back failed, which the composer tells, as
  // the app's screens do.
  edited(result) {
    if (!result.ok && result.error.kind === "storage")
      this.heard.add(result.error.cause);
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
    await this.savedAgain();
    for (let turn = 0; turn < 100 && this.waiting(); turn++)
      await this.step({ t: "answer" });
    await this.savedAgain();
  }

  // The open chat saved again until it is: a step's commit fails once at
  // most.
  async savedAgain() {
    for (
      let turn = 0;
      turn < 2 && openChat(this.controller).phase.kind === "unsaved";
      turn++
    )
      await this.step({ t: "save-again" });
  }

  async away({ end }) {
    await this.fresh();
    for (const t of ["type-long", "send", "answer"]) await this.step({ t });
    await this.step({ t: "record", long: true });
    await this.step({ t: "send" });
    // Removing the recording being sent is refused.
    await this.step({ t: "drop-recording" });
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
    // The failure it is about is its own, the draft's save: no commit of
    // the step fails, which could keep the new chat from opening.
    this.failAt = null;
    await this.fresh();
    assert.ok(!this.draft.sending);
    await this.step({ t: "clear" });
    for (let left = this.draft.getPhotos().length; left > 0; left--)
      await this.step({ t: "detach", pick: 0 });
    const draft = this.draft;
    // Typed, and not yet saved.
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

  // What the open chat was doing as the app stopped, to see that it opens
  // as it should (see `reopen`); as the app opens, what it opens as.
  stopping() {
    if (this.starting) return this.starting;
    const openAt = this.openId;
    // A chat whose deletion is on disk, still open until its delete
    // returns: the app opens at the new chat, with nothing going on.
    if (!this.query.chat.get(openAt))
      return {
        openAt: null,
        recording: false,
        interrupted: false,
        makingRoom: false,
        on: "a first reply",
      };
    const chat = openChat(this.controller);
    const { phase } = chat;
    return {
      openAt,
      recording: this.pending.get(openAt)?.recording ?? false,
      interrupted: chat.saving === null && phase.kind === "writing",
      makingRoom: chat.saving === null && phase.kind === "continuing",
      on:
        phase.kind === "continuing" || chat.log.at(-1)?.kind === "compaction"
          ? "a continuation"
          : this.retried.has(openAt)
            ? "a retried reply"
            : "a first reply",
    };
  }

  // The app opens again, at the chat `stopped` names. A reply whose write
  // was saved with its request out opens failed because the app closed, to
  // be retried or discarded; one compacted to go on opens cut off, to be
  // continued. Whether it was a reply written.
  async reopen(stopped) {
    this.full = false;
    this.draftFull = false;
    this.saveFails = false;
    this.pending.clear();
    this.retried.clear();
    await this.start(stopped);
    if (stopped.makingRoom) {
      const reopened = openChat(this.controller);
      assert.equal(reopened.phase.kind, "ready");
      assert.equal(refusal(reopened, "continue"), null);
    }
    if (!stopped.interrupted) return false;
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
      thinking: null,
    });
    assert.equal(refusal(reopened, "retry"), null);
    assert.equal(refusal(reopened, "discard"), null);
    return true;
  }

  // The app closes and opens again; any of its saves as it closes may
  // fail, as the step says. What a save that failed carried, told, may be
  // lost: nothing can keep it.
  async restart() {
    const stopped = this.stopping();
    this.leaving = false;
    this.switching = false;
    this.failedMarks = new Set();
    this.failedDrafts = new Set();
    const unsaved = [...this.held].filter((draft) => draft.unsaved).length;
    this.closing = true;
    this.endSends(null);
    this.leave("restart");
    try {
      await this.drain(this.controller.dispose());
    } finally {
      this.closing = false;
    }
    if (unsaved >= 2 && this.failedDrafts.size > 0)
      REACHED["two drafts unsaved as the app closed, a save of them failing"]++;
    this.hear("as the app closed");
    const disk = this.onDisk();
    for (const mark of this.failedMarks) {
      const item = this.items.get(mark);
      if (item && item.fate === null && !disk.has(mark))
        item.fate = "unsaved as the app closed";
    }
    // Text erased from a draft whose save failed stays in it, as saved.
    for (const [mark, item] of this.items)
      if (
        item.fate === "removed" &&
        item.kind === "text" &&
        this.failedDrafts.has(item.chat) &&
        disk.get(mark)?.includes(`draft:${item.chat}`)
      )
        item.fate = null;
    this.sqlite.close();
    this.reader.close();
    const written = await this.reopen(stopped);
    // A recording whose send was given back as the app closed is the
    // draft's, and shows there.
    if (stopped.recording && this.draft.getRecording())
      REACHED["app closed in that window, reopened"]++;
    if (written) REACHED[`closed on ${stopped.on}`]++;
  }

  // The process dies now, or just after a durable effect of the step
  // before, as `next.at` picks: nothing closes or saves after it, no parked
  // call or file read runs, no timer fires, and its store answers nothing
  // again. The app opens on the disk as that effect left it (see `crash`
  // for what it may lose).
  async kill(next) {
    const pick = next.at % (this.lastStep.length + 1);
    let entry;
    if (pick === 0) {
      const crash = this.crash(this.onDisk());
      assert.deepEqual(crash.problems, [], "before a kill");
      entry = {
        ...crash,
        files: this.files,
        stopped: this.stopping(),
        flags: this.flags(),
        disk: null,
      };
    } else {
      entry = this.lastStep[pick - 1];
      if (pick < this.lastStep.length)
        REACHED["killed between two durable effects of one step"]++;
    }
    if (entry.lost.text) REACHED["killed with typing unsaved"]++;
    if (entry.lost.photo)
      REACHED["dying with a photo's save not yet committed"]++;
    if (entry.lost.recording)
      REACHED["killed with a recording no row names yet"]++;
    if (entry.flags.parked) REACHED["killed with a storage call parked"]++;
    if (entry.flags.sending)
      REACHED["killed as a message is made ready to send"]++;
    if (entry.flags.writing) REACHED["killed while a reply is written"]++;
    this.endSends(null);
    this.life.dead = true;
    this.sqlite.close();
    this.reader.close();
    if (entry.disk) restore(entry.disk, this.file);
    this.items = copied(entry.items);
    this.files = new Map(entry.files);
    const now = Date.now();
    clock.reset();
    clock.enable({ apis: TIMED, now });
    this.holding = false;
    this.parked = [];
    this.reads = [];
    this.later = [];
    this.leaving = false;
    this.switching = false;
    this.discarding.clear();
    this.unseen = [];
    await this.reopen(entry.stopped);
  }

  // The run ends: nothing fails or is kept to open as it closes.
  async end() {
    this.failAt = null;
    this.snapshots = false;
    this.endSends(null);
    this.leave("end");
    await this.drain(this.controller.dispose());
    this.sqlite.close();
    this.reader.close();
    removed(this.file);
  }
}

// The app opens on the disk as effect `entry` left it, from a run of
// `seed`, and closes and opens again: what it keeps is checked as a run's.
async function probe(from, entry, seed) {
  const run = new Run(seed);
  run.snapshots = false;
  run.items = copied(entry.items);
  run.files = new Map(entry.files);
  run.byData = from.byData;
  run.marks = from.marks;
  run.issued = from.issued;
  run.removing = from.removing;
  restore(entry.disk, run.file);
  REACHED["a crash's disk reopened"]++;
  run.stepAt = `opened after dying at ${entry.at}`;
  try {
    await run.reopen(entry.stopped);
    await run.check(`opened after dying at ${entry.at}`);
    await run.restart();
    await run.check(`opened after dying at ${entry.at}, then restarted`);
  } finally {
    await run.end();
  }
}

test("nothing the person enters is lost or doubled, whatever happens", async (t) => {
  clock = t.mock.timers;
  // A reply's duration, measured on the same clock.
  t.mock.method(performance, "now", () => Date.now());
  const property = fc.asyncProperty(
    fc.record({
      steps: fc.array(step, { minLength: 10, maxLength: 50, size: "max" }),
      // Which commit fails as the app closes at the end, or none.
      closing: fc.option(fc.nat({ max: 2 }), { nil: null, freq: 3 }),
      seed: fc.integer(),
    }),
    async ({ steps, closing, seed }) => {
      const run = new Run(seed);
      await run.start(FIRST);
      try {
        for (const [index, next] of steps.entries()) {
          run.begin(`${index}: ${next.do.t}`, next.fails);
          await run.act(next.do);
          if (next.wait > 0) {
            clock.tick(next.wait);
            await settle();
          }
          // Counted only with nothing parked.
          if (!run.stalled) {
            await run.quiesce();
            await run.check(`after ${index}: ${next.do.t}`);
          }
        }
        run.begin("the end", null);
        await run.quiesce();
        await run.check("released at the end");
        await run.checkListed("at the end");
        run.begin("a restart at the end", closing);
        await run.restart();
        await run.check("after a restart at the end");
        await run.checkListed("after a restart at the end");
      } finally {
        await run.end();
      }
      for (const entry of run.sample) await probe(run, entry, seed);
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
