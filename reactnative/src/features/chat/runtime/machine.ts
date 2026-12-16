import { cleanBreak } from "./breaks.ts";
import { invariant, present } from "../../../utils/invariant.ts";
import {
  COMPACTION_CUT_OFF,
  CONTEXT_TOO_SMALL,
  CUT_OFF,
  MAX_CONTINUATIONS,
  MESSAGE_TOO_LONG,
  messageEstimate,
  NO_ROOM,
  RECORDING_TOO_LONG,
} from "./compaction.ts";
import {
  budgetOf,
  compactionDue,
  compactionPlan,
  contextRefusal,
  logIssue,
  prepareReply,
  replyMediaRefusal,
  replyParts,
  roomRefusal,
  type AudioRef,
  type Bound,
  type CompactionEntry,
  type Ending,
  type Entry,
  type Log,
  type ModelFacts,
  type PhotoRef,
  type Plan,
  type Refusal,
  type ReplyEntry,
  type RequestMessage,
  type UserEntry,
} from "./log.ts";
import type {
  Completion,
  Thinking,
} from "../../../providers/openrouter/transport.ts";
import {
  reasoningRequest,
  type ReasoningRequest,
} from "../../../providers/openrouter/reasoning.ts";

// One chat's state as a pure machine: `step(chat, event, now)` returns the
// next state and the effects to carry out, which a runtime executes and
// answers with results. Nothing here touches a provider, storage, clock or
// timer: `now` is when the event happened, as the runtime read it, and how
// long a request took comes with the event that ends it.

// A reply's request in flight: what it has written and thought so far,
// what it was allowed and which limit that was, the compaction it began
// from, and what the reply's earlier requests wrote and how many
// continuations it took.
// `resend` is set for a reply's first attempt, which is sent again once,
// after a compaction, when it writes nothing by the cut line (see `resend`).
export type Writing = {
  request: number;
  text: string;
  thinking: Thinking | null;
  maxTokens: number;
  bound: Bound;
  compaction: number | null;
  spent: number;
  continuations: number;
  resend: boolean;
};
// A compaction's request in flight, and the index its entry takes.
export type Compacting = { request: number; plan: Plan; at: number };
// A reply to continue once it is compacted: its part cut at the cut line,
// or null when its last part is in the log (continued by hand), and the
// passes made for it so far. Until the final pass arrives they are saved
// as a reply cut off and not continued (see `saved`).
export type Cut = {
  part: ReplyEntry | null;
  passes: CompactionEntry[];
  spent: number;
  continuations: number;
};
export type Phase =
  | { kind: "ready" }
  // A message of the draft being sent, from Send pressed until the chat
  // takes it or it is refused: what it is waits for the draft's edits and
  // its save, a recording's also for being read and saved. Nothing of it is
  // in the log or saved with it: a chat closed in it opens as it was.
  | { kind: "sending"; message: SentPart }
  // A message waiting on the compaction that makes room for it. It goes
  // after the log's first `base` entries: all of them for a new message, or
  // those before it for one retried, which stays where it is in the log
  // until it is sent again. `passes` are the compactions made for it so
  // far, written with it. `retry` is null for a new message, else why it is
  // sent again: asked, or to `resend` its reply's first attempt, which is
  // still being written until the message is sent (see `saved`).
  | {
      kind: "making-room";
      message: UserEntry;
      base: number;
      passes: CompactionEntry[];
      retry: "asked" | "resend" | null;
      incoming: number;
      compaction: Compacting;
    }
  | { kind: "writing"; reply: Writing }
  // Compacting after a reply or when asked.
  | { kind: "compacting"; why: "due" | "asked"; compaction: Compacting }
  // Compacting to continue a reply.
  | { kind: "continuing"; compaction: Compacting; cut: Cut }
  // The last reply failed: `fault` is why, null when that isn't known, as
  // in a chat opened failed.
  | { kind: "failed"; fault: Fault | null }
  // `fault` is why it failed; `blocked` is why the same compaction would
  // fail the same way until the model changes, null when compacting again
  // may succeed.
  | { kind: "compaction-failed"; fault: Fault; blocked: Refusal | null }
  // A write failed: `resume` is the phase it interrupted, and `then` the
  // effects that were waiting for it.
  | { kind: "unsaved"; cause: Error; resume: Phase; then: Effect[] };

// Why a reply or a compaction failed: the error its request met, or what
// it was refused for, with the facts that was decided from. It is kept in
// memory only: a saved reply keeps its ending's code.
export type Fault =
  | { kind: "thrown"; reason: string; cause: Error }
  | { kind: "refused"; refusal: Refusal };
// A compaction failed for a refusal: one the same compaction meets again.
const blockedBy = (refusal: Refusal): Phase => ({
  kind: "compaction-failed",
  fault: { kind: "refused", refusal },
  blocked: refusal,
});
export const faultReason = (fault: Fault) =>
  fault.kind === "thrown" ? fault.reason : fault.refusal.reason;

export type RequestEffect = {
  kind: "request";
  id: number;
  purpose: "reply" | "summary";
  model: string;
  messages: RequestMessage[];
  maxTokens: number;
  // What the request asks of the model's reasoning; null to leave it be.
  reasoning: ReasoningRequest;
};
// The saved log becomes its first `keep` entries, then `entries`; a write
// is atomic. `sent` is the message sent from the chat that the write saves
// first, among `entries`: the write takes it from the draft, which holds
// it until then. Null when the write saves no new message.
export type WriteEffect = {
  kind: "write";
  keep: number;
  entries: Entry[];
  sent: UserEntry | null;
};
// A message that won't be sent, given back to be edited.
export type ReturnEffect = { kind: "return"; message: UserEntry };
export type Effect =
  RequestEffect | WriteEffect | ReturnEffect | { kind: "abort"; id: number };

// What of the draft a message sent from it is: its text and photos, or
// its recording.
export type SentPart = "text" | "recording";

export type Command =
  // Send pressed: the message is sent once it is ready (see `sending`).
  | { kind: "begin-send"; message: SentPart }
  | { kind: "send"; text: string; photos: PhotoRef[] }
  | { kind: "send-recording"; audio: AudioRef }
  | { kind: "retry" }
  | { kind: "continue" }
  | { kind: "compact" }
  | { kind: "change-model"; model: ModelFacts }
  | { kind: "change-reasoning"; level: string }
  // `elapsedMillis` is how long the reply request in flight has run, as the
  // runtime measured it; null when none is in flight.
  | { kind: "stop"; elapsedMillis: number | null }
  | { kind: "discard" }
  | { kind: "save-again" };
export type CommandKind = Command["kind"];
// What a request reports back.
export type Report =
  // The text request `request` has written so far.
  | { kind: "chunk"; request: number; text: string }
  // What its reasoning has shown so far.
  | { kind: "thinking"; request: number; thinking: Thinking }
  // How long each request took, as the runtime measured it.
  | {
      kind: "completed";
      request: number;
      completion: Completion;
      elapsedMillis: number;
    }
  // `error` is what was thrown, as it reads; `providerError` is set when
  // the provider answered with an error, with its own message, if any.
  | {
      kind: "request-failed";
      request: number;
      error: string;
      providerError: { message: string | null } | null;
      cause: Error;
      elapsedMillis: number;
    }
  | { kind: "saved" }
  | { kind: "save-failed"; cause: Error }
  // The message being sent wasn't sent: refused, or it couldn't be made
  // ready.
  | { kind: "unsent" }
  // What is known about the chat's model changed, as when the catalog is
  // refreshed or an alias moves.
  | { kind: "capabilities"; model: ModelFacts };
export type Event = Command | Report;

export type Chat = {
  log: Log;
  // The log as it is saved, as far as writes have succeeded.
  store: Log;
  phase: Phase;
  model: ModelFacts;
  // The reasoning level chosen for the chat's replies, or null when none
  // was: a reply asks for it where the model offers it (see `request`).
  reasoning: string | null;
  // Requests made so far; each gets the next number.
  requests: number;
  // A write in flight, and the effects that wait for it.
  saving: { write: WriteEffect; then: Effect[] } | null;
  // When the event being stepped happened, in epoch milliseconds.
  now: number;
};
export type Outcome = { chat: Chat; effects: Effect[]; refused: string | null };

// What the screen says for each ending.
export const ENDINGS: Record<Ending, string> = {
  stopped: "Stopped.",
  length: "Reached the length limit.",
  "reply-limit": "Reached the length limit.",
  "cut-off": CUT_OFF,
  timeout: "Timed out.",
  empty: "The model wrote nothing.",
  "no-compaction": COMPACTION_CUT_OFF,
  "no-room": NO_ROOM,
  "too-small": CONTEXT_TOO_SMALL,
  "unsupported-input":
    "This model can’t take the photos or recordings in this conversation.",
  "not-compacted":
    "The conversation couldn’t be compacted to make room for the message.",
  "request-failed": "The request failed.",
  "provider-error": "OpenRouter answered with an error.",
  closed: "The app closed before this reply finished.",
};
// A reply that reached a length limit, its room's, its model's or its own,
// before it wrote anything spent it reasoning.
const REASONED_OUT =
  "Try lowering the reasoning level, or switching to a bigger model, and retry.";
// What the screen says for a reply's part that ended with `ending` and
// `text`.
export const endingWords = (ending: Ending, text: string): string =>
  (ending === "length" || ending === "reply-limit") && text === ""
    ? REASONED_OUT
    : ENDINGS[ending];
const MODEL_IN_USE =
  "The model can’t be changed while this chat is replying or compacting.";
const REASONING_IN_USE =
  "The reasoning level can’t be changed while this chat is replying or compacting.";
const WRITING = "A reply is being written.";
const MAKING_ROOM =
  "The conversation is being compacted to make room for a message.";
const COMPACTING = "The conversation is being compacted.";
const CONTINUING = "The conversation is being compacted to continue the reply.";
const LAST_FAILED = "The last reply failed: retry or discard it.";
const NOT_COMPACTED =
  "The conversation couldn’t be compacted: compact it again or choose another model.";
export const UNSAVED =
  "Part of this chat couldn’t be saved: save it again to go on.";
const NOTHING_RUNNING = "Nothing is running in this chat.";
const ONLY_FAILED = "Only a failed reply can be discarded.";
const ALL_SAVED = "Everything in this chat is saved.";
const NOTHING_TO_RETRY = "There’s no reply to retry.";
export const NOT_CUT_OFF =
  "Only a reply cut off at its length limit can be continued.";
const NOTHING_TO_COMPACT = "There’s nothing to compact yet.";
const EMPTY_MESSAGE = "Write a message or add a photo first.";
const STILL_SAVING = "Another change is still being saved.";

// The commands each phase takes.
const COMMANDS: Record<Phase["kind"], readonly CommandKind[]> = {
  ready: [
    "begin-send",
    "retry",
    "continue",
    "compact",
    "change-model",
    "change-reasoning",
  ],
  // The model may change as the message waits; it is checked as it is sent.
  sending: ["send", "send-recording", "change-model", "change-reasoning"],
  "making-room": ["stop"],
  writing: ["stop"],
  compacting: ["stop"],
  continuing: ["stop"],
  failed: ["retry", "change-model", "change-reasoning", "discard"],
  "compaction-failed": ["compact", "change-model", "change-reasoning"],
  unsaved: ["save-again"],
};

const CONTINUABLE: readonly Ending[] = [
  "cut-off",
  "reply-limit",
  "no-compaction",
];
// Whether the log's last reply stopped at a limit and can go on: a
// compaction made after it doesn't change that.
function continuable(log: Log): boolean {
  const last = log.findLast((entry) => entry.kind !== "compaction");
  return (
    last?.kind === "reply" &&
    last.status === "stopped" &&
    last.ending !== null &&
    CONTINUABLE.includes(last.ending)
  );
}

function phaseReason(phase: Phase, kind: CommandKind): string {
  if (kind === "save-again") return ALL_SAVED;
  if (phase.kind === "unsaved") return UNSAVED;
  if (kind === "stop") return NOTHING_RUNNING;
  if (phase.kind === "sending") return STILL_SAVING;
  if (
    phase.kind === "making-room" ||
    phase.kind === "writing" ||
    phase.kind === "compacting" ||
    phase.kind === "continuing"
  ) {
    if (kind === "change-model") return MODEL_IN_USE;
    if (kind === "change-reasoning") return REASONING_IN_USE;
    return {
      "making-room": MAKING_ROOM,
      writing: WRITING,
      compacting: COMPACTING,
      continuing: CONTINUING,
    }[phase.kind];
  }
  if (kind === "discard") return ONLY_FAILED;
  if (phase.kind === "failed") return LAST_FAILED;
  if (phase.kind === "compaction-failed")
    return phase.blocked?.reason ?? NOT_COMPACTED;
  // Ready takes every other command.
  return LAST_FAILED;
}

// Whether the chat takes a command of `kind` now, and if not, why. A
// command it takes may still be refused for what it carries (a message too
// long, say), but never for the phase.
export function refusal(chat: Chat, kind: CommandKind): string | null {
  const { phase, log } = chat;
  if (!COMMANDS[phase.kind].includes(kind)) return phaseReason(phase, kind);
  if (
    kind === "retry" &&
    phase.kind === "ready" &&
    replyParts(log).length === 0
  )
    return NOTHING_TO_RETRY;
  // The draft sends one message at a time.
  if (kind === "begin-send" && draftHeld(chat) !== null) return STILL_SAVING;
  if (kind === "continue") {
    if (!continuable(log)) return NOT_CUT_OFF;
    const plan = compactionPlan(log, chat.model, { kind: "continue" });
    if (plan === null) return NO_ROOM;
    if (plan.blocked !== null) return plan.blocked.reason;
  }
  if (
    kind === "compact" &&
    phase.kind === "compaction-failed" &&
    phase.blocked !== null
  )
    return phase.blocked.reason;
  return null;
}

// What of the draft a message sent from it holds, from Send pressed until
// the write of it commits, or it is refused or given back: the draft holds
// the message until then. Null when none is being sent.
export function draftHeld(chat: Chat): SentPart | null {
  const phase = chat.phase.kind === "unsaved" ? chat.phase.resume : chat.phase;
  if (phase.kind === "sending") return phase.message;
  const kind = (message: UserEntry) =>
    message.audio !== null ? "recording" : "text";
  // Given back once the write before it is done.
  const returned = [
    ...(chat.saving?.then ?? []),
    ...(chat.phase.kind === "unsaved" ? chat.phase.then : []),
  ].find((effect) => effect.kind === "return");
  if (returned !== undefined) return kind(returned.message);
  const message =
    phase.kind === "making-room" && phase.retry === null
      ? phase.message
      : chat.log.findLast((entry) => entry.kind === "user");
  // A message in the log is the draft's until it is saved.
  if (message === undefined || chat.store.includes(message)) return null;
  return kind(message);
}

// A chat opened from a saved log, which must be one this code works with.
export function openChat(
  log: Log,
  model: ModelFacts,
  reasoning: string | null,
  now: number,
): Chat {
  const issue = logIssue(log);
  if (issue !== null) throw new Error(`This chat can’t be opened: ${issue}`);
  return {
    log,
    store: log,
    phase: settledPhase(log),
    model,
    reasoning,
    requests: 0,
    saving: null,
    now,
  };
}

// The phase a log is in when nothing runs: failed when its last reply
// failed, as one the app closed on while it was written did (see
// `INTERRUPTED`), or its continuation never arrived (saved so before
// version 17). A log ending on a message is ready: its reply was discarded,
// and the message waits for the next one, which is sent with it (see
// `replyRequest`).
function settledPhase(log: Log): Phase {
  const last = log.at(-1);
  return (last?.kind === "reply" && last.status === "failed") ||
    (last?.kind === "compaction" && last.instruction !== null)
    ? { kind: "failed", fault: null }
    : { kind: "ready" };
}

const unchanged = (chat: Chat): Outcome => ({
  chat,
  effects: [],
  refused: null,
});
const refuse = (chat: Chat, reason: string): Outcome => ({
  chat,
  effects: [],
  refused: reason,
});

// Effects are released up to the first write; what follows waits for it.
function release(chat: Chat, effects: Effect[]): Outcome {
  if (chat.saving !== null)
    return unchanged({
      ...chat,
      saving: { ...chat.saving, then: [...chat.saving.then, ...effects] },
    });
  const write = effects.find((effect) => effect.kind === "write");
  if (write === undefined) return { chat, effects, refused: null };
  const index = effects.indexOf(write);
  return {
    chat: {
      ...chat,
      saving: {
        write,
        then: effects.slice(index + 1),
      },
    },
    effects: effects.slice(0, index + 1),
    refused: null,
  };
}

function shared(a: Log, b: Log): number {
  let index = 0;
  while (index < a.length && index < b.length && a[index] === b[index]) index++;
  return index;
}

// The write that makes `from` into `to` from its first `keep` entries. A
// message `from` doesn't hold is one sent, and at most one is unsaved.
function writeOf(from: Log, to: Log, keep: number): WriteEffect {
  const entries = to.slice(keep);
  const sent = entries.find(
    (entry): entry is UserEntry =>
      entry.kind === "user" && !from.includes(entry),
  );
  return { kind: "write", keep, entries, sent: sent ?? null };
}

// What a reply being written leaves saved until it ends: a part that failed
// because the app closed before it finished. A chat the app closes on then
// opens with that reply failed; the part that ends the reply replaces it.
// It is saved only, never in the log the chat works on.
const INTERRUPTED: ReplyEntry = {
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
};
// The log as it is saved in `phase`: while a reply is written, its message
// sent again for it included, with the part saying it was interrupted;
// while one is compacted to go on, as a reply cut off that wasn't
// continued, which a chat the app closes on opens with, to continue by hand.
function saved(log: Log, phase: Phase): Log {
  if (
    phase.kind === "writing" ||
    (phase.kind === "making-room" && phase.retry === "resend")
  )
    return [...log, INTERRUPTED];
  if (phase.kind === "continuing")
    return uncontinued(log, phase.cut, "cut-off");
  return log;
}

// Moves the chat to `log` and `phase`, writing what changed first.
function go(chat: Chat, log: Log, phase: Phase, effects: Effect[]): Outcome {
  const from = saved(chat.log, chat.phase);
  const to = saved(log, phase);
  const keep = shared(from, to);
  const write: Effect[] =
    keep === from.length && keep === to.length ? [] : [writeOf(from, to, keep)];
  return release({ ...chat, log, phase }, [...write, ...effects]);
}

function request(
  chat: Chat,
  purpose: RequestEffect["purpose"],
  messages: RequestMessage[],
  maxTokens: number,
): { chat: Chat; effect: RequestEffect } {
  const id = chat.requests + 1;
  return {
    chat: { ...chat, requests: id },
    effect: {
      kind: "request",
      id,
      purpose,
      model: chat.model.id,
      messages,
      maxTokens,
      // A summary is asked at the model's lowest level, whatever was chosen.
      reasoning: reasoningRequest(
        chat.model.reasoning,
        purpose === "reply" ? chat.reasoning : null,
      ),
    },
  };
}

// A part that failed now; `elapsedMillis` is how long its request ran, null
// when none was sent, and `text` and `thinking` what it wrote and showed.
function failedPart(
  chat: Chat,
  elapsedMillis: number | null,
  text: string,
  thinking: Thinking | null,
  ending: Ending,
  providerMessage: string | null,
): ReplyEntry {
  return {
    kind: "reply",
    status: "failed",
    text,
    ending,
    providerMessage,
    model: null,
    usage: null,
    maxTokens: null,
    compaction: null,
    postedAt: chat.now,
    elapsedMillis,
    thinking,
  };
}

// The reply's next request, or a failed part saying why it can't be sent.
function startReply(
  chat: Chat,
  log: Log,
  spent: number,
  continuations: number,
  resend: boolean,
): Outcome {
  const prepared = prepareReply(log, chat.model, spent);
  if ("issue" in prepared)
    return go(
      chat,
      [...log, failedPart(chat, null, "", null, prepared.ending, null)],
      { kind: "failed", fault: { kind: "refused", refusal: prepared.issue } },
      [],
    );
  const made = request(chat, "reply", prepared.messages, prepared.maxTokens);
  return go(
    made.chat,
    log,
    {
      kind: "writing",
      reply: {
        request: made.effect.id,
        text: "",
        thinking: null,
        maxTokens: prepared.maxTokens,
        bound: prepared.bound,
        compaction: prepared.compaction,
        spent,
        continuations,
        resend,
      },
    },
    [made.effect],
  );
}

function compaction(chat: Chat, plan: Plan, at: number) {
  const made = request(chat, "summary", plan.messages, plan.maxTokens);
  return {
    chat: made.chat,
    effect: made.effect,
    compacting: { request: made.effect.id, plan, at },
  };
}

// After a reply ends complete or stopped: compacted when it left the chat
// past the threshold.
function afterReply(chat: Chat, log: Log): Outcome {
  const plan = compactionPlan(log, chat.model, { kind: "reply" });
  if (plan === null) return go(chat, log, { kind: "ready" }, []);
  if (plan.blocked !== null) return go(chat, log, blockedBy(plan.blocked), []);
  const made = compaction(chat, plan, log.length);
  return go(
    made.chat,
    log,
    { kind: "compacting", why: "due", compaction: made.compacting },
    [made.effect],
  );
}

// A reply ends with `part`; when it failed, `facts` are what it ended on.
function endReply(
  chat: Chat,
  log: Log,
  part: ReplyEntry,
  facts: Refusal["facts"],
): Outcome {
  const next = [...log, part];
  if (part.status !== "failed") return afterReply(chat, next);
  const ending = present(
    part.ending,
    "A failed reply has an ending: the log's check refuses one without.",
  );
  const refusal = { reason: endingWords(ending, part.text), facts };
  return go(
    chat,
    next,
    { kind: "failed", fault: { kind: "refused", refusal } },
    [],
  );
}

// A part that ended with `text`: one that wrote nothing failed.
function ended(
  base: Omit<ReplyEntry, "status" | "text" | "ending">,
  text: string,
  ending: Ending | null,
): ReplyEntry {
  if (text === "")
    return { ...base, status: "failed", text, ending: ending ?? "empty" };
  return {
    ...base,
    status: ending === null ? "complete" : "stopped",
    text,
    ending,
  };
}

// What a reply to continue leaves in the log when it isn't continued: its
// part ended with `ending`, then the passes made for it.
function uncontinued(log: Log, cut: Cut, ending: Ending): Log {
  return [
    ...log,
    ...(cut.part !== null
      ? [{ ...cut.part, status: "stopped" as const, ending }]
      : []),
    ...cut.passes,
  ];
}

// Compacts the chat to continue its last reply: the part `cut.part`, or
// the last part in the log. `command` is true for a continue asked by hand,
// which is refused rather than recorded when it can't start.
function beginContinue(chat: Chat, cut: Cut, command: boolean): Outcome {
  const { log } = chat;
  const view = [
    ...log,
    ...(cut.part !== null ? [cut.part] : []),
    ...cut.passes,
  ];
  const plan = compactionPlan(view, chat.model, { kind: "continue" });
  if (command && plan === null) return refuse(chat, NO_ROOM);
  if (command && plan !== null && plan.blocked !== null)
    return refuse(chat, plan.blocked.reason);
  if (plan === null) {
    const ended = uncontinued(log, cut, "no-room");
    return go(chat, ended, settledPhase(ended), []);
  }
  if (plan.blocked !== null)
    return go(
      chat,
      uncontinued(log, cut, "no-compaction"),
      blockedBy(plan.blocked),
      [],
    );
  const made = compaction(chat, plan, view.length);
  return go(
    made.chat,
    log,
    { kind: "continuing", compaction: made.compacting, cut },
    [made.effect],
  );
}

function replyCompleted(
  chat: Chat,
  writing: Writing,
  completion: Completion,
  elapsedMillis: number,
): Outcome {
  const { maxTokens } = writing;
  const spent =
    writing.spent +
    Math.min(completion.usage.completionTokens ?? maxTokens, maxTokens);
  const base = {
    kind: "reply" as const,
    providerMessage: null,
    model: completion.model,
    usage: completion.usage,
    maxTokens,
    compaction: writing.compaction,
    postedAt: chat.now,
    elapsedMillis,
    thinking: completion.thinking,
  };
  const { text } = completion;
  const log = chat.log;
  // What a part that wrote nothing ended on.
  const facts = {
    stopped: completion.stopped ?? "no",
    characters: text.length,
    completionTokens: completion.usage.completionTokens ?? "unreported",
    maxTokens,
    bound: writing.bound,
    model: completion.model,
    reasoningTokens: completion.reasoningTokens ?? "unreported",
  };
  if (completion.stopped === null)
    return endReply(chat, log, ended(base, text, null), facts);
  if (completion.stopped === "timeout")
    return endReply(chat, log, ended(base, text, "timeout"), facts);
  if (writing.bound !== "cut")
    return endReply(
      chat,
      log,
      ended(base, text, writing.bound === "reply" ? "reply-limit" : "length"),
      facts,
    );
  if (writing.continuations === MAX_CONTINUATIONS)
    return endReply(chat, log, ended(base, text, "cut-off"), facts);
  // Cut at the cut line: the unfinished last block is dropped, and the
  // continuation writes it.
  const prefix = replyParts(log)
    .map(({ entry }) => entry.text)
    .join("");
  const joined = prefix + text;
  const kept = joined.slice(prefix.length, cleanBreak(joined, prefix.length));
  if (kept === "")
    return (
      (writing.resend ? resend(chat) : null) ??
      endReply(chat, log, ended(base, "", "length"), facts)
    );
  return beginContinue(
    chat,
    {
      part: { ...base, status: "cut", text: kept, ending: null },
      passes: [],
      spent,
      continuations: writing.continuations + 1,
    },
    false,
  );
}

// Sends the log's last message again for its reply's first attempt, which
// wrote nothing by the cut line, its room spent reasoning: once the log
// before it is compacted, whether that is due or not. Nothing of the
// attempt is kept, its tokens not counted toward the reply's. Null when
// there's nothing to compact, or compacting it leaves the reply no more
// room.
function resend(chat: Chat): Outcome | null {
  const message = chat.log.at(-1);
  invariant(
    message?.kind === "user",
    "A reply's first attempt answers the message the log ends on.",
  );
  const base = chat.log.length - 1;
  const incoming = incomingOf(message);
  const plan = compactionPlan(chat.log.slice(0, base), chat.model, {
    kind: "resend",
    message,
    incoming,
  });
  if (plan === null || plan.blocked !== null) return null;
  const made = compaction(chat, plan, base);
  return go(
    made.chat,
    chat.log,
    {
      kind: "making-room",
      message,
      base,
      passes: [],
      retry: "resend",
      incoming,
      compaction: made.compacting,
    },
    [made.effect],
  );
}

// The tokens a completion wrote as text: those it reported, less those it
// spent reasoning when it reported them, or null.
function textTokensOf(completion: Completion): number | null {
  const { completionTokens } = completion.usage;
  const { reasoningTokens } = completion;
  if (completionTokens === null) return null;
  return reasoningTokens === null || reasoningTokens > completionTokens
    ? completionTokens
    : completionTokens - reasoningTokens;
}

// Why a summary can't be used, with what it was written as, or null.
function summaryRefusal(completion: Completion, plan: Plan): Refusal | null {
  const reason =
    completion.stopped === "length"
      ? "The summary reached its length limit."
      : completion.stopped === "timeout"
        ? "The summary timed out."
        : completion.text.trim() === ""
          ? "The model wrote an empty summary."
          : null;
  if (reason === null) return null;
  return {
    reason,
    facts: {
      stopped: completion.stopped ?? "no",
      characters: completion.text.length,
      summaryTokens: completion.usage.completionTokens ?? "unreported",
      maxTokens: plan.maxTokens,
      model: completion.model,
    },
  };
}

type CompactionPhase = Extract<
  Phase,
  { kind: "compacting" | "continuing" | "making-room" }
>;
type MakingRoom = Extract<Phase, { kind: "making-room" }>;

// The log a message making room is planned on: what it goes after, then
// the passes made for it.
const roomView = (chat: Chat, phase: MakingRoom): Log => [
  ...chat.log.slice(0, phase.base),
  ...phase.passes,
];

// A compaction that failed. A new message is not sent, but given back, and
// the passes made for it are kept; a retried one keeps its place, its
// failed reply (or the attempt it is sent again for) replaced by this
// failure, or, when it had a reply, the log as it was. A reply cut at the
// cut line ends where it was cut.
function compactionFailed(
  chat: Chat,
  phase: CompactionPhase,
  fault: Fault,
  blocked: Refusal | null,
): Outcome {
  const failure: Phase = { kind: "compaction-failed", fault, blocked };
  if (phase.kind === "making-room") {
    if (phase.retry === null)
      return go(chat, [...chat.log, ...phase.passes], failure, [
        { kind: "return", message: phase.message },
      ]);
    if (phase.retry === "asked" && settledPhase(chat.log).kind !== "failed")
      return go(chat, chat.log, failure, []);
    return go(
      chat,
      [
        ...roomView(chat, phase),
        phase.message,
        failedPart(chat, null, "", null, "not-compacted", null),
      ],
      { kind: "failed", fault },
      [],
    );
  }
  if (phase.kind === "continuing")
    return go(
      chat,
      uncontinued(chat.log, phase.cut, "no-compaction"),
      failure,
      [],
    );
  return go(chat, chat.log, failure, []);
}

// Sends a message once there is room for it, compacting again until there
// is. A final pass planned for the message leaves room for any message
// within its share, so one that doesn't fails rather than compacting again.
function makeRoom(chat: Chat, phase: MakingRoom): Outcome {
  const view = roomView(chat, phase);
  const occasion = {
    kind: "send",
    message: phase.message,
    incoming: phase.incoming,
  } as const;
  if (!compactionDue(view, chat.model, occasion))
    return startReply(
      chat,
      [...view, phase.message],
      0,
      0,
      phase.retry !== "resend",
    );
  const plan =
    phase.passes.at(-1)?.pass === "final"
      ? null
      : compactionPlan(view, chat.model, occasion);
  if (plan === null)
    return compactionFailed(
      chat,
      phase,
      {
        kind: "refused",
        refusal: roomRefusal(view, chat.model, phase.incoming),
      },
      null,
    );
  if (plan.blocked !== null)
    return compactionFailed(
      chat,
      phase,
      { kind: "refused", refusal: plan.blocked },
      plan.blocked,
    );
  const made = compaction(chat, plan, view.length);
  return go(made.chat, chat.log, { ...phase, compaction: made.compacting }, [
    made.effect,
  ]);
}

function summaryCompleted(
  chat: Chat,
  phase: CompactionPhase,
  completion: Completion,
): Outcome {
  const { plan } = phase.compaction;
  const unusable = summaryRefusal(completion, plan);
  if (unusable !== null)
    return compactionFailed(
      chat,
      phase,
      { kind: "refused", refusal: unusable },
      null,
    );
  const entry: CompactionEntry = {
    kind: "compaction",
    summary: {
      text: completion.text.trim(),
      tokens: textTokensOf(completion) ?? plan.maxTokens,
      model: completion.model,
    },
    kept: plan.kept,
    pass: plan.pass,
    instruction: plan.instruction,
  };
  if (phase.kind === "making-room")
    return makeRoom(chat, { ...phase, passes: [...phase.passes, entry] });
  if (phase.kind === "continuing") {
    const { cut } = phase;
    const passes = [...cut.passes, entry];
    if (plan.pass === "partial")
      return beginContinue(chat, { ...cut, passes }, false);
    return startReply(
      chat,
      [...chat.log, ...(cut.part !== null ? [cut.part] : []), ...passes],
      cut.spent,
      cut.continuations,
      false,
    );
  }
  // A compaction runs its passes to the final one.
  const log = [...chat.log, entry];
  if (plan.pass === "final") return go(chat, log, settledPhase(log), []);
  const next = compactionPlan(log, chat.model, { kind: "asked" });
  if (next === null) return go(chat, log, settledPhase(log), []);
  if (next.blocked !== null) return go(chat, log, blockedBy(next.blocked), []);
  const made = compaction(chat, next, log.length);
  return go(made.chat, log, { ...phase, compaction: made.compacting }, [
    made.effect,
  ]);
}

// Stops the request `id`: dropped when it waits for a write, else aborted.
function cancel(chat: Chat, id: number): { chat: Chat; effects: Effect[] } {
  const waiting = chat.saving?.then.some(
    (effect) => effect.kind === "request" && effect.id === id,
  );
  if (waiting === true && chat.saving !== null)
    return {
      chat: {
        ...chat,
        saving: {
          ...chat.saving,
          then: chat.saving.then.filter(
            (effect) => !(effect.kind === "request" && effect.id === id),
          ),
        },
      },
      effects: [],
    };
  return { chat, effects: [{ kind: "abort", id }] };
}

// Stops what runs. A reply ends with what it wrote, one whose message waits
// to be sent again with nothing; a compaction stops without an entry, a new
// message's passes so far kept and the message given back, a retried
// message's dropped with the log left as it was.
function stop(chat: Chat, elapsedMillis: number | null): Outcome {
  const { phase } = chat;
  if (phase.kind === "writing") {
    const cancelled = cancel(chat, phase.reply.request);
    const { reply } = phase;
    const part = ended(
      {
        kind: "reply",
        providerMessage: null,
        model: null,
        usage: null,
        maxTokens: reply.maxTokens,
        compaction: reply.compaction,
        postedAt: chat.now,
        elapsedMillis,
        thinking: reply.thinking,
      },
      reply.text,
      "stopped",
    );
    const outcome = endReply(cancelled.chat, chat.log, part, {
      stoppedBy: "person",
      elapsedMillis: elapsedMillis ?? "unmeasured",
      maxTokens: reply.maxTokens,
    });
    return { ...outcome, effects: [...cancelled.effects, ...outcome.effects] };
  }
  if (phase.kind === "making-room" && phase.retry === "resend") {
    const cancelled = cancel(chat, phase.compaction.request);
    const outcome = endReply(
      cancelled.chat,
      chat.log,
      failedPart(chat, elapsedMillis, "", null, "stopped", null),
      {
        stoppedBy: "person",
        elapsedMillis: elapsedMillis ?? "unmeasured",
        while: "compacting to send the message again",
      },
    );
    return { ...outcome, effects: [...cancelled.effects, ...outcome.effects] };
  }
  if (
    phase.kind !== "making-room" &&
    phase.kind !== "compacting" &&
    phase.kind !== "continuing"
  )
    return unchanged(chat);
  const cancelled = cancel(chat, phase.compaction.request);
  let log: Log = chat.log;
  const returned: Effect[] = [];
  if (phase.kind === "making-room" && phase.retry === null) {
    log = [...chat.log, ...phase.passes];
    returned.push({ kind: "return", message: phase.message });
  }
  if (phase.kind === "continuing")
    log = uncontinued(chat.log, phase.cut, "stopped");
  const outcome = go(cancelled.chat, log, settledPhase(log), returned);
  return { ...outcome, effects: [...cancelled.effects, ...outcome.effects] };
}

// The tokens `message` is estimated to take.
const incomingOf = (message: UserEntry) =>
  messageEstimate({
    text: message.text,
    photos: message.photos,
    ...(message.audio !== null
      ? {
          audio: {
            encodedLength: message.audio.encodedLength,
            ...(message.audio.durationMillis !== null
              ? { durationMillis: message.audio.durationMillis }
              : {}),
          },
        }
      : {}),
  });

// Sends `message` after the log's first `base` entries: checked on the
// request it makes before anything is written, then sent, after a
// compaction when it needs room. `retry` is null for a new message.
function admit(
  chat: Chat,
  base: number,
  message: UserEntry,
  retry: "asked" | null,
): Outcome {
  const facts = chat.model;
  const budget = budgetOf(facts);
  const small = contextRefusal(facts);
  if (small !== null) return refuse(chat, small.reason);
  const incoming = incomingOf(message);
  if (incoming > budget.message)
    return refuse(
      chat,
      message.audio !== null ? RECORDING_TOO_LONG : MESSAGE_TOO_LONG,
    );
  const log = chat.log.slice(0, base);
  const issue = replyMediaRefusal([...log, message], facts);
  if (issue !== null) return refuse(chat, issue.reason);
  const occasion = { kind: "send", message, incoming } as const;
  if (!compactionDue(log, facts, occasion)) {
    const prepared = prepareReply([...log, message], facts, 0);
    if ("issue" in prepared) return refuse(chat, prepared.issue.reason);
    return startReply(chat, [...log, message], 0, 0, true);
  }
  const plan = compactionPlan(log, facts, occasion);
  if (plan === null) return refuse(chat, NO_ROOM);
  if (plan.blocked !== null) return refuse(chat, plan.blocked.reason);
  const made = compaction(chat, plan, base);
  return go(
    made.chat,
    chat.log,
    {
      kind: "making-room",
      message,
      base,
      passes: [],
      retry,
      incoming,
      compaction: made.compacting,
    },
    [made.effect],
  );
}

// The log's last reply asked again: a failed continuation from the
// compaction that cut it, else the whole reply from its message. Each
// starts a fresh allowance, as a continue asked by hand does.
function retry(chat: Chat): Outcome {
  const { log } = chat;
  const last = log.at(-1);
  const previous = log.at(-2);
  const continuation =
    last?.kind === "compaction" && last.instruction !== null
      ? log
      : last?.kind === "reply" &&
          last.status === "failed" &&
          previous?.kind === "compaction" &&
          previous.instruction !== null
        ? log.slice(0, -1)
        : null;
  if (continuation !== null) {
    const prepared = prepareReply(continuation, chat.model, 0);
    if ("issue" in prepared) return refuse(chat, prepared.issue.reason);
    return startReply(chat, continuation, 0, 0, false);
  }
  const user = log.findLastIndex((entry) => entry.kind === "user");
  const message = present(
    log.findLast((entry) => entry.kind === "user"),
    "A chat takes a retry only with a reply to retry, and a reply answers a message.",
  );
  return admit(chat, user, message, "asked");
}

// The compaction the chat would make if asked now.
const askedPlan = (log: Log, facts: ModelFacts) =>
  compactionPlan(log, facts, { kind: "reply" }) ??
  compactionPlan(log, facts, { kind: "asked" });

function compact(chat: Chat): Outcome {
  const plan = askedPlan(chat.log, chat.model);
  if (chat.phase.kind === "compaction-failed") {
    if (plan === null) return go(chat, chat.log, settledPhase(chat.log), []);
    if (plan.blocked !== null)
      return unchanged({
        ...chat,
        phase: { ...chat.phase, blocked: plan.blocked },
      });
  } else {
    if (plan === null) return refuse(chat, NOTHING_TO_COMPACT);
    if (plan.blocked !== null) return refuse(chat, plan.blocked.reason);
  }
  const made = compaction(chat, plan, chat.log.length);
  return go(
    made.chat,
    chat.log,
    { kind: "compacting", why: "asked", compaction: made.compacting },
    [made.effect],
  );
}

// The chat with `model`: a failed compaction's block is read again for it.
function withModel(chat: Chat, model: ModelFacts): Outcome {
  const next = { ...chat, model };
  if (chat.phase.kind !== "compaction-failed") return unchanged(next);
  const blocked = askedPlan(chat.log, model)?.blocked ?? null;
  return unchanged({ ...next, phase: { ...chat.phase, blocked } });
}

function command(chat: Chat, event: Command): Outcome {
  const refused = refusal(chat, event.kind);
  if (refused !== null) return refuse(chat, refused);
  switch (event.kind) {
    case "begin-send":
      return unchanged({
        ...chat,
        phase: { kind: "sending", message: event.message },
      });
    case "send": {
      const text = event.text.trim();
      if (!text && event.photos.length === 0)
        return refuse(chat, EMPTY_MESSAGE);
      return admit(
        chat,
        chat.log.length,
        {
          kind: "user",
          text,
          audio: null,
          photos: event.photos,
          postedAt: chat.now,
        },
        null,
      );
    }
    case "send-recording":
      return admit(
        chat,
        chat.log.length,
        {
          kind: "user",
          text: "",
          audio: event.audio,
          photos: [],
          postedAt: chat.now,
        },
        null,
      );
    case "retry":
      return retry(chat);
    case "continue":
      return beginContinue(
        chat,
        { part: null, passes: [], spent: 0, continuations: 0 },
        true,
      );
    case "compact":
      return compact(chat);
    case "change-model":
      return withModel(chat, event.model);
    case "change-reasoning":
      return unchanged({ ...chat, reasoning: event.level });
    case "stop":
      return stop(chat, event.elapsedMillis);
    // The failed reply is dropped: every part of it and the compactions
    // made to continue it, all that follows its message. The message stays.
    case "discard": {
      const user = chat.log.findLastIndex((entry) => entry.kind === "user");
      const log = chat.log.slice(0, user + 1);
      return go(chat, log, settledPhase(log), []);
    }
    case "save-again": {
      const { phase } = chat;
      invariant(
        phase.kind === "unsaved",
        "Only an unsaved chat takes save-again: the command table refuses it in every other phase.",
      );
      const log = saved(chat.log, phase.resume);
      const write = writeOf(chat.store, log, shared(chat.store, log));
      return {
        chat: {
          ...chat,
          phase: phase.resume,
          saving: { write, then: phase.then },
        },
        effects: [write],
        refused: null,
      };
    }
  }
}

// While unsaved, the phase it interrupted still takes its requests'
// results, and a message being sent that wasn't; what they would write or
// send waits for the save.
function whileUnsaved(
  chat: Chat,
  phase: Extract<Phase, { kind: "unsaved" }>,
  event: Report,
): Outcome {
  const held: WriteEffect = { kind: "write", keep: 0, entries: [], sent: null };
  const inner = stepAt(
    { ...chat, phase: phase.resume, saving: { write: held, then: phase.then } },
    event,
  );
  return unchanged({
    ...inner.chat,
    saving: null,
    phase: {
      ...phase,
      resume: inner.chat.phase,
      then: present(
        inner.chat.saving,
        "A request's report never ends a save, so the held one is still there.",
      ).then.filter((effect) => effect.kind !== "write"),
    },
  });
}

const compactingFor = (
  phase: Phase,
  request: number,
): phase is CompactionPhase =>
  (phase.kind === "compacting" ||
    phase.kind === "continuing" ||
    phase.kind === "making-room") &&
  phase.compaction.request === request;

export function step(chat: Chat, event: Event, now: number): Outcome {
  const outcome = stepAt({ ...chat, now }, event);
  // A refused command leaves the chat as it was.
  return outcome.refused === null ? outcome : { ...outcome, chat };
}

function stepAt(chat: Chat, event: Event): Outcome {
  const { phase } = chat;
  if (
    phase.kind === "unsaved" &&
    event.kind !== "saved" &&
    event.kind !== "save-failed" &&
    (event.kind === "chunk" ||
      event.kind === "thinking" ||
      event.kind === "completed" ||
      event.kind === "request-failed" ||
      event.kind === "capabilities" ||
      event.kind === "unsent")
  )
    return whileUnsaved(chat, phase, event);
  switch (event.kind) {
    case "chunk":
      if (phase.kind !== "writing" || phase.reply.request !== event.request)
        return unchanged(chat);
      return unchanged({
        ...chat,
        phase: { ...phase, reply: { ...phase.reply, text: event.text } },
      });
    case "thinking":
      if (phase.kind !== "writing" || phase.reply.request !== event.request)
        return unchanged(chat);
      return unchanged({
        ...chat,
        phase: {
          ...phase,
          reply: { ...phase.reply, thinking: event.thinking },
        },
      });
    case "completed":
      if (phase.kind === "writing" && phase.reply.request === event.request)
        return replyCompleted(
          chat,
          phase.reply,
          event.completion,
          event.elapsedMillis,
        );
      if (compactingFor(phase, event.request))
        return summaryCompleted(chat, phase, event.completion);
      return unchanged(chat);
    case "request-failed":
      if (phase.kind === "writing" && phase.reply.request === event.request)
        return go(
          chat,
          [
            ...chat.log,
            failedPart(
              chat,
              event.elapsedMillis,
              phase.reply.text,
              phase.reply.thinking,
              event.providerError !== null
                ? "provider-error"
                : "request-failed",
              event.providerError?.message ?? null,
            ),
          ],
          {
            kind: "failed",
            fault: { kind: "thrown", reason: event.error, cause: event.cause },
          },
          [],
        );
      if (compactingFor(phase, event.request))
        return compactionFailed(
          chat,
          phase,
          { kind: "thrown", reason: event.error, cause: event.cause },
          null,
        );
      return unchanged(chat);
    case "saved": {
      if (chat.saving === null) return unchanged(chat);
      const { write, then } = chat.saving;
      return release(
        {
          ...chat,
          store: [...chat.store.slice(0, write.keep), ...write.entries],
          saving: null,
        },
        then,
      );
    }
    case "save-failed": {
      if (chat.saving === null) return unchanged(chat);
      return unchanged({
        ...chat,
        saving: null,
        phase: {
          kind: "unsaved",
          cause: event.cause,
          resume: phase,
          then: chat.saving.then.filter((effect) => effect.kind !== "write"),
        },
      });
    }
    case "capabilities":
      if (event.model.id !== chat.model.id) return unchanged(chat);
      return withModel(chat, event.model);
    case "unsent":
      if (phase.kind !== "sending") return unchanged(chat);
      return unchanged({ ...chat, phase: { kind: "ready" } });
    default:
      return command(chat, event);
  }
}

// For tests only.
export const testExports = {
  ALL_SAVED,
  COMMANDS,
  STILL_SAVING,
  COMPACTING,
  CONTINUING,
  EMPTY_MESSAGE,
  LAST_FAILED,
  MAKING_ROOM,
  MODEL_IN_USE,
  NOT_COMPACTED,
  REASONING_IN_USE,
  NOTHING_RUNNING,
  NOTHING_TO_COMPACT,
  NOTHING_TO_RETRY,
  ONLY_FAILED,
  WRITING,
};
