import { createParser } from "eventsource-parser";
import { z } from "zod";
import { capture, captureAsync, discard } from "../../utils/result.ts";
import type { ReasoningRequest } from "./reasoning.ts";

// Provider-owned request types. Chat maps its records into these.
export type AudioPayload = { data: string; format: string };
export type PhotoPayload = { data: string };
export type MediaPayload =
  ({ kind: "audio" } & AudioPayload) | ({ kind: "photo" } & PhotoPayload);
// A message's text, then its media in order. A system message carries
// instructions or earlier context, as text only.
export type ProviderMessage = {
  role: "system" | "user" | "assistant";
  text: string;
  media: MediaPayload[];
};
export type ReplyRequest = { apiKey: string; model: string };
// `sessionId` keeps one conversation's requests together, so OpenRouter
// routes them to one provider and its prompt cache can be reused.
// `maxTokens` is the most the reply may write, its reasoning included.
// `reasoning` is what the request asks of the model's reasoning; null
// leaves the model's default, and sends nothing.
export type SessionRequest = ReplyRequest & {
  sessionId: string;
  maxTokens: number;
  reasoning: ReasoningRequest;
};
// What a reply reports about itself; each is null when it went unreported.
// Cached tokens are prompt tokens read from the provider's prompt cache.
export type Usage = {
  costUSD: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedPromptTokens: number | null;
  cacheWritePromptTokens: number | null;
};
// `stopped` is why a reply ended before the model finished it: the output
// limit was reached, or a time limit below ran out. The text so far is kept.
export type Completion = {
  text: string;
  model: string;
  usage: Usage;
  stopped: "length" | "timeout" | null;
};
export type StreamReply = (
  messages: ProviderMessage[],
  request: SessionRequest,
  signal: AbortSignal,
  onText: (text: string) => void,
) => Promise<Completion>;

// A reply may think or pause this long between stream events, and take this
// long in all. Keep-alive comments are not events.
const SILENCE_LIMIT_MILLIS = 120_000;
const REPLY_LIMIT_MILLIS = 600_000;

export const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
export const AUDIO_FORMATS = [
  "m4a",
  "mp3",
  "wav",
  "aac",
  "ogg",
  "flac",
  "aiff",
  "webm",
];
// Photos are limited per message: this many, and this many bytes together.
export const MAX_PHOTOS = 4;
export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
// The base64 characters that many bytes encode to. Limits are in bytes;
// stored and sent media is base64 text.
export const encodedLength = (bytes: number) => Math.ceil(bytes / 3) * 4;
// A byte limit as people read it, such as "8 MB".
export const megabytes = (bytes: number) => `${bytes / (1024 * 1024)} MB`;

export function validateAudioPayload(audio: AudioPayload) {
  if (!AUDIO_FORMATS.includes(audio.format))
    throw new Error(
      "Choose an M4A, MP3, WAV, AAC, OGG, FLAC, AIFF, or WebM audio file.",
    );
  if (!audio.data || audio.data.length > encodedLength(MAX_AUDIO_BYTES))
    throw new Error(
      `Audio must be nonempty and under ${megabytes(MAX_AUDIO_BYTES)}.`,
    );
}

function validatePhotoPayload(photo: PhotoPayload) {
  if (!photo.data || !/^[A-Za-z0-9+/]+={0,2}$/.test(photo.data))
    throw new Error("Couldn’t read that photo. Choose it again.");
}

// The photos one message is sent with from the draft.
export function validatePhotoPayloads(photos: PhotoPayload[]) {
  if (!photos.length || photos.length > MAX_PHOTOS)
    throw new Error(`Choose between 1 and ${MAX_PHOTOS} photos.`);
  let bytes = 0;
  for (const photo of photos) {
    validatePhotoPayload(photo);
    bytes += Math.ceil((photo.data.length * 3) / 4);
  }
  if (bytes > MAX_PHOTO_BYTES)
    throw new Error(
      `Keep photos under ${megabytes(MAX_PHOTO_BYTES)} per message.`,
    );
}

// Encode an already bounded context; selection belongs to the caller. A
// message with media is its text, when there is any, then its media in
// order; one without is its text. A request message may join several
// messages from the draft (see `replyRequest`), so the draft's per-message
// photo limits aren't the wire's: each photo is checked on its own.
export function requestMessages(messages: ProviderMessage[]) {
  const result: {
    role: ProviderMessage["role"];
    content:
      | string
      | (
          | { type: "text"; text: string }
          | { type: "input_audio"; input_audio: AudioPayload }
          | { type: "image_url"; image_url: { url: string } }
        )[];
  }[] = [];
  for (const message of messages) {
    if (message.media.length === 0) {
      result.push({ role: message.role, content: message.text });
      continue;
    }
    result.push({
      role: message.role,
      content: [
        ...(message.text
          ? [{ type: "text" as const, text: message.text }]
          : []),
        ...message.media.map((media) => {
          if (media.kind === "photo") {
            validatePhotoPayload(media);
            return {
              type: "image_url" as const,
              image_url: { url: `data:image/jpeg;base64,${media.data}` },
            };
          }
          const { data, format } = media;
          validateAudioPayload({ data, format });
          return {
            type: "input_audio" as const,
            input_audio: { data, format },
          };
        }),
      ],
    });
  }
  return result;
}

// Optional fields that are absent or malformed are ignored.
const optional = <T extends z.ZodType>(schema: T) =>
  schema.optional().catch(undefined);
const providerErrorBody = z.object({
  error: z
    .object({
      message: optional(z.string()),
      code: optional(z.number()),
      metadata: optional(z.object({ raw: optional(z.string()) })),
    })
    .optional()
    .catch(undefined),
});
const nestedError = z.union([
  z.object({ error: z.object({ message: z.string() }) }),
  z.object({ message: z.string() }),
]);
const firstChoice = z.object({
  delta: optional(z.object({ content: optional(z.string()) })),
  finish_reason: optional(z.string()),
});
const streamEvent = z.object({
  // Any object or array under `error` ends the stream as a provider error.
  error: optional(
    z.union([
      z.object({ code: optional(z.number()) }),
      z.array(z.unknown()).transform(() => ({ code: undefined })),
    ]),
  ),
  model: optional(z.string()),
  // Read field by field by `reportUsage`.
  usage: z.unknown().optional(),
  choices: optional(
    z.array(z.unknown()).transform((choices) => {
      const parsed = firstChoice.safeParse(choices[0]);
      return parsed.success
        ? {
            content: parsed.data.delta?.content,
            finish: parsed.data.finish_reason,
          }
        : undefined;
    }),
  ),
});

function httpError(status: number) {
  if (status === 401 || status === 403)
    return "OpenRouter rejected the key. Check it in Settings.";
  if (status === 402)
    return "OpenRouter reports insufficient credits for this model.";
  if (status === 429) return "The request was rate limited. Try again later.";
  if (status === 503)
    return "No provider is available for this model right now. Try again later.";
  return `OpenRouter request failed (HTTP ${status}).`;
}

function providerError(status: number, body: unknown, apiKey: string) {
  const details: string[] = [];
  const parsed = providerErrorBody.safeParse(body);
  const error = parsed.success ? parsed.data.error : undefined;
  const message = error?.message ?? "";
  if (message !== "") details.push(message);
  const raw = error?.metadata?.raw;
  if (raw !== undefined) {
    // Keep the public message; never display an arbitrary raw body.
    const json = capture([SyntaxError], (): unknown => JSON.parse(raw));
    const nested = nestedError.safeParse(json.ok ? json.value : undefined);
    if (nested.success)
      details.push(
        "error" in nested.data
          ? nested.data.error.message
          : nested.data.message,
      );
  }
  const detail = [...new Set(details)]
    .join(" ")
    .replaceAll(apiKey, "[redacted]")
    .replace(/sk-or-[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/\s+/g, " ")
    .slice(0, 400);
  return new ProviderError(httpError(status), detail || null);
}

// An error OpenRouter answered a request with: our sentence for it, then
// the provider's own words, also kept apart as `providerMessage`, null when
// it gave none.
export class ProviderError extends Error {
  readonly providerMessage: string | null;
  constructor(sentence: string, providerMessage: string | null) {
    super(
      providerMessage === null ? sentence : `${sentence} ${providerMessage}`,
    );
    this.providerMessage = providerMessage;
  }
}

// A reported object's fields, or none when it isn't an object.
const reportedObject = z.record(z.string(), z.unknown());
function fields(value: unknown): Record<string, unknown> {
  const parsed = reportedObject.safeParse(value);
  return parsed.success ? parsed.data : {};
}

// `usage` after a stream event reports `raw`: the latest report of each
// field counts, one it leaves out keeps its value, and one that isn't a
// token count or a cost in dollars is unknown.
function reportUsage(usage: Usage, raw: unknown): Usage {
  const reported = fields(raw);
  const details = fields(reported.prompt_tokens_details);
  const count = (previous: number | null, value: unknown) =>
    value === undefined
      ? previous
      : typeof value === "number" && Number.isSafeInteger(value) && value >= 0
        ? value
        : null;
  const cost = reported.cost;
  return {
    costUSD:
      cost === undefined
        ? usage.costUSD
        : typeof cost === "number" && Number.isFinite(cost) && cost >= 0
          ? cost
          : null,
    promptTokens: count(usage.promptTokens, reported.prompt_tokens),
    completionTokens: count(usage.completionTokens, reported.completion_tokens),
    cachedPromptTokens: count(usage.cachedPromptTokens, details.cached_tokens),
    cacheWritePromptTokens: count(
      usage.cacheWritePromptTokens,
      details.cache_write_tokens,
    ),
  };
}

export async function completeReply(
  messages: ProviderMessage[],
  settings: SessionRequest,
  signal: AbortSignal,
  onText: (text: string) => void,
  fetcher: typeof fetch,
): Promise<Completion> {
  const context = requestMessages(messages);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) controller.abort();
  let timedOut = false;
  const expire = () => {
    timedOut = true;
    controller.abort();
  };
  const ceiling = setTimeout(expire, REPLY_LIMIT_MILLIS);
  let silence = setTimeout(expire, SILENCE_LIMIT_MILLIS);
  let text = "";
  let model = settings.model;
  let usage: Usage = {
    costUSD: null,
    promptTokens: null,
    completionTokens: null,
    cachedPromptTokens: null,
    cacheWritePromptTokens: null,
  };
  // A rejected request or body read is the connection failing, whatever the
  // platform calls it. An abort is our own and passes through.
  const unreachable = (cause: Error): Error =>
    controller.signal.aborted
      ? cause
      : new Error(
          "Couldn’t reach OpenRouter. Check your connection and retry.",
          { cause },
        );
  try {
    const reply = await captureAsync([Error], async (): Promise<Completion> => {
      // Built first: only sending it is the connection.
      const request: RequestInit = {
        method: "POST",
        headers: {
          Authorization: `Bearer ${settings.apiKey}`,
          "Content-Type": "application/json",
          "X-OpenRouter-Title": "AGSpeak",
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: settings.model,
          session_id: settings.sessionId,
          messages: context,
          max_tokens: settings.maxTokens,
          stream: true,
          ...(settings.reasoning !== null
            ? { reasoning: settings.reasoning }
            : {}),
        }),
      };
      const sent = await captureAsync([Error], () =>
        fetcher("https://openrouter.ai/api/v1/chat/completions", request),
      );
      if (!sent.ok) throw unreachable(sent.error);
      const response = sent.value;
      if (!response.ok) {
        const body = await captureAsync([Error], (): Promise<unknown> =>
          response.json(),
        );
        throw providerError(
          response.status,
          body.ok ? body.value : null,
          settings.apiKey,
        );
      }
      if (response.body === null)
        throw new Error("OpenRouter returned no response stream.");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let finished = false;
      let truncated = false;
      const parser = createParser({
        maxBufferSize: 1_048_576,
        onError() {
          throw new Error("OpenRouter returned an invalid response stream.");
        },
        onEvent(event) {
          if (finished || controller.signal.aborted) return;
          if (event.data === "[DONE]") {
            finished = true;
            return;
          }
          const json = capture([SyntaxError], (): unknown =>
            JSON.parse(event.data),
          );
          if (!json.ok)
            throw new Error("OpenRouter returned an invalid response stream.");
          const parsed = streamEvent.safeParse(json.value);
          if (!parsed.success)
            throw new Error("OpenRouter returned an invalid response stream.");
          clearTimeout(silence);
          silence = setTimeout(expire, SILENCE_LIMIT_MILLIS);
          const data = parsed.data;
          if (data.error !== undefined)
            throw providerError(
              data.error.code ?? 502,
              json.value,
              settings.apiKey,
            );
          if (data.model !== undefined) model = data.model;
          if (data.usage !== undefined) {
            usage = reportUsage(usage, data.usage);
          }
          if (data.choices?.finish === "length") truncated = true;
          const content = data.choices?.content ?? "";
          if (content !== "") {
            text += content;
            onText(text);
          }
        },
      });
      try {
        while (!finished) {
          const read = await captureAsync([Error], () => reader.read());
          if (!read.ok) throw unreachable(read.error);
          const chunk = read.value;
          if (controller.signal.aborted) throw new Error("Reply cancelled.");
          if (chunk.done) {
            parser.feed(decoder.decode());
            break;
          }
          parser.feed(decoder.decode(chunk.value, { stream: true }));
        }
        if (!finished) throw new Error("The response stream ended early.");
        if (truncated) return { text, model, usage, stopped: "length" };
        if (!text.trim()) throw new Error("The model returned no text.");
        return { text, model, usage, stopped: null };
      } finally {
        // Cancel unread bytes on Stop, parser errors, or after the terminal frame.
        discard(
          await captureAsync([Error], () => reader.cancel()),
          "The reply is already decided, and the stream is released next either way.",
        );
        reader.releaseLock();
      }
    });
    if (reply.ok) return reply.value;
    if (timedOut && !signal.aborted)
      return { text, model, usage, stopped: "timeout" };
    throw reply.error;
  } finally {
    clearTimeout(ceiling);
    clearTimeout(silence);
    signal.removeEventListener("abort", abort);
  }
}
