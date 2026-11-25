/**
 * Broken invariants: a condition the code relies on that does not hold.
 *
 * A failure the caller is meant to handle is returned, as a `Result` (see
 * `result.ts`). A broken invariant is a bug instead: it throws at once, with
 * a sentence saying why the condition was believed to hold, and reaches the
 * nearest error boundary.
 *
 * Both functions narrow the type, so they replace `!` and `as`: the reason a
 * value is present, or a union has one of its members, is written down and
 * checked where it is relied on.
 */

/**
 * What `invariant`, `present` and `orPanic` throw: the message is the reason
 * the condition was believed to hold. `cause`, when set, is what broke it.
 *
 * @example
 * new InvariantError("A sent chat has a title.").message // => "A sent chat has a title."
 * new InvariantError("Saved once.", { cause: 1 }).cause // => 1
 * new InvariantError("Saved once.") instanceof Error // => true
 */
export class InvariantError extends Error {
  override name = "InvariantError";
}

/**
 * Why what was thrown is an `Error`. Where a failure must be shown, a thrown
 * non-Error is shown as `new InvariantError(ONLY_ERRORS, { cause })`, and
 * then rethrown untouched.
 *
 * @example
 * new InvariantError(ONLY_ERRORS, { cause: "no" }).message // => "Only an Error is thrown."
 */
export const ONLY_ERRORS = "Only an Error is thrown.";

/**
 * Narrows by `condition`, or throws `InvariantError(why)` when it is false.
 *
 * `why` is a sentence saying why the condition holds there, as a reader of
 * the code would need it, not a restatement of the condition.
 *
 * @example
 * invariant(1 < 2, "One is less than two.") // => undefined
 * invariant(false, "Never false.") // throws InvariantError
 */
export function invariant(condition: boolean, why: string): asserts condition {
  if (!condition) throw new InvariantError(why);
}

/**
 * The value, known not to be null or undefined, or throws
 * `InvariantError(why)` when it is.
 *
 * `why` says why the value is present there. Other falsy values, such as 0
 * or "", are present.
 *
 * @example
 * present(0, "A count is always set.") // => 0
 * present([1].find((n) => n > 0), "One is positive.") // => 1
 * present(null, "Never null.") // throws InvariantError
 * present(undefined, "Never missing.") // throws InvariantError
 */
export function present<T>(value: T, why: string): NonNullable<T> {
  if (value === null || value === undefined) throw new InvariantError(why);
  return value;
}
