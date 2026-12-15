import { z } from "zod";

import * as v15 from "./v15.ts";
import * as v17 from "./v17.ts";

// Version 18: a chat keeps the reasoning level chosen for it, null until one
// is. Entries are as they were.
export const version = 18;

const text = z.string();

export const entry = v17.entry;
export const rows = {
  ...v17.rows,
  // `reasoning_level` is the level the person chose for the chat's replies,
  // named as the model that offered it names it, or null when none was
  // chosen.
  chats: v17.rows.chats.extend({ reasoning_level: text.nullable() }),
};
export type Rows = {
  [table in keyof typeof rows]: z.infer<(typeof rows)[table]>;
};

export const upgrade: v15.Statement[] = [
  { sql: "ALTER TABLE chats ADD COLUMN reasoning_level TEXT", params: [] },
];
