import assert from "node:assert/strict";
import test from "node:test";
import {
  connect,
  openChat,
  readLatest,
  replies,
  savedChats,
  startAt,
  tick,
  workspace,
  savedPhotos,
  say,
  draftRecording,
} from "../../../helpers/sqlite.mjs";
import { requestMessages } from "../../../../src/providers/openrouter/transport.ts";
import { validatePhotos } from "../../../../src/features/chat/runtime/inputLimits.ts";
import {
  replyRequest,
  testExports as logTests,
} from "../../../../src/features/chat/runtime/log.ts";
import { providerMessages } from "../../../../src/features/chat/runtime/chatRuntime.ts";
import {
  imageInputIssue,
  requestIssue,
} from "../../../../src/features/chat/runtime/capability.ts";
import { parseModels } from "../../../../src/providers/openrouter/metadata.ts";

const { PHOTO_LEFT_OUT, RECORDING_LEFT_OUT } = logTests;

const MOCK_JPEG_PHOTO = {
  data: "/9j/",
  thumbnail: "/9j/",
  width: 100,
  height: 80,
};
const imageIssue = (model) => (model === "vision" ? null : "No image support");
// A workspace on the new chat, its photos taken by "vision" only.
async function setup() {
  const { store, sqlite, failRead } = connect();
  await store.initialize();
  const port = replies();
  // What the workspace told, oldest first.
  const told = [];
  const controller = await workspace({
    store,
    openAt: null,
    reply: port.reply,
    models: { imageIssue },
    tell: (shown) => told.push(shown),
  });
  return { store, sqlite, failRead, controller, told, ...port };
}

test("photos are saved for their message, which names them; a request reads them, and they go with the chat", async () => {
  const { store, sqlite, controller, requests } = await setup();
  try {
    await controller.state.getState().open.chooseModel("vision");
    await controller.state
      .getState()
      .open.draft.addPhotos([MOCK_JPEG_PHOTO, MOCK_JPEG_PHOTO]);
    assert.equal(await say(controller, "caption"), "saved");
    await tick();
    const [message] = (await startAt(store, "chat")).log;
    assert.equal(message.photos.length, 2);
    assert.equal(message.photos[0].data, undefined);
    assert.equal(savedPhotos(sqlite, "chat").length, 0);
    assert.deepEqual(requestMessages(requests[0].messages), [
      {
        role: "user",
        content: [
          { type: "text", text: "caption" },
          {
            type: "image_url",
            image_url: { url: "data:image/jpeg;base64,/9j/" },
          },
          {
            type: "image_url",
            image_url: { url: "data:image/jpeg;base64,/9j/" },
          },
        ],
      },
    ]);
    assert.deepEqual(
      await controller.readPhoto(message.photos[0]),
      MOCK_JPEG_PHOTO,
    );
    await controller.remove("chat");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM media").get().n, 0);
  } finally {
    await controller.dispose();
    sqlite.close();
  }
});

test("a photo message whose write fails leaves its photos in the draft until it is saved again", async () => {
  const { store, sqlite, failRead, controller, requests } = await setup();
  const media = () => sqlite.prepare("SELECT COUNT(*) AS n FROM media").get().n;
  try {
    await controller.state.getState().open.chooseModel("vision");
    const draft = controller.state.getState().open.draft;
    await draft.addPhotos([MOCK_JPEG_PHOTO]);
    draft.edit("keep me");
    await draft.flush();
    const [photo] = draft.getPhotos();
    failRead();
    const sent = controller.state.getState().open.send();
    await tick();
    assert.equal(media(), 1);
    assert.deepEqual(await savedChats(store), []);
    assert.deepEqual(savedPhotos(sqlite, "chat"), [photo]);
    assert.equal(requests.length, 0);
    assert.equal(
      controller.state.getState().open.command({ kind: "save-again" }),
      null,
    );
    assert.equal(await sent, "saved");
    assert.deepEqual(savedPhotos(sqlite, "chat"), []);
    assert.deepEqual((await startAt(store, "chat")).log[0].photos, [
      {
        key: photo.key,
        width: photo.width,
        height: photo.height,
        encodedLength: photo.encodedLength,
      },
    ]);
    assert.equal(media(), 1);
  } finally {
    await controller.dispose();
    sqlite.close();
  }
});

test("a saved message's draft shows what its write left there, even what a write wrongly kept", async () => {
  const { store, sqlite, controller } = await setup();
  try {
    await controller.state.getState().open.chooseModel("vision");
    const draft = controller.state.getState().open.draft;
    await draft.addPhotos([MOCK_JPEG_PHOTO]);
    const [photo] = draft.getPhotos();
    // A write that takes the message's text but not its photo from the
    // draft, as a broken one might.
    const write = store.writeLog.bind(store);
    store.writeLog = (chatId, keep, entries, sent, ...rest) =>
      write(chatId, keep, entries, sent && { ...sent, photos: [] }, ...rest);
    assert.equal(await say(controller, "caption"), "saved");
    assert.equal(draft.value.text, "");
    assert.deepEqual(draft.getPhotos(), [photo]);
    assert.deepEqual(savedPhotos(sqlite, "chat"), [photo]);
  } finally {
    await controller.dispose();
    sqlite.close();
  }
});

test("image-only messages are sent and photos share the bounded media budget", async () => {
  const ref = (key, encodedLength) => ({
    key,
    width: 1,
    height: 1,
    encodedLength,
  });
  const said = (text, media = {}) => ({
    kind: "user",
    text,
    audio: null,
    photos: [],
    postedAt: null,
    ...media,
  });
  const image = said("", { photos: [ref("1", 4)] });
  const reply = {
    kind: "reply",
    status: "complete",
    text: "Seen.",
    ending: null,
    providerMessage: null,
    model: null,
    usage: null,
    maxTokens: null,
    compaction: null,
    postedAt: null,
    elapsedMillis: null,
    thinking: null,
  };
  const needsImages = (log) =>
    requestIssue(replyRequest(log), { audio: null, image: "no images" })
      ?.reason === "no images";
  assert.equal(needsImages([image]), true);
  const send = async (log) =>
    requestMessages(
      await providerMessages(
        replyRequest(log),
        async (keys) => new Map(keys.map((key) => [key, "/9j/"])),
      ),
    );
  const sent = await send([image]);
  assert.equal(sent[0].content.length, 1);
  // A reply's thinking is never sent.
  const thought = {
    ...reply,
    thinking: { kind: "text", text: "Hm", durationMillis: 900 },
  };
  assert.deepEqual(
    await send([image, thought, image]),
    await send([image, reply, image]),
  );
  const bigAudio = said("", {
    audio: {
      key: "2",
      format: "wav",
      encodedLength: 16 * 1024 * 1024,
      durationMillis: null,
      levels: null,
    },
  });
  // Older media past the budget is replaced in its message, which stays.
  const [replaced, , kept] = replyRequest([bigAudio, reply, image]);
  assert.deepEqual(kept, {
    role: "user",
    text: "",
    media: [{ kind: "photo", photo: image.photos[0] }],
  });
  assert.deepEqual(replaced, {
    role: "user",
    text: RECORDING_LEFT_OUT,
    media: [],
  });
  // An older photo past it is too, in the request as sent.
  const bigPhoto = said("look", { photos: [ref("3", 16 * 1024 * 1024)] });
  const [photoLeft, , newest] = await send([bigPhoto, reply, image]);
  assert.deepEqual(photoLeft, {
    role: "user",
    content: `look\n\n${PHOTO_LEFT_OUT}`,
  });
  assert.deepEqual(newest, sent[0]);
  // Text has no budget: a photo stays in the request behind any amount.
  assert.equal(needsImages([image, said("x".repeat(24000)), said("x")]), true);
});

test("photo validation rejects excessive counts, bytes and invalid metadata", () => {
  validatePhotos([MOCK_JPEG_PHOTO]);
  for (const input of [
    [],
    Array(5).fill(MOCK_JPEG_PHOTO),
    [{ ...MOCK_JPEG_PHOTO, width: 0 }],
    [{ ...MOCK_JPEG_PHOTO, data: "bad!" }],
    [{ ...MOCK_JPEG_PHOTO, data: "a".repeat(12 * 1024 * 1024) }],
  ]) {
    assert.throws(() => validatePhotos(input));
  }
});

test("catalog distinguishes image-capable models and unknown metadata", () => {
  const models = parseModels({
    data: [
      {
        id: "vision",
        name: "Vision",
        endpoints: ["/api/v1/chat/completions"],
        architecture: { input_modalities: ["text", "image"] },
      },
      {
        id: "text",
        name: "Text",
        endpoints: ["/api/v1/chat/completions"],
        architecture: { input_modalities: ["text"] },
      },
    ],
  });
  assert.equal(imageInputIssue("vision", models), null);
  assert.match(imageInputIssue("text", models), /doesn’t support image/);
  assert.match(imageInputIssue("unknown", models), /verify photo support/);
});

test("photo sends a model can't take are refused with the draft kept; once photos are in the chat, so are follow-ups", async () => {
  const { store, sqlite, controller, told, requests } = await setup();
  try {
    await controller.state.getState().open.chooseModel("text");
    const draft = controller.state.getState().open.draft;
    draft.edit("draft");
    await draft.addPhotos([MOCK_JPEG_PHOTO]);
    assert.equal(await controller.state.getState().open.send(), "refused");
    assert.equal(told.at(-1)?.reason, "No image support");
    assert.deepEqual(openChat(controller).log, []);
    assert.equal(draft.value.text, "draft");
    assert.equal(draft.getPhotos().length, 1);
    await controller.state.getState().open.chooseModel("vision");
    assert.equal(await say(controller, ""), "saved");
    await tick();
    requests[0].answer("reply");
    await tick();
    await controller.state.getState().open.chooseModel("text");
    assert.equal(await say(controller, "follow-up"), "refused");
    assert.equal(requests.length, 1);
    assert.equal((await readLatest(store)).log.length, 2);
  } finally {
    await controller.dispose();
    sqlite.close();
  }
});

test("a photo message's retry keeps its photos, and is refused on a model that can't take them", async () => {
  const { store, sqlite, controller, requests } = await setup();
  try {
    await controller.state.getState().open.chooseModel("vision");
    await controller.state.getState().open.draft.addPhotos([MOCK_JPEG_PHOTO]);
    await say(controller, "caption");
    await tick();
    requests[0].fail(new Error("offline"));
    await tick();
    await controller.state.getState().open.chooseModel("text");
    assert.equal(
      controller.state.getState().open.command({ kind: "retry" }),
      "No image support",
    );
    assert.equal((await readLatest(store)).log.at(-1).status, "failed");
    assert.equal(requests.length, 1);
    await controller.state.getState().open.chooseModel("vision");
    assert.equal(
      controller.state.getState().open.command({ kind: "retry" }),
      null,
    );
    await tick();
    assert.deepEqual(requests[1].messages[0].media, [
      { kind: "photo", data: MOCK_JPEG_PHOTO.data },
    ]);
    // While its reply is written, it is saved as one the app closed on.
    const saved = (await readLatest(store)).log;
    assert.equal(saved.length, 2);
    assert.equal(saved[1].ending, "closed");
  } finally {
    await controller.dispose();
    sqlite.close();
  }
});

test("photo drafts survive reopening, stay with their chat, and go with it", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "agyspeak-photos-"));
  let connection = connect(join(dir, "drafts.db"));
  try {
    await connection.store.initialize();
    const { id } = await connection.store.readNewChat();
    await connection.store.saveDraft(id, "caption");
    const metadata = await connection.store.addPhotoDraft(id, [
      MOCK_JPEG_PHOTO,
    ]);
    assert.equal(metadata[0].data, undefined);
    connection.sqlite.close();
    connection = connect(join(dir, "drafts.db"));
    const { store } = connection;
    await store.initialize();
    assert.deepEqual(await store.readNewChat(), {
      id,
      selectedModel: null,
      reasoningLevel: null,
      draft: { text: "caption", photos: metadata, recording: null },
    });
    assert.deepEqual(await store.readPhoto(metadata[0]), MOCK_JPEG_PHOTO);
    // A voice message saves the chat and leaves its draft with it.
    const { key } = await draftRecording(store, id, "UklGRg==", {
      format: "wav",
      durationMillis: null,
      levels: null,
    });
    await store.writeLog(
      id,
      0,
      [
        {
          kind: "user",
          text: "",
          audio: {
            key,
            format: "wav",
            encodedLength: 8,
            durationMillis: null,
            levels: null,
          },
          photos: [],
          postedAt: 1,
        },
      ],
      null,
      "vision",
      1,
    );
    assert.deepEqual(savedPhotos(connection.sqlite, id), metadata);
    // The next new chat starts empty and keeps its own photos.
    const fresh = (await store.activateNew()).chat.id;
    assert.notEqual(fresh, id);
    assert.deepEqual(savedPhotos(connection.sqlite, fresh), []);
    await store.addPhotoDraft(fresh, [{ ...MOCK_JPEG_PHOTO, width: 200 }]);
    assert.equal(savedPhotos(connection.sqlite, fresh)[0].width, 200);
    assert.equal(savedPhotos(connection.sqlite, id)[0].width, 100);
    // A chat's message can't take another chat's photo: nothing is written.
    const foreign = {
      kind: "user",
      text: "",
      audio: null,
      photos: metadata.map(({ key, width, height, encodedLength }) => ({
        key,
        width,
        height,
        encodedLength,
      })),
      postedAt: 2,
    };
    await assert.rejects(
      store.writeLog(fresh, 0, [foreign], foreign, "vision", 2),
      /isn’t in its chat’s draft/,
    );
    assert.deepEqual(savedPhotos(connection.sqlite, id), metadata);
    assert.equal(savedPhotos(connection.sqlite, fresh).length, 1);
    assert.equal((await store.activate(fresh)).chat.log.length, 0);
    await store.remove(id);
    assert.equal(savedPhotos(connection.sqlite, id).length, 0);
    await assert.rejects(
      store.addPhotoDraft(id, [MOCK_JPEG_PHOTO]),
      /no longer exists/,
    );
  } finally {
    connection.sqlite.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a draft photo is saved in media with its reference, and removed with it, or neither", async () => {
  const { store, sqlite, failRead } = connect();
  const media = () => sqlite.prepare("SELECT COUNT(*) AS n FROM media").get().n;
  try {
    await store.initialize();
    const { id } = await store.readNewChat();
    failRead();
    await assert.rejects(store.addPhotoDraft(id, [MOCK_JPEG_PHOTO]));
    assert.equal(savedPhotos(sqlite, id).length, 0);
    assert.equal(media(), 0);
    const [saved] = await store.addPhotoDraft(id, [MOCK_JPEG_PHOTO]);
    assert.equal(media(), 1);
    failRead();
    await assert.rejects(store.removePhotoDraft(id, saved.key));
    assert.equal(savedPhotos(sqlite, id).length, 1);
    assert.deepEqual(await store.readPhoto(saved), MOCK_JPEG_PHOTO);
    // The startup sweep keeps it, as the draft's.
    await store.initialize();
    assert.equal(media(), 1);
    await store.removePhotoDraft(id, saved.key);
    assert.equal(savedPhotos(sqlite, id).length, 0);
    assert.equal(media(), 0);
  } finally {
    sqlite.close();
  }
});

test("the workspace restores a photo draft on chat switch without publishing on attachment edits", async () => {
  const { sqlite, controller } = await setup();
  try {
    await controller.state.getState().open.chooseModel("vision");
    const snapshot = controller.state.getState(),
      draft = snapshot.open.draft;
    await draft.addPhotos([MOCK_JPEG_PHOTO]);
    assert.equal(controller.state.getState(), snapshot);
    assert.equal(draft.getPhotos().length, 1);
    await controller.select(null);
    // The draft is its chat's session's, as long as it is.
    const restored = controller.state.getState().open.draft;
    assert.equal(restored, draft);
    assert.equal(restored.getPhotos().length, 1);
    assert.equal(await say(controller, ""), "saved");
    assert.equal(restored.getPhotos().length, 0);
    await tick();
    assert.equal(savedPhotos(sqlite, "chat").length, 0);
  } finally {
    await controller.dispose();
    sqlite.close();
  }
});
