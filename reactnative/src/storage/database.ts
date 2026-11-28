import type { SQLiteDatabase } from "expo-sqlite";
import { orThrow } from "../utils/result.ts";
import { serial } from "../utils/serial.ts";

export type Connection = Pick<
  SQLiteDatabase,
  | "execAsync"
  | "getFirstAsync"
  | "getAllAsync"
  | "runAsync"
  | "withExclusiveTransactionAsync"
  | "closeAsync"
>;

// The one ordering authority for a connection. Every operation whose order
// matters runs through `run`, one at a time. Code inside an operation uses the
// connection it receives and never calls `run` again: awaiting the queue it
// holds would deadlock.
export type OrderedDatabase = {
  run<T>(operation: (db: Connection) => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

export function orderedDatabase(db: Connection): OrderedDatabase {
  const queue = serial();
  let closing: Promise<void> | null = null;
  return {
    // Rejects with the error the operation threw, as storage's callers
    // expect for now.
    run(operation) {
      if (closing !== null)
        return Promise.reject(new Error("Storage is closed."));
      return queue.run(() => operation(db)).then((done) => orThrow(done));
    },
    close() {
      closing ??= queue
        .run(() => db.closeAsync())
        .then((done) => orThrow(done));
      return closing;
    },
  };
}
