import ts from "typescript";

// A `Result` (src/utils/result.ts) is how a failure the caller must handle is
// returned, so one that is dropped is a failure nobody sees. A call whose
// value is a result, a promise of one, or an array or tuple of them (as
// `Promise.all` gives) must be used: assigned, returned, passed on, awaited
// into one of those, or branched on.
//
// It is reported where its value is dropped:
// - as a statement, `await`ed or not, under `void` or not, including in a
//   branch of `a ? b() : c()` or `a && b()` used as a statement;
// - as what a function gives back where its caller takes nothing back: the
//   body of an arrow, or a `return` in a function expression, when the
//   function has no return type of its own and is passed where a function
//   returning `void` is expected (an `onPress`, a `forEach`).
//
// `.then(handler)` passes the result to the handler, so it counts as used;
// the promise `.then` gives is then checked as any other value. A result is
// recognised by its shape, not its name: every member of the union has an
// `ok` of `true` with a `value`, or of `false` with an `error`. So
// `Result<T, E>`, its aliases, and the inferred union of `ok(…)` and
// `err(…)` are all one. Needs type information.

// Whether `type`, null and undefined aside, is made only of results.
function isResult(checker, type) {
  const members = (type.isUnion() ? type.types : [type]).filter(
    (member) =>
      !(
        member.flags &
        (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void)
      ),
  );
  return (
    members.length > 0 &&
    members.every((member) => {
      const ok = member.getProperty("ok");
      if (!ok) return false;
      const flag = checker.typeToString(checker.getTypeOfSymbol(ok));
      if (flag === "true") return member.getProperty("value") !== undefined;
      if (flag === "false") return member.getProperty("error") !== undefined;
      return false;
    })
  );
}

// Whether a value of `type` holds results that would be dropped with it: a
// result, a promise of one, or an array or tuple of either.
function holdsResults(checker, type) {
  const awaited = checker.getAwaitedType(type) ?? type;
  if (isResult(checker, awaited)) return true;
  if (checker.isTupleType(awaited)) {
    const elements = checker.getTypeArguments(awaited);
    return (
      elements.length > 0 &&
      elements.every((element) => holdsResults(checker, element))
    );
  }
  if (checker.isArrayType(awaited))
    return holdsResults(checker, checker.getTypeArguments(awaited)[0]);
  return false;
}

// What is dropped when `node` is: the calls whose values are lost with it.
function droppedCalls(node) {
  switch (node.type) {
    case "UnaryExpression":
      return node.operator === "void" ? droppedCalls(node.argument) : [];
    case "AwaitExpression":
    case "ChainExpression":
      return droppedCalls(
        node.type === "AwaitExpression" ? node.argument : node.expression,
      );
    case "ConditionalExpression":
      return [
        ...droppedCalls(node.consequent),
        ...droppedCalls(node.alternate),
      ];
    case "LogicalExpression":
      return droppedCalls(node.right);
    case "SequenceExpression":
      return node.expressions.flatMap(droppedCalls);
    case "CallExpression":
    case "NewExpression":
      return [node];
    default:
      return [];
  }
}

// Whether `fn`, which has no return type of its own, is passed where a
// function returning nothing is expected, so what it returns is dropped.
function returnsIntoVoid(checker, services, fn) {
  if (fn.returnType) return false;
  const contextual = checker.getContextualType(
    services.esTreeNodeToTSNodeMap.get(fn),
  );
  if (!contextual) return false;
  const signatures = (
    contextual.isUnion() ? contextual.types : [contextual]
  ).flatMap((member) => member.getCallSignatures());
  return (
    signatures.length > 0 &&
    signatures.every(
      (signature) =>
        checker.getReturnTypeOfSignature(signature).flags & ts.TypeFlags.Void,
    )
  );
}

export const unusedResultRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Use every Result a call gives: a dropped one is a failure nobody sees.",
    },
    schema: [],
    messages: {
      unused:
        "This call gives a Result, which is dropped here, and with it any failure. Handle it: branch on `.ok`, return it, or pass it on.",
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    if (!services?.program)
      throw new Error("local/unused-result needs type information.");
    const checker = services.program.getTypeChecker();
    const report = (expression) => {
      for (const call of droppedCalls(expression)) {
        const type = checker.getTypeAtLocation(
          services.esTreeNodeToTSNodeMap.get(call),
        );
        if (holdsResults(checker, type))
          context.report({ node: call, messageId: "unused" });
      }
    };
    // The function a `return` gives back from.
    const functions = [];
    const enter = (fn) => functions.push(fn);
    const leave = () => functions.pop();
    return {
      ExpressionStatement(statement) {
        report(statement.expression);
      },
      ArrowFunctionExpression(fn) {
        enter(fn);
        if (fn.expression && returnsIntoVoid(checker, services, fn))
          report(fn.body);
      },
      "ArrowFunctionExpression:exit": leave,
      FunctionExpression: enter,
      "FunctionExpression:exit": leave,
      FunctionDeclaration: enter,
      "FunctionDeclaration:exit": leave,
      ReturnStatement(statement) {
        const fn = functions.at(-1);
        if (
          statement.argument &&
          fn &&
          fn.type !== "FunctionDeclaration" &&
          returnsIntoVoid(checker, services, fn)
        )
          report(statement.argument);
      },
    };
  },
};

// A result may be dropped on purpose only where that is seen and said: a
// `// eslint-disable-next-line local/unused-result -- why` on the line
// before. A separate rule, since a rule's own reports are silenced by the
// directive that disables it; this one reports a directive for
// `local/unused-result` that spans more than the next line or says no why.
const DIRECTIVE = /^\s*eslint-disable(-next-line|-line)?\s+([^]*)$/;

export const resultDiscardRule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Drop a Result on purpose only for one line, saying why at the site.",
    },
    schema: [],
    messages: {
      span: "A Result is dropped on purpose one line at a time: use `eslint-disable-next-line local/unused-result -- why`.",
      why: "Say why this Result may be dropped: `-- why` after the rule name.",
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const directive = DIRECTIVE.exec(comment.value);
          if (!directive) continue;
          const [rules, ...why] = directive[2].split(/\s--\s/);
          const named = rules
            .split(",")
            .some((rule) => rule.trim() === "local/unused-result");
          if (!named) continue;
          if (directive[1] !== "-next-line")
            context.report({ loc: comment.loc, messageId: "span" });
          else if (why.join("").trim() === "")
            context.report({ loc: comment.loc, messageId: "why" });
        }
      },
    };
  },
};
