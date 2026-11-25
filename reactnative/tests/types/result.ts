// What the types of src/utils/result.ts and src/utils/invariant.ts promise,
// checked by `tsc --noEmit` (see tsconfig.json) and never run. A line under
// `@ts-expect-error` must not compile; if it ever does, tsc fails on the
// unused directive.
import {
  capture,
  captureAsync,
  catching,
  catchingAsync,
  discard,
  err,
  ok,
  orPanic,
  orThrow,
  type Result,
} from "../../src/utils/result.ts";
import { asError, invariant, present } from "../../src/utils/invariant.ts";

// Checks that `T` and `U` are the same type.
type Same<T, U> =
  (<V>() => V extends T ? 1 : 2) extends <V>() => V extends U ? 1 : 2
    ? true
    : false;
function same<T, U>(proof: Same<T, U>): void {
  void proof;
}

class Unreadable extends Error {
  readonly unreadable = true;
}
class Missing extends Error {
  readonly missing = true;
}

export function classes() {
  // A failure holds an instance of a listed class.
  const parsed = capture([Unreadable, Missing], (): number => 1);
  same<typeof parsed, Result<number, Unreadable | Missing>>(true);
  void parsed;
  // @ts-expect-error: the list of classes is never empty.
  capture([], (): number => 1);
  // @ts-expect-error: only error classes are listed.
  capture([String], (): number => 1);
}

export function asynchronous() {
  // @ts-expect-error: an async function is refused by `catching`.
  catching([Error], async () => await Promise.resolve(1));
  // @ts-expect-error: and by `capture`.
  capture([Error], () => Promise.resolve(1));
  // @ts-expect-error: as is a function that may return a promise.
  capture([Error], (): number | Promise<number> => 1);
  const wrapped = catchingAsync([Error], (n: number) => Promise.resolve(n));
  same<ReturnType<typeof wrapped>, Promise<Result<number, Error>>>(true);
  void wrapped;
  // `captureAsync` takes a function, not a promise.
  // @ts-expect-error: a promise is refused.
  void captureAsync([Error], Promise.resolve(1));
}

export function extraction() {
  orThrow(err(new RangeError("unreadable")));
  // @ts-expect-error: `orThrow` needs an error that is an Error.
  orThrow(err("unreadable"));
  // `orPanic` takes any error.
  orPanic(err("unreadable"), "Never failing.");
}

export function narrowing(result: Result<number, string>) {
  // @ts-expect-error: the value is there only once success is known.
  void result.value;
  if (!result.ok) {
    same<typeof result.error, string>(true);
    return;
  }
  same<typeof result.value, number>(true);
  same<typeof ok, <T>(value: T) => Result<T, never>>(true);
}

export function invariants(value: string | null, either: number | string) {
  invariant(typeof either === "number", "Counted, not named.");
  same<typeof either, number>(true);
  const known = present(value, "Set before it is read.");
  same<typeof known, string>(true);
  void known;
}

export function thrownValues(cause: unknown) {
  // Whatever was thrown is shown as an Error.
  same<ReturnType<typeof asError>, Error>(true);
  void asError(cause).message;
  // A catch-all's failure is an Error even for a thrown non-Error.
  const caught = capture([Error], (): number => {
    throw cause;
  });
  same<typeof caught, Result<number, Error>>(true);
  void caught;
}

export function discarding(
  result: Result<number, Error>,
  pending: Promise<Result<number, Error>>,
  reason: string,
) {
  // A result is dropped with a reason written at the site.
  discard(result, "Nothing is left to show it to.");
  // @ts-expect-error: the reason is never empty.
  discard(result, "");
  // @ts-expect-error: nor a string from elsewhere.
  discard(result, reason);
  // @ts-expect-error: nor left out.
  discard(result);
  // @ts-expect-error: a promise is awaited first, or dropped in its handler.
  discard(pending, "Not waited for.");
  void pending.then((settled) => discard(settled, "Not waited for."));
}
