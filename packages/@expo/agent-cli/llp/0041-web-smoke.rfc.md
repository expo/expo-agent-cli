# 0041: Web smoke checks

**Status:** Draft

**Systems:** web smoke (`src/smoke/web.ts`, `src/smoke/webBrowser.ts`), the running-server follow-up of `dev --web --plan`, the `expo-sqlite` follow-up of `install`

A dev server can answer Metro's health probe while it serves a broken web app: a server render that fails, a bundle that does not compile, or a script that throws. `status` shows none of these. `smoke --web` loads one route in a headless Chrome or Chromium with a new profile, and fails on what that browser saw.

Rejected: HTTP requests with no browser. An HTTP 200 with a loaded script can still throw, for example when the `expo-sqlite` worker has not loaded. Rejected: an export. It does not test the server that the user develops on.

| Contract                                                                                                                                                                                                       | Test                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| An HTTP error of the document, of a script, or of a same-origin Wasm file fails the check. So does a transfer of one of these that does not complete. A lazy bundle that Metro serves is a script.             | `smoke-web-test.ts`               |
| An uncaught error of the page or of a dedicated worker fails the check. So does a logged `Error`. Logged text does not, as in native smoke. A rejection that the page handles before the window ends does not. | `smoke-web-test.ts`               |
| The check follows the page through redirects. The error window starts when no document, script or Wasm file is on its way, and restarts after each later one.                                                  | `smoke-web-test.ts`               |
| A page that ends on another origin, or that is not HTML, fails the check: the check then has no page of this project to read. A download or a link of another app keeps the page.                              | `smoke-web-test.ts`               |
| The check closes the dialogs of the page, because an open dialog stops its scripts.                                                                                                                            | `smoke-web-test.ts`               |
| A page that does not finish loading in `--timeout` plus `--window`, or a browser that stops, is inconclusive (exit 22). An interrupted run stops its browser.                                                  | `smoke-web-test.ts`               |
| A route that the project does not have is refused before the browser starts.                                                                                                                                   | `smoke-web-test.ts`               |
| A named server of another project fails the check. So does a server that cannot start. The follow-up names the next command.                                                                                   | `smoke-web-test.ts`               |
| A run with no dev server starts one, opens no browser window of the user, and leaves the server running. Runs at the same time share one server.                                                               | `smoke-web-test.ts`               |
| A follow-up of a `--web` run names `smoke --web`, also when the bundler is ready. A plan that stops on a running web server names its URL too.                                                                 | `start-test.ts`, `detach-test.ts` |

## A started server stays up

Native smoke stops the dev server that it started ([[0005-runtime-loop-tools]] §The run brings its own environment). Web smoke does not. A second run finds the server through the project's lock, and nothing records that this run uses it. A stop by the first run then breaks the second one with a refused connection.

Rejected: a count of the users of a server. Each command that reads a server must then register and must survive a kill. Rejected: no start at all, because the caller must then leave its loop for one command.

The report says `started: true` and its follow-up names `dev:stop`. The start has the budget of `dev --detach`. `--timeout` covers the page.

## What a pass does not say

A pass covers one route, its load and its error window. It does not cover other routes or interactions, and it does not read shared workers or service workers. A pass with zero scripts says only that the HTML loaded. An empty page can pass.
