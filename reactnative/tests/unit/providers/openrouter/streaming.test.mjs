import assert from "node:assert/strict";
import test from "node:test";
import { completeReply } from "../../../../src/providers/openrouter/transport.ts";

const MOCK_REQUEST_SETTINGS = {
  apiKey: "sk-or-test-never-sent",
  model: "test/model",
  sessionId: "0b5c2f3e-8d4a-4c1e-9f7a-2e6d1b3c5a90",
  maxTokens: 27_000,
  reasoning: null,
};
const UNREPORTED_USAGE = {
  costUSD: null,
  promptTokens: null,
  completionTokens: null,
  cachedPromptTokens: null,
  cacheWritePromptTokens: null,
};
const MOCK_USER_MESSAGES = [
  { id: 1, role: "user", text: "Hello", status: "complete", media: [] },
];
function frame(data) {
  return `data: ${JSON.stringify(data)}\r\n\r\n`;
}
function delta(content) {
  return { choices: [{ delta: { content } }] };
}
function bytesResponse(text, cancelled = () => {}) {
  const bytes = new TextEncoder().encode(text);
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
        controller.close();
      },
      cancel: cancelled,
    }),
  );
}

test("SSE handles byte boundaries, CRLF, comments, Unicode, reasoning, and terminal usage", async () => {
  const updates = [];
  const sse =
    ": OPENROUTER PROCESSING\r\n\r\n" +
    frame({
      model: "actual/model",
      choices: [{ delta: { role: "assistant", reasoning: "private" } }],
    }) +
    frame(delta("Hej ")) +
    frame(delta("å😀!")) +
    frame({
      choices: [{ delta: {}, finish_reason: "stop" }],
      usage: {
        cost: 0.0002,
        prompt_tokens: 1200,
        completion_tokens: 3,
        completion_tokens_details: { reasoning_tokens: 2 },
        prompt_tokens_details: { cached_tokens: 1024, cache_write_tokens: 0 },
      },
    }) +
    "data: [DONE]\r\n\r\n";
  const result = await completeReply(
    MOCK_USER_MESSAGES,
    MOCK_REQUEST_SETTINGS,
    new AbortController().signal,
    (text) => updates.push(text),
    () => {},
    async () => bytesResponse(sse),
  );
  assert.deepEqual(updates, ["Hej ", "Hej å😀!"]);
  assert.deepEqual(result, {
    text: "Hej å😀!",
    model: "actual/model",
    usage: {
      costUSD: 0.0002,
      promptTokens: 1200,
      completionTokens: 3,
      cachedPromptTokens: 1024,
      cacheWritePromptTokens: 0,
    },
    reasoningTokens: 2,
    thinking: null,
    stopped: null,
  });
});

function reasoning(...details) {
  return { choices: [{ delta: { reasoning_details: details } }] };
}
// Reasoning as providers stream it, the thinking reported as it comes, and
// the completion's: the model's own text, a summary, or nothing readable.
const REASONED = {
  "the model's own text, signed": {
    frames: [
      reasoning({ type: "reasoning.text", text: "Let me", index: 0 }),
      reasoning({ type: "reasoning.text", text: " think.", index: 0 }),
      reasoning({ type: "reasoning.text", signature: "c2ln", index: 0 }),
      delta("Hi"),
      {
        choices: [
          { delta: { content: "", role: "assistant", reasoning: null } },
        ],
      },
    ],
    reported: ["Let me", "Let me think.", "Let me think."],
    thinking: { kind: "text", text: "Let me think." },
  },
  "a summary, then the encrypted reasoning": {
    frames: [
      reasoning({ type: "reasoning.summary", summary: "Need", index: 0 }),
      reasoning(
        { type: "reasoning.summary", summary: " a greeting", index: 0 },
        { type: "reasoning.future", text: "Unknown", index: 0 },
      ),
      reasoning({ type: "reasoning.encrypted", data: "ZW5j", index: 0 }),
      delta("Hi"),
    ],
    reported: ["Need", "Need a greeting", "Need a greeting"],
    thinking: { kind: "summary", text: "Need a greeting" },
  },
  "a summary in two sections": {
    frames: [
      reasoning({ type: "reasoning.summary", summary: "**One**", index: 0 }),
      reasoning({ type: "reasoning.summary", summary: " ends.", index: 0 }),
      reasoning({ type: "reasoning.summary", summary: "**Two**", index: 2 }),
      delta("Hi"),
    ],
    reported: [
      "**One**",
      "**One** ends.",
      "**One** ends.\n\n**Two**",
      "**One** ends.\n\n**Two**",
    ],
    thinking: { kind: "summary", text: "**One** ends.\n\n**Two**" },
  },
  "fragments that name no section": {
    frames: [
      reasoning({ type: "reasoning.text", text: "Let me" }),
      reasoning({ type: "reasoning.text", text: " think." }),
      delta("Hi"),
    ],
    reported: ["Let me", "Let me think.", "Let me think."],
    thinking: { kind: "text", text: "Let me think." },
  },
  "the model's own text with a summary": {
    frames: [
      reasoning({ type: "reasoning.summary", summary: "Sum", index: 0 }),
      reasoning({ type: "reasoning.text", text: "Own", index: 1 }),
      delta("Hi"),
    ],
    reported: ["Sum", "Own", "Own"],
    thinking: { kind: "text", text: "Own" },
  },
  "readable reasoning, after the text": {
    frames: [
      delta("Hi"),
      reasoning({ type: "reasoning.text", text: "Late", index: 0 }),
    ],
    reported: ["Late"],
    thinking: { kind: "text", text: "Late" },
  },
  "only encrypted reasoning, after the text": {
    frames: [
      delta("Hi"),
      reasoning({ type: "reasoning.encrypted", data: "ZW5j", index: 0 }),
    ],
    reported: [],
    thinking: null,
  },
};

test("readable reasoning is reported as it comes and returned with how long it took", async () => {
  for (const [name, { frames, reported, thinking }] of Object.entries(
    REASONED,
  )) {
    const updates = [];
    const sse = frames.map(frame).join("") + "data: [DONE]\n\n";
    const result = await completeReply(
      MOCK_USER_MESSAGES,
      MOCK_REQUEST_SETTINGS,
      new AbortController().signal,
      () => {},
      (thought) => updates.push(thought),
      async () => bytesResponse(sse),
    );
    assert.deepEqual(
      updates.map((thought) => thought.text),
      reported,
      name,
    );
    assert.equal(result.text, "Hi", name);
    if (thinking === null) {
      assert.equal(result.thinking, null, name);
      continue;
    }
    const { durationMillis, ...rest } = result.thinking;
    assert.deepEqual(rest, thinking, name);
    assert.ok(Number.isInteger(durationMillis) && durationMillis >= 0, name);
    // The first text ends the duration: the last report is final.
    assert.deepEqual(updates.at(-1), result.thinking, name);
  }
});

test("text arrives before the response finishes; final metadata is consumed before DONE", async () => {
  let stream;
  let received;
  const first = new Promise((resolve) => {
    received = resolve;
  });
  const response = new Response(
    new ReadableStream({
      start(controller) {
        stream = controller;
      },
    }),
  );
  let complete = false;
  const task = completeReply(
    MOCK_USER_MESSAGES,
    MOCK_REQUEST_SETTINGS,
    new AbortController().signal,
    (text) => received(text),
    () => {},
    async () => response,
  ).then((value) => {
    complete = true;
    return value;
  });
  stream.enqueue(new TextEncoder().encode(frame(delta("Early text"))));
  assert.equal(await first, "Early text");
  assert.equal(complete, false);
  stream.enqueue(
    new TextEncoder().encode(
      frame({ choices: [], usage: { cost: 0.001 } }) + "data: [DONE]\n\n",
    ),
  );
  assert.equal((await task).usage.costUSD, 0.001);
});

test("truncated and malformed streams fail once, retaining already delivered text", async () => {
  for (const ending of ["", "data: {broken}\n\n"]) {
    const updates = [];
    let calls = 0;
    await assert.rejects(
      completeReply(
        MOCK_USER_MESSAGES,
        MOCK_REQUEST_SETTINGS,
        new AbortController().signal,
        (text) => updates.push(text),
        () => {},
        async () => {
          calls++;
          return bytesResponse(frame(delta("Partial")) + ending);
        },
      ),
      /ended early|invalid response stream/,
    );
    assert.deepEqual(updates, ["Partial"]);
    assert.equal(calls, 1);
  }
});

test("mid-stream provider errors are actionable and redact credentials", async () => {
  const sse =
    frame(delta("Partial")) +
    frame({
      error: {
        code: 429,
        message: `Upstream rate limited ${MOCK_REQUEST_SETTINGS.apiKey}`,
      },
    });
  await assert.rejects(
    completeReply(
      MOCK_USER_MESSAGES,
      MOCK_REQUEST_SETTINGS,
      new AbortController().signal,
      () => {},
      () => {},
      async () => bytesResponse(sse),
    ),
    (error) => {
      assert.match(error.message, /request was rate limited/);
      assert.match(error.message, /Upstream rate limited/);
      assert.ok(!error.message.includes(MOCK_REQUEST_SETTINGS.apiKey));
      return true;
    },
  );
});

test("aborting an in-flight body stops reading and further text callbacks", async () => {
  const abort = new AbortController();
  const updates = [];
  const task = completeReply(
    MOCK_USER_MESSAGES,
    MOCK_REQUEST_SETTINGS,
    abort.signal,
    (text) => {
      updates.push(text);
      abort.abort();
    },
    () => {},
    async (_url, options) => {
      return new Response(
        new ReadableStream({
          start(controller) {
            options.signal.addEventListener(
              "abort",
              () => controller.error(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
            controller.enqueue(
              new TextEncoder().encode(
                frame(delta("First")) + frame(delta("Late")),
              ),
            );
          },
        }),
      );
    },
  );
  await assert.rejects(task);
  assert.deepEqual(updates, ["First"]);
});

test("a reply cut off at the output limit keeps its text and says why", async () => {
  const sse =
    frame(delta("Half an ans")) +
    frame({ choices: [{ delta: {}, finish_reason: "length" }] }) +
    "data: [DONE]\n\n";
  const result = await completeReply(
    MOCK_USER_MESSAGES,
    MOCK_REQUEST_SETTINGS,
    new AbortController().signal,
    () => {},
    () => {},
    async () => bytesResponse(sse),
  );
  assert.deepEqual(result, {
    text: "Half an ans",
    model: "test/model",
    usage: UNREPORTED_USAGE,
    reasoningTokens: null,
    thinking: null,
    stopped: "length",
  });
});

// The body stays open until the request is aborted, as a stalled reply does.
function stalled(options, onOpen) {
  return new Response(
    new ReadableStream({
      start(controller) {
        options.signal.addEventListener(
          "abort",
          () => controller.error(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
        onOpen(controller);
      },
    }),
  );
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("silence ends a reply as timed out; stream events, not keep-alives, postpone it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let stream;
  const task = completeReply(
    MOCK_USER_MESSAGES,
    MOCK_REQUEST_SETTINGS,
    new AbortController().signal,
    () => {},
    () => {},
    async (_url, options) =>
      stalled(options, (controller) => {
        stream = controller;
      }),
  );
  await tick();
  const send = async (text) => {
    stream.enqueue(new TextEncoder().encode(text));
    await tick();
  };
  t.mock.timers.tick(100_000);
  await send(frame(delta("Thinking done. ")));
  t.mock.timers.tick(100_000);
  await send(": OPENROUTER PROCESSING\n\n");
  t.mock.timers.tick(19_999);
  await tick();
  let settled = false;
  void task.then(() => (settled = true));
  await tick();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await task, {
    text: "Thinking done. ",
    model: "test/model",
    usage: UNREPORTED_USAGE,
    reasoningTokens: null,
    thinking: null,
    stopped: "timeout",
  });
});

test("a reply that keeps streaming still ends at the overall time limit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let stream;
  const task = completeReply(
    MOCK_USER_MESSAGES,
    MOCK_REQUEST_SETTINGS,
    new AbortController().signal,
    () => {},
    () => {},
    async (_url, options) =>
      stalled(options, (controller) => {
        stream = controller;
      }),
  );
  await tick();
  for (let elapsed = 0; elapsed < 600_000; elapsed += 60_000) {
    stream.enqueue(new TextEncoder().encode(frame(delta("more "))));
    await tick();
    t.mock.timers.tick(60_000);
  }
  const result = await task;
  assert.equal(result.stopped, "timeout");
  assert.equal(result.text, "more ".repeat(10));
});

test("a request or body read the platform rejects is a lost connection, keeping the cause", async () => {
  const refused = new Error("fetch failed: any platform wording");
  await assert.rejects(
    completeReply(
      MOCK_USER_MESSAGES,
      MOCK_REQUEST_SETTINGS,
      new AbortController().signal,
      () => {},
      () => {},
      async () => {
        throw refused;
      },
    ),
    (error) => {
      assert.match(error.message, /Couldn’t reach OpenRouter/);
      assert.equal(error.cause, refused);
      return true;
    },
  );
  const dropped = new Error("socket closed");
  const updates = [];
  await assert.rejects(
    completeReply(
      MOCK_USER_MESSAGES,
      MOCK_REQUEST_SETTINGS,
      new AbortController().signal,
      (text) => updates.push(text),
      () => {},
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(frame(delta("Part"))),
              );
            },
            pull(controller) {
              controller.error(dropped);
            },
          }),
        ),
    ),
    (error) => {
      assert.match(error.message, /Couldn’t reach OpenRouter/);
      assert.equal(error.cause, dropped);
      return true;
    },
  );
  assert.deepEqual(updates, ["Part"]);
});
