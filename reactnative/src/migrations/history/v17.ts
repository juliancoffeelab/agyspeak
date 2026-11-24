import { z } from "zod";

import * as v15 from "./v15.ts";
import * as v16 from "./v16.ts";

// Version 17: a reply being written is saved as one the app closed on
// before it finished, until the reply ends; a log ending on a message is one
// whose reply was discarded. The tables and entries are as they were.
export const version = 17;

export const entry = v16.entry;
export const rows = { ...v16.rows };
export type Rows = {
  [table in keyof typeof rows]: z.infer<(typeof rows)[table]>;
};

// Until now a reply was discarded with its message, so a chat ending on a
// message was one the app closed on before its reply arrived: it is given
// the reply that failed so, as the app now saves one.
const INTERRUPTED = `json_object(
  'kind', 'reply',
  'status', 'failed',
  'text', '',
  'ending', 'closed',
  'providerMessage', NULL,
  'model', NULL,
  'usage', NULL,
  'maxTokens', NULL,
  'compaction', NULL,
  'postedAt', NULL,
  'elapsedMillis', NULL)`;

export const upgrade: v15.Statement[] = [
  {
    sql: `INSERT INTO entries (chat_id, position, body)
    SELECT e.chat_id, e.position + 1, ${INTERRUPTED}
    FROM entries e
    WHERE json_extract(e.body, '$.kind') = 'user'
      AND e.position = (SELECT MAX(position) FROM entries
        WHERE chat_id = e.chat_id)`,
    params: [],
  },
];
