import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { assertBatch, unreached } from "../helpers/seed.mjs";
import { openChat } from "../../src/features/chat/runtime/machine.ts";
import {
  MOCK_LEVELS,
  MOCK_MODELS,
  MOCK_OVERSIZED,
  reached,
  World,
} from "../helpers/chat-world.mjs";

const photo = fc.record({
  width: fc.integer({ min: 200, max: 1200 }),
  height: fc.integer({ min: 150, max: 1200 }),
  encodedLength: fc.integer({ min: 100_000, max: 7_000_000 }),
});
// Photos of few tokens and many bytes: a newer message's leave an older's
// out, its placeholder longer than it was.
const tiny = fc.record({
  width: fc.integer({ min: 1, max: 20 }),
  height: fc.integer({ min: 1, max: 20 }),
  encodedLength: fc.integer({ min: 5_000_000, max: 7_000_000 }),
});
// On the smallest window, a reply's first attempt spending its room
// reasoning, after `exchanges`, and `then` what follows (see `World.act`).
const reasoned = fc.record({
  t: fc.constant("reasoned"),
  exchanges: fc.integer({ min: 0, max: 2 }),
  tokens: fc.integer({ min: 5, max: 900 }),
  reported: fc.boolean(),
  then: fc.constantFrom("again", "answer", "stop", "close"),
  seed: fc.nat(),
});
const action = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      t: fc.constant("send"),
      tokens: fc.oneof(
        fc.integer({ min: 0, max: 900 }),
        fc.integer({ min: 900, max: 2_300 }),
      ),
      seed: fc.nat(),
      photos: fc.array(photo, { maxLength: 2 }),
    }),
  },
  // A message with such a photo answered, then one whose photos leave it
  // out.
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("pictures"),
      seed: fc.nat(),
      older: tiny,
      newer: fc.array(tiny, { minLength: 2, maxLength: 2 }),
    }),
  },
  // A photo answered on the small model, then a long exchange after it on
  // that model once it stops taking photos, or on one below the floor.
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("shrink"),
      to: fc.constantFrom("capabilities", "model"),
      seed: fc.nat(),
      photo,
      tokens: fc.integer({ min: 600, max: 1_500 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("record"),
      seconds: fc.integer({ min: 1, max: 80 }),
      encodedLength: fc.integer({ min: 10_000, max: 6_000_000 }),
    }),
  },
  {
    weight: 10,
    arbitrary: fc.record({
      t: fc.constant("answer"),
      fill: fc.double({ min: 0, max: 1, noNaN: true }),
      stopped: fc.constantFrom(null, null, null, "length", "length", "timeout"),
      reported: fc.boolean(),
      other: fc.boolean(),
      seed: fc.nat(),
    }),
  },
  // A run of replies cut at the cut line, to reach the continuation limit.
  {
    weight: 5,
    arbitrary: fc.record({
      t: fc.constant("answer"),
      fill: fc.constant(1),
      stopped: fc.constant("length"),
      reported: fc.boolean(),
      other: fc.constant(false),
      seed: fc.nat(),
    }),
  },
  // A reply's attempt that spends its room reasoning.
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("reason"),
      fill: fc.constant(1),
      stopped: fc.constant("length"),
      reported: fc.boolean(),
      other: fc.boolean(),
      seed: fc.nat(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("fail"),
      how: fc.integer({ min: 0, max: 2 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("chunk"),
      fill: fc.double({ min: 0, max: 1, noNaN: true }),
      seed: fc.nat(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("stale"),
      fill: fc.double({ min: 0, max: 1, noNaN: true }),
    }),
  },
  {
    weight: 8,
    arbitrary: fc.record({
      t: fc.constant("save"),
      ok: fc.constantFrom(true, true, true, true, true, false),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({ t: fc.constant("allowed"), pick: fc.nat() }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      t: fc.constantFrom(
        "retry",
        "continue",
        "compact",
        "discard",
        "save-again",
      ),
    }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("stop") }) },
  // Send pressed, and what follows comes as the message is made ready.
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("press"),
      message: fc.constantFrom("text", "recording"),
    }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("unsent") }) },
  // The app closes, a write in flight saved or not, and opens the chat.
  {
    weight: 2,
    arbitrary: fc.record({ t: fc.constant("close"), landed: fc.boolean() }),
  },
  // A reply cut at the cut line, and the app closed while it goes on.
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("cut-close"),
      tokens: fc.integer({ min: 5, max: 1_000 }),
      summaries: fc.integer({ min: 0, max: 2 }),
      landed: fc.boolean(),
      seed: fc.nat(),
    }),
  },
  {
    weight: 1,
    arbitrary: reasoned,
  },
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("model"),
      index: fc.integer({ min: 0, max: MOCK_MODELS.length - 1 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("capabilities"),
      index: fc.integer({ min: 0, max: MOCK_MODELS.length - 1 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("reasoning"),
      index: fc.integer({ min: 0, max: MOCK_LEVELS.length - 1 }),
    }),
  },
);

// On the small model, two exchanges answered, then a long message: a pass
// before it often would keep the latest exchange but for the message's
// room, which it must not. The sizes are those that reach it.
const answered = (fill) => [
  { t: "save", ok: true },
  {
    t: "answer",
    fill,
    stopped: null,
    reported: true,
    other: false,
    seed: 1,
  },
  { t: "save", ok: true },
];
const crowd = fc
  .record({
    first: fc.integer({ min: 1_000, max: 1_900 }),
    firstFill: fc.double({ min: 0.1, max: 0.8, noNaN: true }),
    second: fc.integer({ min: 700, max: 1_000 }),
    secondFill: fc.double({ min: 0, max: 0.6, noNaN: true }),
    last: fc.integer({ min: 2_100, max: 2_400 }),
    seed: fc.nat(),
  })
  .map(({ first, firstFill, second, secondFill, last, seed }) => [
    { t: "model", index: 2 },
    { t: "send", tokens: first, seed, photos: [] },
    ...answered(firstFill),
    { t: "send", tokens: second, seed: seed + 1, photos: [] },
    ...answered(secondFill),
    { t: "send", tokens: last, seed: seed + 2, photos: [] },
    ...answered(0.5),
  ]);
// From a settled chat (see `settle`), a reply cut and the app closed twice
// while it goes on; a reply's first attempt spent reasoning on the smallest
// window; or a photo answered, its compaction failed and the model then
// refusing photos.
const closeTwice = fc.record({
  t: fc.constant("close-twice"),
  tokens: fc.integer({ min: 5, max: 1_000 }),
  seed: fc.nat(),
});
const photoBlocks = fc.record({
  t: fc.constant("photo-blocks"),
  photo,
  how: fc.integer({ min: 0, max: 2 }),
  seed: fc.nat(),
});
// A run starts so now and then; the rest of it comes as it may.
const start = fc.oneof(
  { weight: 4, arbitrary: fc.constant([]) },
  { weight: 3, arbitrary: crowd },
  { weight: 1, arbitrary: closeTwice.map((next) => [next]) },
  { weight: 2, arbitrary: reasoned.map((next) => [next]) },
  { weight: 1, arbitrary: photoBlocks.map((next) => [next]) },
);

test("the chat machine keeps its invariants whatever happens", () => {
  const property = fc.property(
    fc.integer({ min: 0, max: 3 }),
    fc.constantFrom(1, 0.75),
    fc.constantFrom([], [], [], MOCK_OVERSIZED),
    start,
    fc.array(action, { minLength: 10, maxLength: 80, size: "max" }),
    (model, scale, log, first, actions) => {
      const world = new World(MOCK_MODELS[model], scale, log);
      for (const next of [...first, ...actions]) world.act(next);
      world.drain();
      // A chat opens again from what was saved.
      openChat(
        world.stored,
        world.chat.model,
        world.chat.reasoning,
        world.clock,
      );
    },
  );
  // The rarer paths are reached by chance: the runs go on, a batch at a
  // time, until each has been.
  let batch = 0;
  for (; batch < 5 && Object.values(reached).includes(0); batch++)
    assertBatch(property, 300, batch);
  for (const [path, count] of Object.entries(reached))
    assert.ok(count > 0, unreached(path, batch));
});
