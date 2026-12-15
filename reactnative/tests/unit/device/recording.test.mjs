import assert from "node:assert/strict";
import { test } from "node:test";
import { RecordingSession } from "../../../src/device/recording/RecordingSession.ts";
import { createAudioArbiter } from "../../../src/device/audio.ts";

function deferred() {
  let resolve;
  const promise = new Promise((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
function setup(overrides = {}) {
  const native = {
    recording: false,
    duration: 0,
    starts: 0,
    stops: 0,
    removed: [],
    stoppedAtLimit: 0,
  };
  const port = {
    permission: async () => true,
    prepare: async () => {},
    record: () => {
      native.recording = true;
      native.starts++;
    },
    stop: async () => {
      native.recording = false;
      native.duration = 0;
      native.stops++;
    },
    status: () => ({
      isRecording: native.recording,
      durationMillis: native.duration,
      metering: -20,
    }),
    uri: () => "cache/recording.m4a",
    remove: (uri) => native.removed.push(uri),
    audio: createAudioArbiter(),
    refused: () => {},
    failed: () => {},
    stoppedAtLimit: () => native.stoppedAtLimit++,
    ...overrides,
  };
  return { native, session: new RecordingSession(port) };
}

// Takes the clips handed over.
function taker() {
  const kept = [];
  return { kept, keep: (clip) => kept.push(clip) };
}

for (const stage of ["permission", "prepare"]) {
  test(`navigation during ${stage} invalidates the pending start, including rapid reactivation`, async () => {
    const entered = deferred(),
      gate = deferred();
    const { native, session } = setup({
      [stage]: async () => {
        entered.resolve();
        await gate.promise;
        return true;
      },
    });
    const { kept, keep } = taker();
    const starting = session.start(60, keep);
    await entered.promise;
    session.setActive(false);
    session.setActive(true);
    gate.resolve();
    assert.equal(await starting, false);
    await session.discard();
    assert.equal(native.starts, 0);
    assert.equal(session.getSnapshot().phase, "idle");
    assert.deepEqual(kept, []);
  });
}

test("a start that throws something that isn't an Error is told as a bug and leaves the recorder idle", async () => {
  const told = [];
  const { native, session } = setup({
    prepare: async () => {
      throw "not an error";
    },
    failed: (message, cause) => told.push([message, cause]),
  });
  assert.equal(await session.start(60, taker().keep), false);
  assert.equal(session.getSnapshot().phase, "idle");
  assert.equal(told.length, 1);
  assert.equal(told[0][0], "Couldn’t start recording.");
  assert.equal(told[0][1].message, "Only an Error is thrown.");
  assert.equal(told[0][1].cause, "not an error");
  assert.equal(native.starts, 0);
});

test("the screen going away ends the recording and hands its clip over, with its duration and levels", async () => {
  const { native, session } = setup();
  const { kept, keep } = taker();
  await session.start(60, keep);
  native.duration = 2300;
  session.sample();
  session.setActive(false);
  assert.equal(await session.finish(), false, "ended already");
  assert.equal(native.stops, 1);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].uri, "cache/recording.m4a");
  assert.equal(kept[0].durationMillis, 2300);
  assert.equal(kept[0].levels.length, 1);
  assert.equal(session.getSnapshot().phase, "idle");
  assert.deepEqual(native.removed, [], "the file is the taker's");
});

test("a recording ended by Send is handed over once, the screen going away as it stops included", async () => {
  const entered = deferred(),
    gate = deferred();
  let native;
  const made = setup({
    stop: async () => {
      entered.resolve();
      await gate.promise;
      native.recording = false;
    },
  });
  native = made.native;
  const { session } = made;
  const { kept, keep } = taker();
  await session.start(60, keep);
  const finishing = session.finish();
  await entered.promise;
  session.setActive(false);
  gate.resolve();
  assert.equal(await finishing, true);
  assert.equal(await session.finish(), false);
  assert.equal(kept.length, 1);
  assert.deepEqual(native.removed, []);
  assert.equal(session.getSnapshot().phase, "idle");
});

test("a recording is handed to what it was begun for, not what the next is begun for", async () => {
  const { session } = setup();
  const first = taker(),
    second = taker();
  await session.start(60, first.keep);
  await session.finish();
  await session.start(60, second.keep);
  await session.finish();
  assert.equal(first.kept.length, 1);
  assert.equal(second.kept.length, 1);
});

test("a picked file is handed over, the screen having gone away meanwhile or not", async () => {
  const { native, session } = setup();
  const { kept, keep } = taker();
  const entered = deferred(),
    gate = deferred();
  const picking = session.pick(async () => {
    entered.resolve();
    await gate.promise;
    return { uri: "cache/picked.wav", format: "wav" };
  }, keep);
  await entered.promise;
  session.setActive(false);
  gate.resolve();
  assert.equal(await picking, true);
  assert.deepEqual(kept, [{ uri: "cache/picked.wav", format: "wav" }]);
  assert.deepEqual(native.removed, []);
  assert.equal(session.getSnapshot().phase, "idle");
});

test("only the person's discard ends a recording without handing it over, and removes its file", async () => {
  const { native, session } = setup();
  const { kept, keep } = taker();
  await session.start(60, keep);
  await session.discard();
  assert.deepEqual(kept, []);
  assert.deepEqual(native.removed, ["cache/recording.m4a"]);
  assert.equal(session.getSnapshot().phase, "idle");
});

test("automatic native stop retains the last measured duration when the SDK resets it", async () => {
  const { native, session } = setup();
  const { kept, keep } = taker();
  await session.start(60, keep);
  native.duration = 119900;
  session.sample();
  native.recording = false;
  native.duration = 0;
  session.sample();
  await session.finish();
  assert.equal(kept.length, 1);
  assert.equal(kept[0].durationMillis, 119900);
  assert.equal(native.stoppedAtLimit, 1);
  assert.equal(native.stops, 1, "stop also gives the audio back");
});

test("discard during preparation prevents capture and cleans the prepared file", async () => {
  const entered = deferred(),
    gate = deferred();
  const { native, session } = setup({
    prepare: async () => {
      entered.resolve();
      await gate.promise;
    },
  });
  const starting = session.start(60, taker().keep);
  await entered.promise;
  const discarding = session.discard();
  gate.resolve();
  assert.equal(await starting, false);
  await discarding;
  assert.equal(native.starts, 0);
  assert.deepEqual(native.removed, ["cache/recording.m4a"]);
  assert.equal(session.getSnapshot().phase, "idle");
});

test("a replacement session waits for the replaced capture's native stop", async () => {
  const audio = createAudioArbiter();
  const entered = deferred(),
    gate = deferred();
  const old = setup({
    audio,
    stop: async () => {
      entered.resolve();
      await gate.promise;
      old.native.recording = false;
    },
  });
  const { kept, keep } = taker();
  await old.session.start(60, keep);
  // Switching chats remounts the composer: the old session is torn down.
  old.session.setActive(false);
  await entered.promise;
  let prepared = 0;
  const next = setup({ audio, prepare: async () => void prepared++ });
  const starting = next.session.start(60, taker().keep);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(prepared, 0, "the new capture waits for the old stop");
  assert.equal(audio.holds(), true, "read-aloud stays blocked");
  gate.resolve();
  assert.equal(await starting, true);
  assert.equal(kept.length, 1, "the old recording went to its chat");
  assert.equal(prepared, 1);
  assert.equal(next.session.getSnapshot().phase, "recording");
  await next.session.discard();
  assert.equal(audio.holds(), false);
});

test("a recorder stopped by a send isn't told as stopped at its limit", async () => {
  const stopping = deferred(),
    gate = deferred();
  const { native, session } = setup({
    stop: async () => {
      native.recording = false;
      stopping.resolve();
      await gate.promise;
    },
  });
  await session.start(60, taker().keep);
  const finishing = session.finish();
  await stopping.promise;
  session.sample();
  gate.resolve();
  assert.equal(await finishing, true);
  assert.equal(native.stoppedAtLimit, 0);
});

test("a stop that fails is told, and the recording handed over all the same", async () => {
  const told = [];
  const { native, session } = setup({
    stop: async () => {
      throw new Error("audio mode failed");
    },
    failed: (message, cause) => told.push([message, cause.message]),
  });
  const { kept, keep } = taker();
  await session.start(60, keep);
  native.duration = 2300;
  session.sample();
  assert.equal(await session.finish(), true);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].durationMillis, 2300);
  assert.deepEqual(told, [["Couldn’t stop recording.", "audio mode failed"]]);
  assert.deepEqual(native.removed, [], "the file is the taker's");
  assert.equal(session.getSnapshot().phase, "idle");
});

test("a discard whose stop fails is told, and removes the file all the same", async () => {
  const told = [];
  const { native, session } = setup({
    stop: async () => {
      throw new Error("audio mode failed");
    },
    failed: (message) => told.push(message),
  });
  const { kept, keep } = taker();
  await session.start(60, keep);
  await session.discard();
  assert.deepEqual(kept, []);
  assert.deepEqual(native.removed, ["cache/recording.m4a"]);
  assert.deepEqual(told, ["Couldn’t stop recording."]);
  assert.equal(session.getSnapshot().phase, "idle");
});
