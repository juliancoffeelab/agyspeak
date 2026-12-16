import { z } from "zod";

import * as v15 from "./v15.ts";
import * as v16 from "./v16.ts";
import * as v17 from "./v17.ts";

// Version 18: a chat keeps the reasoning level chosen for it, null until one
// is, and a reply's part keeps what its reasoning showed.
export const version = 18;

const text = z.string();
const count = z.number().int().nonnegative();

// The JSON body of one entry, at this version: a reply part's is version
// 16's with its `thinking`, the readable text of its reasoning (the model's
// own, or the provider's summary of it), and how long it thought, null when
// nothing readable came. The others are as they were.
const [user, reply, compaction] = v16.entry.options;
const thinking = z.strictObject({
  kind: z.enum(["text", "summary"]),
  text,
  durationMillis: count,
});
export const entry = z.discriminatedUnion("kind", [
  user,
  reply.extend({ thinking: thinking.nullable() }),
  compaction,
]);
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
  "ALTER TABLE chats ADD COLUMN reasoning_level TEXT",
  // No reply saved until now kept its thinking.
  `UPDATE entries SET body = json_set(body, '$.thinking', NULL)
    WHERE json_extract(body, '$.kind') = 'reply'`,
].map((sql) => ({ sql, params: [] }));
