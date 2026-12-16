import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chatBudget,
  CONTEXT_FLOOR,
  continueInstruction,
  FRAMING_TOKENS,
  textTokens,
} from "../../../../src/features/chat/runtime/compaction.ts";
import {
  draftHeld,
  endingWords,
  ENDINGS,
  openChat,
  refusal,
  testExports,
} from "../../../../src/features/chat/runtime/machine.ts";
import { entry as savedEntry } from "../../../../src/migrations/history/v16.ts";
import {
  MOCK_MODELS,
  MOCK_SMALL_WINDOW,
  reached,
  World,
} from "../../../helpers/chat-world.mjs";

// A continuation's end and its instruction fit beside a summary within the
// target at the smallest window a chat works in.
test("a continuation's end fits beside a summary at the floor", () => {
  const budget = chatBudget(CONTEXT_FLOOR);
  for (const shown of ["whole", "end"])
    for (const at of ["paragraph", "mid-text"])
      assert.ok(
        budget.summary +
          budget.tail +
          2 * FRAMING_TOKENS +
          textTokens(continueInstruction({ shown, at })) <=
          budget.target,
      );
});

// Every code a reply saves for how it ended is worded on the screen, by a
// sentence of its own.
test("every ending a reply saves has its sentence", () => {
  const codes = savedEntry.options
    .find((option) => option.shape.kind.value === "reply")
    .shape.ending.unwrap().options;
  assert.deepEqual(Object.keys(ENDINGS).sort(), [...codes].sort());
  for (const code of codes) assert.ok(ENDINGS[code].trim(), code);
});

// A reply cut at the cut line goes on until the continuation limit, ends
// cut off, and can be continued by hand from a fresh allowance.
test("a reply cut off at the continuation limit can be continued", () => {
  const world = new World(MOCK_SMALL_WINDOW, 1, []);
  world.act({ t: "send", tokens: 50, seed: 1, photos: [] });
  const cut = { fill: 1, stopped: "length", reported: true, other: false };
  const whole = { fill: 0.5, stopped: null, reported: true, other: false };
  const settle = (reply) => {
    for (let turn = 0; turn < 50; turn++) {
      if (world.write !== null) world.act({ t: "save", ok: true });
      else if (world.latest() === null) return;
      else {
        const { purpose } = world.pending.get(world.latest()).effect;
        world.act({
          t: "answer",
          ...(purpose === "reply" ? reply : whole),
          seed: turn,
        });
      }
    }
  };
  settle(cut);
  const parts = world.chat.log.filter((entry) => entry.kind === "reply");
  assert.deepEqual(
    parts.map((part) => part.status),
    ["cut", "cut", "cut", "stopped"],
  );
  assert.equal(parts.at(-1).ending, "cut-off");
  assert.equal(world.chat.phase.kind, "ready");
  assert.equal(refusal(world.chat, "continue"), null);
  world.act({ t: "continue" });
  assert.equal(world.chat.phase.kind, "continuing");
  settle(whole);
  const last = world.chat.log.at(-1);
  assert.equal(last.kind, "reply");
  assert.equal(last.status, "complete");
  world.drain();
});

// A pass that makes room for a message keeps the latest exchange only when
// the message has its room beside it, though the target alone would hold it.
test("a pass before a send keeps the latest exchange only with room for the message", () => {
  const world = new World(MOCK_SMALL_WINDOW, 1, []);
  const settle = () => {
    while (world.write !== null) world.act({ t: "save", ok: true });
  };
  const answer = (fill) => {
    settle();
    world.act({
      t: "answer",
      fill,
      stopped: null,
      reported: true,
      other: false,
      seed: 1,
    });
    settle();
  };
  world.act({ t: "send", tokens: 1700, seed: 1, photos: [] });
  answer(0.35);
  world.act({ t: "send", tokens: 500, seed: 2, photos: [] });
  answer(0.1);
  assert.equal(world.chat.phase.kind, "ready");
  const before = reached["kept but for the send"];
  world.act({ t: "send", tokens: 2400, seed: 3, photos: [] });
  assert.equal(world.chat.phase.kind, "making-room");
  answer(0.5);
  assert.equal(reached["kept but for the send"], before + 1);
  const pass = world.chat.log.findLast((entry) => entry.kind === "compaction");
  assert.deepEqual(pass.kept, []);
  world.drain();
});

// Send isn't pressed while the chat compacts after a reply: the compaction
// goes on as it was, and the message waits in its draft.
test("a message isn't sent while the chat compacts", () => {
  const world = new World(MOCK_SMALL_WINDOW, 1, []);
  const settle = () => {
    while (world.write !== null) world.act({ t: "save", ok: true });
  };
  const answer = (fill) => {
    settle();
    world.act({
      t: "answer",
      fill,
      stopped: null,
      reported: true,
      other: false,
      seed: 1,
    });
    settle();
  };
  world.act({ t: "send", tokens: 1700, seed: 1, photos: [] });
  answer(0.5);
  world.act({ t: "send", tokens: 200, seed: 2, photos: [] });
  answer(0.6);
  const compacting = world.chat;
  assert.equal(compacting.phase.kind, "compacting");
  const { refused } = world.act({
    t: "send",
    tokens: 2400,
    seed: 3,
    photos: [],
  });
  assert.equal(refused, refusal(compacting, "begin-send"));
  assert.notEqual(refused, null);
  assert.equal(world.chat, compacting);
  world.drain();
});

// Send pressed, the chat waits for the message: it takes the message, the
// model, and its requests' results, and nothing else; Stop has nothing to
// stop. The draft holds the message until its write commits, and a chat
// closed as it waits opens as it was saved.
test("a message being sent waits in its draft until it is saved", () => {
  const world = new World(MOCK_MODELS[0], 1, []);
  assert.equal(draftHeld(world.chat), null);
  assert.equal(world.act({ t: "press", message: "text" }).refused, null);
  const sending = world.chat;
  assert.deepEqual(sending.phase, { kind: "sending", message: "text" });
  assert.equal(draftHeld(sending), "text");
  for (const kind of ["begin-send", "retry", "continue", "compact"])
    assert.equal(refusal(sending, kind), testExports.STILL_SAVING);
  assert.equal(refusal(sending, "stop"), testExports.NOTHING_RUNNING);
  assert.equal(refusal(sending, "change-model"), null);
  assert.equal(refusal(sending, "change-reasoning"), null);
  assert.equal(
    openChat(world.stored, sending.model, null, 0).phase.kind,
    "ready",
  );
  world.act({ t: "unsent" });
  assert.equal(world.chat.phase.kind, "ready");
  assert.equal(draftHeld(world.chat), null);
  world.act({ t: "send", tokens: 5, seed: 1, photos: [] });
  assert.equal(world.chat.phase.kind, "writing");
  assert.equal(draftHeld(world.chat), "text");
  // Stopped before its write commits, the message is still the draft's.
  world.act({ t: "stop" });
  assert.equal(draftHeld(world.chat), "text");
  world.act({ t: "save", ok: true });
  assert.equal(draftHeld(world.chat), null);
  world.drain();
});

// A reply's first attempt that spends its room reasoning, writing nothing by
// the cut line, is sent again once after a compaction, with more room;
// reasoning it away again, with nothing to compact, or at another limit, the
// reply fails, worded so.
test("a reply that reasons its room away is sent again once after a compaction", () => {
  const exchanged = (model) => {
    const world = new World(model, 1, []);
    world.act({ t: "send", tokens: 600, seed: 1, photos: [] });
    answer(world, "answer");
    world.drain();
    world.act({ t: "send", tokens: 50, seed: 2, photos: [] });
    save(world);
    return world;
  };
  const save = (world) => {
    while (world.write !== null) world.act({ t: "save", ok: true });
  };
  const answer = (world, t) => {
    world.act({
      t,
      fill: 0.3,
      stopped: null,
      reported: true,
      other: false,
      seed: 1,
    });
    save(world);
  };
  const failed = (world, ending) => {
    const { phase, log } = world.chat;
    assert.equal(phase.kind, "failed");
    assert.equal(phase.fault.refusal.reason, endingWords(ending, ""));
    assert.equal(log.at(-1).ending, ending);
    assert.equal(log.at(-1).text, "");
    world.drain();
  };
  // A first message has nothing before it to compact.
  const first = new World(MOCK_SMALL_WINDOW, 1, []);
  first.act({ t: "send", tokens: 50, seed: 1, photos: [] });
  save(first);
  answer(first, "reason");
  failed(first, "length");
  // After an exchange, the message is sent again past its summary; the
  // attempt kept nothing, and isn't counted.
  const world = exchanged(MOCK_SMALL_WINDOW);
  const attempt = world.chat.phase.reply;
  assert.equal(attempt.bound, "cut");
  const before = world.chat.log;
  answer(world, "reason");
  assert.equal(world.chat.phase.kind, "making-room");
  assert.equal(world.chat.log, before);
  answer(world, "answer");
  const resent = world.chat.phase;
  assert.equal(resent.kind, "writing");
  assert.equal(resent.reply.spent, 0);
  assert.ok(resent.reply.maxTokens > attempt.maxTokens);
  answer(world, "reason");
  failed(world, "length");
  assert.deepEqual(
    world.chat.log.slice(-3).map((entry) => entry.kind),
    ["compaction", "user", "reply"],
  );
  assert.equal(world.chat.log.at(-2), before.at(-1));
  // At the model's limit or the reply's own it isn't sent again, and is
  // worded as reasoned away too.
  for (const [model, bound, ending] of [
    [MOCK_MODELS[3], "model", "length"],
    [MOCK_MODELS[0], "reply", "reply-limit"],
  ]) {
    const limited = exchanged(model);
    assert.equal(limited.chat.phase.reply.bound, bound);
    answer(limited, "reason");
    failed(limited, ending);
    assert.notEqual(endingWords(ending, ""), endingWords(ending, "text"));
  }
});

// Sent again past one short exchange, the message would be sent with less
// room than before: the summary takes more than the exchange it replaces.
test("a reply that reasons its room away isn't sent again with less room", () => {
  const world = new World(MOCK_SMALL_WINDOW, 1, []);
  const save = () => {
    while (world.write !== null) world.act({ t: "save", ok: true });
  };
  const answer = (t) => {
    world.act({
      t,
      fill: 0.3,
      stopped: null,
      reported: true,
      other: false,
      seed: 1,
    });
    save();
  };
  world.act({ t: "send", tokens: 50, seed: 1, photos: [] });
  save();
  answer("answer");
  world.drain();
  world.act({ t: "send", tokens: 50, seed: 2, photos: [] });
  save();
  assert.equal(world.chat.phase.reply.bound, "cut");
  const requests = world.facts.size;
  answer("reason");
  const { phase, log } = world.chat;
  assert.equal(phase.kind, "failed");
  assert.equal(phase.fault.refusal.reason, endingWords("length", ""));
  assert.equal(log.at(-1).ending, "length");
  assert.equal(world.pending.size, 0);
  assert.equal(world.facts.size, requests);
  world.drain();
});

test("a reply part keeps the thinking shown while it was written", () => {
  const writing = () => {
    const world = new World(MOCK_MODELS[0], 1, []);
    world.act({ t: "send", tokens: 50, seed: 1, photos: [] });
    while (world.write !== null) world.act({ t: "save", ok: true });
    return world;
  };
  const latest = (world) => {
    while (world.write !== null) world.act({ t: "save", ok: true });
    return world.chat.log.at(-1);
  };
  const thinking = { kind: "summary", text: "Greet", durationMillis: 1200 };
  // A stopped part keeps what was shown so far.
  const stopped = writing();
  stopped.apply({ kind: "thinking", request: stopped.latest(), thinking });
  assert.deepEqual(stopped.chat.phase.reply.thinking, thinking);
  stopped.act({ t: "stop" });
  assert.deepEqual(latest(stopped).thinking, thinking);
  // A finished one keeps its completion's.
  const finished = writing();
  const id = finished.latest();
  const request = finished.pending.get(id);
  finished.pending.delete(id);
  const done = { ...thinking, kind: "text", text: "Greet them" };
  const completion = finished.completion(
    request,
    { fill: 0.3, stopped: null, reported: true, other: false, seed: 1 },
    false,
  );
  finished.apply({
    kind: "completed",
    request: id,
    completion: { ...completion, thinking: done },
    elapsedMillis: 700,
  });
  const part = latest(finished);
  assert.equal(part.status, "complete");
  assert.deepEqual(part.thinking, done);
});
