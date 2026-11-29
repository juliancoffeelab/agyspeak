// How a message sent from a draft ended: saved, which took it from the
// draft, or refused, which left the draft as it was.
export type TurnResult = "refused" | "saved";

export type Draft = { text: string; version: number };

export function editDraft(draft: Draft, text: string) {
  if (draft.text === text) return;
  draft.text = text;
  draft.version++;
}
