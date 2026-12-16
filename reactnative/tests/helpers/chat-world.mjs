import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import * as compactionModule from "../../src/features/chat/runtime/compaction.ts";
import * as logModule from "../../src/features/chat/runtime/log.ts";
import * as machineModule from "../../src/features/chat/runtime/machine.ts";
import { historyEntry as savedEntry } from "../../src/migrations/index.ts";
import {
  chatBudget,
  COMPACT_AT_MEDIA_BYTES,
  compactionInstruction,
  continueInstruction,
  FRAMING_TOKENS,
  loadTokenizer,
  CONTEXT_TOO_SMALL,
  messageEstimate,
  NO_ROOM,
  SUMMARY_HEADING,
  SUMMARY_TOO_LARGE,
  textTokens,
} from "../../src/features/chat/runtime/compaction.ts";
import { requestIssue } from "../../src/features/chat/runtime/capability.ts";
import {
  endsBlock,
  tailStart,
} from "../../src/features/chat/runtime/breaks.ts";
import {
  compactionPlan,
  logIssue,
  testExports as logTests,
} from "../../src/features/chat/runtime/log.ts";
import {
  draftHeld,
  endingWords,
  ENDINGS,
  openChat,
  refusal,
  step,
  UNSAVED,
  testExports as machineTests,
} from "../../src/features/chat/runtime/machine.ts";

const { MEDIA_BUDGET_BYTES, PHOTO_LEFT_OUT, RECORDING_LEFT_OUT } = logTests;
const {
  ALL_SAVED,
  COMMANDS,
  COMPACTING,
  CONTINUING,
  LAST_FAILED,
  MAKING_ROOM,
  MODEL_IN_USE,
  NOT_COMPACTED,
  NOTHING_RUNNING,
  REASONING_IN_USE,
  NOTHING_TO_RETRY,
  ONLY_FAILED,
  STILL_SAVING,
  WRITING,
} = machineTests;

await loadTokenizer();

const MOCK_MEDIA_TAKEN = { audio: null, image: null };
const MOCK_MEDIA_REFUSED = {
  audio: "No audio here.",
  image: "No photos here.",
};
// The chat's models: a large one, the same id after its alias moved, a
// small text-only one with a short output limit, and one below the floor.
// Each reasons its own way: at efforts it may turn off, at efforts it
// can't, on or off, always, and not at all.
export const MOCK_MODELS = [
  {
    id: "a",
    answering: "a1",
    contextLength: 128_000,
    maxOutput: 100_000,
    issues: MOCK_MEDIA_TAKEN,
    reasoning: { kind: "efforts", efforts: ["high", "medium", "low", "none"] },
  },
  {
    id: "a",
    answering: "a2",
    contextLength: 128_000,
    maxOutput: 100_000,
    issues: MOCK_MEDIA_TAKEN,
    reasoning: { kind: "efforts", efforts: ["xhigh", "high", "minimal"] },
  },
  {
    id: "b",
    answering: "b",
    contextLength: 4_000,
    maxOutput: 400,
    issues: MOCK_MEDIA_REFUSED,
    reasoning: { kind: "toggle" },
  },
  {
    id: "b",
    answering: "b",
    contextLength: 4_000,
    maxOutput: 400,
    issues: MOCK_MEDIA_TAKEN,
    reasoning: { kind: "fixed" },
  },
  {
    id: "c",
    answering: "c",
    contextLength: 3_000,
    maxOutput: 1_000,
    issues: MOCK_MEDIA_TAKEN,
    reasoning: { kind: "none" },
  },
];
// The levels a run may choose, some offered by no model.
export const MOCK_LEVELS = ["xhigh", "high", "low", "none", "on", "ultra"];
// What a request asks of reasoning, at `chosen`: the level where the model
// offers it, else its lowest, and nothing when it offers no choice.
function reasoningAsked(reasoning, chosen) {
  if (reasoning.kind === "toggle") return { enabled: chosen === "on" };
  if (reasoning.kind !== "efforts") return null;
  const { efforts } = reasoning;
  return { effort: efforts.includes(chosen) ? chosen : efforts.at(-1) };
}
// The first of them in the smallest window a chat works within, where a few
// short messages reach every line of the budget.
export const MOCK_SMALL_WINDOW = { ...MOCK_MODELS[0], contextLength: 4_000 };

const WORDS = ["alpha", "beta", "gamma", "delta", "omega", "sigma"];
// Text of at most `tokens` tokens, in paragraphs.
function text(tokens, seed) {
  if (tokens <= 0) return "";
  const words = [];
  for (let index = 0; index < tokens; index++) {
    words.push(WORDS[(seed + index * 7) % WORDS.length]);
    if (index % 23 === 22) words.push(".\n\n");
  }
  let shown = words.join(" ");
  while (shown && textTokens(shown) > tokens)
    shown = shown.slice(0, Math.floor(shown.length * 0.8)).trimEnd();
  return shown;
}

// A message's true tokens, when the provider counts `scale` of what the
// estimate does for text: what a request must fit within. Every count the
// provider reports is the true one, so the chat's sizes are never below it.
function size(message, scale) {
  const words = (shown) => Math.floor(scale * textTokens(shown));
  if (message.role === "system")
    return (
      FRAMING_TOKENS +
      words(SUMMARY_HEADING) +
      words(message.text.slice(SUMMARY_HEADING.length))
    );
  const bare = messageEstimate({ text: "" });
  const media = message.media.map(
    (media) =>
      messageEstimate({
        text: "",
        ...(media.kind === "photo"
          ? { photos: [media.photo] }
          : {
              audio: {
                encodedLength: media.audio.encodedLength,
                durationMillis: media.audio.durationMillis,
              },
            }),
      }) - bare,
  );
  return bare + sum(media) + words(message.text);
}
const requestTokens = (messages, scale) =>
  FRAMING_TOKENS +
  messages.reduce((all, message) => all + size(message, scale), 0);

// What the test reads the log as, written out here rather than taken from
// the code that builds requests and compactions.
const sum = (values) => values.reduce((all, value) => all + value, 0);
const bytes = (media) => Math.ceil((media.encodedLength * 3) / 4);
const said = (entry) => ({
  role: "user",
  text: entry.text,
  ...(entry.audio ? { audio: entry.audio } : {}),
  ...(entry.photos.length ? { photos: entry.photos } : {}),
});
const estimateOf = (message) =>
  messageEstimate({
    text: message.text,
    ...(message.audio
      ? {
          audio: {
            encodedLength: message.audio.encodedLength,
            ...(message.audio.durationMillis !== null
              ? { durationMillis: message.audio.durationMillis }
              : {}),
          },
        }
      : {}),
    ...(message.photos?.length ? { photos: message.photos } : {}),
  });
// The newest media within the budget; once one doesn't fit, it and all
// older are left out, each named after its message's text.
function carried(messages) {
  let remaining = MEDIA_BUDGET_BYTES;
  const fits = (media) => {
    remaining = bytes(media) > remaining ? -1 : remaining - bytes(media);
    return remaining >= 0;
  };
  return messages
    .toReversed()
    .map((message) => {
      const audio = message.audio !== undefined && fits(message.audio);
      const photos = (message.photos ?? []).toReversed().filter(fits);
      const left = [
        ...(message.audio && !audio ? [RECORDING_LEFT_OUT] : []),
        ...Array((message.photos?.length ?? 0) - photos.length).fill(
          PHOTO_LEFT_OUT,
        ),
      ];
      if (left.length === 0) return message;
      return {
        role: message.role,
        text: [message.text, left.join("\n")].filter(Boolean).join("\n\n"),
        ...(audio ? { audio: message.audio } : {}),
        ...(photos.length ? { photos: photos.toReversed() } : {}),
      };
    })
    .toReversed();
}
// What a request begins with: the last compaction's summary, what it keeps
// (each its ranges' text, a message's media with it) and its instruction,
// then the entries after it; each with where it came from.
function expand(log) {
  const found = log.findLastIndex((entry) => entry.kind === "compaction");
  const at = found === -1 ? null : found;
  const items = [];
  if (at !== null) {
    const { summary, kept, instruction } = log[at];
    items.push({
      source: { kind: "summary", summary },
      message: { role: "system", text: `${SUMMARY_HEADING}${summary.text}` },
    });
    for (const ranges of kept) {
      const first = log[ranges[0].entry];
      const text = ranges
        .map(({ entry, from, to }) => log[entry].text.slice(from, to))
        .join("");
      items.push({
        source: { kind: "kept", ranges },
        message:
          first.kind === "user"
            ? { ...said(first), text }
            : { role: "assistant", text },
      });
    }
    if (instruction !== null)
      items.push({
        source: { kind: "instruction" },
        message: { role: "user", text: instruction },
      });
  }
  log.forEach((entry, index) => {
    if (index > (at ?? -1) && entry.kind !== "compaction")
      items.push({
        source: { kind: "entry", index },
        message:
          entry.kind === "user"
            ? said(entry)
            : { role: "assistant", text: entry.text },
      });
  });
  const messages = carried(items.map((item) => item.message));
  return { at, items, messages, request: sent(items, messages) };
}
// What a request sends of `messages`, which come from `items`: a message
// from the person right after another is one message with it, their texts
// joined by a blank line and their media after, in order; the app's
// instructions stay apart.
function sent(items, messages) {
  const request = [];
  let open = false;
  messages.forEach((message, index) => {
    const media = [
      ...(message.audio ? [{ kind: "audio", audio: message.audio }] : []),
      ...(message.photos ?? []).map((photo) => ({ kind: "photo", photo })),
    ];
    const said =
      message.role === "user" && items[index].source.kind !== "instruction";
    const last = request.at(-1);
    if (said && open)
      request[request.length - 1] = {
        role: "user",
        text: [last.text, message.text].filter(Boolean).join("\n\n"),
        media: [...last.media, ...media],
      };
    else request.push({ role: message.role, text: message.text, media });
    open = said;
  });
  return request;
}
// A summary request of `request`, the messages it summarises, and its
// instruction: joined onto the last after a blank line when that is a user
// message, else a message of its own.
function asked(request, instruction) {
  const last = request.at(-1);
  return last?.role === "user"
    ? [
        ...request.slice(0, -1),
        {
          ...last,
          text: [last.text, instruction].filter(Boolean).join("\n\n"),
        },
      ]
    : [...request, { role: "user", text: instruction, media: [] }];
}
// An item's tokens to `answering`: a summary's as its model reported, a
// reply's own by what it wrote when written by it after the same
// compaction, else as estimated; never above the estimate.
function itemTokens(log, at, item, shown, answering) {
  const { source } = item;
  if (source.kind === "summary")
    return (
      FRAMING_TOKENS +
      textTokens(SUMMARY_HEADING) +
      (source.summary.model === answering
        ? source.summary.tokens
        : textTokens(source.summary.text))
    );
  if (source.kind === "instruction")
    return FRAMING_TOKENS + textTokens(shown.text);
  const guess = estimateOf(shown);
  const entry = source.kind === "entry" ? log[source.index] : null;
  if (
    entry?.kind !== "reply" ||
    entry.model !== answering ||
    entry.compaction !== at
  )
    return guess;
  const written =
    entry.usage?.completionTokens ??
    (entry.maxTokens === null
      ? textTokens(entry.text)
      : Math.min(textTokens(entry.text), entry.maxTokens));
  return Math.min(guess, FRAMING_TOKENS + written);
}
// The ranges an item is kept as: an entry's whole text.
const rangesOf = (log, { source }) =>
  source.kind === "kept"
    ? source.ranges
    : source.kind === "entry"
      ? [{ entry: source.index, from: 0, to: log[source.index].text.length }]
      : [];

// The compaction entry a summary request answered by `completion` makes,
// by the rules spelled out. `occasion` is what it was planned for: making
// room for a message of `incoming` tokens, continuing a reply, or the
// target after a reply or when asked.
function expectedEntry({ effect, model, log, occasion, covered }, completion) {
  const budget = chatBudget(model.contextLength);
  const { at, items, messages } = expand(log);
  // What it wrote as text, its reasoning left out when that's reported.
  const { completionTokens } = completion.usage;
  const { reasoningTokens } = completion;
  const summary = {
    text: completion.text.trim(),
    tokens:
      completionTokens === null
        ? effect.maxTokens
        : reasoningTokens === null || reasoningTokens > completionTokens
          ? completionTokens
          : completionTokens - reasoningTokens,
    model: completion.model,
  };
  // A partial pass keeps what the next pass still has to summarise.
  if (covered < items.length)
    return {
      kind: "compaction",
      summary,
      kept: items.slice(covered).map((item) => rangesOf(log, item)),
      pass: "partial",
      instruction: null,
    };
  // A final one keeps the latest exchange wholly after the last compaction
  // when its media is under the trigger and it fits beside the summary
  // within the target, and before a send leaves the message its room.
  let kept = [];
  const user = items.findLastIndex(
    ({ source }) =>
      source.kind === "entry" && log[source.index].kind === "user",
  );
  if (user !== -1) {
    const exchange = items.slice(user);
    const within =
      occasion.kind === "send" || occasion.kind === "resend"
        ? Math.min(budget.target, budget.cut - budget.room - occasion.incoming)
        : budget.target;
    const media = sum(
      exchange.map(({ source }) => {
        const entry = log[source.index];
        return entry.kind === "user"
          ? sum([entry.audio, ...entry.photos].filter(Boolean).map(bytes))
          : 0;
      }),
    );
    const tokens = sum(
      exchange.map((item, index) =>
        itemTokens(log, at, item, messages[user + index], model.answering),
      ),
    );
    const fits = (bound) =>
      media <= COMPACT_AT_MEDIA_BYTES && budget.summary + tokens <= bound;
    if (fits(within)) kept = exchange.map((item) => rangesOf(log, item));
    else if (fits(budget.target)) reached["kept but for the send"]++;
  }
  let instruction = null;
  // At a cut: the exchange kept, or else the reply's end within the tail
  // share from a clean break, and how to continue it.
  if (occasion.kind === "continue") {
    const asked = log.findLastIndex((entry) => entry.kind === "user");
    const parts = log
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry, index }) => index > asked && entry.kind === "reply");
    const joined = parts.map(({ entry }) => entry.text).join("");
    const whole = kept.length > 0;
    if (!whole) {
      const tail = tailStart(joined, (end) => textTokens(end) <= budget.tail);
      const ranges = [];
      let offset = 0;
      for (const { entry, index } of parts) {
        const from = Math.max(tail - offset, 0);
        if (from < entry.text.length)
          ranges.push({ entry: index, from, to: entry.text.length });
        offset += entry.text.length;
      }
      kept = ranges.length ? [ranges] : [];
    }
    instruction = continueInstruction({
      shown: whole ? "whole" : "end",
      at: endsBlock(joined) ? "paragraph" : "mid-text",
    });
  }
  return { kind: "compaction", summary, kept, pass: "final", instruction };
}

let keys = 0;

const PHASE_REASONS = new Set([
  ALL_SAVED,
  COMPACTING,
  CONTINUING,
  LAST_FAILED,
  MAKING_ROOM,
  MODEL_IN_USE,
  NOT_COMPACTED,
  NOTHING_RUNNING,
  REASONING_IN_USE,
  ONLY_FAILED,
  STILL_SAVING,
  UNSAVED,
  WRITING,
]);
const SETTLED = new Set(["ready", "failed", "compaction-failed", "unsaved"]);

// The log a compaction in `phase` was planned on.
function planned(chat) {
  const { phase } = chat;
  if (phase.kind === "making-room")
    return [...chat.log.slice(0, phase.base), ...phase.passes];
  if (phase.kind === "continuing")
    return [
      ...chat.log,
      ...(phase.cut.part ? [phase.cut.part] : []),
      ...phase.cut.passes,
    ];
  return chat.log;
}
// The compactions made and not yet written.
function passes(phase) {
  if (phase.kind === "unsaved") return passes(phase.resume);
  if (phase.kind === "making-room") return phase.passes;
  if (phase.kind === "continuing") return phase.cut.passes;
  return [];
}
const running = (phase) =>
  phase.kind === "unsaved" ? running(phase.resume) : phase;
const compacts = (phase) =>
  phase.kind === "compacting" ||
  phase.kind === "continuing" ||
  phase.kind === "making-room";
// What a compaction in `phase` is planned for.
const occasionOf = (phase) =>
  phase.kind === "making-room"
    ? { kind: "send", incoming: estimateOf(phase.message) }
    : phase.kind === "continuing"
      ? { kind: "continue" }
      : { kind: "target" };
// The effects carried out now or after the write under way.
export const coming = (chat, effects) => [
  ...effects,
  ...(chat.saving?.then ?? []),
  ...(chat.phase.kind === "unsaved" ? chat.phase.then : []),
];
// Whether what the screen shows as a failure has its details: a thrown
// error, or the facts a refusal was decided from.
const thrown = (cause) => cause instanceof Error;
const explained = (refusal) =>
  refusal !== null && Object.keys(refusal.facts).length > 0;
// Every sentence of the app's own: what the chat modules export, for the
// app or for tests only, what the screen says for each ending, and what this
// test's failed requests throw.
const SENTENCES = [
  ...[compactionModule, logModule, machineModule].flatMap((module) =>
    [...Object.values(module), ...Object.values(module.testExports)].filter(
      (value) => typeof value === "string" && / .*\.$/.test(value.trim()),
    ),
  ),
  ...Object.values(ENDINGS),
  endingWords("length", ""),
  "Provider down.",
];
// A reply entry's saved strings, but for what the model wrote and is.
const savedWords = (entry) =>
  Object.entries(entry)
    .filter(
      ([field, value]) =>
        typeof value === "string" && field !== "text" && field !== "model",
    )
    .map(([, value]) => value);
// What a compaction is blocked by, as `reached` counts it.
const blockedPath = (refusal) =>
  refusal.reason === CONTEXT_TOO_SMALL
    ? "too small"
    : refusal.reason === SUMMARY_TOO_LARGE
      ? "too large"
      : refusal.reason === MOCK_MEDIA_REFUSED.audio ||
          refusal.reason === MOCK_MEDIA_REFUSED.image
        ? "media"
        : null;
// A chat saved with a message larger than a compaction request, as a log
// edited by hand or undone from a compacted one can be at the cap.
export const MOCK_OVERSIZED = [
  {
    kind: "user",
    text: text(3_800, 0),
    audio: null,
    photos: [],
    postedAt: 0,
  },
  {
    kind: "reply",
    status: "complete",
    text: text(40, 1),
    ending: null,
    providerMessage: null,
    model: null,
    usage: null,
    maxTokens: null,
    compaction: null,
    postedAt: 0,
    elapsedMillis: null,
    thinking: null,
  },
];

// How often the rarer paths were taken, across runs.
export let reached = {
  partial: 0,
  kept: 0,
  end: 0,
  "left out": 0,
  "messages in a row": 0,
  returned: 0,
  "too small": 0,
  "too large": 0,
  media: 0,
  "failed reply": 0,
  "provider message": 0,
  // A pass that would have kept the exchange but for a send's room.
  "kept but for the send": 0,
  // The app closed while a reply was written, by what asked for it.
  "closed on a first reply": 0,
  "closed on a retried reply": 0,
  "closed on a continuation": 0,
  // The app closed while a reply was compacted to go on, cut by its line
  // or continued by hand.
  "closed while a cut reply makes room": 0,
  "closed while a continued reply makes room": 0,
  // A summary request whose instruction is joined onto a user message.
  "summary request ending on a user message": 0,
  // A message being sent: the model changed as it waits, given back unsent
  // as it waits, or the app closed as it waits.
  "model changed while sending": 0,
  unsent: 0,
  "closed while sending": 0,
  // A reply's first attempt that wrote nothing by the cut line: sent again
  // after a compaction, failed again, failed with nothing to compact, or
  // stopped or closed on while it waits to be sent again.
  "sent again after reasoning": 0,
  "failed after reasoning twice": 0,
  "nothing to compact after reasoning": 0,
  "stopped while sent again": 0,
  "closed while sent again": 0,
};

// Runs effects and answers them, checking the machine after every step.
export class World {
  constructor(model, scale, log) {
    this.scale = scale;
    this.chat = openChat(log, model, null, 0);
    this.clock = 0;
    this.stored = log;
    this.pending = new Map();
    this.aborted = [];
    this.write = null;
    this.facts = new Map();
    this.at = new Map();
    this.made = new Map();
    // The summary requests answered, with what they were answered with.
    this.answered = new Map();
    // Whether the message being answered was retried rather than sent.
    this.retried = false;
    // The message sent again since it was last sent or retried, as its
    // reply's first attempt wrote nothing.
    this.resent = null;
  }

  apply(event) {
    const before = this.chat;
    const known = new Set([...before.log, ...passes(before.phase)]);
    const outcome = step(before, event, (this.clock += 1000));
    const { chat, effects, refused } = outcome;
    this.chat = chat;
    if (refused === null && event.kind === "retry") this.retried = true;
    if (refused === null && event.kind.startsWith("send")) this.retried = false;
    if (refused === null && event.kind === "retry") this.resent = null;
    // c. A refusal changes nothing; an allowed command is never refused
    // for the phase.
    if (refused !== null) {
      assert.equal(chat, before);
      assert.deepEqual(effects, []);
    }
    if (event.kind in COMMANDS_BY_KIND) {
      const reason = refusal(before, event.kind);
      if (reason !== null) assert.equal(refused, reason);
      else if (refused !== null)
        assert.ok(!PHASE_REASONS.has(refused), refused);
      if (!COMMANDS[before.phase.kind].includes(event.kind))
        assert.notEqual(reason, null);
    }
    // A ready chat retries its last reply, and has none to retry once that
    // reply is discarded.
    if (chat.phase.kind === "ready") {
      const last = chat.log.at(-1);
      if (last?.kind === "user")
        assert.equal(refusal(chat, "retry"), NOTHING_TO_RETRY);
      if (last?.kind === "reply" && last.status === "complete")
        assert.equal(refusal(chat, "retry"), null);
    }
    // A message is refused for the room only when compacting can't make it.
    if (refused === NO_ROOM && event.kind.startsWith("send"))
      assert.equal(
        compactionPlan(before.log, before.model, { kind: "asked" }),
        null,
      );
    // a. The log is well formed and only grows, but for a retry, a
    // retried message sent after making room for it, or a discard.
    assert.equal(logIssue(chat.log), null, logIssue(chat.log));
    const resent = (phase) => phase.kind === "making-room" && phase.retry;
    if (
      event.kind !== "retry" &&
      event.kind !== "discard" &&
      !resent(running(before.phase))
    )
      before.log.forEach((entry, index) =>
        assert.equal(chat.log[index], entry, `entry ${index} changed`),
      );
    // d. A compaction lands where its request said, and is what its rules
    // make of the log it was planned on.
    for (const entry of [...chat.log, ...passes(chat.phase)])
      if (entry.kind === "compaction" && !known.has(entry)) {
        assert.equal(event.kind, "completed");
        assert.ok(!this.made.has(entry));
        this.made.set(entry, this.at.get(event.request));
        const { request, completion } = this.answered.get(event.request);
        assert.deepEqual(entry, expectedEntry(request, completion));
        if (entry.pass === "partial") reached.partial++;
        else if (
          ["paragraph", "mid-text"].some(
            (at) =>
              entry.instruction === continueInstruction({ shown: "end", at }),
          )
        )
          reached.end++;
        else if (entry.kept.length) reached.kept++;
      }
    // f. A message is sent only once Send is pressed, and while it waits
    // nothing is written or asked; the draft holds it from then until its
    // write commits, or it is given back or unsent.
    const was = running(before.phase);
    const now = running(chat.phase);
    if (refused === null && event.kind.startsWith("send"))
      assert.equal(was.kind, "sending");
    if (now.kind === "sending") {
      // A write of what came before it may still land as it waits.
      for (const effect of coming(chat, effects))
        assert.ok(effect.kind === "write" && effect.sent === null);
      if (event.kind !== "saved") assert.equal(chat.log, before.log);
      assert.equal(draftHeld(chat), now.message);
      if (was.kind === "sending") assert.equal(now.message, was.message);
      if (refused === null && event.kind === "change-model")
        reached["model changed while sending"]++;
    }
    if (was.kind === "sending" && refused === null) {
      const sent = event.kind === "send" ? "text" : "recording";
      if (event.kind === "unsent") {
        reached.unsent++;
        assert.equal(now.kind, "ready");
        assert.equal(draftHeld(chat), null);
      } else if (event.kind.startsWith("send"))
        assert.equal(draftHeld(chat), sent);
    }
    for (const effect of effects)
      if (effect.kind === "write" && effect.sent !== null)
        assert.equal(
          draftHeld(chat),
          effect.sent.audio !== null ? "recording" : "text",
        );
    if (
      event.kind === "saved" &&
      before.saving?.write.sent != null &&
      now.kind !== "sending"
    )
      assert.equal(draftHeld(chat), null);
    // g. A message that waited for room and wasn't sent is given back, the
    // passes made for it kept; a retried one's are dropped.
    const waiting = new Set(coming(before, []));
    const returned = coming(chat, effects).filter(
      (effect) => effect.kind === "return" && !waiting.has(effect),
    );
    if (
      was.kind === "making-room" &&
      now.kind !== "making-room" &&
      !chat.log.includes(was.message)
    ) {
      if (was.retry) assert.deepEqual(returned, []);
      else {
        reached.returned++;
        assert.deepEqual(returned, [{ kind: "return", message: was.message }]);
      }
      if (event.kind === "stop")
        assert.deepEqual(
          chat.log,
          was.retry ? before.log : [...before.log, ...was.passes],
        );
    }
    // A discard drops the failed reply, all that follows its message, and
    // gives nothing back: the message stays, unanswered, and the chat is
    // ready.
    if (event.kind === "discard" && refused === null) {
      assert.deepEqual(returned, []);
      const user = before.log.findLastIndex((entry) => entry.kind === "user");
      assert.deepEqual(chat.log, before.log.slice(0, user + 1));
      assert.equal(chat.phase.kind, "ready");
    }
    chat.log.forEach((entry, index) => {
      if (entry.kind === "compaction")
        assert.equal(index, this.made.get(entry));
    });
    // h. What the screen shows as a failure has its details: a failed
    // compaction's fault and block, and a failed save's cause.
    const shown = running(chat.phase);
    if (shown.kind === "compaction-failed") {
      const { fault, blocked } = shown;
      assert.ok(
        fault.kind === "thrown"
          ? thrown(fault.cause)
          : explained(fault.refusal),
        JSON.stringify(fault),
      );
      assert.ok(
        blocked === null || explained(blocked),
        JSON.stringify(blocked),
      );
      const path = blocked && blockedPath(blocked);
      if (path) reached[path]++;
    }
    if (chat.phase.kind === "unsaved") assert.ok(thrown(chat.phase.cause));
    // i. A failed reply written now has its fault in the phase, with its
    // details; no reply saves a sentence of the app's, only its ending's
    // code and the provider's own words.
    const last = chat.log.at(-1);
    if (
      last?.kind === "reply" &&
      last.status === "failed" &&
      !before.log.includes(last)
    ) {
      assert.equal(shown.kind, "failed");
      assert.notEqual(shown.fault, null);
    }
    if (shown.kind === "failed" && shown.fault !== null) {
      reached["failed reply"]++;
      assert.ok(
        shown.fault.kind === "thrown"
          ? thrown(shown.fault.cause)
          : explained(shown.fault.refusal),
        JSON.stringify(shown.fault),
      );
    }
    for (const entry of chat.log)
      if (entry.kind === "reply" && !before.log.includes(entry)) {
        if (entry.providerMessage !== null) reached["provider message"]++;
        for (const value of savedWords(entry))
          assert.ok(
            !SENTENCES.some((sentence) => value.includes(sentence)),
            `saved: ${value}`,
          );
      }
    // j. A reply's first attempt that writes nothing by the cut line is sent
    // again once, the log as it was, after a compaction made before it;
    // with nothing to compact, or sent again already, the reply fails,
    // worded so. Only a first attempt not yet sent again would be.
    if (now.kind === "writing")
      assert.equal(
        now.reply.resend,
        last?.kind === "user" && last !== this.resent,
      );
    if (
      event.kind === "completed" &&
      was.kind === "writing" &&
      event.request === was.reply.request &&
      was.reply.bound === "cut" &&
      event.completion.stopped === "length" &&
      event.completion.text === ""
    ) {
      const message = before.log.at(-1);
      const plan =
        was.reply.resend &&
        compactionPlan(before.log.slice(0, -1), before.model, {
          kind: "resend",
          message,
          incoming: estimateOf(message),
        });
      if (plan && plan.blocked === null) {
        reached["sent again after reasoning"]++;
        assert.equal(now.kind, "making-room");
        assert.equal(now.retry, "resend");
        assert.equal(now.message, message);
        assert.deepEqual(now.passes, []);
        assert.equal(chat.log, before.log);
        this.resent = message;
      } else {
        if (was.reply.resend) reached["nothing to compact after reasoning"]++;
        else if (message === this.resent)
          reached["failed after reasoning twice"]++;
        assert.equal(shown.kind, "failed");
        assert.equal(last.status, "failed");
        assert.equal(last.ending, "length");
        assert.equal(shown.fault.refusal.reason, endingWords("length", ""));
      }
    }
    // A failed part that reached the length limit is worded by what it
    // wrote.
    if (
      last?.kind === "reply" &&
      last.status === "failed" &&
      last.ending === "length" &&
      !before.log.includes(last)
    )
      assert.equal(
        shown.fault.refusal.reason,
        endingWords("length", last.text),
      );
    // Stopped as it waits to be sent again, the reply fails with nothing.
    if (
      was.kind === "making-room" &&
      was.retry === "resend" &&
      event.kind === "stop" &&
      refused === null
    ) {
      reached["stopped while sent again"]++;
      assert.deepEqual(chat.log.slice(0, -1), before.log);
      assert.equal(last.status, "failed");
      assert.equal(last.ending, "stopped");
      assert.equal(last.text, "");
    }
    for (const effect of effects) this.run(effect);
    const phase = running(chat.phase);
    if (compacts(phase))
      if (!this.at.has(phase.compaction.request))
        this.at.set(phase.compaction.request, phase.compaction.at);
    for (const effect of [
      ...(chat.saving?.then ?? []),
      ...(chat.phase.kind === "unsaved" ? chat.phase.then : []),
    ])
      if (effect.kind === "request" && !this.facts.has(effect.id))
        this.facts.set(effect.id, {
          model: chat.model,
          reasoning: chat.reasoning,
          log: planned({ ...chat, phase }),
          occasion: occasionOf(phase),
        });
    // e. Whatever runs has a request in flight or waiting for a write.
    if (phase.kind === "writing" || compacts(phase)) {
      const id =
        phase.kind === "writing"
          ? phase.reply.request
          : phase.compaction.request;
      const queued = [
        ...(chat.saving?.then ?? []),
        ...(chat.phase.kind === "unsaved" ? chat.phase.then : []),
      ].some((effect) => effect.kind === "request" && effect.id === id);
      assert.ok(this.pending.has(id) || queued, `request ${id} is lost`);
    }
    if (chat.saving !== null) assert.ok(this.write !== null);
    assert.equal(chat.store.length, this.stored.length);
    chat.store.forEach((entry, index) =>
      assert.equal(entry, this.stored[index]),
    );
    return outcome;
  }

  run(effect) {
    if (effect.kind === "return") return;
    if (effect.kind === "abort") {
      assert.ok(this.pending.has(effect.id));
      this.pending.delete(effect.id);
      this.aborted.push(effect.id);
      return;
    }
    if (effect.kind === "write") {
      assert.equal(this.write, null, "two writes at once");
      // Every entry written is one a read takes back.
      for (const entry of effect.entries) {
        const read = savedEntry.safeParse(JSON.parse(JSON.stringify(entry)));
        assert.ok(read.success, read.error?.message);
      }
      assert.ok(effect.sent === null || effect.entries.includes(effect.sent));
      this.write = effect;
      return;
    }
    const phase = running(this.chat.phase);
    const known = this.facts.get(effect.id) ?? {
      model: this.chat.model,
      reasoning: this.chat.reasoning,
      log: planned({ ...this.chat, phase }),
      occasion: occasionOf(phase),
    };
    const { model, log, occasion } = known;
    const budget = chatBudget(model.contextLength);
    const { messages, maxTokens } = effect;
    assert.equal(effect.model, model.id);
    // A reply asks for the level chosen as it was made; a summary, the
    // lowest.
    assert.deepEqual(
      effect.reasoning,
      reasoningAsked(
        model.reasoning,
        effect.purpose === "reply" ? known.reasoning : null,
      ),
    );
    // b. A request is read from the log, fits, and carries only what the
    // model takes.
    assert.equal(requestIssue(messages, model.issues), null);
    assert.ok(maxTokens > 0);
    messages.forEach((message, index) => {
      assert.ok(message.role !== "system" || index === 0);
      assert.ok(message.text || message.media.length);
      // No two messages in a row share a role.
      if (index > 0) assert.notEqual(messages[index - 1].role, message.role);
    });
    assert.equal(messages.at(-1).role, "user");
    const tokens = requestTokens(messages, this.scale);
    const expanded = expand(log);
    let covered = null;
    if (effect.purpose === "reply") {
      assert.deepEqual(messages, expanded.request);
      if (expanded.request.length < expanded.messages.length)
        reached["messages in a row"]++;
      if (messages.some((message) => message.text.includes(PHOTO_LEFT_OUT)))
        reached["left out"]++;
      const last = log.at(-1);
      assert.ok(
        last.kind === "user" ||
          (last.kind === "compaction" && last.instruction !== null),
      );
      assert.ok(budget.cut - tokens >= budget.room, "no room left");
      assert.ok(tokens + maxTokens <= budget.cut);
    } else {
      // The items it summarises, sent as the reply's request would be,
      // and the instruction last.
      const instruction = compactionInstruction(
        maxTokens,
        expanded.at !== null,
      );
      covered = [...Array(expanded.items.length + 1).keys()].find((count) =>
        isDeepStrictEqual(
          asked(
            sent(expanded.items, expanded.messages.slice(0, count)),
            instruction,
          ),
          messages,
        ),
      );
      assert.notEqual(covered, undefined, "a summary request isn't the log's");
      const last = messages.at(-1);
      assert.equal(last.role, "user");
      assert.ok(last.text.endsWith(instruction));
      if (last.text !== instruction)
        reached["summary request ending on a user message"]++;
      assert.ok(tokens + maxTokens <= budget.limit, "summary doesn't fit");
    }
    this.pending.set(effect.id, {
      effect,
      tokens,
      model,
      log,
      occasion,
      covered,
    });
  }

  latest() {
    const ids = [...this.pending.keys()];
    return ids.length ? Math.max(...ids) : null;
  }

  // A reply `reasoned` spends its room reasoning, writing nothing; a
  // summary reasons some, and other replies none.
  completion(request, { fill, stopped, reported, other, seed }, reasoned) {
    const { effect, tokens, model } = request;
    // A summary mostly arrives whole; a reply ends any way.
    const summary = effect.purpose === "summary";
    const ending = summary
      ? stopped === "timeout" && fill < 0.3
        ? stopped
        : null
      : stopped;
    const written = Math.max(
      ending === "length"
        ? effect.maxTokens
        : Math.floor((summary ? 0.2 + fill * 0.8 : fill) * effect.maxTokens),
      0,
    );
    if (reasoned && !summary)
      return {
        text: "",
        model: other ? "z" : model.answering,
        stopped: "length",
        usage: {
          costUSD: null,
          promptTokens: reported ? tokens : null,
          completionTokens: reported ? effect.maxTokens : null,
          cachedPromptTokens: null,
          cacheWritePromptTokens: null,
        },
        reasoningTokens: reported ? effect.maxTokens : null,
        thinking: null,
      };
    const shown = text(Math.floor(written / this.scale), seed);
    const reasoning = summary ? seed % 40 : 0;
    return {
      text: shown,
      model: other ? "z" : model.answering,
      stopped: ending,
      usage: {
        costUSD: null,
        promptTokens: reported ? tokens : null,
        completionTokens: reported
          ? Math.floor(this.scale * textTokens(shown)) + reasoning
          : null,
        cachedPromptTokens: null,
        cacheWritePromptTokens: null,
      },
      reasoningTokens: reported ? reasoning : null,
      thinking: null,
    };
  }

  // Sends a message as the draft does: Send pressed, unless it was, then
  // the message, unsent if the chat refuses it.
  sendAs(message, event) {
    const phase = running(this.chat.phase);
    if (phase.kind === "sending" && phase.message !== message)
      this.apply({ kind: "unsent" });
    if (running(this.chat.phase).kind !== "sending") {
      const pressed = this.apply({ kind: "begin-send", message });
      if (pressed.refused !== null) return pressed;
    }
    const outcome = this.apply(event);
    if (outcome.refused !== null) this.apply({ kind: "unsent" });
    return outcome;
  }

  act(action) {
    const id = this.latest();
    switch (action.t) {
      case "send":
        return this.sendAs("text", {
          kind: "send",
          text: text(action.tokens, action.seed),
          photos: action.photos.map((p) => ({ key: `p${keys++}`, ...p })),
        });
      case "record":
        return this.sendAs("recording", {
          kind: "send-recording",
          audio: {
            key: `r${keys++}`,
            format: "m4a",
            encodedLength: action.encodedLength,
            durationMillis: action.seconds * 1000,
            levels: null,
          },
        });
      // Send pressed, the message still being made ready.
      case "press":
        return this.apply({ kind: "begin-send", message: action.message });
      // The latest request answered, a reply's by reasoning alone when
      // `reason`.
      case "answer":
      case "reason": {
        if (id === null) return;
        const request = this.pending.get(id);
        this.pending.delete(id);
        const completion = this.completion(
          request,
          action,
          action.t === "reason",
        );
        this.answered.set(id, { request, completion });
        return this.apply({
          kind: "completed",
          request: id,
          completion,
          elapsedMillis: 700,
        });
      }
      case "fail":
        if (id === null) return;
        this.pending.delete(id);
        // A provider's error, with or without its own words, or the
        // request failing without one.
        return this.apply({
          kind: "request-failed",
          request: id,
          error: "Provider down.",
          providerError: [
            null,
            { message: null },
            { message: "Upstream overloaded" },
          ][action.how],
          cause: new Error("down"),
          elapsedMillis: 300,
        });
      case "chunk":
        if (id === null) return;
        return this.apply({
          kind: "chunk",
          request: id,
          text: text(Math.floor(action.fill * 50), action.seed),
        });
      case "stale": {
        const stale = this.aborted.at(-1);
        if (stale === undefined) return;
        return this.apply({
          kind: "completed",
          request: stale,
          completion: {
            text: "late",
            model: "a1",
            stopped: null,
            usage: {
              costUSD: null,
              promptTokens: null,
              completionTokens: null,
              cachedPromptTokens: null,
              cacheWritePromptTokens: null,
            },
            reasoningTokens: null,
            thinking: null,
          },
          elapsedMillis: 900,
        });
      }
      case "save": {
        if (this.write === null) return;
        const write = this.write;
        this.write = null;
        if (action.ok)
          this.stored = [...this.stored.slice(0, write.keep), ...write.entries];
        return this.apply(
          action.ok
            ? { kind: "saved" }
            : { kind: "save-failed", cause: new Error("disk") },
        );
      }
      case "model":
        return this.apply({
          kind: "change-model",
          model: MOCK_MODELS[action.index],
        });
      case "capabilities":
        return this.apply({
          kind: "capabilities",
          model: MOCK_MODELS[action.index],
        });
      case "reasoning":
        return this.apply({
          kind: "change-reasoning",
          level: MOCK_LEVELS[action.index],
        });
      case "allowed": {
        // One of the commands the phase takes, as a user who reads the
        // screen would choose.
        const kinds = COMMANDS[this.chat.phase.kind].filter((kind) =>
          ["retry", "continue", "compact", "discard", "save-again"].includes(
            kind,
          ),
        );
        if (kinds.length === 0) return;
        return this.apply({ kind: kinds[action.pick % kinds.length] });
      }
      case "pictures": {
        const saveAll = () => {
          while (this.write !== null) this.act({ t: "save", ok: true });
        };
        const send = (photos) =>
          this.act({ t: "send", tokens: 5, seed: action.seed, photos });
        if (this.chat.phase.kind !== "ready") return;
        if (send([action.older]).refused !== null) return;
        saveAll();
        if (this.latest() === null) return;
        this.act({
          t: "answer",
          fill: 0.05,
          stopped: null,
          reported: true,
          other: false,
          seed: action.seed,
        });
        saveAll();
        if (this.chat.phase.kind !== "ready") return;
        const outcome = send(action.newer);
        saveAll();
        return outcome;
      }
      case "shrink": {
        const saveAll = () => {
          while (this.write !== null) this.act({ t: "save", ok: true });
        };
        const exchange = (tokens, photos) => {
          if (this.chat.phase.kind !== "ready") return;
          if (
            this.act({ t: "send", tokens, seed: action.seed, photos })
              .refused !== null
          )
            return;
          saveAll();
          if (this.latest() === null) return;
          this.act({
            t: "answer",
            fill: 0.2,
            stopped: null,
            reported: true,
            other: false,
            seed: action.seed,
          });
          saveAll();
        };
        this.act({ t: "model", index: 3 });
        exchange(5, [action.photo]);
        this.act(
          action.to === "model"
            ? { t: "model", index: 4 }
            : { t: "capabilities", index: 2 },
        );
        return exchange(action.tokens, []);
      }
      case "close":
        return this.close(action.landed);
      // A message on the smallest window, its reply cut at the cut line,
      // its continuation's compaction answered `summaries` times, and the
      // app closed.
      case "cut-close": {
        const saveAll = () => {
          while (this.write !== null) this.act({ t: "save", ok: true });
        };
        saveAll();
        if (this.chat.phase.kind !== "ready") return;
        this.apply({ kind: "change-model", model: MOCK_SMALL_WINDOW });
        this.act({
          t: "send",
          tokens: action.tokens,
          seed: action.seed,
          photos: [],
        });
        saveAll();
        if (this.chat.phase.kind !== "writing") return;
        const answer = (fill, stopped) =>
          this.act({
            t: "answer",
            fill,
            stopped,
            reported: true,
            other: false,
            seed: action.seed,
          });
        answer(1, "length");
        saveAll();
        for (let pass = 0; pass < action.summaries; pass++) {
          if (this.latest() === null) break;
          answer(0.5, null);
          saveAll();
        }
        return this.close(action.landed);
      }
      // A reply cut on the smallest window and the app closed before any
      // pass: it opens and goes on by hand, and the app closes again while
      // that makes room.
      // On the smallest window, `exchanges` answered, then a message whose
      // reply's first attempt spends its room reasoning; then what it is
      // sent again for is answered and the reply `then` reasons again or is
      // answered, or the reply is stopped or the app closed on it.
      case "reasoned": {
        const saveAll = () => {
          while (this.write !== null) this.act({ t: "save", ok: true });
        };
        const answer = (t) =>
          this.act({
            t,
            fill: 0.3,
            stopped: null,
            reported: action.reported,
            other: false,
            seed: action.seed,
          });
        // Answers what runs until a reply is written, or nothing runs.
        const settled = () => {
          saveAll();
          while (
            this.latest() !== null &&
            running(this.chat.phase).kind !== "writing"
          ) {
            answer("answer");
            saveAll();
          }
        };
        this.settle();
        this.apply({ kind: "change-model", model: MOCK_SMALL_WINDOW });
        for (let turn = 0; turn <= action.exchanges; turn++) {
          if (this.chat.phase.kind !== "ready") return;
          const sent = this.act({
            t: "send",
            tokens: action.tokens,
            seed: action.seed + turn,
            photos: [],
          });
          if (sent.refused !== null) return;
          settled();
          if (running(this.chat.phase).kind !== "writing") return;
          if (turn < action.exchanges) {
            answer("answer");
            settled();
            this.drain();
          }
        }
        answer("reason");
        saveAll();
        if (action.then === "stop") return this.act({ t: "stop" });
        if (action.then === "close") return this.close(true);
        settled();
        if (running(this.chat.phase).kind !== "writing") return;
        return answer(action.then === "again" ? "reason" : "answer");
      }
      case "close-twice":
        this.settle();
        this.act({
          t: "cut-close",
          tokens: action.tokens,
          summaries: 0,
          landed: true,
          seed: action.seed,
        });
        while (this.write !== null) this.act({ t: "save", ok: true });
        return this.close(true);
      // A photo answered on the small model, a compaction asked for and
      // failed, and the model then refusing photos: the failure is blocked
      // by the photo.
      case "photo-blocks": {
        const saveAll = () => {
          while (this.write !== null) this.act({ t: "save", ok: true });
        };
        this.settle();
        this.act({ t: "model", index: 3 });
        if (
          this.act({
            t: "send",
            tokens: 5,
            seed: action.seed,
            photos: [action.photo],
          }).refused !== null
        )
          return;
        saveAll();
        this.act({
          t: "answer",
          fill: 0.2,
          stopped: null,
          reported: true,
          other: false,
          seed: action.seed,
        });
        saveAll();
        this.act({ t: "compact" });
        saveAll();
        this.act({ t: "fail", how: action.how });
        saveAll();
        return this.act({ t: "capabilities", index: 2 });
      }
      case "stop":
        return this.apply({
          kind: "stop",
          elapsedMillis:
            running(this.chat.phase).kind === "writing" ? 500 : null,
        });
      default:
        return this.apply({ kind: action.t });
    }
  }

  // The app closes and opens the chat again from what was saved; a write
  // in flight `landed` or not. A reply whose request was out opens failed
  // because the app closed, to be retried or discarded, and discarding it
  // leaves its message. One compacted to go on opens with what it wrote
  // and the passes made for it, cut off, to be continued by hand.
  close(landed) {
    const { chat } = this;
    if (this.write !== null && landed)
      this.stored = [
        ...this.stored.slice(0, this.write.keep),
        ...this.write.entries,
      ];
    const { phase } = chat;
    if (running(phase).kind === "sending") reached["closed while sending"]++;
    const sentAgain =
      phase.kind === "making-room" &&
      phase.retry === "resend" &&
      this.pending.has(phase.compaction.request);
    const interrupted =
      (phase.kind === "writing" && this.pending.has(phase.reply.request)) ||
      sentAgain;
    const makingRoom = phase.kind === "continuing" && chat.saving === null;
    const reopened = openChat(
      this.stored,
      chat.model,
      chat.reasoning,
      this.clock,
    );
    if (makingRoom) {
      const { part, passes } = phase.cut;
      reached[
        part === null
          ? "closed while a continued reply makes room"
          : "closed while a cut reply makes room"
      ]++;
      assert.deepEqual(reopened.log, [
        ...chat.log,
        ...(part ? [{ ...part, status: "stopped", ending: "cut-off" }] : []),
        ...passes,
      ]);
      assert.equal(reopened.phase.kind, "ready");
      assert.equal(refusal(reopened, "continue"), null);
    }
    if (interrupted) {
      const asked = chat.log.at(-1);
      reached[
        sentAgain
          ? "closed while sent again"
          : asked.kind === "compaction"
            ? "closed on a continuation"
            : this.retried
              ? "closed on a retried reply"
              : "closed on a first reply"
      ]++;
      assert.equal(reopened.phase.kind, "failed");
      const last = reopened.log.at(-1);
      assert.equal(last.kind, "reply");
      assert.equal(last.status, "failed");
      assert.equal(last.ending, "closed");
      assert.equal(last.text, "");
      assert.equal(refusal(reopened, "retry"), null);
      assert.equal(refusal(reopened, "discard"), null);
      const message = reopened.log.findLast((entry) => entry.kind === "user");
      const discarded = step(reopened, { kind: "discard" }, this.clock);
      assert.equal(discarded.chat.log.at(-1), message);
      assert.equal(discarded.chat.phase.kind, "ready");
    }
    this.chat = reopened;
    this.pending = new Map();
    this.aborted = [];
    this.write = null;
    this.facts = new Map();
    this.at = new Map();
    this.answered = new Map();
    this.retried = false;
    this.resent = null;
    // The reply goes on from what was saved; `drain` sees it through.
    if (makingRoom)
      assert.equal(this.apply({ kind: "continue" }).refused, null);
  }

  // The chat settled and opened again from what was saved, a failed reply
  // discarded: what other actions left running is out of the way of a
  // sequence after it.
  settle() {
    this.drain();
    this.close(true);
    if (this.chat.phase.kind === "failed") this.apply({ kind: "discard" });
  }

  // e. Answering everything well leaves the chat settled.
  drain() {
    for (let turn = 0; turn < 200; turn++) {
      if (this.write !== null) this.act({ t: "save", ok: true });
      else if (running(this.chat.phase).kind === "sending")
        this.act({ t: "unsent" });
      else if (this.chat.phase.kind === "unsaved")
        this.act({ t: "save-again" });
      else if (this.latest() !== null)
        this.act({
          t: "answer",
          fill: 0.3,
          stopped: null,
          reported: true,
          other: false,
          seed: turn,
        });
      else break;
    }
    assert.ok(SETTLED.has(this.chat.phase.kind), this.chat.phase.kind);
    assert.notEqual(this.chat.phase.kind, "unsaved");
    assert.equal(this.write, null);
    assert.equal(this.latest(), null);
    assert.deepEqual(this.stored, this.chat.log);
    assert.equal(logIssue(this.stored), null);
  }
}
const COMMANDS_BY_KIND = Object.fromEntries(
  Object.values(COMMANDS)
    .flat()
    .map((kind) => [kind, true]),
);
