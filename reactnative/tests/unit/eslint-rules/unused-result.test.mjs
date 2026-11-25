import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import {
  resultDiscardRule,
  unusedResultRule,
} from "../../../eslint-rules/unused-result.mjs";

RuleTester.describe = describe;
RuleTester.it = it;

// Each case is typed as a file at the project's root that the project
// doesn't include, under the project's compiler options.
const TESTER = new RuleTester({
  languageOptions: {
    parser: tseslint.parser,
    sourceType: "module",
    parserOptions: {
      projectService: {
        allowDefaultProject: ["*.ts"],
        defaultProject: "tsconfig.json",
      },
      tsconfigRootDir: new URL("../../..", import.meta.url).pathname,
    },
  },
});

// What every case can call: results by alias and by shape, and things that
// look like them but aren't.
const DECLARED = `
  type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };
  type Stored = Result<void, Error>;
  declare function save(): Result<number, Error>;
  declare function store(): Promise<Stored>;
  declare function maybe(): Result<number, Error> | null;
  declare function ok<T>(value: T): Result<T, never>;
  declare function inferred(): { ok: true; value: 1 } | { ok: false; error: "no" };
  declare function plain(): number;
  declare function response(): { ok: boolean; status: number };
  declare function run(fn: () => void): void;
  declare function take(fn: () => Result<number, Error>): void;
  declare const items: number[];
  declare const object: { save(): Result<number, Error> } | undefined;
`;
const valid = (code) => ({ code: DECLARED + code, filename: "file.ts" });
const invalid = (code, count = 1) => ({
  code: DECLARED + code,
  filename: "file.ts",
  errors: Array.from({ length: count }, () => ({ messageId: "unused" })),
});

TESTER.run("unused-result", unusedResultRule, {
  valid: [
    // Assigned, returned, passed on, awaited into one of those, branched on.
    valid("const saved = save();"),
    valid("function f() { return save(); }"),
    valid("console.log(save());"),
    valid("async function f() { const saved = await store(); return saved; }"),
    valid("async function f() { return (await store()).ok; }"),
    valid("if (save().ok) plain();"),
    valid("const a = [save(), save()];"),
    // A handler is passed the result.
    valid("void store().then((saved) => { if (!saved.ok) plain(); });"),
    // An arrow whose caller takes the result.
    valid("take(() => save());"),
    // An arrow with its own return type gives back what it says.
    valid("run((): Result<number, Error> => save());"),
    // Not results: no literal `ok`, or nothing at all.
    valid("plain(); response(); void plain();"),
    valid("items.forEach((item) => plain());"),
  ],
  invalid: [
    invalid("save();"),
    invalid("void save();"),
    invalid("void store();"),
    invalid("async function f() { await store(); }"),
    invalid("async function f() { void (await store()); }"),
    // An alias, a nullable result, `ok(…)`, an inferred union and an
    // optional call are results all the same.
    invalid("maybe(); ok(1); inferred(); object?.save();", 4),
    // A branch dropped as a statement.
    invalid("declare const yes: boolean; yes ? save() : plain();"),
    invalid("declare const yes: boolean; yes && save();"),
    // What `Promise.all` gives, and a promise kept a result by `.catch`.
    invalid("void Promise.all([store(), store()]);"),
    invalid("void store().catch(() => null).finally(() => plain());"),
    // What `.then` gives back, when its handler gives a result.
    invalid("void store().then(() => save());"),
    // Given back where the caller takes nothing back.
    invalid("run(() => save());"),
    invalid("items.forEach(() => save());"),
    invalid("run(function () { return save(); });"),
    invalid("run(async () => { await store(); });"),
  ],
});

// The directives name the rule they disable, so it is defined, not run.
const DIRECTIVES = new RuleTester({
  languageOptions: { parser: tseslint.parser, sourceType: "module" },
  plugins: { local: { rules: { "unused-result": unusedResultRule } } },
});
const DISCARD = "declare function save(): void;\n";
DIRECTIVES.run("result-discard", resultDiscardRule, {
  valid: [
    {
      code: `${DISCARD}// eslint-disable-next-line local/unused-result -- The app is closing.\nsave();`,
      filename: "file.ts",
    },
    // Directives for other rules are another rule's business.
    {
      code: `${DISCARD}// eslint-disable-next-line no-console\nsave();`,
      filename: "file.ts",
    },
  ],
  invalid: [
    {
      code: `${DISCARD}// eslint-disable-next-line local/unused-result\nsave();`,
      filename: "file.ts",
      errors: [{ messageId: "why" }],
    },
    {
      code: `${DISCARD}/* eslint-disable local/unused-result -- All of it. */\nsave();`,
      filename: "file.ts",
      errors: [{ messageId: "span" }],
    },
    {
      code: `${DISCARD}save(); // eslint-disable-line no-console, local/unused-result -- Why.`,
      filename: "file.ts",
      errors: [{ messageId: "span" }],
    },
  ],
});
