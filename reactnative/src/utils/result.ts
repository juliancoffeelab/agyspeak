import { InvariantError } from "./invariant.ts";

/**
 * Successful and failed values, as a plain union.
 *
 * A failure the caller is meant to handle, such as storage, network or
 * validation, is returned as a `Result` instead of thrown, so there is
 * nothing to remember to catch. A broken invariant throws (see
 * `invariant.ts`).
 *
 * # Usage
 *
 * ## Creation
 * Build the variants with `ok` and `err`, or, at a boundary that throws,
 * turn the errors of listed classes into failures: `catching` and
 * `catchingAsync` wrap a function, `capture` and `captureAsync` run one on
 * the spot. Anything thrown that isn't an `Error` is a bug, and is first
 * made one, an `InvariantError` whose `cause` is what was thrown; then an
 * error of no listed class is rethrown.
 *
 * ## Narrowing
 * `if (!result.ok)` narrows to the failure; after an early return, the
 * value is there. A result is an object, so it is always truthy: test
 * `result.ok`, never the result.
 *
 * ## Transformation and extraction
 * `mapErr` changes the error, as when a boundary says which operation
 * failed. `orThrow` gives the value or throws an error that is an `Error`;
 * `orPanic` gives the value or throws `InvariantError`, for a failure that
 * would be a bug. `discard` drops one on purpose, saying why.
 *
 * # Implementation details
 * Payloads are kept by reference, without copying or freezing. A caught
 * `Error` is the object that was thrown, with its stack and cause. Nothing
 * here does I/O or gives errors a meaning; only the catching functions turn
 * a throw into a failure, and only for the classes they are given.
 */

/**
 * A successful `value` of type `T`, or a failed `error` of type `E`. `E`
 * need not be an `Error`: a refusal with its facts is a fine error.
 *
 * @example
 * const parsed: Result<number, string> = ok(1);
 * parsed // => { ok: true, value: 1 }
 * parsed.ok ? parsed.value : parsed.error // => 1
 */
export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

/**
 * A success holding `value`, which may be anything, a result included.
 *
 * @example
 * ok(12) // => { ok: true, value: 12 }
 * ok(err("nested")).ok // => true
 */
export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

/**
 * A failure holding `error`, which may be anything.
 *
 * @example
 * err("unreadable") // => { ok: false, error: "unreadable" }
 */
export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

// A class whose instances may be caught; abstract ones included.
type ErrorClass = abstract new (...args: never[]) => Error;
// One class or more: the list is never empty.
type ErrorClasses = readonly [ErrorClass, ...ErrorClass[]];
// What an instance of `K` is, for each class in `K`.
type Instance<K> = K extends abstract new (...args: never[]) => infer E
  ? E
  : never;
// What an instance of one of `C` is.
type Caught<C extends ErrorClasses> = Instance<C[number]>;
// A function's return type `T` allowed for the synchronous wrappers: one
// that can't be a promise, or the failure would escape after they return.
type Synchronous<T> = [Extract<T, PromiseLike<unknown>>] extends [never]
  ? unknown
  : never;

// Why what was thrown is an `Error`: the message of the `InvariantError` that
// `asError` makes of anything else.
const ONLY_ERRORS = "Only an Error is thrown.";

// What was thrown, as an `Error`: an `Error` as it is, anything else as
// `InvariantError(ONLY_ERRORS, { cause })`, since only an `Error` is ever
// thrown, and anything else is a bug.
function asError(cause: unknown): Error {
  return cause instanceof Error
    ? cause
    : new InvariantError(ONLY_ERRORS, { cause });
}

function isCaught<C extends ErrorClasses>(
  thrown: unknown,
  classes: C,
): thrown is Caught<C> {
  return classes.some((errorClass) => thrown instanceof errorClass);
}

/**
 * Wraps the synchronous `fn` so that an error of one of `classes`, or of
 * their subclasses, is returned as a failure, not thrown.
 *
 * A thrown value that isn't an `Error` is first made
 * `InvariantError(ONLY_ERRORS, { cause })`, and is then caught or rethrown
 * as that, so nothing but an `Error` leaves. Any other error is rethrown as
 * it is. `classes` is never empty: "any error" is written `[Error]` where it
 * is meant. A function that returns a promise is refused by the type; use
 * `catchingAsync`.
 *
 * @example
 * const parse = catching([SyntaxError], (text: string): unknown => JSON.parse(text));
 * parse("[1]") // => { ok: true, value: [1] }
 * parse("nope").ok // => false
 * catching([RangeError], () => { throw new TypeError("other"); })() // throws TypeError
 * const text = catching([Error], () => { throw "text"; })();
 * !text.ok && text.error instanceof InvariantError && text.error.cause // => "text"
 * catching([RangeError], () => { throw "text"; })() // throws InvariantError
 */
export function catching<C extends ErrorClasses, A extends unknown[], T>(
  classes: C,
  fn: ((...args: A) => T) & Synchronous<T>,
): (...args: A) => Result<T, Caught<C>> {
  return (...args) => {
    try {
      return ok(fn(...args));
    } catch (thrown) {
      const error = asError(thrown);
      if (isCaught(error, classes)) return err(error);
      throw error;
    }
  };
}

/**
 * Wraps the asynchronous `fn` so that an error of one of `classes`, thrown
 * while it starts or rejected later, is resolved as a failure.
 *
 * A rejection that isn't an `Error` is first made one, as in `catching`;
 * any other error is rejected as it is.
 *
 * @example
 * const read = catchingAsync([RangeError], async (n: number) => { if (n < 0) throw new RangeError("negative"); return n; });
 * await read(1) // => { ok: true, value: 1 }
 * (await read(-1)).ok // => false
 * await catchingAsync([RangeError], async () => { throw new TypeError("other"); })() // throws TypeError
 * const text = await catchingAsync([Error], () => Promise.reject("text"))();
 * !text.ok && text.error instanceof InvariantError && text.error.cause // => "text"
 * await catchingAsync([RangeError], async () => { throw "text"; })() // throws InvariantError
 */
export function catchingAsync<C extends ErrorClasses, A extends unknown[], T>(
  classes: C,
  fn: (...args: A) => Promise<T>,
): (...args: A) => Promise<Result<T, Caught<C>>> {
  return async (...args) => {
    try {
      return ok(await fn(...args));
    } catch (thrown) {
      const error = asError(thrown);
      if (isCaught(error, classes)) return err(error);
      throw error;
    }
  };
}

/**
 * Runs the synchronous `fn` now, as `catching(classes, fn)()` would: for a
 * class method that should stay a method.
 *
 * @example
 * capture([SyntaxError], (): unknown => JSON.parse("{}")) // => { ok: true, value: {} }
 * const broken = capture([SyntaxError], (): unknown => JSON.parse("{"));
 * !broken.ok && broken.error instanceof SyntaxError // => true
 * capture([SyntaxError], () => { throw "text"; }) // throws InvariantError
 */
export function capture<C extends ErrorClasses, T>(
  classes: C,
  fn: (() => T) & Synchronous<T>,
): Result<T, Caught<C>> {
  return catching(classes, fn)();
}

/**
 * Runs the asynchronous `fn` now, as `catchingAsync(classes, fn)()` would.
 * It takes a function, not a promise, so a throw before the first `await`
 * is caught too.
 *
 * @example
 * await captureAsync([Error], async () => 2) // => { ok: true, value: 2 }
 * (await captureAsync([Error], () => { throw new Error("at once"); })).ok // => false
 * const text = await captureAsync([Error], () => { throw "text"; });
 * !text.ok && text.error.message // => "Only an Error is thrown."
 */
export function captureAsync<C extends ErrorClasses, T>(
  classes: C,
  fn: () => Promise<T>,
): Promise<Result<T, Caught<C>>> {
  return catchingAsync(classes, fn)();
}

/**
 * The failure with its error changed by `fn`; a success as it is, without
 * calling `fn`.
 *
 * @example
 * mapErr(err("unreadable"), (error) => error.toUpperCase()) // => { ok: false, error: "UNREADABLE" }
 * mapErr(ok(1), () => "never called") // => { ok: true, value: 1 }
 */
export function mapErr<T, E, F>(
  result: Result<T, E>,
  fn: (error: E) => F,
): Result<T, F> {
  return result.ok ? result : err(fn(result.error));
}

/**
 * The value, or throws the error, which must be an `Error`: the type
 * refuses any other. A caught error is thrown as the object it was, stack
 * and cause included.
 *
 * @example
 * orThrow(ok("notes")) // => "notes"
 * orThrow(err(new RangeError("unreadable"))) // throws RangeError
 * orThrow(mapErr(err("unreadable"), (error) => new Error(error))) // throws Error
 */
export function orThrow<T, E extends Error>(result: Result<T, E>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

/**
 * The value, or throws `InvariantError(why, { cause })` with the error as
 * its cause, whatever the error is: for a failure that would be a bug.
 * `why` says why it can't fail there.
 *
 * @example
 * orPanic(ok(1), "Parsing a literal can't fail.") // => 1
 * orPanic(err("unreadable"), "The file was just written.") // throws InvariantError
 */
export function orPanic<T, E>(result: Result<T, E>, why: string): T {
  if (!result.ok) throw new InvariantError(why, { cause: result.error });
  return result.value;
}

// A reason written at the site: a string literal, and not "".
type Why<W extends string> = string extends W
  ? never
  : W extends ""
    ? never
    : W;

/**
 * Drops `result` on purpose, failure included: for one nobody can act on.
 * `why` says why, for the reader; the type takes only a literal, and not an
 * empty one. A promise isn't taken: await it first, or drop it in its
 * handler, `void promise.then((result) => discard(result, "…"))`, so a
 * rejection isn't dropped with it.
 *
 * @example
 * discard(ok(1), "Nothing is left to show it to.") // => undefined
 * discard(err("unreadable"), "The app is closing.") // => undefined
 */
export function discard<T, E, W extends string>(
  result: Result<T, E>,
  why: W & Why<W>,
): void {
  void result;
  void why;
}
