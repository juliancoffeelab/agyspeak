import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import { catchClauseRule } from "../../../eslint-rules/catch-clause.mjs";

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

// What every case can use: a promise, a maybe-promise, a thenable, and
// things with a `.catch` or `.then` that aren't promises.
const DECLARED = `
  declare const p: Promise<number>;
  declare const maybe: Promise<number> | null;
  declare const thenable: PromiseLike<number>;
  declare const schema: { catch(value: unknown): unknown };
  declare const stream: { then(a: unknown, b: unknown): void } | { then: number };
  declare const x: boolean;
  declare const y: number[];
  declare function a(): void;
  declare function b(value: unknown): void;
  declare function f(value: number): void;
  declare function fail(value: unknown): number;
  declare function run(fn: () => void): void;
`;
const valid = (code) => ({ code: DECLARED + code, filename: "file.ts" });
const invalid = (code, messageId, count = 1) => ({
  code: DECLARED + code,
  filename: "file.ts",
  errors: Array.from({ length: count }, () => ({ messageId })),
});
const clause = (code) => invalid(code, "clause");
const handler = (code, count = 1) => invalid(code, "handler", count);

TESTER.run("catch-clause", catchClauseRule, {
  valid: [
    valid("try { a(); } finally { a(); }"),
    valid("try { a(); } catch (cause) { b(cause); throw cause; }"),
    // What leaves a function or a loop of its own doesn't leave the clause.
    valid(
      "try { a(); } catch (cause) { run(() => { return; }); throw cause; }",
    ),
    valid(
      "try { a(); } catch (cause) { for (const v of y) { if (v) break; else continue; } throw cause; }",
    ),
    valid(
      "try { a(); } catch (cause) { switch (x) { case true: break; } throw cause; }",
    ),
    // `.then` without a failure handler.
    valid("void p.then(f); void p.then(f).finally(a);"),
    // Not a promise's: whatever the argument.
    valid(
      "schema.catch(undefined); schema.catch(() => null); schema.catch(fail);",
    ),
  ],
  invalid: [
    clause("try { a(); } catch {}"),
    clause("try { a(); } catch (cause) { b(cause); }"),
    // A rethrow on one path only, or of something else.
    clause("try { a(); } catch (cause) { if (x) throw cause; }"),
    clause(
      "function g() { try { a(); } catch (cause) { if (x) return 1; throw cause; } }",
    ),
    clause(
      "for (;;) { try { a(); } catch (cause) { if (x) continue; throw cause; } }",
    ),
    clause(
      "l: { try { a(); } catch (cause) { for (;;) break l; throw cause; } }",
    ),
    clause("try { a(); } catch (cause) { throw new Error('a', { cause }); }"),
    clause("try { a(); } catch ({ message }) { throw message; }"),
    // A throw in a function of its own isn't the clause's.
    clause(
      "try { a(); } catch (cause) { const g = () => { throw cause; }; g(); }",
    ),
    // Reading the failure, or supplying a value in its place.
    handler("void p.catch((cause) => b(cause));"),
    handler("void p.catch(fail);"),
    handler("void p.catch(() => null); void p.catch(() => []);", 2),
    handler("const fallback = 0; void p.catch(() => fallback);"),
    handler("void p.catch(() => {}); void p.catch(async () => undefined);", 2),
    // `.then` with a failure handler, any of them.
    handler("void p.then(f, (cause) => b(cause));"),
    handler("void p.then(f, () => undefined);"),
    // The old queue tail, and a `.catch` with no handler at all.
    handler("void p.catch(() => undefined); void p.catch();", 2),
    // A maybe-promise and a thenable are promises all the same.
    handler("void maybe?.catch(() => null); void thenable.then(f, fail);", 2),
    handler("stream.then(f, fail);"),
  ],
});
