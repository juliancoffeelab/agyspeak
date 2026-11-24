import assert from "node:assert/strict";
import { test } from "node:test";
import {
  editDraft,
  submitDraft,
} from "../../../../src/features/chat/runtime/draft.ts";

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function fixture() {
  const draft = { text: "  First message  ", version: 1 };
  let native = draft.text;
  return {
    draft,
    clear: () => {
      native = "";
    },
    restore: (text) => {
      native = text;
    },
    read: () => native,
  };
}

test("submit clears immediately and successful save cannot erase the next draft", async () => {
  const f = fixture(),
    save = deferred();
  const task = submitDraft(
    f.draft,
    (text) => {
      assert.equal(text, "First message");
      return save.promise;
    },
    f.clear,
    f.restore,
    false,
  );
  assert.equal(f.read(), "");
  assert.equal(f.draft.text, "");
  editDraft(f.draft, "Next message");
  save.resolve("saved");
  assert.equal(await task, "saved");
  assert.equal(f.draft.text, "Next message");
});

for (const failure of ["rejected", "thrown"]) {
  test(`a ${failure} save restores the original text, including whitespace`, async () => {
    const f = fixture(),
      save = deferred();
    const task = submitDraft(
      f.draft,
      () => save.promise,
      f.clear,
      f.restore,
      false,
    );
    if (failure === "thrown") {
      save.reject(new Error("Disk full"));
      await assert.rejects(task, /Disk full/);
    } else {
      save.resolve("refused");
      assert.equal(await task, "refused");
    }
    assert.equal(f.read(), "  First message  ");
    assert.equal(f.draft.text, f.read());
  });
}

test("a refused message goes back in front of what was typed since", async () => {
  for (const [typed, expected] of [
    ["Next", "First message\n\nNext"],
    // Typed and deleted again: nothing is typed.
    ["", "  First message  "],
    ["  ", "  First message  "],
  ]) {
    const f = fixture(),
      save = deferred();
    const task = submitDraft(
      f.draft,
      () => save.promise,
      f.clear,
      f.restore,
      false,
    );
    editDraft(f.draft, "Next");
    editDraft(f.draft, typed);
    save.resolve("refused");
    await task;
    assert.equal(f.draft.text, expected);
    assert.equal(f.read(), expected);
  }
});

test("a refused message without text leaves what was typed since", async () => {
  const f = fixture(),
    save = deferred();
  f.draft.text = " ";
  const task = submitDraft(
    f.draft,
    () => save.promise,
    f.clear,
    f.restore,
    true,
  );
  editDraft(f.draft, "Next");
  save.resolve("refused");
  await task;
  assert.equal(f.draft.text, "Next");
});

test("duplicate native change notifications do not count as user edits", async () => {
  const f = fixture(),
    save = deferred();
  const task = submitDraft(
    f.draft,
    () => save.promise,
    f.clear,
    f.restore,
    false,
  );
  editDraft(f.draft, "");
  save.resolve("refused");
  await task;
  assert.equal(f.read(), "  First message  ");
});
