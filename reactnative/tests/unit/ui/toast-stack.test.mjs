import assert from "node:assert/strict";
import test from "node:test";
import { close, raise } from "../../../src/ui/notice/toastStack.ts";

const note = (text) => ({ kind: "note", text });
const failure = (message) => ({
  kind: "failure",
  message,
  cause: new Error(message),
});
const shown = (stack) => stack.map(({ toast }) => toast.text ?? toast.message);

test("the stack shows three, dropping the oldest note and never a failure", () => {
  let stack = [];
  let id = 0;
  for (const toast of [note("a"), failure("F"), note("b"), note("c")])
    stack = raise(stack, toast, ++id);
  assert.deepEqual(shown(stack), ["c", "b", "F"]);
  for (const toast of [failure("G"), failure("H"), failure("I")])
    stack = raise(stack, toast, ++id);
  assert.deepEqual(shown(stack), ["I", "H", "G", "F"]);
  stack = raise(stack, note("d"), id + 1);
  // A note raised over more failures than the limit still shows.
  assert.deepEqual(shown(stack), ["d", "I", "H", "G", "F"]);
  stack = close(stack, stack.at(-1).id);
  assert.deepEqual(shown(stack), ["d", "I", "H", "G"]);
});

test("a note raised again restarts in place instead of showing twice", () => {
  let stack = raise([], note("same"), 1);
  stack = raise(stack, failure("F"), 2);
  stack = raise(stack, note("same"), 3);
  assert.deepEqual(
    stack.map(({ id, raised }) => [id, raised]),
    [
      [2, 0],
      [1, 1],
    ],
  );
  // The same failure twice is two failures.
  assert.equal(raise(stack, failure("F"), 4).length, 3);
});
