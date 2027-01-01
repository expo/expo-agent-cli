// @ref llp/0041-web-smoke.rfc.md
import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Protocol } from 'devtools-protocol';
import type { ProtocolMapping } from 'devtools-protocol/types/protocol-mapping';
import { WebSocket } from 'ws';

import { CdpClient, type CdpSession } from '../runtime/cdpClient';
import { stringifyCdpValue } from '../runtime/cdpFormat';
import { EMPTY_DEVICE_INVENTORY, READ_EVERY_TARGET } from '../runtime/targetSelection';
import { CommandError } from '../utils/errors';
import { killProcessTree, USE_PROCESS_GROUP } from '../utils/processGroup';

const POLL_MS = 50;
const MAX_ERRORS = 20;

export interface WebPageReport {
  /** The last document of the page, after redirects. */
  url: string;
  status: number | null;
  /** Scripts whose transfer completed. */
  scripts: number;
}

export interface WebPageCheck {
  page: WebPageReport;
  errors: string[];
}

export interface WebPageBudget {
  /** How long the browser gets to start, or `pageMs` when that is longer. */
  minStartMs: number;
  /** How long the page gets after that, with its window. */
  pageMs: number;
  /** How long the page is watched after it loads. */
  windowMs: number;
}

export function resolveChrome(): string {
  const configured = process.env.EXPO_AGENT_CLI_CHROME;
  const { PROGRAMFILES, LOCALAPPDATA, PATH = '' } = process.env;
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
  const candidates = configured
    ? [configured]
    : [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ...[PROGRAMFILES, process.env['ProgramFiles(x86)'], LOCALAPPDATA]
          .filter((directory) => directory != null)
          .map((directory) => join(directory, 'Google', 'Chrome', 'Application', 'chrome.exe')),
        ...PATH.split(delimiter)
          .filter(Boolean)
          .flatMap((directory) => names.map((name) => join(directory, name))),
      ];
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next installation.
    }
  }
  throw new CommandError(
    'CHROME_NOT_FOUND',
    configured
      ? `EXPO_AGENT_CLI_CHROME names ${configured}, which is not an executable file.`
      : 'Web smoke requires Chrome or Chromium. Install it or set EXPO_AGENT_CLI_CHROME to its executable path.'
  );
}

/** The document that the main frame shows. A redirect or a reload replaces the whole value. */
interface MainDocument {
  url: string;
  status: number;
  loaded: boolean;
}

/** A request that the check depends on. The check ignores the others, such as images. */
interface WatchedRequest {
  kind: 'document' | 'script' | 'wasm';
  url: string;
  /** The worker that sent the request. The page has no session of its own. */
  sessionId: string | undefined;
  response: { status: number; mimeType: string } | null;
  open: boolean;
}

type EventHandlers = {
  [Method in keyof ProtocolMapping.Events]?: (
    params: ProtocolMapping.Events[Method][0],
    sessionId?: string
  ) => void;
};

/** Metro serves Wasm as `/assets/?unstable_path=<file>`, and a page fetches a lazy bundle. */
function fileKind(url: string): 'script' | 'wasm' | null {
  const extension = /\.(wasm|bundle)(?:[?&#]|%3F|$)/i.exec(url)?.[1]?.toLowerCase();
  return extension === 'wasm' ? 'wasm' : extension ? 'script' : null;
}

function observePage(origin: string, mainFrameId: string) {
  const errors = new Map<string, string>();
  const requests = new Map<string, WatchedRequest>();
  let document: MainDocument | null = null;
  let activity = 0;
  let scripts = 0;

  const add = (error: string, key = error) => {
    if (errors.size < MAX_ERRORS) errors.set(key, error.slice(0, 2000));
  };

  const kindOf = (type: string | undefined, url: string, frameId?: string) => {
    if (type === 'Script') return 'script';
    if (type === 'Document') return frameId === mainFrameId ? 'document' : null;
    return new URL(url).origin === origin ? fileKind(url) : null;
  };

  // The report already has the HTTP error of such a request.
  const hasFailed = ({ response }: WatchedRequest) => response != null && response.status >= 400;

  const closeRequests = (isGone: (request: WatchedRequest, requestId: string) => boolean) => {
    for (const [requestId, request] of requests) {
      if (isGone(request, requestId)) request.open = false;
    }
  };

  const handlers: EventHandlers = {
    'Network.requestWillBeSent'({ requestId, type, frameId, request: { url } }, sessionId) {
      const kind = kindOf(type, url, frameId);
      if (!kind) return;
      activity++;
      requests.set(requestId, { kind, url, sessionId, response: null, open: true });
    },
    'Network.responseReceived'({ requestId, response: { url, status, mimeType } }) {
      const request = requests.get(requestId);
      if (!request) return;
      request.response = { status, mimeType };
      if (status >= 400) add(`HTTP ${status} ${url}`);
    },
    'Network.loadingFinished'({ requestId }) {
      const request = requests.get(requestId);
      if (!request) return;
      request.open = false;
      if (request.kind === 'script' && !hasFailed(request)) scripts++;
    },
    'Network.loadingFailed'({ requestId, errorText, blockedReason, canceled }) {
      const request = requests.get(requestId);
      if (!request) return;
      request.open = false;
      // A page that navigates away cancels what it still loads. A download or a link of another
      // app cancels the navigation, and the page stays.
      if (!canceled && !hasFailed(request)) add(`${errorText || blockedReason} ${request.url}`);
    },
    'Page.frameNavigated'({ frame: { id, loaderId, url }, type }) {
      const request = requests.get(loaderId);
      if (id !== mainFrameId || !request?.response) return;
      const { status, mimeType } = request.response;
      // A restored document does not load again.
      document = { url: request.url, status, loaded: type === 'BackForwardCacheRestore' };
      closeRequests((_, requestId) => requestId !== loaderId);
      if (status >= 400) return;
      if (new URL(url).origin !== origin) {
        add(`The route redirected to another origin: ${url}`);
      } else if (mimeType !== 'text/html') {
        add(`Expected HTML at ${url}, got ${mimeType}.`);
      }
    },
    // Not the `load` event: a page that opens an app link while it loads never gets one.
    'Page.frameStoppedLoading'({ frameId }) {
      if (document && frameId === mainFrameId) document.loaded = true;
    },
    'Target.detachedFromTarget'({ sessionId }) {
      closeRequests((request) => request.sessionId === sessionId);
    },
    'Inspector.targetCrashed'() {
      add('The browser page crashed.');
    },
    'Runtime.exceptionThrown'({ exceptionDetails }, sessionId) {
      const { exceptionId, exception, text } = exceptionDetails;
      const value = exception?.value === undefined ? '' : ` ${stringifyCdpValue(exception.value)}`;
      add(exception?.description ?? `${text}${value}`, `${sessionId} ${exceptionId}`);
    },
    // The page handled the rejection after all.
    'Runtime.exceptionRevoked'({ exceptionId }, sessionId) {
      errors.delete(`${sessionId} ${exceptionId}`);
    },
    // An Error object fails the check and plain text does not, as in native smoke.
    'Runtime.consoleAPICalled'({ type, args }) {
      const error = args.find((arg) => arg.subtype === 'error');
      if (type === 'error' && error) add(error.description ?? 'Error');
    },
  };

  return {
    add,
    onEvent(method: string, params: unknown, sessionId?: string) {
      handlers[method as keyof EventHandlers]?.(params as never, sessionId);
    },
    get errors() {
      return [...new Set(errors.values())];
    },
    /** The page loaded, and nothing that the check depends on is on its way. */
    get settled() {
      return !!document?.loaded && ![...requests.values()].some(({ open }) => open);
    },
    /** Grows with each request that the check depends on. */
    get activity() {
      return activity;
    },
    get report(): WebPageReport | null {
      return document && { url: document.url, status: document.status, scripts };
    },
  };
}

/** Workers start paused, so their first exception and request are observed too. */
const ATTACH_WORKERS = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [{ type: 'worker' }],
} satisfies Protocol.Target.SetAutoAttachRequest;

async function observeWorkerAsync(session: CdpSession, sessionId: string, timeoutMs: number) {
  const send = (method: string, params: object = {}) =>
    session.sendAsync(method, params, timeoutMs, sessionId);
  try {
    await Promise.all([
      send('Runtime.enable'),
      send('Network.enable'),
      send('Target.setAutoAttach', ATTACH_WORKERS),
    ]);
    await send('Runtime.runIfWaitingForDebugger');
  } catch {
    // The worker ended before it answered. Its page is still observed.
  }
}

/** The browser was ready, and the page did not load and answer in its time. */
export class PageTimeoutError extends Error {}

/** One limit at a time: the start of the browser, and then the page. */
function createClock() {
  const expired = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  return {
    signal: expired.signal,
    restart(ms: number, error: Error) {
      clearTimeout(timer);
      timer = setTimeout(() => expired.abort(error), ms);
    },
    stop: () => clearTimeout(timer),
  };
}

async function inspectPageAsync(
  browserUrl: string,
  url: URL,
  { windowMs, answerMs }: { windowMs: number; answerMs: number },
  onBrowserReady: () => void,
  signal: AbortSignal
): Promise<WebPageCheck> {
  let observed: ReturnType<typeof observePage> | undefined;
  const session = await new CdpClient({
    metroUrl: browserUrl,
    targetSelector: async (targets) => targets.find(({ type }) => type === 'page') ?? null,
    targetSelection: READ_EVERY_TARGET,
    deviceInventory: EMPTY_DEVICE_INVENTORY,
    targetRetryMs: answerMs,
    // Chrome refuses a debugger connection that has an Origin header.
    createWebSocket: (socketUrl) => new WebSocket(socketUrl),
    signal,
    onEvent(method, params, sessionId) {
      if (method === 'Target.attachedToTarget') {
        const { sessionId: worker } = params as Protocol.Target.AttachedToTargetEvent;
        void observeWorkerAsync(session, worker, answerMs);
      } else if (method === 'Page.javascriptDialogOpening') {
        // An open dialog stops the scripts of the page.
        void send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
      } else {
        observed?.onEvent(method, params, sessionId);
      }
    },
  }).openSessionAsync();
  const send = (method: string, params: object = {}) => session.sendAsync(method, params, answerMs);

  try {
    const { frameTree } = (await send('Page.getFrameTree')) as Protocol.Page.GetFrameTreeResponse;
    const page = observePage(url.origin, frameTree.frame.id);
    observed = page;
    await Promise.all([
      ...['Page.enable', 'Network.enable', 'Runtime.enable', 'Inspector.enable'].map((method) =>
        send(method)
      ),
      send('Target.setAutoAttach', ATTACH_WORKERS),
    ]);
    onBrowserReady();

    const { errorText } = (await send('Page.navigate', {
      url: url.href,
    })) as Protocol.Page.NavigateResponse;
    if (errorText && !page.errors.length) page.add(`${errorText} ${url.href}`);

    // The window restarts after a late document or script, because that code can still throw.
    let activity: number;
    do {
      while (!page.errors.length && !page.settled) await delay(POLL_MS, null, { signal });
      activity = page.activity;
      await delay(windowMs, null, { signal });
      // A page in an endless loop sends no events, so no error is not enough.
      if (!page.errors.length) await send('Runtime.evaluate', { expression: '1' });
    } while (!page.errors.length && !(page.settled && page.activity === activity));
    if (session.closed) throw new Error('The browser disconnected before the check completed.');
    return {
      page: page.report ?? { url: url.href, status: null, scripts: 0 },
      errors: page.errors,
    };
  } finally {
    session.close();
  }
}

async function browserUrlAsync(profile: string, signal: AbortSignal): Promise<string> {
  for (;;) {
    const file = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
    const port = /^\d+(?=\n)/.exec(file)?.[0];
    if (port) return `http://127.0.0.1:${port}`;
    await delay(POLL_MS, null, { signal });
  }
}

/** Load `url` in a headless browser with a new profile. Rejects when the browser gives no answer. */
export async function checkBrowserPageAsync(
  chrome: string,
  url: URL,
  budget: WebPageBudget,
  signal: AbortSignal
): Promise<WebPageCheck> {
  const profile = await mkdtemp(join(tmpdir(), 'expo-smoke-chrome-'));
  try {
    return await runBrowserAsync(chrome, profile, url, budget, signal);
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function runBrowserAsync(
  chrome: string,
  profile: string,
  url: URL,
  budget: WebPageBudget,
  signal: AbortSignal
): Promise<WebPageCheck> {
  const child = spawn(
    chrome,
    [
      '--headless',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--disable-background-networking',
      // A network request waits for the macOS keychain, which can stay silent. Other systems ignore it.
      '--use-mock-keychain',
      'about:blank',
    ],
    { detached: USE_PROCESS_GROUP, stdio: ['ignore', 'ignore', 'pipe'] }
  );
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr = `${stderr}${chunk}`.slice(-2000)));
  const gone = new AbortController();
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  child.once('error', (error) => gone.abort(error));
  child.once('close', (code) =>
    gone.abort(new Error(`Headless Chrome exited (${code}). ${stderr.trim()}`.trim()))
  );
  const { minStartMs, pageMs, windowMs } = budget;
  const startMs = Math.max(minStartMs, pageMs);
  const clock = createClock();
  clock.restart(
    startMs,
    new Error(
      `Chrome did not start and answer within ${startMs}ms. A --timeout above that gives it more time.`
    )
  );
  const startPageClock = () =>
    clock.restart(
      pageMs,
      new PageTimeoutError(
        `The page did not load and answer within ${pageMs}ms (--timeout and --window).`
      )
    );
  const running = AbortSignal.any([signal, gone.signal, clock.signal]);
  try {
    const browserUrl = await browserUrlAsync(profile, running);
    // The clock ends each wait first, and its error names the part that was slow.
    const waits = { windowMs, answerMs: startMs + 1000 };
    return await inspectPageAsync(browserUrl, url, waits, startPageClock, running);
  } catch (error) {
    throw running.aborted ? running.reason : error;
  } finally {
    clock.stop();
    killProcessTree(child, 'SIGKILL');
    await closed;
  }
}
