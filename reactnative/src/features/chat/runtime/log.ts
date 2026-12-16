import { endsBlock, tailStart } from "./breaks.ts";
import { invariant, present } from "../../../utils/invariant.ts";
import { requestIssue, type InputIssues } from "./capability.ts";
import {
  chatBudget,
  COMPACT_AT_MEDIA_BYTES,
  compactionInstruction,
  CONTEXT_FLOOR,
  CONTEXT_TOO_SMALL,
  continueInstruction,
  FRAMING_TOKENS,
  messageEstimate,
  NO_ROOM,
  SUMMARY_HEADING,
  SUMMARY_TOO_LARGE,
  textTokens,
  type Budget,
} from "./compaction.ts";
import { MAX_REPLY_TOKENS } from "../../../providers/openrouter/metadata.ts";
import type {
  Thinking,
  Usage,
} from "../../../providers/openrouter/transport.ts";
import type { Reasoning } from "../../../providers/openrouter/reasoning.ts";

// A request carries at most this much media, the newest.
const MEDIA_BUDGET_BYTES = 12 * 1024 * 1024;
// What an older photo or recording past the budget is replaced by, in the
// text of its message.
const PHOTO_LEFT_OUT = "[A photo was here. It is no longer included.]";
const RECORDING_LEFT_OUT =
  "[A voice recording was here. It is no longer included.]";
// The bytes a photo or recording takes, from the length of its base64 text.
export function mediaBytes(media: { encodedLength: number }): number {
  return Math.ceil((media.encodedLength * 3) / 4);
}
// A recording's levels reduced to at most the bars a message shows.
export function summarizeLevels(levels: number[]): number[] {
  const count = Math.min(32, levels.length);
  return Array.from({ length: count }, (_, index) => {
    const start = Math.floor((index * levels.length) / count);
    const end = Math.max(
      start + 1,
      Math.floor(((index + 1) * levels.length) / count),
    );
    return Math.max(...levels.slice(start, end));
  });
}

// A chat is an append-only log of entries. A request is read from it: the
// last compaction entry as it says it was given, then every entry after it.

// Media is held by reference: its bytes stay where they are saved, and the
// runtime reads them into a request as it sends it.
export type AudioRef = {
  key: string;
  format: string;
  encodedLength: number;
  durationMillis: number | null;
  // The recording's loudness, reduced to the bars a message shows; null
  // when none was measured.
  levels: number[] | null;
};
export type PhotoRef = {
  key: string;
  width: number;
  height: number;
  encodedLength: number;
};
export type UserEntry = {
  kind: "user";
  text: string;
  audio: AudioRef | null;
  photos: PhotoRef[];
  // When it was sent, in epoch milliseconds; null on messages saved before
  // times were kept.
  postedAt: number | null;
};
// How a reply part ended short of complete, as a code: the screen words it
// where it is shown, so no sentence of ours is saved. A stopped part was
// stopped by the person (`stopped`); reached the model's own output limit
// (`length`), the reply's whole limit (`MAX_REPLY_TOKENS`, `reply-limit`)
// or the continuation limit (`MAX_CONTINUATIONS`, `cut-off`); timed out;
// or its continuation's compaction failed (`no-compaction`) or had no room
// (`no-room`). A failed part ended in one of those having written nothing,
// wrote nothing (`empty`), or was never answered: the model's context is too
// small (`too-small`), it can't take the conversation's media
// (`unsupported-input`), there was no room for the reply (`no-room`), the
// compaction its retried message needed failed (`not-compacted`), its
// request failed (`request-failed`) or the provider answered with an error
// (`provider-error`), or the app closed before it finished (`closed`).
export type Ending =
  | "stopped"
  | "length"
  | "reply-limit"
  | "cut-off"
  | "timeout"
  | "empty"
  | "no-compaction"
  | "no-room"
  | "too-small"
  | "unsupported-input"
  | "not-compacted"
  | "request-failed"
  | "provider-error"
  | "closed";
// One request's part of a reply. A reply is its parts after its message:
// each part but the last is `cut` at the cut line and followed by the
// compaction entry its continuation was asked from. `compaction` is the
// index of the compaction entry its request began with; `model` and `usage`
// are what the completion reported, null when none came.
export type ReplyEntry = {
  kind: "reply";
  status: "complete" | "cut" | "stopped" | "failed";
  text: string;
  // Null exactly when the part is complete or cut.
  ending: Ending | null;
  // The provider's own words on what went wrong, as it sent them, on a part
  // that ended `provider-error`; null on every other, and when it sent none.
  providerMessage: string | null;
  model: string | null;
  usage: Usage | null;
  // The most its request was allowed to write; null on replies saved before
  // it was kept.
  maxTokens: number | null;
  compaction: number | null;
  // When it ended, and how long its request took, in milliseconds; null
  // when unknown.
  postedAt: number | null;
  elapsedMillis: number | null;
  // What its reasoning showed, for the person only: it is never sent or
  // counted. Null when nothing readable came.
  thinking: Thinking | null;
};
// Characters `from`..`to` of entry `entry`'s text; a user entry's range is
// always all of it, with its media.
export type Range = { entry: number; from: number; to: number };
export type Summary = { text: string; tokens: number; model: string };
// A compaction: the summary, what is given word for word after it (each
// item one message, made of ranges of earlier entries) and the instruction
// to continue a reply it cut, as they were sent. A `final` pass's summary
// covers everything before it; a `partial` one's covers all but what it
// keeps, which the next pass summarises.
export type CompactionEntry = {
  kind: "compaction";
  summary: Summary;
  kept: Range[][];
  pass: "final" | "partial";
  instruction: string | null;
};
export type Entry = UserEntry | ReplyEntry | CompactionEntry;
export type Log = readonly Entry[];

// A request message as the provider takes it: its text, then its media in
// order, by reference.
export type MediaRef =
  { kind: "audio"; audio: AudioRef } | { kind: "photo"; photo: PhotoRef };
export type RequestMessage = {
  role: "system" | "user" | "assistant";
  text: string;
  media: MediaRef[];
};
// What one item of a request says, before messages are joined.
type ItemMessage = {
  role: RequestMessage["role"];
  text: string;
  audio?: AudioRef;
  photos?: PhotoRef[];
};

// What the chat's model is, as far as requests are concerned.
// `answering` is the model an alias points at now: a reported count is
// trusted only when that model wrote it.
export type ModelFacts = {
  id: string;
  answering: string;
  contextLength: number | null;
  maxOutput: number;
  issues: InputIssues;
  // How the model reasons, and at which levels it may be asked to.
  reasoning: Reasoning;
};

// Why a log isn't one this code works with, or null. Logs are checked where
// they enter (loading, migration); nothing repairs them.
export function logIssue(log: Log): string | null {
  for (let index = 0; index < log.length; index++) {
    const entry = log[index];
    const next = log[index + 1];
    if (entry.kind === "user") {
      if (!entry.text && entry.audio === null && entry.photos.length === 0)
        return `Entry ${index} says nothing.`;
      // A message may go unanswered: its failed reply discarded, or dropped
      // before this format (see the v16 migration).
      continue;
    }
    if (entry.kind === "reply") {
      if (entry.status === "failed" && next !== undefined)
        return `Entry ${index} failed but isn't last.`;
      if (entry.status !== "failed" && entry.text === "")
        return `Entry ${index} is an empty reply.`;
      if (
        (entry.ending === null) !==
        (entry.status === "complete" || entry.status === "cut")
      )
        return `Entry ${index} has an ending that doesn't match its status.`;
      if (entry.ending === "provider-error" && entry.status !== "failed")
        return `Entry ${index} has a provider's error but didn't fail.`;
      if (entry.providerMessage !== null && entry.ending !== "provider-error")
        return `Entry ${index} has a provider message without its error.`;
      // A cut part is followed by the passes its continuation was asked
      // from, the last one final with the instruction.
      const passes = log.slice(index + 1);
      const end = passes.findIndex(
        (e) => e.kind !== "compaction" || e.pass === "final",
      );
      const continued = at(passes, end);
      if (
        entry.status === "cut" &&
        (continued?.kind !== "compaction" || continued.instruction === null)
      )
        return `Entry ${index} is cut but not continued.`;
      if (next?.kind === "reply")
        return `Entry ${index} is followed by a reply.`;
      // A reply answers its message, or continues after the compaction that
      // cut its earlier part.
      const answered = log
        .slice(0, index)
        .findLast((e) => e.kind !== "compaction");
      const previous = at(log, index - 1);
      if (
        answered?.kind !== "user" &&
        !(previous?.kind === "compaction" && previous.instruction !== null)
      )
        return `Entry ${index} answers nothing.`;
      continue;
    }
    for (const group of entry.kept) {
      if (group.length === 0) return `Entry ${index} keeps an empty message.`;
      for (const range of group) {
        const kept = at(log, range.entry);
        if (
          range.entry >= index ||
          kept === undefined ||
          kept.kind === "compaction"
        )
          return `Entry ${index} keeps what isn't before it.`;
        const whole = range.from === 0 && range.to === kept.text.length;
        if (
          kept.kind === "user"
            ? !whole || group.length > 1
            : range.from < 0 ||
              range.from >= range.to ||
              range.to > kept.text.length
        )
          return `Entry ${index} keeps a range that isn't there.`;
      }
    }
    if (entry.instruction !== null) {
      if (entry.pass !== "final") return `Entry ${index} continues partially.`;
      const before = log
        .slice(0, index)
        .findLast((e) => e.kind !== "compaction");
      if (before?.kind !== "reply" || before.status === "failed")
        return `Entry ${index} continues no reply.`;
      if (next !== undefined && next.kind !== "reply")
        return `Entry ${index} isn't followed by its continuation.`;
    }
  }
  // A log may end with a message or a continuation's compaction that has no
  // reply yet: one is being written, a message's was discarded, or the app
  // closed while one was written, saved so before version 17.
  return null;
}

// Where a request's message comes from.
type Source =
  | { kind: "summary"; summary: Summary }
  | { kind: "instruction" }
  | { kind: "kept"; ranges: Range[] }
  | { kind: "entry"; index: number; entry: UserEntry | ReplyEntry };
type Item = {
  source: Source;
  // Whether the summary in the request already covers it.
  summarised: boolean;
  message: ItemMessage;
};

// The item at `index`, or undefined past either end.
function at<T>(items: readonly T[], index: number): T | undefined {
  return Object.hasOwn(items, index) ? items[index] : undefined;
}

function lastCompaction(log: Log): number | null {
  const index = log.findLastIndex((entry) => entry.kind === "compaction");
  return index === -1 ? null : index;
}

function userMessage(entry: UserEntry): ItemMessage {
  return {
    role: "user",
    text: entry.text,
    ...(entry.audio !== null ? { audio: entry.audio } : {}),
    ...(entry.photos.length ? { photos: entry.photos } : {}),
  };
}

function keptMessage(log: Log, ranges: Range[]): ItemMessage {
  const first = log[ranges[0].entry];
  if (first.kind === "user") return userMessage(first);
  return {
    role: "assistant",
    text: ranges
      .map((range) => {
        const entry = log[range.entry];
        invariant(
          entry.kind === "reply",
          "A group that doesn't start with a message holds only replies: the log's check keeps a message whole and alone.",
        );
        return entry.text.slice(range.from, range.to);
      })
      .join(""),
  };
}

function entryMessage(entry: UserEntry | ReplyEntry): ItemMessage {
  return entry.kind === "user"
    ? userMessage(entry)
    : { role: "assistant", text: entry.text };
}

// The request's items in order, before the media budget.
function layout(log: Log): { at: number | null; items: Item[] } {
  const at = lastCompaction(log);
  const items: Item[] = [];
  if (at !== null) {
    const entry = log[at];
    invariant(
      entry.kind === "compaction",
      "The last compaction's index is that of a compaction.",
    );
    items.push({
      source: { kind: "summary", summary: entry.summary },
      summarised: true,
      message: {
        role: "system",
        text: `${SUMMARY_HEADING}${entry.summary.text}`,
      },
    });
    for (const ranges of entry.kept)
      items.push({
        source: { kind: "kept", ranges },
        summarised: entry.pass === "final",
        message: keptMessage(log, ranges),
      });
    if (entry.instruction !== null)
      items.push({
        source: { kind: "instruction" },
        summarised: true,
        message: { role: "user", text: entry.instruction },
      });
  }
  for (let index = (at ?? -1) + 1; index < log.length; index++) {
    const entry = log[index];
    if (entry.kind === "compaction") continue;
    items.push({
      source: { kind: "entry", index, entry },
      summarised: false,
      message: entryMessage(entry),
    });
  }
  return { at, items };
}

// The messages as a request carries them: the newest media within the
// budget, and every older photo or recording replaced by a placeholder after
// its message's text.
function withinMediaBudget(messages: ItemMessage[]): ItemMessage[] {
  let remaining = MEDIA_BUDGET_BYTES;
  const fits = (media: { encodedLength: number }) => {
    const bytes = mediaBytes(media);
    if (bytes > remaining) remaining = -1;
    else remaining -= bytes;
    return remaining >= 0;
  };
  const carried: ItemMessage[] = [];
  for (const message of [...messages].reverse()) {
    const left: string[] = [];
    const audio = message.audio !== undefined && fits(message.audio);
    if (message.audio !== undefined && !audio) left.push(RECORDING_LEFT_OUT);
    const photos: PhotoRef[] = [];
    for (const photo of [...(message.photos ?? [])].reverse())
      if (fits(photo)) photos.unshift(photo);
      else left.push(PHOTO_LEFT_OUT);
    if (left.length === 0) {
      carried.unshift(message);
      continue;
    }
    const shown: ItemMessage = {
      role: message.role,
      text: [message.text, left.join("\n")].filter(Boolean).join("\n\n"),
    };
    if (audio) shown.audio = message.audio;
    if (photos.length) shown.photos = photos;
    carried.unshift(shown);
  }
  return carried;
}

// The request's messages from its `items` as `carried` within the media
// budget. A message from the person right after another, with nothing from
// the assistant between them, is sent as one message with it: their texts,
// placeholders included, joined by a blank line (an empty text adds
// nothing), then their recordings and photos in order. The app's
// instruction to continue a reply is a user message too but stays apart, so
// a reply request ends on it as sent; one to summarise follows as
// `withInstruction` puts it.
// The log isn't changed: sizes, kept ranges and refusals stay by item.
function requestOf(items: Item[], carried: ItemMessage[]): RequestMessage[] {
  const request: RequestMessage[] = [];
  let open = false;
  carried.forEach((message, index) => {
    const sent = itemRequest(message);
    const said =
      message.role === "user" && items[index].source.kind !== "instruction";
    const last = request.at(-1);
    if (said && open && last !== undefined) {
      last.text = [last.text, sent.text].filter(Boolean).join("\n\n");
      last.media.push(...sent.media);
    } else request.push(sent);
    open = said;
  });
  return request;
}

// One item's message as a request message of its own.
function itemRequest(message: ItemMessage): RequestMessage {
  return {
    role: message.role,
    text: message.text,
    media: [
      ...(message.audio !== undefined
        ? [{ kind: "audio" as const, audio: message.audio }]
        : []),
      ...(message.photos ?? []).map((photo) => ({
        kind: "photo" as const,
        photo,
      })),
    ],
  };
}

// The items' messages as a request to the provider carries them.
function carriedItems(items: Item[]): ItemMessage[] {
  return withinMediaBudget(items.map((item) => item.message));
}

// The request a reply in this chat is sent now.
export function replyRequest(log: Log): RequestMessage[] {
  const { items } = layout(log);
  return requestOf(items, carriedItems(items));
}

const sum = (values: number[]) => values.reduce((all, value) => all + value, 0);

function estimate(message: ItemMessage): number {
  return messageEstimate({
    text: message.text,
    ...(message.audio !== undefined
      ? {
          audio: {
            encodedLength: message.audio.encodedLength,
            ...(message.audio.durationMillis !== null
              ? { durationMillis: message.audio.durationMillis }
              : {}),
          },
        }
      : {}),
    ...(message.photos !== undefined ? { photos: message.photos } : {}),
  });
}

// The request with each message's tokens in a request to `answering`. A
// reported count is trusted only for an entry after the compaction its
// request began with, written by the same model; never above the estimate.
type Sized = {
  at: number | null;
  items: Item[];
  messages: ItemMessage[];
  sizes: number[];
};
function sized(log: Log, answering: string): Sized {
  const { at, items } = layout(log);
  const messages = carriedItems(items);
  const sizes = items.map((item, index) => {
    const message = messages[index];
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
      return FRAMING_TOKENS + textTokens(message.text);
    const guess = estimate(message);
    if (source.kind === "kept") return guess;
    const entry = log[source.index];
    if (
      entry.kind !== "reply" ||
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
  });
  return { at, items, messages, sizes };
}

// The tokens of the request a reply is sent now, its own framing included:
// the sum of its messages, or, when less, what the latest reply after the
// same compaction by the same model reported its request held, its own text
// and what follows it. A message before that reply may since have lost
// media to the budget, which a newer message's took: its placeholder text
// wasn't in the request reported, and may hold more than the media did (a
// tiny photo, a short recording), so each such message's text is counted
// again in full, as nothing of what was reported is known to be it.
function measure({ at, items, messages, sizes }: Sized, answering: string) {
  const estimated = FRAMING_TOKENS + sum(sizes);
  for (let latest = items.length - 1; latest >= 0; latest--) {
    const reported = reportedTokens(items[latest].source, at, answering);
    if (reported === null) continue;
    const carried = carriedItems(items.slice(0, latest));
    const placeholders = sum(
      carried.map((sent, index) =>
        sent.text === messages[index].text
          ? 0
          : textTokens(messages[index].text),
      ),
    );
    const measured =
      reported + placeholders + FRAMING_TOKENS + sum(sizes.slice(latest + 1));
    return Math.min(estimated, measured);
  }
  return estimated;
}

export function requestSize(log: Log, facts: ModelFacts): number {
  return measure(sized(log, facts.answering), facts.answering);
}

export function budgetOf(facts: ModelFacts): Budget {
  return chatBudget(facts.contextLength);
}

// Why something can't be sent, with the facts that was decided from: plain
// strings and numbers, kept as they were wherever the refusal goes, so the
// screen can show what it was decided from.
export type Refusal = {
  reason: string;
  facts: Readonly<Record<string, string | number>>;
};

// Why a chat with this model can't hold a conversation, or null.
export function contextRefusal(facts: ModelFacts): Refusal | null {
  const { limit } = budgetOf(facts);
  return limit < CONTEXT_FLOOR
    ? {
        reason: CONTEXT_TOO_SMALL,
        facts: { limit, floor: CONTEXT_FLOOR, model: facts.id },
      }
    : null;
}

// Why the log has no room for a message of `incoming` tokens and its reply.
export function roomRefusal(
  log: Log,
  facts: ModelFacts,
  incoming: number,
): Refusal {
  const budget = budgetOf(facts);
  return {
    reason: NO_ROOM,
    facts: {
      requestTokens: requestSize(log, facts),
      incoming,
      cut: budget.cut,
      replyRoom: budget.room,
      limit: budget.limit,
      model: facts.id,
    },
  };
}

// The tokens a reply from `source` reported its request and its own text
// held, when it answered after compaction `at` with model `answering` and
// reported both; a failed reply's own text isn't in the log. Else null.
function reportedTokens(
  source: Source,
  at: number | null,
  answering: string,
): number | null {
  if (source.kind !== "entry" || source.entry.kind !== "reply") return null;
  const reply = source.entry;
  const prompt = reply.usage?.promptTokens ?? null;
  const completion = reply.usage?.completionTokens ?? null;
  if (prompt === null || completion === null) return null;
  if (reply.compaction !== at || reply.model !== answering) return null;
  return prompt + (reply.status === "failed" ? 0 : completion);
}

// The entry a request's item comes from: a summary or an instruction comes
// from the compaction the request begins with.
function entryOf(at: number | null, { source }: Item): number {
  if (source.kind === "entry") return source.index;
  if (source.kind === "kept") return source.ranges[0].entry;
  return present(
    at,
    "A summary or an instruction comes from the compaction the request begins with.",
  );
}

// Why the model can't take what `carried`, the items' messages as a
// request carries them (before they are joined), holds, and which entry
// holds it, or null.
function mediaRefusal(
  at: number | null,
  items: Item[],
  carried: ItemMessage[],
  facts: ModelFacts,
): Refusal | null {
  const issue = requestIssue(carried.map(itemRequest), facts.issues);
  if (issue === null) return null;
  return {
    reason: issue.reason,
    facts: {
      entry: entryOf(at, items[issue.message]),
      input: issue.input,
      model: facts.id,
    },
  };
}

// Why the model can't take what the log's reply request carries, or null.
export function replyMediaRefusal(log: Log, facts: ModelFacts): Refusal | null {
  const { at, items } = layout(log);
  return mediaRefusal(at, items, carriedItems(items), facts);
}

// Media not yet summarised: what follows the last compaction, and what a
// partial one left.
function unsummarisedMedia(log: Log, items: Item[]): number {
  return sum(
    items.flatMap(({ source, summarised }) =>
      summarised
        ? []
        : source.kind === "entry"
          ? [entryMedia(log[source.index])]
          : source.kind === "kept"
            ? source.ranges.map((range) => entryMedia(log[range.entry]))
            : [],
    ),
  );
}

function entryMedia(entry: Entry): number {
  if (entry.kind !== "user") return 0;
  return (
    (entry.audio !== null ? mediaBytes(entry.audio) : 0) +
    sum(entry.photos.map((photo) => mediaBytes(photo)))
  );
}

// Why a compaction is looked for: a reply finished, `message`, of
// `incoming` tokens, is about to be sent, or sent again after its reply's
// first attempt wrote nothing (due then whatever its size), the user asked
// for one, or a reply is to be continued.
export type Occasion =
  | { kind: "reply" }
  | { kind: "send" | "resend"; message: UserEntry; incoming: number }
  | { kind: "asked" }
  | { kind: "continue" };

export function compactionDue(
  log: Log,
  facts: ModelFacts,
  occasion: Occasion,
): boolean {
  const budget = budgetOf(facts);
  const view = sized(log, facts.answering);
  const size = measure(view, facts.answering);
  if (occasion.kind === "reply")
    return (
      size > budget.compactAt ||
      unsummarisedMedia(log, view.items) > COMPACT_AT_MEDIA_BYTES
    );
  // The request the message makes, as its reply is checked: its media may
  // take the budget from earlier messages', which then count as text.
  if (occasion.kind === "send")
    return (
      requestSize([...log, occasion.message], facts) > budget.cut - budget.room
    );
  return true;
}

// One compaction pass: its request, the entry it makes but for its summary,
// and why it can't be sent (`blocked`), or null.
export type Plan = {
  messages: RequestMessage[];
  maxTokens: number;
  pass: "final" | "partial";
  kept: Range[][];
  instruction: string | null;
  blocked: Refusal | null;
};

function itemRanges(item: Item): Range[] {
  if (item.source.kind === "kept") return item.source.ranges;
  if (item.source.kind !== "entry") return [];
  const { index, entry } = item.source;
  return [{ entry: index, from: 0, to: entry.text.length }];
}

// Ranges of the reply's parts from character `start` of the parts joined.
function partRanges(parts: ReplyPart[], start: number): Range[] {
  const ranges: Range[] = [];
  let offset = 0;
  for (const { index, entry } of parts) {
    const { text } = entry;
    const from = Math.max(start - offset, 0);
    if (from < text.length)
      ranges.push({ entry: index, from, to: text.length });
    offset += text.length;
  }
  return ranges;
}

// A part of a reply, with where it is in the log.
export type ReplyPart = { index: number; entry: ReplyEntry };

// The parts of the log's last reply.
export function replyParts(log: Log): ReplyPart[] {
  const user = log.findLastIndex((entry) => entry.kind === "user");
  const parts: ReplyPart[] = [];
  for (let index = user + 1; index < log.length; index++) {
    const entry = log[index];
    if (entry.kind === "reply") parts.push({ index, entry });
  }
  return parts;
}

// The compaction due for the log on `occasion`, or null when none is or
// there is nothing to compact. Its request is the reply request's messages
// through those it covers, then the instruction: all of them when that fits
// the limit with the summary's output, else the oldest that do, and the
// next pass takes the rest. A final pass also keeps the latest exchange word
// for word when it is wholly after the last compaction, its media is under
// the media trigger, and it fits beside a summary within the target (and,
// before a send, with the new message within the reply room). A pass that
// continues a reply keeps the exchange whole or else the reply's end within
// the tail share, and the instruction to continue it. A message is sent
// again only past a compaction that leaves the log smaller, its summary at
// the size reserved for it: else there is none.
export function compactionPlan(
  log: Log,
  facts: ModelFacts,
  occasion: Occasion,
): Plan | null {
  if (!compactionDue(log, facts, occasion)) return null;
  const budget = budgetOf(facts);
  const view = sized(log, facts.answering);
  const { items, messages, sizes } = view;
  const open = items.findIndex((item) => !item.summarised);
  const start = open === -1 ? items.length : open;
  const unsummarised = items.length - start;
  const earlier = view.at !== null;
  // A reply is continued from a summary of its own even when nothing is
  // left to summarise: the instruction comes with one.
  if (unsummarised === 0 && items.length <= 1 && occasion.kind !== "continue")
    return null;
  const instructionTokens =
    FRAMING_TOKENS +
    textTokens(compactionInstruction(budget.summaryOutput, earlier));
  const through = (count: number) =>
    FRAMING_TOKENS + instructionTokens + sum(sizes.slice(0, start + count));
  const room = budget.limit - budget.summaryOutput;
  let count = unsummarised;
  let requestTokens = Math.min(
    through(count),
    measure(view, facts.answering) + instructionTokens,
  );
  if (requestTokens > room && unsummarised > 0) {
    count = 1;
    while (count < unsummarised && through(count + 1) <= room) count++;
    requestTokens = through(count);
  }
  const final = count === unsummarised;
  const maxTokens = Math.min(
    budget.summaryOutput,
    budget.limit - requestTokens,
  );
  const request = withInstruction(
    requestOf(items, messages.slice(0, start + count)),
    compactionInstruction(maxTokens, earlier),
  );
  let kept: Range[][] = [];
  // The tokens of the items kept whole, which a message sent again is
  // weighed with; a continued reply's kept end isn't counted.
  let keptTokens = 0;
  let instruction: string | null = null;
  if (!final) {
    kept = items.slice(start + count).map((item) => itemRanges(item));
    keptTokens = sum(sizes.slice(start + count));
  } else {
    const user = items.findLastIndex(
      ({ source }) =>
        source.kind === "entry" && log[source.index].kind === "user",
    );
    if (user !== -1) {
      const exchange = items.slice(user);
      const within =
        occasion.kind === "send" || occasion.kind === "resend"
          ? Math.min(
              budget.target,
              budget.cut - budget.room - occasion.incoming,
            )
          : budget.target;
      const media = sum(
        exchange.map(({ source }) =>
          source.kind === "entry" ? entryMedia(log[source.index]) : 0,
        ),
      );
      if (
        media <= COMPACT_AT_MEDIA_BYTES &&
        budget.summary + sum(sizes.slice(user)) <= within
      ) {
        kept = exchange.map((item) => itemRanges(item));
        keptTokens = sum(sizes.slice(user));
      }
    }
    if (occasion.kind === "continue") {
      const parts = replyParts(log);
      const joined = parts.map(({ entry }) => entry.text).join("");
      const whole = kept.length > 0;
      if (!whole) {
        const tail = tailStart(joined, (end) => textTokens(end) <= budget.tail);
        const ranges = partRanges(parts, tail);
        kept = ranges.length ? [ranges] : [];
      }
      instruction = continueInstruction({
        shown: whole ? "whole" : "end",
        at: endsBlock(joined) ? "paragraph" : "mid-text",
      });
    }
  }
  if (
    occasion.kind === "resend" &&
    FRAMING_TOKENS + budget.summary + keptTokens >=
      measure(view, facts.answering)
  )
    return null;
  return {
    messages: request,
    maxTokens,
    pass: final ? "final" : "partial",
    kept,
    instruction,
    blocked:
      contextRefusal(facts) ??
      (requestTokens > room
        ? tooLarge(view, start + count, requestTokens, room, facts)
        : mediaRefusal(
            view.at,
            items,
            messages.slice(0, start + count),
            facts,
          )),
  };
}

// The summarised messages, then the instruction to summarise them: joined
// onto the last after a blank line when that is the person's (or the app's
// instruction to continue), so no two messages in a row share a role; its
// media stays as it was. Its own message is counted for it either way, at
// least what joining it adds.
function withInstruction(
  messages: RequestMessage[],
  instruction: string,
): RequestMessage[] {
  const last = messages.at(-1);
  if (last?.role !== "user")
    return [...messages, { role: "user", text: instruction, media: [] }];
  return [
    ...messages.slice(0, -1),
    {
      ...last,
      text: [last.text, instruction].filter(Boolean).join("\n\n"),
    },
  ];
}

// Why a compaction request of `requestTokens` through the first `count`
// items is over the `room` its summary leaves: its largest item, and the
// entry that comes from.
function tooLarge(
  view: Sized,
  count: number,
  requestTokens: number,
  room: number,
  facts: ModelFacts,
): Refusal {
  const sizes = view.sizes.slice(0, count);
  const largest = sizes.indexOf(Math.max(...sizes));
  return {
    reason: SUMMARY_TOO_LARGE,
    facts: {
      entry: entryOf(view.at, view.items[largest]),
      entryTokens: sizes[largest],
      requestTokens,
      room,
      limit: budgetOf(facts).limit,
      model: facts.id,
    },
  };
}

// What a reply's request may write: the room left under the cut line, the
// model's own limit or what is left of the reply's whole limit, whichever is
// least, and which of them that is.
export type Bound = "cut" | "model" | "reply";
export type Prepared = {
  messages: RequestMessage[];
  maxTokens: number;
  bound: Bound;
  compaction: number | null;
};

// The request a reply's next part is sent, with `spent` tokens written by
// its earlier requests, or why it can't be sent.
export function prepareReply(
  log: Log,
  facts: ModelFacts,
  spent: number,
): Prepared | { issue: Refusal; ending: Ending } {
  const budget = budgetOf(facts);
  const small = contextRefusal(facts);
  if (small !== null) return { issue: small, ending: "too-small" };
  const media = replyMediaRefusal(log, facts);
  if (media !== null) return { issue: media, ending: "unsupported-input" };
  const messages = replyRequest(log);
  const room = budget.cut - requestSize(log, facts);
  if (room < budget.room)
    return { issue: roomRefusal(log, facts, 0), ending: "no-room" };
  const left = MAX_REPLY_TOKENS - spent;
  const bound = Math.min(facts.maxOutput, left);
  return {
    messages,
    maxTokens: Math.min(room, bound),
    bound: room < bound ? "cut" : left < facts.maxOutput ? "reply" : "model",
    compaction: lastCompaction(log),
  };
}

// For tests only.
export const testExports = {
  MEDIA_BUDGET_BYTES,
  PHOTO_LEFT_OUT,
  RECORDING_LEFT_OUT,
};
