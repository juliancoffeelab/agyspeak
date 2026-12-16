import { z } from "zod";
import { present } from "../../utils/invariant.ts";

// Every effort OpenRouter takes, highest first. "none" turns reasoning off.
const GATEWAY_EFFORTS = [
  "max",
  "xhigh",
  "high",
  "medium",
  "low",
  "minimal",
  "none",
] as const;
type Effort = (typeof GATEWAY_EFFORTS)[number];
// The level that turns reasoning off.
export const OFF = "none";
// The level that turns a toggled model's reasoning on, at its own default.
export const ON = "on";
// A level a model may offer.
export type Level = Effort | typeof ON;

// How a model reasons: not at all; always, with no choice; on or off; or at
// one of its own efforts, highest first, "none" among them when it can be
// turned off.
export type Reasoning =
  | { kind: "none" }
  | { kind: "fixed" }
  | { kind: "toggle" }
  | { kind: "efforts"; efforts: Effort[] };
// What a request asks of reasoning; null leaves the model's default.
export type ReasoningRequest = { effort: Effort } | { enabled: boolean } | null;

const NONE: Reasoning = { kind: "none" };
const effort = z.enum(GATEWAY_EFFORTS);
// Each effort once, highest first, and one at least that reasons.
const efforts = z
  .array(effort)
  .refine((list) =>
    list.every(
      (item, index) =>
        index === 0 ||
        GATEWAY_EFFORTS.indexOf(list[index - 1]) <
          GATEWAY_EFFORTS.indexOf(item),
    ),
  )
  .refine((list) => list.some((item) => item !== OFF));
// A model's reasoning as `Reasoning` holds it, as it is saved.
export const reasoningShape = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({ kind: z.literal("fixed") }),
  z.object({ kind: z.literal("toggle") }),
  z.object({ kind: z.literal("efforts"), efforts }),
]);
const catalogReasoning = z.object({
  mandatory: z.boolean(),
  supported_efforts: efforts.nullable().optional(),
});

// The model's reasoning as the catalog's `reasoning` object says; anything
// that doesn't fit it is read as none.
export function parseReasoning(value: unknown): Reasoning {
  if (value === undefined) return NONE;
  const parsed = catalogReasoning.safeParse(value);
  if (!parsed.success) return NONE;
  const { mandatory, supported_efforts: listed } = parsed.data;
  if (listed === undefined) return { kind: mandatory ? "fixed" : "toggle" };
  if (listed === null)
    return {
      kind: "efforts",
      efforts: GATEWAY_EFFORTS.filter((item) => !mandatory || item !== OFF),
    };
  if (mandatory && listed.includes(OFF)) return NONE;
  return { kind: "efforts", efforts: listed };
}

// The levels the person may choose from, highest first, "none" last when
// reasoning can be turned off; none when there is no choice.
export function reasoningLevels(reasoning: Reasoning): Level[] {
  switch (reasoning.kind) {
    case "none":
    case "fixed":
      return [];
    case "toggle":
      return [ON, OFF];
    case "efforts":
      return reasoning.efforts;
  }
}

// The level a request uses: `chosen` where the model offers it, else the
// model's lowest; null when the model offers no choice.
export function reasoningLevel(
  reasoning: Reasoning,
  chosen: string | null,
): Level | null {
  const levels = reasoningLevels(reasoning);
  if (!levels.length) return null;
  return levels.find((level) => level === chosen) ?? lowest(levels);
}

// What a request asks of the model's reasoning, at the level the person
// chose, or at the lowest when `chosen` is null or not the model's.
export function reasoningRequest(
  reasoning: Reasoning,
  chosen: string | null,
): ReasoningRequest {
  switch (reasoning.kind) {
    case "none":
    case "fixed":
      return null;
    case "toggle":
      return { enabled: chosen === ON };
    case "efforts":
      return {
        effort:
          reasoning.efforts.find((level) => level === chosen) ??
          lowest(reasoning.efforts),
      };
  }
}

const lowest = <T>(levels: T[]): T =>
  present(levels.at(-1), "A model with levels offers one at least.");
