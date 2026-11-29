import { z } from "zod";
import { catching, err, ok, type Result } from "../../utils/result.ts";

const keyPayload = z.object({
  type: z.literal("agyspeak.openrouter-key"),
  version: z.literal(1),
  key: z.string(),
});

// Why an input isn't taken as a key: it isn't one, or it is JSON that isn't
// the AGSpeak key QR payload.
export type KeyRefusal = "not-a-key" | "not-our-qr";

const parseJson = catching([SyntaxError], (text: string): unknown =>
  JSON.parse(text),
);

// Accepts a bare key, a Bearer header value, or the AGSpeak key QR payload.
export function parseKeyInput(input: string): Result<string, KeyRefusal> {
  let value = input.trim();
  if (value.startsWith("{")) {
    const json = parseJson(value);
    if (!json.ok) return err("not-our-qr");
    const payload = keyPayload.safeParse(json.value);
    if (!payload.success) return err("not-our-qr");
    value = payload.data.key.trim();
  }
  value = value.replace(/^Bearer\s+/i, "");
  if (!/^sk-or-[A-Za-z0-9_-]{16,2048}$/.test(value)) return err("not-a-key");
  return ok(value);
}
