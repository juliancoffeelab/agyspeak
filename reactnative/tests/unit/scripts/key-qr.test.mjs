import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { testExports } from "../../../scripts/key-qr.mjs";

const { readKey, qrPage } = testExports;
const MOCK_KEY = "sk-or-v1-dummy-key-for-offline-tests";

test("reads the key from only the supplied dummy env", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "key-qr-"));
  t.after(() => rmSync(directory, { recursive: true }));
  const path = join(directory, ".env");
  writeFileSync(path, `OPENROUTER_API_KEY="${MOCK_KEY}"\n`);
  assert.equal(readKey(path), MOCK_KEY);
  writeFileSync(path, 'UNRELATED="not-a-key"\n');
  assert.throws(() => readKey(path), {
    message: "OPENROUTER_API_KEY is missing or invalid in the project's .env.",
  });
});

test("the page shows the key as an SVG QR, never as text", () => {
  const page = qrPage(MOCK_KEY);
  assert.match(page, /<svg/);
  assert.match(page, /Scan/);
  assert.ok(!page.includes(MOCK_KEY));
  assert.ok(!page.includes("https://"));
});
