import { captureAsync, type Result } from "./result.ts";

/**
 * A queue that runs jobs one at a time, in the order given. Each caller
 * gets its own job's outcome as a result, so a job that fails, or throws
 * what isn't an `Error`, doesn't stop the next. `drained` settles once
 * every job given so far has run.
 *
 * @example
 * const queue = serial();
 * const order: number[] = [];
 * const failure = new RangeError("first");
 * const first = queue.run(async () => { order.push(1); throw failure; });
 * const second = queue.run(async () => { order.push(2); return 2; });
 * const third = queue.run(() => Promise.reject("text"));
 * await queue.drained() // => undefined
 * order // => [1, 2]
 * const failed = await first;
 * !failed.ok && failed.error === failure // => true
 * await second // => { ok: true, value: 2 }
 * const thrown = await third;
 * !thrown.ok && thrown.error instanceof InvariantError // => true
 */
export function serial() {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run<T>(job: () => Promise<T>): Promise<Result<T, Error>> {
      const result = tail.then(() => captureAsync([Error], job));
      tail = result;
      return result;
    },
    drained: () => tail.then(() => undefined),
  };
}
