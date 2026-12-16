import assert from "node:assert/strict";
import { test } from "node:test";
import {
  completeReply,
  requestMessages,
  validateAudioPayload,
} from "../../../../src/providers/openrouter/transport.ts";
import {
  replyRequest,
  testExports as logTests,
} from "../../../../src/features/chat/runtime/log.ts";
import { providerMessages } from "../../../../src/features/chat/runtime/chatRuntime.ts";
import {
  continueInstruction,
  loadTokenizer,
  SUMMARY_HEADING,
  testExports as compactionTests,
} from "../../../../src/features/chat/runtime/compaction.ts";
import { parseKeyInput } from "../../../../src/providers/openrouter/key.ts";

const { RECORDING_LEFT_OUT } = logTests;
const { replyTail } = compactionTests;

// A reply's end is cut at a token boundary.
await loadTokenizer();

const MOCK_REQUEST_SETTINGS = {
  apiKey: "sk-or-v1-dummy-never-sent",
  model: "openrouter/free",
  sessionId: "0b5c2f3e-8d4a-4c1e-9f7a-2e6d1b3c5a90",
  maxTokens: 27_000,
  reasoning: null,
};
const MOCK_USER_MESSAGE = {
  id: 1,
  role: "user",
  text: "Hello",
  status: "complete",
  media: [],
};
const signal = () => new AbortController().signal;

test("request is bounded, authenticated, and parsed without a live API call", async () => {
  const result = await completeReply(
    [MOCK_USER_MESSAGE],
    MOCK_REQUEST_SETTINGS,
    signal(),
    () => {},
    () => {},
    async (url, options) => {
      assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
      assert.equal(
        options.headers.Authorization,
        `Bearer ${MOCK_REQUEST_SETTINGS.apiKey}`,
      );
      const body = JSON.parse(options.body);
      assert.equal(body.model, "openrouter/free");
      assert.equal(body.max_tokens, 27_000);
      assert.equal(body.stream, true);
      assert.equal(body.session_id, MOCK_REQUEST_SETTINGS.sessionId);
      assert.deepEqual(body.messages, [{ role: "user", content: "Hello" }]);
      // No reasoning asked: the model's default.
      assert.equal("reasoning" in body, false);
      return streamResponse("Hi!", "chosen/free-model", 0);
    },
  );
  assert.deepEqual(result, {
    text: "Hi!",
    model: "chosen/free-model",
    usage: {
      costUSD: 0,
      promptTokens: null,
      completionTokens: null,
      cachedPromptTokens: null,
      cacheWritePromptTokens: null,
    },
    reasoningTokens: null,
    thinking: null,
    stopped: null,
  });
});

test("authentication/rate-limit and malformed responses fail without automatic retries", async () => {
  for (const status of [401, 402, 429, 503]) {
    let calls = 0;
    await assert.rejects(
      completeReply(
        [MOCK_USER_MESSAGE],
        MOCK_REQUEST_SETTINGS,
        signal(),
        () => {},
        () => {},
        async () => {
          calls++;
          return new Response("", { status });
        },
      ),
    );
    assert.equal(calls, 1);
  }
  await assert.rejects(
    completeReply(
      [MOCK_USER_MESSAGE],
      MOCK_REQUEST_SETTINGS,
      signal(),
      () => {},
      () => {},
      async () => streamResponse(""),
    ),
    /no text/,
  );
});

const said = (text) => ({
  kind: "user",
  text,
  audio: null,
  photos: [],
  postedAt: null,
});
const wrote = (text, status = "complete") => ({
  kind: "reply",
  status,
  text,
  ending: null,
  providerMessage: null,
  model: null,
  usage: null,
  maxTokens: null,
  compaction: null,
  postedAt: null,
  elapsedMillis: null,
  thinking: null,
});
const compaction = (kept, instruction) => ({
  kind: "compaction",
  summary: { text: "They said hello.", tokens: 4, model: "test/model" },
  kept,
  pass: "final",
  instruction,
});

test("context is the summary, what it keeps, then every entry after the compaction, with no text budget", () => {
  const long = "long".repeat(7000);
  const sent = (log) =>
    requestMessages(
      replyRequest(log).map(({ role, text }) => ({ role, text, media: [] })),
    );
  const before = [said("Compacted"), wrote("Compacted too")];
  assert.deepEqual(
    sent([
      ...before,
      compaction([], null),
      said("Older"),
      wrote(long),
      said("Hello"),
    ]),
    [
      { role: "system", content: `${SUMMARY_HEADING}They said hello.` },
      { role: "user", content: "Older" },
      { role: "assistant", content: long },
      { role: "user", content: "Hello" },
    ],
  );
  // A reply cut while it was written: its compaction keeps its end and asks
  // for the rest, which follows as the next part.
  const cut = long.length - 3;
  const tail = replyTail(long.slice(0, cut));
  const instruction = continueInstruction({ shown: "end", at: "mid-text" });
  assert.deepEqual(
    sent([
      ...before,
      said("Older"),
      wrote(long.slice(0, cut), "cut"),
      compaction(
        [[{ entry: 3, from: cut - tail.length, to: cut }]],
        instruction,
      ),
      wrote(long.slice(cut)),
      said("Hello"),
    ]),
    [
      { role: "system", content: `${SUMMARY_HEADING}They said hello.` },
      { role: "assistant", content: tail },
      { role: "user", content: instruction },
      { role: "assistant", content: long.slice(cut) },
      { role: "user", content: "Hello" },
    ],
  );
  assert.equal(sent([...before, said("Hello")]).length, 3);
});

test("messages in a row are sent as one: texts joined, then the media in order", async () => {
  const photo = (key) => ({ key, width: 1, height: 1, encodedLength: 4 });
  const recording = {
    key: "r",
    format: "m4a",
    encodedLength: 8,
    durationMillis: 1000,
    levels: null,
  };
  const sent = async (log) =>
    requestMessages(
      await providerMessages(
        replyRequest(log),
        async (keys) => new Map(keys.map((key) => [key, `${key}AAA`])),
      ),
    );
  const image = (key) => ({
    type: "image_url",
    image_url: { url: `data:image/jpeg;base64,${key}AAA` },
  });
  assert.deepEqual(await sent([said("one"), said("two")]), [
    { role: "user", content: "one\n\ntwo" },
  ]);
  // Only the messages in a row: what the assistant wrote stays between.
  assert.deepEqual(
    await sent([said("a"), wrote("b"), said("c"), said("d"), said("e")]),
    [
      { role: "user", content: "a" },
      { role: "assistant", content: "b" },
      { role: "user", content: "c\n\nd\n\ne" },
    ],
  );
  // An empty text adds nothing; photos and a recording keep their order.
  assert.deepEqual(
    await sent([
      { ...said("look"), photos: [photo("p"), photo("q")] },
      { ...said(""), audio: recording },
      { ...said(""), photos: [photo("s")] },
      said("which?"),
    ]),
    [
      {
        role: "user",
        content: [
          { type: "text", text: "look\n\nwhich?" },
          image("p"),
          image("q"),
          { type: "input_audio", input_audio: { data: "rAAA", format: "m4a" } },
          image("s"),
        ],
      },
    ],
  );
  // Media alone is sent without a text part.
  assert.deepEqual(
    await sent([
      { ...said(""), audio: recording },
      { ...said(""), photos: [photo("p")] },
    ]),
    [
      {
        role: "user",
        content: [
          { type: "input_audio", input_audio: { data: "rAAA", format: "m4a" } },
          image("p"),
        ],
      },
    ],
  );
});

test("aborting propagates to the transport", async () => {
  const controller = new AbortController();
  const task = completeReply(
    [MOCK_USER_MESSAGE],
    MOCK_REQUEST_SETTINGS,
    controller.signal,
    () => {},
    () => {},
    (_url, options) =>
      new Promise((_resolve, reject) => {
        options.signal.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      }),
  );
  controller.abort();
  await assert.rejects(task, { name: "AbortError" });
});

test("QR and clipboard key formats are validated without executing links or accepting arbitrary QR data", () => {
  const key = "sk-or-v1-dummy-valid-key-for-tests";
  const taken = { ok: true, value: key };
  assert.deepEqual(parseKeyInput(`  ${key}\n`), taken);
  assert.deepEqual(parseKeyInput(`Bearer ${key}`), taken);
  assert.deepEqual(
    parseKeyInput(
      JSON.stringify({ type: "agyspeak.openrouter-key", version: 1, key }),
    ),
    taken,
  );
  const refused = (error) => ({ ok: false, error });
  assert.deepEqual(parseKeyInput("https://example.com"), refused("not-a-key"));
  assert.deepEqual(
    parseKeyInput('{"type":"unrelated","key":"secret"}'),
    refused("not-our-qr"),
  );
  assert.deepEqual(parseKeyInput(`{"key":"${key}"`), refused("not-our-qr"));
  assert.deepEqual(
    parseKeyInput(
      JSON.stringify({ type: "agyspeak.openrouter-key", version: 1, key: "x" }),
    ),
    refused("not-a-key"),
  );
});

test("provider errors retain actionable details and redact credentials", async () => {
  await assert.rejects(
    completeReply(
      [MOCK_USER_MESSAGE],
      MOCK_REQUEST_SETTINGS,
      signal(),
      () => {},
      () => {},
      async () =>
        Response.json(
          {
            error: {
              message: "Provider rejected request",
              metadata: {
                raw: JSON.stringify({
                  error: {
                    message: `Unsupported parameter; key ${MOCK_REQUEST_SETTINGS.apiKey}`,
                  },
                }),
              },
            },
          },
          { status: 400 },
        ),
    ),
    (error) => {
      assert.match(error.message, /Unsupported parameter/);
      assert.ok(!error.message.includes(MOCK_REQUEST_SETTINGS.apiKey));
      assert.match(error.message, /redacted/);
      return true;
    },
  );
});

test("a 429 keeps the provider's own detail apart, when it gives one, and is told apart from other failures", async () => {
  const failure = (status, body) =>
    completeReply(
      [MOCK_USER_MESSAGE],
      MOCK_REQUEST_SETTINGS,
      signal(),
      () => {},
      () => {},
      async () =>
        body === null
          ? new Response("", { status })
          : Response.json(body, { status }),
    ).then(
      () => assert.fail("the request succeeded"),
      (error) => error,
    );
  const detailed = await failure(429, {
    error: {
      message: "Provider returned error",
      metadata: {
        raw: JSON.stringify({
          error: { message: "temporarily rate-limited upstream" },
        }),
      },
    },
  });
  assert.equal(
    detailed.providerMessage,
    "Provider returned error temporarily rate-limited upstream",
  );
  assert.ok(detailed.message.includes(detailed.providerMessage));
  const bare = await failure(429, null);
  assert.equal(bare.providerMessage, null);
  for (const status of [401, 402, 503])
    assert.notEqual(bare.message, (await failure(status, null)).message);
});

test("a recording is sent as its audio and reads an ordinary text answer", async () => {
  const audio = { data: "UklGRg==", format: "m4a" };
  const result = await completeReply(
    [{ ...MOCK_USER_MESSAGE, text: "", media: [{ kind: "audio", ...audio }] }],
    { ...MOCK_REQUEST_SETTINGS, model: "google/gemini-3.8-flash" },
    signal(),
    () => {},
    () => {},
    async (_url, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.model, "google/gemini-3.8-flash");
      assert.deepEqual(body.messages, [
        {
          role: "user",
          content: [
            {
              type: "input_audio",
              input_audio: { data: audio.data, format: audio.format },
            },
          ],
        },
      ]);
      assert.equal(body.response_format, undefined);
      return streamResponse("Hej!", MOCK_REQUEST_SETTINGS.model, 0.001);
    },
  );
  assert.equal(result.text, "Hej!");
  assert.equal(result.usage.costUSD, 0.001);
});

test("the reasoning a request asks for is sent as asked", async () => {
  for (const reasoning of [{ effort: "xhigh" }, { enabled: false }]) {
    const result = await completeReply(
      [MOCK_USER_MESSAGE],
      { ...MOCK_REQUEST_SETTINGS, reasoning },
      signal(),
      () => {},
      () => {},
      async (_url, options) => {
        assert.deepEqual(JSON.parse(options.body).reasoning, reasoning);
        return streamResponse("Hi!", MOCK_REQUEST_SETTINGS.model, 0);
      },
    );
    assert.equal(result.text, "Hi!");
  }
});

test("invalid audio never reaches the network", async () => {
  const audio = { data: "", format: "exe" };
  const invalid = (() => {
    try {
      validateAudioPayload(audio);
    } catch (error) {
      return error;
    }
    assert.fail("the audio is invalid");
  })();
  let fetches = 0;
  await assert.rejects(
    completeReply(
      [{ ...MOCK_USER_MESSAGE, media: [{ kind: "audio", ...audio }] }],
      MOCK_REQUEST_SETTINGS,
      signal(),
      () => {},
      () => {},
      async () => {
        fetches++;
        throw new Error("Offline");
      },
    ),
    (error) => error.message === invalid.message,
  );
  assert.equal(fetches, 0);
});

test("text follow-ups preserve earlier audio context", async () => {
  const audio = { data: "UklGRg==", format: "wav" };
  const history = [
    { ...MOCK_USER_MESSAGE, text: "", media: [{ kind: "audio", ...audio }] },
    { ...MOCK_USER_MESSAGE, id: 2, role: "assistant", text: "Hello!" },
    { ...MOCK_USER_MESSAGE, id: 3, text: "What did I say?" },
  ];
  await completeReply(
    history,
    MOCK_REQUEST_SETTINGS,
    signal(),
    () => {},
    () => {},
    async (_url, options) => {
      const body = JSON.parse(options.body);
      assert.deepEqual(body.messages[0].content, [
        { type: "input_audio", input_audio: audio },
      ]);
      assert.equal(body.messages[2].content, "What did I say?");
      return streamResponse("You said hello.");
    },
  );
});

test("retained audio is bounded independently of text, and older recordings leave a placeholder", async () => {
  const data = "A".repeat(8 * 1024 * 1024);
  const log = [1, 2, 3].flatMap((key) => [
    {
      ...said(""),
      audio: {
        key: String(key),
        format: "wav",
        encodedLength: data.length,
        durationMillis: null,
        levels: null,
      },
    },
    wrote("Heard."),
  ]);
  const read = [];
  const sent = requestMessages(
    await providerMessages(replyRequest(log.slice(0, -1)), async (keys) => {
      read.push(...keys);
      return new Map(keys.map((key) => [key, data]));
    }),
  );
  assert.equal(sent.length, 5);
  assert.equal(sent[0].content, RECORDING_LEFT_OUT);
  assert.deepEqual(read, ["2", "3"], "a recording left out isn't read");
  for (const message of [sent[2], sent[4]])
    assert.equal(message.content[0].type, "input_audio");
});

function streamResponse(
  text,
  model = MOCK_REQUEST_SETTINGS.model,
  cost = null,
) {
  return new Response(
    `data: ${JSON.stringify({ model, choices: [{ delta: { content: text } }], usage: { cost } })}\n\ndata: [DONE]\n\n`,
    { headers: { "Content-Type": "text/event-stream" } },
  );
}
