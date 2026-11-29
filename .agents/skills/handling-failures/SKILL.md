---
name: handling-failures
description: Use when React Native app code catches, returns, drops or shows a failure or a refusal, or when reviewing such a change.
---

# Handling failures

Applies to `reactnative/src`. The signatures and their runnable examples are
in the doc comments of `src/utils/result.ts` and `src/utils/invariant.ts`;
read them there.

**Cornerstone rule: name what happened before choosing how to carry it.**
Everything that goes wrong is one of three things:

- A **refusal**: the app declined by a rule. Nothing broke; there is a reason
  and no `Error`. Recording on a model without audio is a refusal.
- A **failure**: something expected to work sometimes didn't. There is an
  `Error` behind it. Storage, the network, a device and a provider fail.
- A **bug**: the code's own assumption is false.

## Carrying it

- A refusal or a failure is a returned `Result`. Its error type says which
  it is, as a tagged union when a caller can get either.
- A bug throws: `invariant(condition, why)`, `present(value, why)`, or
  `orPanic(result, why)` on a result that can't be an error here.
- Catch with `capture` or `catching` and the classes expected there, around
  the call that can throw. What comes back is a result whose error is
  always an `Error`, even when the code threw something else. Past that
  call the app's own code returns results.
- Every result is read. One dropped on purpose goes through
  `discard(result, why)`, where `why` tells a reviewer what makes dropping
  it right.
- Work that must run one at a time goes through `serial()`
  (`src/utils/serial.ts`), which hands each caller its own job's result.
  One failing doesn't stop the next.

## Cleaning up

Anything set before work that can fail (a busy flag, a lock, a timer, a
suspended draft) is cleared in `finally`. `capture` routes a failure; a bug
thrown inside it still unwinds past the code after it. So a `try` is there
for its `finally`, with the `capture` inside it. `Workspace.remove` shows
the shape.

## Unknown values

Unknown is `null`, in types, in storage and on screen. Propagate it until
it can be properly handled, such as when deciding what to show to the user,
or how to do something differently.

### Very bad
Substituting nulls for "defaults", like `?? 0` or `?? ""`.

## Telling the person

The components are in `src/ui/notice/`. What happened and where decides
which one:

- The person is about to lose something: `ConfirmDialog`, before the
  action.
- A refusal of an action on their content (Send, Retry, Continue), or one
  they may not be looking at: `notify({ title, reason })`.
- Any other refusal: `showToast({ kind: "note", text })`.
- A failure with no place of its own on screen:
  `showToast({ kind: "failure", message, cause })`.
- A failure of something that has a place on screen: `Failure`, in that
  place.

About `Failure`:

- `Failure` takes what is behind it as `behind`: a thrown `Error`, or a
  refusal's reason with the facts it was decided from. Give it the real
  one; the details view renders each.
- A `Failure`'s hint and buttons are its children. Pass a button for each
  thing the person can do from there, each with its own meaning: `Retry`
  repeats the failed work, `Discard` removes something of theirs, `Close`
  only stops showing the card.
- Offer `Retry` where repeating can succeed. Where the state that failed
  is unchanged, repeating fails the same way.

The runtime under `features/chat/runtime` reaches these through the `tell`
function it is given, so it imports no UI.

## Done

`pnpm check` passes, and for each failure and refusal the change touches you
can say which of the three it is, what the person sees, and how they get the
details of a failure.
