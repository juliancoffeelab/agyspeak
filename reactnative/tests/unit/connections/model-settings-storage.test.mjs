import assert from "node:assert/strict";
import test from "node:test";
import {
  createOpenRouterConnection,
  testExports as connectionTests,
} from "../../../src/connections/openrouter.ts";
import {
  createPreferences,
  readPreferences,
} from "../../../src/preferences/preferences.ts";
import { connect } from "../../helpers/sqlite.mjs";

const { API_KEY_STORAGE_KEY, readSavedKey } = connectionTests;

const MOCK_API_KEY = "sk-or-1111111111111111";
const SAVED = { ok: true, value: undefined };
function stores() {
  const secrets = new Map();
  const secure = {
    get: async (k) => secrets.get(k) ?? null,
    set: async (k, v) => {
      secrets.set(k, v);
    },
    remove: async (k) => secrets.delete(k),
  };
  return { secrets, secure };
}

// One startup up to the point where preferences are read: the order of
// `openResources`, against real SQLite.
async function start(stores_, database, systemLanguage = "uk") {
  const apiKey = await readSavedKey(stores_.secure);
  await database.store.initialize({ systemLanguage });
  return {
    apiKey,
    ...(await readPreferences(database.database)),
  };
}
test("a fresh installation starts from the system language; an explicit device default is kept", async () => {
  const stores_ = stores();
  const database = connect();
  assert.deepEqual(await start(stores_, database, "sv"), {
    apiKey: "",
    defaultModel: "openrouter/free",
    speechLanguage: "sv",
  });
  const preferences = createPreferences(database.database, {
    defaultModel: "openrouter/free",
    speechLanguage: "sv",
  });
  await preferences.saveSpeechLanguage(null);
  assert.equal(preferences.state.getState().speechLanguage, null);
  assert.equal((await start(stores_, database, "sv")).speechLanguage, null);
});

test("model saves never touch secure storage; key removal stays removed on reopening", async () => {
  const stores_ = stores();
  const database = connect();
  const initial = await start(stores_, database);
  const connection = createOpenRouterConnection(stores_.secure);
  await connection.read();
  const preferences = createPreferences(database.database, initial);
  assert.deepEqual(await connection.save(MOCK_API_KEY), SAVED);
  await preferences.saveDefaultModel("custom/model");
  assert.deepEqual([...stores_.secrets], [[API_KEY_STORAGE_KEY, MOCK_API_KEY]]);
  assert.equal((await start(stores_, database)).defaultModel, "custom/model");
  await preferences.saveDefaultModel(" ");
  assert.deepEqual(await connection.save(""), SAVED);
  assert.deepEqual(await start(stores_, database), {
    apiKey: "",
    defaultModel: "openrouter/free",
    speechLanguage: "uk",
  });
});

test("connection state publishes presence and revision, never the key", async () => {
  const stores_ = stores();
  stores_.secrets.set(API_KEY_STORAGE_KEY, MOCK_API_KEY);
  const connection = createOpenRouterConnection(stores_.secure);
  assert.deepEqual(connection.state.getState(), {
    status: "reading",
    revision: 0,
  });
  assert.equal(connection.capture(), null, "an unread key isn't sent");
  await connection.read();
  assert.deepEqual(connection.state.getState(), {
    status: "ready",
    connected: true,
    revision: 0,
  });
  const captured = connection.capture();
  assert.deepEqual(await connection.save(""), SAVED);
  assert.deepEqual(connection.state.getState(), {
    status: "ready",
    connected: false,
    revision: 1,
  });
  assert.equal(
    captured.apiKey,
    MOCK_API_KEY,
    "an admitted request keeps its key",
  );
  assert.equal(connection.capture(), null);
  assert.equal(
    JSON.stringify(connection.state.getState()).includes(MOCK_API_KEY),
    false,
  );
});

test("an unreadable saved key is a failure, kept unchanged until read again", async () => {
  const stores_ = stores();
  stores_.secrets.set(API_KEY_STORAGE_KEY, ` ${MOCK_API_KEY}`);
  const connection = createOpenRouterConnection(stores_.secure);
  await connection.read();
  const failed = connection.state.getState();
  assert.equal(failed.status, "failed");
  assert.match(failed.failure.message, /invalid/);
  assert.equal(connection.capture(), null);
  assert.match(
    (await connection.save(MOCK_API_KEY)).error.message,
    /isn’t read yet/,
  );
  assert.equal(stores_.secrets.get(API_KEY_STORAGE_KEY), ` ${MOCK_API_KEY}`);
  stores_.secrets.set(API_KEY_STORAGE_KEY, MOCK_API_KEY);
  await connection.reload();
  assert.deepEqual(connection.state.getState(), {
    status: "ready",
    connected: true,
    revision: 0,
  });
  assert.equal(connection.capture().apiKey, MOCK_API_KEY);
});

test("of rapid writes the last wins, and a failed write does not block later saves", async () => {
  const database = connect();
  const initial = await start(stores(), database);
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const preferences = createPreferences(
    {
      run: async (operation) =>
        database.database.run(async (db) => {
          const result = await operation(db);
          const { defaultModel } = await readPreferences({
            run: (read) => read(db),
          });
          // The first write is slow; the second fails.
          if (defaultModel === "first") await pending;
          if (defaultModel === "failing") throw new Error("disk");
          return result;
        }),
    },
    initial,
  );
  const first = preferences.saveDefaultModel("first");
  const failed = assert.rejects(
    preferences.saveDefaultModel("failing"),
    /disk/,
  );
  const last = preferences.saveDefaultModel("last");
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([first, failed, last]);
  assert.equal(preferences.state.getState().defaultModel, "last");
  assert.equal((await readPreferences(database.database)).defaultModel, "last");
});

test("invalid saved keys and preference rows block startup with their data kept", async () => {
  const invalid = stores();
  invalid.secrets.set(API_KEY_STORAGE_KEY, ` ${MOCK_API_KEY}`);
  await assert.rejects(start(invalid, connect()), /invalid/);
  assert.equal(invalid.secrets.get(API_KEY_STORAGE_KEY), ` ${MOCK_API_KEY}`);

  const damaged = connect();
  await start(stores(), damaged);
  damaged.sqlite.exec("UPDATE preferences SET default_model = ' padded'");
  await assert.rejects(start(stores(), damaged), /invalid/);
});

test("closing storage finishes accepted preference saves before a replacement reads, then refuses writes", async () => {
  const stores_ = stores();
  const database = connect();
  const old = createPreferences(
    database.database,
    await start(stores_, database),
  );
  const oldConnection = createOpenRouterConnection(stores_.secure);
  const accepted = old.saveDefaultModel("accepted/model");
  const closed = Promise.all([
    oldConnection.retire(),
    database.database.close(),
  ]);
  await assert.rejects(old.saveDefaultModel("late/model"), /closed/);
  assert.match(
    (await oldConnection.save(MOCK_API_KEY)).error.message,
    /closed/,
  );
  await Promise.all([accepted, closed]);
  assert.equal(old.state.getState().defaultModel, "accepted/model");
  assert.equal(
    database.sqlite
      .prepare("SELECT default_model AS model FROM preferences")
      .get().model,
    "accepted/model",
  );
});
