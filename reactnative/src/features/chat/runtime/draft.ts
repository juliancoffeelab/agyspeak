export type TurnResult = "refused" | "saved";

export type Draft = { text: string; version: number };

export function editDraft(draft: Draft, text: string) {
  if (draft.text === text) return;
  draft.text = text;
  draft.version++;
}

// Clearing before the async save keeps native keyboard edits for the next turn.
export async function submitDraft(
  draft: Draft,
  save: (text: string) => Promise<TurnResult>,
  clear: () => void,
  restore: (text: string) => void,
  allowEmpty: boolean,
): Promise<TurnResult> {
  const original = draft.text;
  const sent = original.trim();
  if (!sent && !allowEmpty) return "refused";
  editDraft(draft, "");
  clear();
  let result: TurnResult = "refused";
  try {
    result = await save(sent);
    return result;
  } finally {
    // A saved turn consumed the text. A refused one gives it back in front
    // of what was typed since, a blank line between; with nothing typed,
    // the draft is again exactly what it was.
    if (result === "refused") {
      const typed = draft.text;
      const given =
        typed.trim() === ""
          ? original
          : sent === ""
            ? typed
            : `${sent}\n\n${typed}`;
      if (given !== typed) {
        editDraft(draft, given);
        restore(given);
      }
    }
  }
}
