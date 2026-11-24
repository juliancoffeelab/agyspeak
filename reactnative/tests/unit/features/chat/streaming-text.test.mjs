import assert from "node:assert/strict";
import { test } from "node:test";
import { StreamingText } from "../../../../src/features/chat/runtime/StreamingText.ts";

test("a reply without spaces between words, or with a very long word, is still shown as it arrives", () => {
  const frames = [];
  const requestFrame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (run) => frames.push(run);
  // What the store shows after `text` has arrived and a frame has run.
  const shownAfter = (stream, text) => {
    stream.update(text);
    frames.shift()();
    return stream.getSnapshot();
  };
  try {
    const japanese = new StreamingText();
    assert.equal(shownAfter(japanese, "洗濯機を止め"), "洗濯機を止め");
    assert.equal(
      shownAfter(japanese, "洗濯機を止めるには、ボタンを"),
      "洗濯機を止めるには、ボタンを",
    );
    const address = "https://example.com/" + "a".repeat(100);
    const long = new StreamingText();
    assert.equal(shownAfter(long, "See " + address.slice(0, 30)), "See ");
    assert.equal(shownAfter(long, "See " + address), "See " + address);
    assert.equal(
      shownAfter(long, "See " + address + "\n" + "😀".repeat(20) + "\ud83d"),
      "See " + address + "\n" + "😀".repeat(20),
      "a cut never splits a character",
    );
  } finally {
    globalThis.requestAnimationFrame = requestFrame;
  }
});

test("a stream shows whole words a frame at a time, and an unfinished table row waits", () => {
  const frames = [];
  const requestFrame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (run) => frames.push(run);
  try {
    const stream = new StreamingText();
    let notifications = 0;
    stream.subscribe(() => {
      notifications++;
    });
    stream.update("First");
    stream.update("First second");
    stream.update("First second\n| third");
    assert.equal(frames.length, 1, "rapid chunks share one frame");
    assert.equal(notifications, 0, "nothing is shown between frames");
    frames.shift()();
    assert.equal(notifications, 1);
    assert.equal(stream.getSnapshot(), "First second\n");
    stream.update("First second\n| third |\nfour");
    frames.shift()();
    assert.equal(stream.getSnapshot(), "First second\n| third |\n");
    stream.close();
    assert.equal(stream.getSnapshot(), "First second\n| third |\nfour");
  } finally {
    globalThis.requestAnimationFrame = requestFrame;
  }
});
