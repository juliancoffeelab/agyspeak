import ts from "typescript";

// A `Result` (src/utils/result.ts) is how a failure the caller must handle is
// returned, so one that is dropped is a failure nobody sees. A call whose
// value is a result, a promise of one, or an array or tuple of them (as
// `Promise.all` gives) must be used: assigned, returned, passed on, awaited
// into one of those, or branched on.
//
// It is reported where its value is dropped, or passed where it isn't
// taken as one:
// - as a statement, `await`ed or not, under `void` or not, including in a
//   branch of `a ? b() : c()` or `a && b()` used as a statement;
// - as what a function gives back where its caller takes nothing back: the
//   body of an arrow, or a `return` in a function expression, when the
//   function has no return type of its own and is passed where a function
//   returning `void` is expected (an `onPress`, a `forEach`);
// - as an argument whose parameter takes no result, such as an `unknown`
//   one: so a home-made `ignore(result)` isn't a way to drop it. One that
//   takes a result, `orThrow`, `mapErr` or `discard`, which drops it saying
//   why, uses it. A generic parameter takes what it is given, so an
//   `ignore<T>(value: T)` isn't caught: review's to see.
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

// Whether a parameter of `type` takes results: any member of it holds them,
// as in `SetStateAction<Result<…>>`.
function takesResults(checker, type) {
  return (type.isUnion() ? type.types : [type]).some((member) =>
    holdsResults(checker, member),
  );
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
      passed:
        "This Result is passed where no Result is taken, which drops it, and with it any failure. Handle it, or drop it saying why with `discard`.",
    },
  },
  create(context) {
    const services = context.sourceCode.parserServices;
    if (!services?.program)
      throw new Error("local/unused-result needs type information.");
    const checker = services.program.getTypeChecker();
    const report = (expression) => {
      for (const call of droppedCalls(expression)) {
        if (holdsResults(checker, typeOf(call)))
          context.report({ node: call, messageId: "unused" });
      }
    };
    // The function a `return` gives back from.
    const functions = [];
    const enter = (fn) => functions.push(fn);
    const leave = () => functions.pop();
    const typeOf = (node) =>
      checker.getTypeAtLocation(services.esTreeNodeToTSNodeMap.get(node));
    const checkArguments = (call) => {
      for (const argument of call.arguments) {
        if (argument.type === "SpreadElement") continue;
        if (!holdsResults(checker, typeOf(argument))) continue;
        const parameter = checker.getContextualType(
          services.esTreeNodeToTSNodeMap.get(argument),
        );
        if (parameter === undefined || !takesResults(checker, parameter))
          context.report({ node: argument, messageId: "passed" });
      }
    };
    return {
      CallExpression: checkArguments,
      NewExpression: checkArguments,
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

// `local/unused-result` is never disabled: a Result is dropped on purpose
// with `discard`, which says why. A separate rule, since a rule's own reports
// are silenced by the directive that disables it. A directive naming no rule
// silences this one too.
const DIRECTIVE = /^\s*eslint-disable(?:-next-line|-line)?\s+([^]*)$/;

export const resultDisableRule = {
  meta: {
    type: "problem",
    docs: { description: "Never disable `local/unused-result`." },
    schema: [],
    messages: {
      disabled:
        "`local/unused-result` isn't disabled: drop the Result saying why with `discard`.",
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const directive = DIRECTIVE.exec(comment.value);
          if (directive === null) continue;
          const [rules] = directive[1].split(/\s--\s/);
          if (
            rules
              .split(",")
              .some((rule) => rule.trim() === "local/unused-result")
          )
            context.report({ loc: comment.loc, messageId: "disabled" });
        }
      },
    };
  },
};
