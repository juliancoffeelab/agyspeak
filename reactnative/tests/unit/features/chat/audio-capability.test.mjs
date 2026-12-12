import assert from "node:assert/strict";
import test from "node:test";
import {
  audioInputIssue,
  requestIssue,
} from "../../../../src/features/chat/runtime/capability.ts";
import { replyRequest } from "../../../../src/features/chat/runtime/log.ts";
import {
  connect,
  openChat,
  readLatest,
  replies,
  tick,
  workspace,
  sendAudio,
} from "../../../helpers/sqlite.mjs";

const MOCK_TEXT_AND_AUDIO_MODELS = [
  {
    id: "text",
    name: "Text model",
    audio: false,
    inputPrice: null,
    outputPrice: null,
  },
  {
    id: "audio",
    name: "Audio model",
    audio: true,
    inputPrice: null,
    outputPrice: null,
  },
];
const MOCK_RECORDING_TO_SEND = {
  data: "UklGRg==",
  format: "wav",
  durationMillis: null,
  levels: null,
};
const said = (text, audio = null) => ({
  kind: "user",
  text,
  audio,
  photos: [],
  postedAt: null,
});
const MOCK_SAVED_AUDIO = {
  key: "1",
  format: "wav",
  encodedLength: 8,
  durationMillis: null,
  levels: null,
};

test("audio capability distinguishes supported, unsupported, and unknown models", () => {
  assert.equal(audioInputIssue("audio", MOCK_TEXT_AND_AUDIO_MODELS), null);
  assert.match(
    audioInputIssue("text", MOCK_TEXT_AND_AUDIO_MODELS),
    /Text model doesn’t support audio/,
  );
  assert.match(
    audioInputIssue("custom", MOCK_TEXT_AND_AUDIO_MODELS),
    /verify audio support/,
  );
  assert.match(audioInputIssue("audio", undefined), /verify audio support/);
});

test("audio eligibility is read from the request, whatever text follows the recording", () => {
  const needsAudio = (log) =>
    requestIssue(replyRequest(log), { audio: "no audio", image: null })
      ?.reason === "no audio";
  // Text has no budget: a recording stays in the request behind any amount.
  const long = said("a".repeat(23_000));
  assert.equal(needsAudio([said("", MOCK_SAVED_AUDIO), said("hello")]), true);
  assert.equal(needsAudio([said("", MOCK_SAVED_AUDIO), long, said("a")]), true);
  assert.equal(needsAudio([said("plain"), said("hello")]), false);
});

test("a chat whose request carries audio refuses sends and retries on a text model, without changing it", async () => {
  const { store, sqlite } = connect();
  await store.initialize();
  const port = replies();
  const told = [];
  const controller = await workspace({
    store,
    openAt: null,
    reply: port.reply,
    models: {
      audioIssue: (model) => audioInputIssue(model, MOCK_TEXT_AND_AUDIO_MODELS),
    },
    tell: (shown) => told.push(shown),
  });
  try {
    await controller.state.getState().open.chooseModel("audio");
    assert.equal(await sendAudio(controller, MOCK_RECORDING_TO_SEND), "saved");
    await tick();
    port.requests[0].answer("Heard you");
    await tick();
    const draft = controller.state.getState().open.draft;
    draft.edit("Keep this draft");
    assert.equal(await controller.flushDrafts(), true);
    await controller.state.getState().open.chooseModel("text");
    const before = await readLatest(store);
    assert.equal(await controller.state.getState().open.send(), "refused");
    assert.match(told.at(-1)?.reason, /doesn’t support audio/);
    assert.equal(
      await sendAudio(controller, MOCK_RECORDING_TO_SEND),
      "refused",
    );
    // The recording is the draft's until it is sent or discarded.
    assert.ok(draft.getRecording());
    assert.equal((await draft.removeRecording()).ok, true);
    assert.match(
      controller.state.getState().open.command({ kind: "retry" }),
      /support audio/,
    );
    assert.equal(port.requests.length, 1);
    assert.deepEqual(await readLatest(store), before);
    assert.equal(draft.value.text, "Keep this draft");
    assert.equal(await store.readDraft("chat"), "Keep this draft");
    await controller.state.getState().open.chooseModel("audio");
    assert.equal(
      controller.state.getState().open.command({ kind: "retry" }),
      null,
    );
    await tick();
    assert.equal(port.requests.length, 2);
    assert.equal(openChat(controller).phase.kind, "writing");
  } finally {
    await controller.dispose();
    sqlite.close();
  }
});
