import { describe, it } from "node:test";
import { RuleTester } from "eslint";
import { catchClauseRule } from "../../../eslint-rules/catch-clause.mjs";

RuleTester.describe = describe;
RuleTester.it = it;

const TESTER = new RuleTester({ languageOptions: { sourceType: "module" } });
const clause = (code) => ({ code, errors: [{ messageId: "clause" }] });
const handler = (code) => ({ code, errors: [{ messageId: "handler" }] });

TESTER.run("catch-clause", catchClauseRule, {
  valid: [
    "try { a(); } finally { b(); }",
    "try { a(); } catch (cause) { b(cause); throw cause; }",
    // What leaves a function or a loop of its own doesn't leave the clause.
    "try { a(); } catch (cause) { run(() => { return 1; }); throw cause; }",
    "try { a(); } catch (cause) { for (const x of y) { if (x) break; else continue; } throw cause; }",
    "try { a(); } catch (cause) { switch (x) { case 1: break; } throw cause; }",
    // Handlers that read nothing, and values that aren't handlers.
    "p.catch(() => undefined); p.then(f, () => {}); p.then(f);",
    "schema.catch(undefined); schema.catch(null);",
  ],
  invalid: [
    clause("try { a(); } catch {}"),
    clause("try { a(); } catch (cause) { b(cause); }"),
    // A rethrow on one path only, or of something else.
    clause("try { a(); } catch (cause) { if (x) throw cause; }"),
    clause(
      "function f() { try { a(); } catch (cause) { if (x) return 1; throw cause; } }",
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
      "try { a(); } catch (cause) { const f = () => { throw cause; }; f(); }",
    ),
    handler("p.catch((cause) => b(cause));"),
    handler("p.catch(fail);"),
    handler("p.then(f, this.fail);"),
    handler("p.then(f, (cause) => b(cause));"),
  ],
});
