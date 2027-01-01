# 0018: The interaction commands

**Type:** RFC
**Status:** Active
**Systems:** `src/runtime/interact/` (`expression.ts`, `resolveOptions.ts`, `interactAsync.ts`, `format.ts`, `verifyDiff.ts`, `types.ts`, `touchRoute.ts`, `screenCover.ts`, `logBox.ts`, `tree.ts`, `tap.ts`, `type.ts`); follow-up ladders (`src/followups/interact.ts`); the entry-bundle gate (`src/runtime/bundleCheck.ts`); `cli:runtime_tree` / `cli:runtime_tap` / `cli:runtime_type`
**Author:** Tuft agent (implementation of the [[0014-interaction-spike]] spike, for Kudo)
**Date:** 2026-08-26 · finalized 2026-08-28
**Revised:** 2026-08-30
**Related:** [[0005-runtime-loop-tools]], [[0006-agent-native-cli-surface]], [[0008-guardrails]], [[0009-smart-followups]], [[0010-agent-conventions]], [[0016-v1-scope]]

## Summary

`runtime:tree`, `runtime:tap`, and `runtime:type` drive the running app through the
debugger. They walk the React fiber tree, match by element, call the app's own handlers,
and (with `--verify`) re-read the tree to report what changed.

The eight rules in §Must not lose are the contract. They came from a live spike
([[0014-interaction-spike]], superseded). The commands ship as ordinary v1 commands.

```
@expo/agent-cli runtime:tree [--all] [--all-screens] [--testID <id>] [--max-nodes <n>] [--json]
@expo/agent-cli runtime:tap <testID> | --testID <id> [--index <n>] [--all-screens] [--verify] [--force] [--json]
@expo/agent-cli runtime:type <text> --testID <id> [--submit] [--index <n>] [--force] [--all-screens] [--json]
@expo/agent-cli runtime:type <testID> <text> [--submit] [--index <n>] [--force] [--all-screens] [--json]
```

Pass text as one shell argument in either form, including `""` to clear the input.
`resolveOptions-test.ts` checks both forms and the guidance for unquoted text.

Every string in the output comes from the app, so all of it is fenced under
[[0008-guardrails]].

## Shape of the code

The fiber tree only exists inside the app. Matching, the focus filter, the disabled
check, and the handler calls all live in `expression.ts` as JavaScript source. The
TypeScript around it never sees a fiber. It builds a string, sends it through the same
`CdpClient.evaluateAsync` that `runtime:eval` uses, and formats the object that comes
back.

That is what makes the feature testable. `expression-test.ts` evaluates the real
expression against fake fiber roots built from the spike's recorded payloads, gaps in
the chains included.

`--verify` is three round trips: a walk, the tap, then a second walk after the app has
been given a second to commit.

The three commands share the entry-bundle gate with `runtime:reload`
(`checkEntryBundleAsync`). The gate runs before the debugger connection is used, so a
refused run asks the app nothing. The budget is `BUNDLE_CHECK_TIMEOUT_MS = 20_000`, not
a flag. `--no-bundle-check` overrides it.

Two timing constants, neither a flag. `VERIFY_SETTLE_MS = 1000`: a React state update is
not a synchronous repaint, so a second walk sent in the same millisecond as the tap
reads the tree from before it. `EVALUATE_TIMEOUT_MS = 10_000`: a budget only ever
reached by a blocked JavaScript thread.

## Must not lose

These eight rules are pinned by tests that fail when the rule is inverted
(`src/runtime/interact/__tests__/expression-test.ts`). Code that walks fibers `@ref`s
this section.

1. Match by element. A `testID` written once in JSX lands on every fiber in the chain
   that forwards props. Fiber counting makes `--index` fire on every call.
2. A group is not a contiguous chain. Collect the subtree. `expo-router`'s `Link`
   forwards `testID` through wrappers that do not carry it themselves. A walk that
   follows only the child pointer stops before the fiber that owns `onPress`.
3. Shallowest handler wins. The deepest is a library's internal. `RectButton` puts
   `onPress` on six fibers of the same group. Only the shallowest is the app's own
   function.
4. No React tag numbers. Use `typeof elementType === 'string'`. Numeric fiber tags are
   renumbered between React versions.
5. Filter to the focused screen. While the app is on one route, the fibers of the others
   are still mounted. Default to nodes with no unfocused `Screen` ancestor.
   `--all-screens` opts into the whole tree. Focus that cannot be read is
   `focusedScreen: null` plus the whole tree, never an error and never an empty report.
6. Bound the default projection, not depth. Fiber depth on a real screen sits between
   128 and 152. A `--depth 5` returns nothing. The size question is what an agent should
   read, not what the socket will bear.
7. Refuse a disabled match. `onPress` is still on the props of a `disabled` button.
   React Native disables the press at the responder level, which this never goes
   through.
8. One guard: no hook → `RUNTIME_TREE_UNSUPPORTED`, never a partial tree. Ask at the top
   of every expression whether `__REACT_DEVTOOLS_GLOBAL_HOOK__` is missing or has no
   `getFiberRoots`.

## Eight shipped decisions

1. `--max-nodes` defaults to 200 for a tree. A flag alone is not a bound, because the size of an
   unbounded report is a property of the app. The spike's full projection of one screen
   was 12 KB, and 241 KB with 300 more list rows. 200 is far above what a normal screen
   produces and still bounds the pathological one. A run that hits it says
   `truncated: true` and names the flag that lifts it.

2. Focus is "no unfocused `Screen` ancestor", not "the one focused `Screen`". A nested
   navigator has two focused `Screen` fibers, one inside the other. A node is off the
   focused screen when any `Screen` ancestor of it is unfocused. `focusedScreen` reports
   the deepest focused `Screen` whose ancestors are all focused. A screen fiber has one of
   two shapes in `expo-router` 58: expo-router native tabs render a `Screen` with
   `isFocused` and `name`; React Navigation renders a `Screen` (JS tabs, drawer) or a
   `SceneView` (native stack) with `focused` and `route`. So focus is read on the native
   stack, JS tabs, drawer and native tabs (test: "the focus filter in an expo-router 58
   app"). JS stack, JS top tabs and headless `ui` tabs are not covered yet: they report
   `focusedScreen: null` and the whole tree (test: "reports no focused screen and the whole
   tree under the JS stack").

3. `runtime:type` takes `--index` and `--force`. It matches the same way `tap` does, so
   it meets `ambiguous` the same way. `editable={false}` is what a `TextInput` uses for
   the state `disabled` is on a button. `disabledOn` in the report names which prop said
   so: `disabled`, `editable`, `accessibilityState.disabled`, or `aria-disabled`.

4. `RUNTIME_TREE_UNSUPPORTED` is exit 1, and is a different failure from
   `RUNTIME_EVALUATE_UNSUPPORTED`. The tool did not work, and running the same command
   again unchanged will fail identically ([[0010-agent-conventions]]). One is "the
   runtime cannot evaluate anything" (it has no debugger, or its bundle did not load). The other is "the runtime
   evaluated it and has no DevTools hook". Only the second is answered by opening a
   development bundle. Everything the app decides is the 20 band: no match, ambiguous,
   index out of range, disabled, no handler, no submit handler, and a handler that
   threw.

5. A handler that threw is 20, as is a `runtime:eval` expression that threw: in both
   the runtime ran the code and answered. The tap did land, so it reports `called: true`
   with a `threw`. The report keeps the two facts apart: the call was made, and it raised.

6. `runtime:tree --testID` is a tap without the tap. It reports the matched elements'
   own subtrees plus one summary row each: the component, the group size, the handler
   `runtime:tap` would call, whether that handler is on an ancestor, and whether the
   element is disabled. A `--testID` that matches nothing exits 20. Without one, an
   empty screen exits 0, because the caller asked what is there and was told.

7. Follow-ups were added. The spike left them off. A `runtime:tree` run has just read
   the argument the next command takes, and can name a real testID off this walk. All
   three take `--no-followups`. Never suggest an act this run has shown would be
   refused. Tree offers a tap on the element it found, a type into the input it found,
   and a read of the errors. Tap offers the `--verify` it did not ask for, or the errors
   when the diff saw nothing. After a toggle it offers the tree in place of `--verify`,
   because a second tap toggles the switch back. Type offers the `--submit` it did not make, then the tree
   that names the button which consumes the text. A run that failed still prints no
   follow-ups. Its refusal already names what to do.

8. `--test-id` is accepted as another spelling of `--testID`. `testID` is React Native's
   own prop name and is what every report prints back, so it stays canonical. An unknown
   flag is a hard stop for a driving agent, and `--test-id` is what every other flag in
   this CLI would have led one to type. `runtime:tap` takes its testID as the positional
   or as `--testID`, the flag `tree` and `type` take, and refuses two different ones.

Also shipped, because the listing and the refusals depend on them:

The default `runtime:tree` listing groups by element, the same match `--testID` and
`tap` use. The row carries the group's facts: the union of its handler props, `disabled`
when any fiber of it is disabled, the first text any of them has, and `groupSize`. A
node with a handler and no testID is still a row, grouped by its own fiber identity. The
row's `handlers` are the element's own, never an ancestor's. `runtime:tap` walks up when
the group has no `onPress` and no switch, and says `handlerOutsideMatch: true` about it.
The row's `value` is the state of the element's switch, or null. A `Switch` with a testID
and no `value` prop is `false`. When an app component around a switch has a boolean
`value` of its own, the row shows the state that a tap changes, not that one.

`nodeCount` is what came back. `nodesBeforeTruncation` is what the projection produced.

Text is the joined string and number children of a node. Element children are skipped
(`String(child)` on a React element is `[object Object]`). A `TextInput`'s `placeholder`
is its own key. `text: ""` is a field that was measured and is empty. `text: null` is a
field that shows nothing.

The expression computes each candidate's own handler before it refuses anything, and
carries it on `candidates[].handler`. With no candidate carrying the prop the answer is
`no-handler`, naming both how many elements there are and that none of them takes the
action. `ambiguous` is still the answer when some of them do.

A pre-scan of the caller's argv catches `--index` and `--max-nodes` values matching
`/^-\d/`. For every other flag a leading `-` really does start an option.

## What `--verify` claims

It compares the full projection before and after the tap, including nodes beyond the
tree listing limit.

A node with a testID is found again by that testID, and by occurrence for a repeated one.
Its text and its boolean `value` are compared, in `changedText` and `changedValue`.

A node with no testID is not found again: its text is a value, and the new value of one text
can be the old value of another. Such nodes are compared as a sequence, inside the nearest
tagged element that contains them. That element is `within` in the report.

| The nodes in one element  | The report                                                    |
| ------------------------- | ------------------------------------------------------------- |
| Same texts, same order    | Nothing, or the switches whose value changed                  |
| Same texts, another order | `reordered: true`                                             |
| Other texts               | The texts that are out of sequence, as additions and removals |

Thus a check mark that moves to another option names both options, and a quantity that
changes does not look like a row that moved (tests: "names the elements that a mark moved
between", "names the old and the new texts of").

`reordered: true` means that the same elements or texts are in a different order. Text output
says "Order changed: rows moved, or texts traded places.", because the two walks are the same
for both. The field does not say which node moved. An insertion or a removal alone is not a
reorder.

Limits of the comparison:

- Rows that carry their text on one repeated testID, or a testID made from their position,
  are the same elements after a sort, so a sort of them is reported as text changes.
- A sort of rows with no testID, together with another change in the same element, is
  reported as additions and removals.
- A switch with no testID is paired by the texts around it. When those texts change in the
  same tap, or when the switch is before its label and a row is removed, the report can name
  another switch as added, removed or changed. A switch with its own testID has no such limit.
- When one element has thousands of untagged nodes that differ, a text that only moved in it
  is not reported (test: "counts the changes of a list that is too long to align").
- When a testID holds a state, such as `card-open`, the new testID is a new element. Its
  content is reported as added, and the content of the old one as removed.

`changed: false` means that no element, text, switch value or row order changed. The
handler may still have changed another prop, such as `disabled`, made a network call, or
changed something outside this projection.

`--max-nodes` limits the number of diff entries shown and defaults to 20 for tap
verification. A size limit also applies to the reported details, and it grows with
`--max-nodes`. The entries shown are taken from each kind of change in turn. Text and JSON
report how many entries were omitted, and `changed` includes those entries.

Without `--verify`, the only claim is that the handler was called. Nothing reports an
effect it did not observe.

## What covers the app

The component tree is the same with a dialog in front of it. A report of the tree alone reads as the
screen that the user sees, and a tap that opened a dialog reads as a tap that did nothing.

Decision: `runtime:tree`, `runtime:tap`, `runtime:type` and `smoke` report what is in front of the
app as `coveredBy: { kind, title, message, buttons, reason, command }`. All keys are always present.

| `kind`           | What was read                                                                  | Who reads it                                         |
| ---------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------- |
| `error-overlay`  | LogBox shows an error. `message` is its first line.                            | All four commands, in the walk that they already do. |
| `native-dialog`  | The controller of the EAS session read a dialog. `title`, `message`, `buttons` | `runtime:tap --verify` and `smoke`, on `--eas`       |
| `app-not-active` | The app says that its state is not `active`. `reason` has the state.           | `runtime:tree`, `runtime:tap --verify`, `smoke`      |
| `unknown`        | None of these. `reason` says what this run asked, `command` says how to look.  |                                                      |

The rules, with the test that enforces each one:

- `unknown` never means "nothing". A sheet, a picker and the developer menu are in none of the reads
  (`screen-cover-test.ts`, "never says that nothing is in front of the app").
- An open sheet or popover of the app is not a dialog. On iOS, `agent-device alert get` also answers
  with one, and its JSON does not say what it saw. So `agent-device snapshot --raw --json` must also
  have the element of an alert: the type `Alert`, or a UIKit class that starts with
  `_UIAlertController`. The selector `role=alert` is not enough, because one of the two readers of
  the controller gives an alert the type `Group`. Without that element the cover is `unknown`, because
  a wrong `native-dialog` fails `smoke` for an app that works (`screen-cover-test.ts`, "a sheet of the
  app"). An app that is not active needs no such element: a sheet leaves the app active, and a dialog
  of the system is not in the elements of the app ("a permission dialog"). The snapshot gives new refs
  to the elements, so a ref from an earlier `snapshot` is not valid after it.
- LogBox is not the app. Its elements are never listed, matched or tapped. A toast of an error does
  not cover the app, so it is one row with its words in `--all` and in the diff of `--verify`
  (`logBox-test.ts`). A toast of a warning is no row, so a tap that only calls `console.warn` reports
  no change: the screen of the app is the same.
- `appMounted: false` says that React has no tree of the app: an uncaught render error removed it, or
  the app has not rendered yet. No report then blames React Navigation (`screen-cover-test.ts`).
- The exit code of the three `runtime:` commands does not change, because the handler was called or
  the tree was read. A cover stops a pass of `smoke`: the result is `inconclusive` (`22`), or `failed`
  when an error is in the window (`screen-cover-test.ts`, "stops a pass of smoke"). A run that ended
  its dev server, its device or its EAS session suggests the commands that start them again first.
- The next step of the report is the command that shows the dialog, with the command that presses a
  button (`screen-cover-test.ts`, "is named by a verified tap"). Exit 0 of `press` says only that the
  touch was sent, and the report says so. No command of this CLI presses one: the answer to a
  permission dialog is the user's ([[0008-guardrails]]).
- `title`, `message` and `buttons` come from the app or from the system, so they are fenced as
  untrusted (same test).
- The controller decides which words are the title and which are a button, and this CLI does not
  correct it. `agent-device` 0.22.21 gives no message on iOS. On Android it lists the title of
  `Alert.alert` as a button, because React Native makes that title focusable (`live-cloud-test.ts`).

A local simulator or emulator has no reader of a native dialog in this CLI, so a dialog there is
`unknown`, with the exact `agent-device alert get` command for that device.

Rejected:

- To run `agent-device` on a local device. It starts a daemon and installs a runner that the user did
  not ask for.
- To wrap the native alert module in the running app. It changes the app, and it misses each dialog
  that opened before this CLI connected.
- `passed` with a warning. A caller that reads the exit code would accept a screen that no user can
  use.

## A tap on a switch toggles it

A React Native `Switch` has no `onPress`. It has `onValueChange` and a boolean `value`,
and a real touch calls `onValueChange(!value)`. `runtime:tap` makes the same call. It
looks for its handler in this order:

1. `onPress` on a fiber of the group.
2. The switch: the deepest fiber of the group with an `onValueChange` function and a boolean
   `value`. A component around a `Switch` can take the same props and give its own callback
   other arguments, and a touch calls the function of the `Switch`. A function that takes
   the event of a native view is passed over. The search sees only fibers with the testID:
   when the `Switch` in a component does not have it, the tap calls the function of the
   component. A `Switch` with no `value` prop is one too: React Native shows it as off, and
   a touch calls `onValueChange(true)`.
3. `onPress` on an ancestor.

Rule 2 is before rule 3: a touch on a switch in a pressable row toggles the switch and
does not press the row. When a tap has a handler to call, `runtime:tree --testID` names
that handler. The `value` must be a boolean. A `Slider` has a number `value`,
and a `Picker` has none, so a tap has no argument to give them. They are refused as
`no-handler`. A disabled switch is refused like a disabled button.

The report names the call: `handler: "onValueChange"` and `toggledTo: <bool>`, which is
null for a press. The text starts with `Toggled <id>: called onValueChange(true)`. The
switch shows the new state only if the app passes it back as `value`, so `--verify` is
the proof: its `changedValue` names the switch, `false` before and `true` after.

The `no-handler` refusal of `runtime:tap` names a real touch through `agent-device`: `open
<app-id>` on the device this run read (`--udid` for a simulator, `--serial` for an
emulator, `eas simulator:exec` in front on an EAS session), which prints the screen with
its refs, then `press @eN --settle`. A bare `agent-device` command refuses when several
simulators are booted, so the device is named. It does not name `runtime:tree`: the agent
has usually read the tree already, so that line sends it back in a loop.

Tests: `tapSwitch-test.ts` (the search order and the shapes that are
refused), and `e2e/__tests__/runtime-interact-test.ts` "a tap on a switch" (the report,
the `--verify` diff and the refusal through the published bin).

## Honest limits

- This calls props, not touches. No press timing, no responder chain, no gesture
  recognition, no `onPressIn` / `onPressOut` pair, no native focus for a `TextInput`. A
  component that only works because of the responder system will not be exercised by it.
- An invisible button is still tapped. A button hidden behind a modal, scrolled off
  screen, or at zero opacity is indistinguishable from a visible one to this walk.
  §What covers the app names the covers that the report can name.
- The event is synthetic. A handler that reads a real touch's `pageX` gets zero.
- Nothing works on an app whose runtime has no CDP debugger ([[0005-runtime-loop-tools]]
  §Android). Same refusal as `runtime:eval`. A development build has a debugger.
- Release bundles install no DevTools hook, so they are not a runtime these commands
  claim. They need a dev server and a debugger connection to run at all.

A tap whose handler is on an ancestor has been read live (`handlerOn: "Text"` over an
`expo-router` `Link` chain) and never called live.

## Testing

- `expression-test.ts`. The real expressions, against fake fiber roots built from the
  spike's recorded payloads. The shallowest-handler rule, the non-contiguous group, and
  the element-match rule are each inverted in a scratch copy to confirm the suite
  catches them.
- `resolveOptions-test.ts`. Every flag, and the errors for the values that are not
  usable.
- `format-test.ts`. The untrusted fence, including a node whose text tries to close it.
  The per-reason explanations. The `--verify` diff.
- `interactAsync-test.ts`. The exit code for each outcome, the stable key set, and the
  two refusals told apart.
- `logBox-test.ts`. The LogBox root and the LogBox toasts, against the real expressions.
- `e2e/__tests__/screen-cover-test.ts`. Each `coveredBy` kind through the published bin, with the
  stub dev server and the stub `eas`.
- `e2e/__tests__/runtime-interact-test.ts`. The published bin against a stub dev server
  whose inspector socket answers `Runtime.evaluate`.
- Live coverage is the `runtime:tree` / `runtime:tap` / `runtime:type` rows of
  [[0022-live-tier]] §Coverage matrix.
