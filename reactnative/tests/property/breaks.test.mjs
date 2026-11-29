import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { assertBatch, unreached } from "../helpers/seed.mjs";
import { cleanBreak } from "../../src/features/chat/runtime/breaks.ts";

// Markdown-ish text: paragraphs, headings and fenced code that may hold blank
// lines, apart by one line end or by blank lines; the text ends after a
// line end, at the end of its last block, or within a paragraph after it.
const words = fc
  .array(fc.constantFrom("word", "more", "text"), {
    minLength: 1,
    maxLength: 12,
  })
  .map((all) => all.join(" "));
const block = fc.oneof(
  words,
  // A heading heads a paragraph, or another heading: a run of two or three.
  fc
    .tuple(
      fc.array(fc.tuple(words, fc.constantFrom("\n", "\n\n")), {
        minLength: 1,
        maxLength: 3,
      }),
      words,
    )
    .map(
      ([titles, text]) =>
        titles.map(([title, apart]) => `## ${title}${apart}`).join("") + text,
    ),
  fc
    .array(fc.oneof(words, fc.constant("")), { minLength: 1, maxLength: 6 })
    .map((code) => ["```js", ...code, "```"].join("\n")),
  fc
    .array(fc.oneof(words, fc.constant("")), { minLength: 1, maxLength: 6 })
    .map((code) => ["```js", ...code].join("\n")),
);
const markdown = fc
  .array(fc.tuple(block, fc.constantFrom("\n", "\n\n", "\n\n\n")), {
    minLength: 1,
    maxLength: 12,
  })
  .map((parts) => parts.map(([text, apart]) => text + apart).join(""))
  .chain((text) =>
    fc.oneof(
      fc.constant(text),
      fc.constant(text.trimEnd()),
      words.map((last) => text + last),
    ),
  );

// Each line's start, whether it starts inside a fence, whether it is blank,
// and whether the last line before it that isn't blank is a heading.
function lineFacts(text) {
  const facts = [];
  let at = 0;
  let fenced = false;
  let afterHeading = false;
  for (const line of text.split("\n")) {
    facts.push({ at, fenced, blank: line.trim() === "", afterHeading });
    at += line.length + 1;
    // A fence opens at "```js" and closes only at a bare "```".
    if (fenced ? line.trim() === "```" : line.startsWith("```")) {
      fenced = !fenced;
      afterHeading = false;
    } else if (line.trim() !== "")
      afterHeading = !fenced && line.startsWith("## ");
  }
  return facts;
}

// How often the cut fell before a run of headings, over every run.
let headingRuns = 0;

test("a cut is the last block start the look-back reaches, else the last line end it reaches, never after a heading, else the end", () => {
  assertBatch(
    fc.property(
      markdown.chain((text) =>
        fc.tuple(fc.constant(text), fc.integer({ min: 0, max: text.length })),
      ),
      ([text, from]) => {
        const at = cleanBreak(text, from);
        // The look-back reaches over a fifth of what the request wrote.
        const earliest = text.length - Math.floor((text.length - from) / 5);
        const facts = lineFacts(text);
        const reached = facts.filter(
          (line, index) =>
            index >= 1 && line.at >= earliest && !line.afterHeading,
        );
        const blockStarts = reached.filter(
          (line) => !line.fenced && facts[facts.indexOf(line) - 1].blank,
        );
        const expected =
          blockStarts.at(-1)?.at ?? reached.at(-1)?.at ?? text.length;
        assert.equal(at, expected);
        // What is kept is whole lines, and the cut whole lines too.
        assert.ok(at === text.length || text[at - 1] === "\n");
        // The cut is before a heading that heads another.
        const cut = facts.findIndex((line) => line.at === at);
        const next = facts.findIndex(
          (line, index) => index > cut && !line.blank,
        );
        if (cut >= 0 && next >= 0 && facts[next].afterHeading) {
          const heading =
            text.slice(at).startsWith("## ") && !facts[cut].fenced;
          if (heading && text.slice(facts[next].at).startsWith("## "))
            headingRuns++;
        }
      },
    ),
    2_000,
    0,
  );
  assert.ok(headingRuns > 0, unreached("heading run before the cut", 1));
});
