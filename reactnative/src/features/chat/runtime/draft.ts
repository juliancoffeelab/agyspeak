import type { DraftContents } from "../storage/repository.ts";

export type TurnResult = "refused" | "saved";
// How a message sent from a draft ended: saved, with what the write of it
// left in its chat's draft, or refused, which left the draft as it was.
export type SendOutcome =
  { kind: "saved"; draft: DraftContents } | { kind: "refused" };
export const REFUSED: SendOutcome = { kind: "refused" };

export type Draft = { text: string; version: number };

export function editDraft(draft: Draft, text: string) {
  if (draft.text === text) return;
  draft.text = text;
  draft.version++;
}
