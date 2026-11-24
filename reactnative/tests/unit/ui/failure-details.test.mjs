import assert from "node:assert/strict";
import test from "node:test";
import { failureDetails } from "../../../src/ui/notice/details.ts";

const thrown = (cause) => failureDetails({ kind: "thrown", cause });

test("a thrown failure's details keep every cause with its stack", () => {
  const inner = Object.assign(new TypeError("disk unreadable"), {
    code: "ERR_SQLITE",
  });
  const outer = new Error("Could not read chats", { cause: inner });
  assert.match(
    thrown(outer),
    /^Error: Could not read chats\n\s+at .*\n[\s\S]*Caused by: TypeError \[ERR_SQLITE\]: disk unreadable\n\s+at /,
  );
  assert.match(
    thrown(new Error("outer", { cause: "plain" })),
    /\nCaused by: plain$/,
  );
  const loop = new Error("loop");
  loop.cause = loop;
  assert.equal(thrown(loop).match(/loop/g).length, 1);
});

test("a refused failure's details are its reason and facts", () => {
  assert.equal(
    failureDetails({
      kind: "refused",
      reason: "The request is too long.",
      facts: { model: "m", tokens: 9 },
    }),
    "The request is too long.\nmodel: m\ntokens: 9",
  );
});
