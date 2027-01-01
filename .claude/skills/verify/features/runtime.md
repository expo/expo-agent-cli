# Runtime

A user reads and drives the running app from the terminal. `runtime:reload` puts the app on the code on disk, `runtime:tree` lists what is on screen, `runtime:tap` calls a handler by `testID`, `runtime:eval` evaluates JavaScript in the app, and `runtime:errors` reads what the app threw.

## Sub-features

- `runtime-reload` reloads the app and proves that it reconnected.
- `runtime-tree` lists the elements with a handler or a `testID`.
- `runtime-tree-all` lists labels, roles and text as well.
- `runtime-tap` calls the `onPress` of the element with a `testID`.
- `runtime-tap-switch` toggles the switch with a `testID`.
- `runtime-tap-missing` fails for a `testID` that no element has.
- `runtime-tap-cover` says that the error screen of React Native is in front of the app.
- `runtime-eval` prints the value of an expression in the app.
- `runtime-errors` reports the errors of a time window.

## How to get to it (user POV)

- Run `npx @expo/agent-cli runtime:reload` after an edit.
- Run `npx @expo/agent-cli runtime:tree`, with `--all` for text.
- Run `npx @expo/agent-cli runtime:tap <testID>`, with `--verify` for a before-and-after diff.
- Run `npx @expo/agent-cli runtime:eval '<expression>'`.
- Run `npx @expo/agent-cli runtime:errors`.
- Add `--ios` or `--android` to any of them to name the device.

## Driving it with verify.mjs

Preconditions:

- The baseline of [README.md](./README.md).
- [dev-server.md](./dev-server.md) `dev-start` and [navigate.md](./navigate.md) `navigate-open` are done for `$PF`. `runtime:tree --all --$PF` shows `EAS Example home`.

- **Interactive tree.** List what can be driven. Run `node $V run --label runtime-tree-$PF -- runtime:tree --$PF`. Exit code `0`. stderr has `Scoped to $PF:`, and the untrusted block on stdout has `testID=home-title`, `testID=counter-button  onPress`, `testID=counter-value` with `text="Count: 0"`, `testID=reminders-switch  onValueChange` with `value=false`, and `testID=explore-link  onPress`.
- **Full tree.** Read the text too. Run `node $V run --label runtime-tree-all-$PF -- runtime:tree --all --$PF`. Exit code `0`. stdout has `full projection` and `screen=index`.
- **Tap.** Call the handler and read the change. Run `node $V run --label runtime-tap-$PF -- runtime:tap counter-button --$PF --verify`. Exit code `0`. The untrusted block has `called onPress on Pressable` and `~ counter-value: "Count: 0" -> "Count: 1"`.
- **Second view.** Run `node $V run --until "Count: 1" -- runtime:tree --all --$PF`. It matches.
- **Toggle a switch.** Run `node $V run --label runtime-tap-switch-$PF -- runtime:tap reminders-switch --$PF --verify`. Exit code `0`. stdout has `Toggled reminders-switch: called onValueChange(true)`, and the untrusted block has `~ reminders-switch: value false -> true`.
- **Missing testID.** Tap an element that does not exist. Run `node $V run --label runtime-tap-missing-$PF -- runtime:tap nope --$PF`. Exit code `20`. stderr has `No element carrying the testID nope was found, so nothing was tapped`.
- **Cover.** Throw in a render. Run `node $V run -- navigate /covers --$PF`, then `node $V run --label runtime-tap-cover-$PF -- runtime:tap break-render --$PF --verify`. Exit code `0`. stdout has `Covered: LogBox, the error screen of React Native, is in front of the app`, and the untrusted block has `LogBox: ` and `Covers screen render failed`. Then run `node $V run -- runtime:reload --$PF` and `node $V run -- navigate / --$PF`.
- **Eval.** Evaluate an expression. Run `node $V run --label runtime-eval-$PF -- runtime:eval '1 + 1' --$PF`. Exit code `0`. stdout has `Result type: number.` and `2` in the untrusted block.
- **Edit.** In `APP/src/app/index.tsx`, replace `EAS Example home` with `Verify marker 42`.
- **Reload.** Put the app on the edit. Run `node $V run --label runtime-reload-$PF -- runtime:reload --$PF --json`. Exit code `0`. The object has `method: "dev-server"`.
- **Second view.** Run `node $V run --until "Verify marker 42" -- runtime:tree --all --$PF`. It matches, and the same output has `text="Count: 0"`. The tap left `Count: 1`, so the reset to `Count: 0` is the proof of the reload; the marker alone is not.
- **Errors.** Read the error window. Run `node $V run --label runtime-errors-$PF -- runtime:errors --$PF --json`. Exit code `0` on the healthy app.
- **Restore.** Run `git checkout -- apps/eas-example/src/app/index.tsx`, then `node $V run -- runtime:reload --$PF`, then `node $V run --until "EAS Example home" --timeout 240 -- runtime:tree --all --$PF`.

## Gotchas

- React Native can open LogBox up to one second after the error, so a run that does not have `Covered:` can be early: run `runtime:tree --$PF` again.
- No command finds a native alert on a local device. `runtime:tap open-alert --verify` there reports that it did not look for one, and prints the command that does.
- When a command after an Android reload is slow or killed, report the evidence file and run the cycle again.
- On the Android emulator, a reload can exceed the 8 seconds that `runtime:reload` waits for the app's dev-server connection to come back. The command then reports `method: "device"`: it stopped and relaunched the app. The exit code is still `0`, but the relaunch is a cold start. Record which method the proof saw. A proof of the dev-server reload needs `method: "dev-server"`.
- Seen on Android right after `dev-start`: the reload reported `method: "device"`, then `runtime:errors` exited `22` with `NO_APP_CONNECTED` and `runtime:tree` did not see the app for more than 4 minutes. A later `smoke` passed. On a settled emulator the same reload was `method: "dev-server"` in 2 seconds. Report the first result, then run the cycle again.
- On iOS, every reload reported `method: "dev-server"` in under one second.
- `runtime:tap` calls the prop. It does not touch the screen. `runtime:tap --verify` reports `no element, text, switch value or row order changed` for a handler that changes none of them.
- `runtime:eval` of an expression that throws exits `20` and prints the error in the untrusted block.
- `runtime:errors` reads a window that opens when the command starts. An error thrown before it is not there. Reproduce the error while a longer window listens: `--duration 4000`.
- The app resumes on the route it was launched with after a reload. Run `navigate` again when the recipe needs another screen.
