import type { Toast } from "./Toast";

// A toast shown: `id` names it while it is shown; `raised` counts the times
// a note was raised again, each restarting the time it stays.
export type Shown = { id: number; raised: number; toast: Toast };

// At most this many are shown, unless more failures are open.
const MAX_SHOWN = 3;

// The stack with `toast` raised in it, newest first. A note already shown
// is raised again in place instead of shown twice. Past the limit the
// oldest note before it goes; a failure stays until it is closed, and the
// toast raised is always shown.
export function raise(
  stack: readonly Shown[],
  toast: Toast,
  id: number,
): readonly Shown[] {
  if (toast.kind === "note") {
    const same = stack.find(
      (shown) => shown.toast.kind === "note" && shown.toast.text === toast.text,
    );
    if (same !== undefined)
      return stack.map((shown) =>
        shown === same ? { ...shown, raised: shown.raised + 1 } : shown,
      );
  }
  const raised = [{ id, raised: 0, toast }, ...stack];
  if (raised.length <= MAX_SHOWN) return raised;
  const oldestNote = stack.findLast((shown) => shown.toast.kind === "note");
  return oldestNote !== undefined
    ? raised.filter((shown) => shown !== oldestNote)
    : raised;
}

export function close(stack: readonly Shown[], id: number): readonly Shown[] {
  return stack.filter((shown) => shown.id !== id);
}
