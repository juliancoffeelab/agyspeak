import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";

// The modules whose doc comments must show, for every export, examples that
// run. An example block is the lines after `@example` in a `/** */` comment.
// Each of its lines is a statement, run as it is, or an assertion:
//   expression // => value       the expression deep-equals the value
//   expression // throws Name    the expression throws an instance of Name
// An expression awaited with `await` asserts what it resolves to or rejects
// with. A block runs as one module after its types are stripped, the way
// Node runs TypeScript, so it checks behaviour, not types (types are checked
// by tests/types/result.ts). It sees every export of these modules.
const MODULES = [
  "src/utils/result.ts",
  "src/utils/invariant.ts",
  "src/utils/serial.ts",
];

const DECLARATION =
  /^export (?:abstract )?(class|function|const|type|interface) (\w+)/;
const ASSERTION = /^(.*?)\s*\/\/ (=>|throws) (.+)$/;

const url = (path) => new URL(`../../../${path}`, import.meta.url).href;

// Each export of `source` with the doc comment right before it, if any.
function exportsOf(source) {
  return source
    .split("\n")
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => line.startsWith("export "))
    .map(({ line, index }) => {
      const declared = DECLARATION.exec(line);
      assert.ok(declared, `not a documented declaration: ${line}`);
      const before = source.split("\n").slice(0, index).join("\n").trimEnd();
      const doc = before.endsWith("*/")
        ? before.slice(before.lastIndexOf("/**"))
        : null;
      return { kind: declared[1], name: declared[2], doc };
    });
}

// The example blocks of `doc`, each as its lines.
function examplesOf(doc) {
  const lines = doc
    .split("\n")
    .map((line) => line.replace(/^\s*\/?\*+\/?\s?/, "").trimEnd());
  const blocks = [];
  let block = null;
  for (const line of lines) {
    if (line.startsWith("@")) {
      block = line === "@example" ? [] : null;
      if (block) blocks.push(block);
    } else if (block && line !== "") block.push(line);
  }
  return blocks;
}

// A block as a module that asserts each of its assertion lines.
function program(block, where) {
  const body = block.map((line) => {
    const asserted = ASSERTION.exec(line);
    if (!asserted) return line;
    const [, expression, kind, expected] = asserted;
    const message = JSON.stringify(`${where}: ${line}`);
    if (kind === "=>")
      return `assert.deepEqual(${expression}, ${expected}, ${message});`;
    return expression.startsWith("await ")
      ? `await assert.rejects(async () => { ${expression}; }, ${expected}, ${message});`
      : `assert.throws(() => { ${expression}; }, ${expected}, ${message});`;
  });
  return body.join("\n");
}

const modules = MODULES.map((path) => {
  const declared = exportsOf(readFileSync(url(path).slice(7), "utf8"));
  return { path, declared };
});
const imports = modules
  .map(({ path, declared }) => {
    const names = declared.map(({ kind, name }) =>
      kind === "type" || kind === "interface" ? `type ${name}` : name,
    );
    return `import { ${names.join(", ")} } from ${JSON.stringify(url(path))};`;
  })
  .join("\n");

for (const { path, declared } of modules)
  for (const { name, doc } of declared)
    test(`${path}: ${name} does what its examples say`, async () => {
      const blocks = doc ? examplesOf(doc) : [];
      assert.ok(
        blocks.some((block) => block.some((line) => ASSERTION.test(line))),
        `${path}: ${name} has no example that asserts`,
      );
      for (const block of blocks) {
        const source = stripTypeScriptTypes(
          `import assert from "node:assert/strict";\n${imports}\n` +
            program(block, `${path}: ${name}`),
        );
        await import(`data:text/javascript,${encodeURIComponent(source)}`);
      }
    });
