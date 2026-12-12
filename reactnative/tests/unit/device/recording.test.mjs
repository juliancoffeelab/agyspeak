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
    const starting = session.start(60);
    await entered.promise;
    session.setActive(false);
    session.setActive(true);
    gate.resolve();
    assert.equal(await starting, false);
    await session.discard();
    assert.equal(native.starts, 0);
    assert.equal(session.getSnapshot().phase, "idle");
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
  assert.equal(await session.start(60), false);
  assert.equal(session.getSnapshot().phase, "idle");
  assert.equal(told.length, 1);
  assert.equal(told[0][0], "Couldn’t start recording.");
  assert.equal(told[0][1].message, "Only an Error is thrown.");
  assert.equal(told[0][1].cause, "not an error");
  assert.equal(native.starts, 0);
});

test("backgrounding stops capture and preserves duration, levels, and a ready clip", async () => {
  const { native, session } = setup();
  await session.start(60);
  native.duration = 2300;
  session.sample();
  const ready = deferred();
  const unsubscribe = session.subscribe(() => {
    if (session.getSnapshot().phase === "ready") ready.resolve();
  });
  session.setActive(false);
  await ready.promise;
  unsubscribe();
  assert.equal(native.stops, 1);
  assert.equal(session.getSnapshot().durationMillis, 2300);
  assert.equal(session.getSnapshot().clip.levels.length, 1);
  session.setActive(true);
  const accepted = await session.send(async (clip) => {
    assert.equal(clip.durationMillis, 2300);
    return true;
  });
  assert.equal(accepted, true);
  assert.equal(session.getSnapshot().phase, "idle");
  assert.deepEqual(native.removed, ["cache/recording.m4a"]);
});

for (const saved of [true, false]) {
  test(`a clip handed over goes on as the screen goes away, and its file goes once (${saved ? "saved" : "unsaved"})`, async () => {
    const { native, session } = setup();
    await session.start(60);
    const entered = deferred(),
      gate = deferred();
    const sending = session.send(async () => {
      entered.resolve();
      await gate.promise;
      return saved;
    });
    await entered.promise;
    // What an unmount does.
    session.setActive(false);
    const discarding = session.discard();
    assert.deepEqual(native.removed, []);
    gate.resolve();
    assert.equal(await sending, saved);
    await discarding;
    assert.deepEqual(native.removed, ["cache/recording.m4a"]);
    assert.equal(session.getSnapshot().clip, null);
  });
}

test("a picker result arriving after navigation is discarded without sending", async () => {
  const { native, session } = setup();
  const entered = deferred(),
    gate = deferred();
  const picking = session.pick(async () => {
    entered.resolve();
    await gate.promise;
    return { uri: "cache/picked.wav", format: "wav" };
  });
  await entered.promise;
  session.setActive(false);
  gate.resolve();
  assert.equal(await picking, false);
  assert.deepEqual(native.removed, ["cache/picked.wav"]);
  assert.equal(session.getSnapshot().phase, "idle");
});

test("failed submission keeps the recording available for an explicit retry", async () => {
  const { native, session } = setup();
  await session.start(60);
  assert.equal(await session.send(async () => false), false);
  assert.equal(session.getSnapshot().phase, "ready");
  assert.deepEqual(native.removed, []);
  assert.equal(await session.send(async () => true), true);
  assert.equal(native.stops, 1);
});

test("automatic native stop retains the last measured duration when the SDK resets it", async () => {
  const { native, session } = setup();
  await session.start(60);
  native.duration = 119900;
  session.sample();
  native.recording = false;
  native.duration = 0;
  const ready = deferred();
  const unsubscribe = session.subscribe(() => {
    if (session.getSnapshot().phase === "ready") ready.resolve();
  });
  session.sample();
  await ready.promise;
  unsubscribe();
  assert.equal(session.getSnapshot().clip.durationMillis, 119900);
  assert.equal(native.stoppedAtLimit, 1);
  await session.discard();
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
  const starting = session.start(60);
  await entered.promise;
  const discarding = session.discard();
  gate.resolve();
  assert.equal(await starting, false);
  await discarding;
  assert.equal(native.starts, 0);
  assert.deepEqual(native.removed, ["cache/recording.m4a"]);
  assert.equal(session.getSnapshot().phase, "idle");
});

test("navigation during native stop still sends the clip Send was pressed for", async () => {
  const entered = deferred(),
    gate = deferred();
  let native;
  const setupResult = setup({
    stop: async () => {
      entered.resolve();
      await gate.promise;
      native.recording = false;
    },
  });
  native = setupResult.native;
  const { session } = setupResult;
  await session.start(60);
  let submissions = 0;
  const sending = session.send(async () => {
    submissions++;
    return true;
  });
  await entered.promise;
  session.setActive(false);
  gate.resolve();
  assert.equal(await sending, true);
  assert.equal(submissions, 1);
  assert.equal(session.getSnapshot().phase, "idle");
  await session.discard();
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
  await old.session.start(60);
  // Switching chats remounts the composer: the old session is torn down.
  old.session.setActive(false);
  void old.session.discard();
  await entered.promise;
  let prepared = 0;
  const next = setup({ audio, prepare: async () => void prepared++ });
  const starting = next.session.start(60);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(prepared, 0, "the new capture waits for the old stop");
  assert.equal(audio.holds(), true, "read-aloud stays blocked");
  gate.resolve();
  assert.equal(await starting, true);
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
  await session.start(60);
  const sending = session.send(async () => true);
  await stopping.promise;
  session.sample();
  gate.resolve();
  assert.equal(await sending, true);
  assert.equal(native.stoppedAtLimit, 0);
});
