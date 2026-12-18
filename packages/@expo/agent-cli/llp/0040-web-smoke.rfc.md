# 0040: Web smoke checks

**Status:** Draft

**Systems:** web smoke (`src/smoke/web.ts`, `src/smoke/webBrowser.ts`), dev plan and install follow-ups

A server can answer Metro's health probe while it serves a broken route. Web smoke uses the same navigation to observe the route's HTML response, bundle requests and JavaScript errors. An HTTP-only check cannot observe execution in the browser, and a production export does not exercise the running development server.

| Contract                                                                                               | Evidence                 |
| ------------------------------------------------------------------------------------------------------ | ------------------------ |
| A non-success document, bundle or same-origin Wasm response fails the check.                           | `smoke-web-test.ts`      |
| Starting the page with a JavaScript error fails the check, even when HTTP succeeds.                    | `smoke-web-test.ts`      |
| A successful load returns the document status and the number of loaded scripts after the error window. | `smoke-web-test.ts`      |
| A typo in a known Router route fails before navigation.                                                | `smoke-web-test.ts`      |
| A script is counted after its transfer completes. A broken cross-origin script fails the check.        | `smoke-web-test.ts`      |
| A caller-specified server uses the caller's timeout for discovery.                                     | `smoke-web-test.ts`      |
| A cold check starts Metro on the requested port and releases it on exit.                               | `live-web-smoke-test.ts` |
| A plan that stops on a running web server names its local URL and gives a web check for the same port. | `start-test.ts`          |

The browser has a fresh profile for each check. A passing page with zero completed script transfers proves HTML delivery and a browser load. It gives no client bundle evidence. The error window starts after the route loads. The result covers the requested route and errors observed by its page during that navigation and window. It does not assert that every route works or that user interactions would succeed.

Chrome or Chromium runs locally, with its sandbox settings intact. The browser talks to Metro over the same HTTP origin a normal browser uses. Browser evidence comes from the Chrome DevTools Protocol. Metro discovery uses the same project and reachability checks as the runtime commands.
