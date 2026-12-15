import assert from "node:assert/strict";
import test from "node:test";
import {
  reasoningLevel,
  reasoningRequest,
} from "../../../../src/providers/openrouter/reasoning.ts";

const NONE = { kind: "none" };
const FIXED = { kind: "fixed" };
const TOGGLE = { kind: "toggle" };
const OPTIONAL = {
  kind: "efforts",
  efforts: ["high", "medium", "low", "none"],
};
const MANDATORY = { kind: "efforts", efforts: ["xhigh", "high", "minimal"] };

test("a model with no choice of reasoning is asked nothing of it", () => {
  for (const reasoning of [NONE, FIXED])
    for (const chosen of [null, "high", "none", "on"]) {
      assert.equal(reasoningRequest(reasoning, chosen), null);
      assert.equal(reasoningLevel(reasoning, chosen), null);
    }
});

test("a toggled model reasons when turned on, and is off otherwise", () => {
  assert.deepEqual(reasoningRequest(TOGGLE, "on"), { enabled: true });
  assert.equal(reasoningLevel(TOGGLE, "on"), "on");
  for (const chosen of [null, "none", "high"]) {
    assert.deepEqual(reasoningRequest(TOGGLE, chosen), { enabled: false });
    assert.equal(reasoningLevel(TOGGLE, chosen), "none");
  }
});

test("a model with efforts is asked the chosen one it offers, else its lowest", () => {
  assert.deepEqual(reasoningRequest(OPTIONAL, "medium"), { effort: "medium" });
  assert.deepEqual(reasoningRequest(OPTIONAL, "none"), { effort: "none" });
  assert.deepEqual(reasoningRequest(MANDATORY, "xhigh"), { effort: "xhigh" });
  // Not chosen, or chosen on another model and not offered by this one.
  for (const chosen of [null, "xhigh", "on", "minimal"]) {
    assert.deepEqual(reasoningRequest(OPTIONAL, chosen), { effort: "none" });
    assert.equal(reasoningLevel(OPTIONAL, chosen), "none");
  }
  for (const chosen of [null, "none", "medium", "on"]) {
    assert.deepEqual(reasoningRequest(MANDATORY, chosen), {
      effort: "minimal",
    });
    assert.equal(reasoningLevel(MANDATORY, chosen), "minimal");
  }
});
