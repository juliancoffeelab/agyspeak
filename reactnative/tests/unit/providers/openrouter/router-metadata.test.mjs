import assert from "node:assert/strict";
import test from "node:test";
import {
  answeringModel,
  matchModels,
  modelPrice,
  parseModels,
  parseUsage,
  replyTokenLimit,
  routerGet,
} from "../../../../src/providers/openrouter/metadata.ts";

test("catalog keeps text-output models and their audio capabilities", () => {
  const models = parseModels({
    data: [
      {
        id: "google/flash",
        name: "Gemini Flash",
        endpoints: ["/api/v1/chat/completions"],
        architecture: {
          input_modalities: ["text", "audio"],
          output_modalities: ["text"],
        },
      },
      {
        id: "vendor/image",
        name: "Image",
        endpoints: ["/api/v1/chat/completions"],
        architecture: { output_modalities: ["image"] },
      },
      {
        id: "vendor/chat",
        name: "Chat",
        endpoints: ["/api/v1/chat/completions"],
        architecture: { input_modalities: ["text"] },
      },
      { id: 42 },
    ],
  });
  assert.deepEqual(
    models.map((model) => [model.id, model.audio]),
    [
      ["vendor/chat", false],
      ["google/flash", true],
    ],
  );
  assert.equal(
    matchModels(models, "GOOGLE flash", null)[0].name,
    "Gemini Flash",
  );
  assert.deepEqual(matchModels(models, "missing", null), []);
  assert.throws(() => parseModels({ data: [] }));
});

test("wallet balance and key allowance remain distinct, including uncapped keys", () => {
  const key = {
    data: { usage_daily: 0.00123, usage_monthly: 2, limit_remaining: 8 },
  };
  assert.deepEqual(
    parseUsage(key, { data: { total_credits: 20, total_usage: 5 } }),
    { daily: 0.00123, monthly: 2, remaining: 15, accountBalance: true },
  );
  assert.equal(parseUsage(key, null).remaining, 8);
  assert.equal(parseUsage(key, null).accountBalance, false);
  assert.equal(
    parseUsage({ data: { ...key.data, limit_remaining: null } }, null)
      .remaining,
    null,
  );
  assert.throws(() => parseUsage({ data: { usage_monthly: 2 } }, null));
});

test("catalog GET is public; usage GET uses bearer auth without sending prompts", async () => {
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push([url, options]);
    return { ok: true, json: async () => ({ data: [] }) };
  };
  const signal = new AbortController().signal;
  await routerGet("models", signal, null, fetcher);
  await routerGet("key", signal, "fake-key", fetcher);
  assert.equal(calls[0][0], "https://openrouter.ai/api/v1/models");
  assert.deepEqual(calls[0][1].headers, {});
  assert.equal(calls[1][1].headers.Authorization, "Bearer fake-key");
  assert.equal(calls[1][1].body, undefined);
  await assert.rejects(
    routerGet("key", signal, "fake-key", async () => ({
      ok: false,
      status: 401,
    })),
    /rejected/,
  );
});

test("suggestion prices use catalog rates, preserve free, and reject missing prices", () => {
  const [paid] = parseModels({
    data: [
      {
        id: "paid",
        name: "Paid",
        endpoints: ["/api/v1/chat/completions"],
        pricing: { prompt: "0.0000003", completion: "0.0000025" },
      },
    ],
  });
  // A price is shown per million tokens, in and out.
  const shown = (model) =>
    modelPrice(model)
      .match(/\d+\.\d+/g)
      .map(Number);
  assert.deepEqual([paid.inputPrice, paid.outputPrice], [3e-7, 2.5e-6]);
  assert.deepEqual(shown(paid), [0.3, 2.5]);
  const [free] = parseModels({
    data: [
      {
        id: "free",
        name: "Free",
        endpoints: ["/api/v1/chat/completions"],
        pricing: { prompt: "0", completion: "0" },
      },
    ],
  });
  assert.deepEqual([free.inputPrice, free.outputPrice], [0, 0]);
  assert.deepEqual(shown(free), [0, 0]);
  const [unknown] = parseModels({
    data: [
      {
        id: "unknown",
        name: "Unknown",
        endpoints: ["/api/v1/chat/completions"],
        pricing: { prompt: "", completion: "-1" },
      },
    ],
  });
  assert.deepEqual([unknown.inputPrice, unknown.outputPrice], [null, null]);
  assert.notEqual(modelPrice(unknown), modelPrice(free));
  const [cached] = parseModels({
    data: [
      {
        id: paid.id,
        name: paid.name,
        endpoints: ["/api/v1/chat/completions"],
        pricing: { prompt: paid.inputPrice, completion: paid.outputPrice },
      },
    ],
  });
  assert.deepEqual(
    [cached.inputPrice, cached.outputPrice],
    [paid.inputPrice, paid.outputPrice],
  );
});

test("catalog requires explicit Chat Completions compatibility, independent of text output", () => {
  const model = {
    id: "vendor/chat",
    name: "Chat",
    architecture: { output_modalities: ["text"] },
  };
  const parsed = parseModels({
    data: [
      {
        ...model,
        endpoints: ["/api/v1/chat/completions", "/api/v1/responses"],
      },
      { ...model, id: "vendor/batch", endpoints: ["/api/v1/batches"] },
      { ...model, id: "vendor/responses", endpoints: ["/api/v1/responses"] },
      { ...model, id: "vendor/unknown" },
      {
        ...model,
        id: "vendor/malformed",
        endpoints: "/api/v1/chat/completions",
      },
      {
        ...model,
        id: "vendor/image-only",
        endpoints: ["/api/v1/chat/completions"],
        architecture: { output_modalities: ["image"] },
      },
    ],
  });
  assert.deepEqual(
    parsed.map((item) => item.id),
    ["vendor/chat"],
  );
});

test("a reply is asked for our limit, or the model's own when that is smaller", () => {
  const entry = (id, top_provider) => ({
    id,
    name: id,
    endpoints: ["/api/v1/chat/completions"],
    top_provider,
  });
  const models = parseModels({
    data: [
      entry("big", { max_completion_tokens: 65_536 }),
      entry("small", { max_completion_tokens: 4_096 }),
      entry("unstated", { max_completion_tokens: null }),
      entry("absent", undefined),
    ],
  });
  assert.equal(replyTokenLimit("big", models), 27_000);
  assert.equal(replyTokenLimit("small", models), 4_096);
  assert.equal(replyTokenLimit("unstated", models), 27_000);
  assert.equal(replyTokenLimit("absent", models), 27_000);
  assert.equal(replyTokenLimit("custom/unlisted", models), 27_000);
  assert.equal(replyTokenLimit("big", undefined), 27_000);
});

test("an alias is answered by the model it points at; any other model by itself", () => {
  const entry = (id, alias_target) => ({
    id,
    name: id,
    endpoints: ["/api/v1/chat/completions"],
    alias_target,
  });
  const models = parseModels({
    data: [
      entry("~vendor/model-latest", { slug: "vendor/model-2" }),
      entry("vendor/model-2", null),
      entry("vendor/plain", undefined),
      entry("~vendor/broken", { slug: "" }),
    ],
  });
  assert.deepEqual(
    models.map((model) => [model.id, model.aliasTarget]),
    [
      ["~vendor/model-latest", "vendor/model-2"],
      ["vendor/model-2", null],
      ["vendor/plain", null],
    ],
  );
  assert.equal(
    answeringModel("~vendor/model-latest", models),
    "vendor/model-2",
  );
  assert.equal(answeringModel("vendor/plain", models), "vendor/plain");
  assert.equal(answeringModel("custom/unlisted", models), "custom/unlisted");
  assert.equal(
    answeringModel("~vendor/model-latest", undefined),
    "~vendor/model-latest",
  );
});

test("a model's reasoning is read as none, fixed, on or off, or its efforts", () => {
  const entry = (id, reasoning) => ({
    id,
    name: id,
    endpoints: ["/api/v1/chat/completions"],
    reasoning,
  });
  const ALL = ["max", "xhigh", "high", "medium", "low", "minimal", "none"];
  const models = parseModels({
    data: [
      entry("listed", {
        mandatory: false,
        supported_efforts: ["high", "medium", "low", "none"],
        default_effort: "medium",
      }),
      entry("listed-mandatory", {
        mandatory: true,
        supported_efforts: ["xhigh", "high", "low"],
      }),
      entry("every", { mandatory: false, supported_efforts: null }),
      entry("every-mandatory", { mandatory: true, supported_efforts: null }),
      entry("toggle", { mandatory: false, default_enabled: true }),
      entry("fixed", { mandatory: true, supports_max_tokens: true }),
      entry("missing", undefined),
      entry("null", null),
      entry("no-mandatory", { supported_efforts: ["high"] }),
      entry("unknown-effort", {
        mandatory: false,
        supported_efforts: ["ultra"],
      }),
      entry("unordered", {
        mandatory: false,
        supported_efforts: ["low", "high"],
      }),
      entry("only-off", { mandatory: false, supported_efforts: ["none"] }),
      entry("mandatory-off", {
        mandatory: true,
        supported_efforts: ["high", "none"],
      }),
      entry("not-a-list", { mandatory: false, supported_efforts: "high" }),
    ],
  });
  const read = Object.fromEntries(
    models.map((model) => [model.id, model.reasoning]),
  );
  assert.deepEqual(read, {
    listed: { kind: "efforts", efforts: ["high", "medium", "low", "none"] },
    "listed-mandatory": { kind: "efforts", efforts: ["xhigh", "high", "low"] },
    every: { kind: "efforts", efforts: ALL },
    "every-mandatory": { kind: "efforts", efforts: ALL.slice(0, -1) },
    toggle: { kind: "toggle" },
    fixed: { kind: "fixed" },
    missing: { kind: "none" },
    null: { kind: "none" },
    "no-mandatory": { kind: "none" },
    "unknown-effort": { kind: "none" },
    unordered: { kind: "none" },
    "only-off": { kind: "none" },
    "mandatory-off": { kind: "none" },
    "not-a-list": { kind: "none" },
  });
});
