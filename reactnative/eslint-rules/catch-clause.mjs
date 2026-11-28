import ts from "typescript";

// A failure is caught with `capture` or `catching` (src/utils/result.ts) and
// the classes expected there, and one dropped on purpose goes through
// `discard`: see the handling-failures skill. So a `catch` clause stays only
// to act and rethrow what it caught: its parameter is a name, its body ends
// with `throw` of that name, and nothing before that can leave the clause
// another way, a `return`, or a `break` or `continue` out of it (one in a
// function or loop of its own doesn't leave it).
//
// A promise's failure handler is the same thing as a clause, whether it
// reads the failure or supplies a value in its place, so on a promise-like
// (a value with a callable `then`) `.then(onValue, onFailure)` is reported,
// and so is `.catch(handler)`, except spelled exactly
// `.catch(() => undefined)`. That one is a stopgap for the queue tails,
// which keep a chain of work going past a failure that its own caller
// handles. A `.catch` on anything else, such as a zod schema, isn't a
// promise's. Needs type information.

const FUNCTIONS = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);
const LOOPS = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
]);

// Whether anything in `node` can leave the clause it is in other than by
// throwing: `loops` and `switches` count those of its own around it.
function leaves(node, keys, loops, switches) {
  if (node === null || typeof node !== "object") return false;
  if (Array.isArray(node))
    return node.some((child) => leaves(child, keys, loops, switches));
  if (FUNCTIONS.has(node.type)) return false;
  if (node.type === "ReturnStatement") return true;
  if (node.type === "ContinueStatement") return node.label !== null || !loops;
  if (node.type === "BreakStatement")
    return node.label !== null || (!loops && !switches);
  const inLoop = LOOPS.has(node.type) ? 1 : 0;
  const inSwitch = node.type === "SwitchStatement" ? 1 : 0;
  return (keys[node.type] ?? []).some((key) =>
    leaves(node[key], keys, loops + inLoop, switches + inSwitch),
  );
}

function rethrows(clause, keys) {
  const statements = clause.body.body;
  const last = statements.at(-1);
  return (
    clause.param?.type === "Identifier" &&
    last?.type === "ThrowStatement" &&
    last.argument.type === "Identifier" &&
    last.argument.name === clause.param.name &&
    !leaves(statements.slice(0, -1), keys, 0, 0)
  );
}

// Whether `handler` is the queue tail's `() => undefined`.
function isQueueTail(handler) {
  return (
    handler.type === "ArrowFunctionExpression" &&
    !handler.async &&
    handler.params.length === 0 &&
    handler.body.type === "Identifier" &&
    handler.body.name === "undefined"
  );
}

// Whether a value of `type`, null and undefined aside, has a callable `then`.
function isPromiseLike(checker, type) {
  const members = (type.isUnion() ? type.types : [type]).filter(
    (member) =>
      !(
        member.flags &
        (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void)
      ),
  );
  return members.some((member) => {
    const then = member.getProperty("then");
    return (
      then !== undefined &&
      checker.getTypeOfSymbol(then).getCallSignatures().length > 0
    );
  });
}

const HOW =
  "Catch a failure with `capture` or `catching` and the classes expected there, and drop one on purpose with `discard` (src/utils/result.ts; see the handling-failures skill).";

export const catchClauseRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Catch failures with capture or catching; a catch clause only rethrows.",
    },
    schema: [],
    messages: {
      clause: `${HOW} A \`catch\` clause is only for acting on what it caught and rethrowing it.`,
      handler: `${HOW} A promise's failure handler is a \`catch\` clause all the same.`,
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    if (!services?.program)
      throw new Error("local/catch-clause needs type information.");
    const checker = services.program.getTypeChecker();
    const typeOf = (node) =>
      checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(node));
    const keys = context.sourceCode.visitorKeys;
    return {
      CatchClause(node) {
        if (!rethrows(node, keys))
          context.report({ node, messageId: "clause" });
      },
      CallExpression(node) {
        const callee = node.callee;
        if (callee.type !== "MemberExpression" || callee.computed) return;
        const name = callee.property.name;
        const handler =
          name === "catch" && !isQueueTail(node.arguments[0] ?? {})
            ? node.arguments[0]
            : name === "then"
              ? node.arguments[1]
              : undefined;
        if (
          handler !== undefined &&
          isPromiseLike(checker, typeOf(callee.object))
        )
          context.report({ node: handler, messageId: "handler" });
      },
    };
  },
};
