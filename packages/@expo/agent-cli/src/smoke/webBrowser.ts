// @ref llp/0041-web-smoke.rfc.md
import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Protocol } from 'devtools-protocol';
import type { ProtocolMapping } from 'devtools-protocol/types/protocol-mapping';
import { WebSocket } from 'ws';

import { CdpClient, type CdpSession } from '../runtime/cdpClient';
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
      return candidate;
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

/** The document in the main frame. A redirect or a reload replaces the whole value. */
interface MainDocument {
  loaderId: string;
  url: string;
  status: number | null;
  loaded: boolean;
}

/** A request that the check depends on. The check ignores the others, such as images. */
interface WatchedRequest {
  kind: 'document' | 'script' | 'wasm';
  url: string;
  ok: boolean;
}

type EventHandlers = {
  [Method in keyof ProtocolMapping.Events]?: (params: ProtocolMapping.Events[Method][0]) => void;
};

function observePage(origin: string, mainFrameId: string) {
  const errors = new Set<string>();
  const requests = new Map<string, WatchedRequest>();
  let document: MainDocument | null = null;
  let scripts = 0;

  const add = (error: string) => {
    if (errors.size < MAX_ERRORS) errors.add(error.slice(0, 2000));
  };

  const kindOf = (type: string | undefined, url: string, frameId?: string) => {
    if (type === 'Script') return 'script';
    if (type === 'Document') return frameId === mainFrameId ? 'document' : null;
    const { origin: requestOrigin, pathname } = new URL(url);
    return requestOrigin === origin && pathname.endsWith('.wasm') ? 'wasm' : null;
  };

  const handlers: EventHandlers = {
    'Network.requestWillBeSent'({ requestId, loaderId, type, frameId, request: { url } }) {
      const kind = kindOf(type, url, frameId);
      if (!kind) return;
      requests.set(requestId, { kind, url, ok: false });
      if (kind === 'document') document = { loaderId, url, status: null, loaded: false };
    },
    'Network.responseReceived'({ requestId, response: { url, status, mimeType } }) {
      const request = requests.get(requestId);
      if (!request) return;
      request.ok = status < 400;
      if (request.kind === 'document' && document) document.status = status;
      if (!request.ok) {
        add(`HTTP ${status} ${url}`);
      } else if (request.kind === 'document' && new URL(url).origin !== origin) {
        add(`The route redirected to another origin: ${url}`);
      } else if (request.kind === 'document' && mimeType !== 'text/html') {
        add(`Expected HTML at ${url}, got ${mimeType}.`);
      }
    },
    'Network.loadingFinished'({ requestId }) {
      const request = requests.get(requestId);
      if (request?.kind === 'script' && request.ok) scripts++;
    },
    'Network.loadingFailed'({ requestId, errorText, canceled }) {
      const request = requests.get(requestId);
      // A page that navigates away cancels what it still loads.
      if (request && !canceled) add(`${errorText} ${request.url}`);
    },
    'Page.lifecycleEvent'({ name, loaderId }) {
      if (name === 'load' && document?.loaderId === loaderId) document.loaded = true;
    },
    'Inspector.targetCrashed'() {
      add('The browser page crashed.');
    },
    'Runtime.exceptionThrown'({ exceptionDetails: { exception, text } }) {
      add(exception?.description ?? text);
    },
    // An Error object fails the check and plain text does not, as in native smoke.
    'Runtime.consoleAPICalled'({ type, args }) {
      const error = args.find((arg) => arg.subtype === 'error');
      if (type === 'error' && error) add(error.description ?? 'Error');
    },
  };

  return {
    add,
    errors,
    onEvent(method: string, params: unknown) {
      handlers[method as keyof EventHandlers]?.(params as never);
    },
    get document() {
      return document;
    },
    get scripts() {
      return scripts;
    },
  };
}

/** Workers start paused, so their first exception and request are observed too. */
async function observeWorkerAsync(session: CdpSession, sessionId: string, timeoutMs: number) {
  const send = (method: string) => session.sendAsync(method, {}, timeoutMs, sessionId);
  try {
    await Promise.all([send('Runtime.enable'), send('Network.enable')]);
    await send('Runtime.runIfWaitingForDebugger');
  } catch {
    // The worker ended before it answered. Its page is still observed.
  }
}

async function inspectPageAsync(
  browserUrl: string,
  url: URL,
  { windowMs, timeoutMs }: { windowMs: number; timeoutMs: number },
  signal: AbortSignal
): Promise<WebPageCheck> {
  let observed: ReturnType<typeof observePage> | undefined;
  const session = await new CdpClient({
    metroUrl: browserUrl,
    targetSelector: async (targets) => targets.find(({ type }) => type === 'page') ?? null,
    targetSelection: READ_EVERY_TARGET,
    deviceInventory: EMPTY_DEVICE_INVENTORY,
    targetRetryMs: 5000,
    // Chrome refuses a debugger connection that has an Origin header.
    createWebSocket: (socketUrl) => new WebSocket(socketUrl),
    signal,
    onEvent(method, params) {
      if (method === 'Target.attachedToTarget') {
        const { sessionId } = params as Protocol.Target.AttachedToTargetEvent;
        void observeWorkerAsync(session, sessionId, timeoutMs);
      } else {
        observed?.onEvent(method, params);
      }
    },
  }).openSessionAsync();
  const send = (method: string, params: object = {}) =>
    session.sendAsync(method, params, timeoutMs);

  try {
    const { frameTree } = (await send('Page.getFrameTree')) as Protocol.Page.GetFrameTreeResponse;
    const page = observePage(url.origin, frameTree.frame.id);
    observed = page;
    await Promise.all([
      ...['Page.enable', 'Network.enable', 'Runtime.enable', 'Inspector.enable'].map((method) =>
        send(method)
      ),
      send('Page.setLifecycleEventsEnabled', { enabled: true }),
      send('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
        filter: [{ type: 'worker' }],
      }),
    ]);

    const { errorText } = (await send('Page.navigate', {
      url: url.href,
    })) as Protocol.Page.NavigateResponse;
    if (errorText && !page.errors.size) page.add(`${errorText} ${url.href}`);

    // Each document that the page navigates to gets the whole window.
    let watched: MainDocument | null;
    do {
      while (!page.errors.size && !page.document?.loaded) await delay(POLL_MS, null, { signal });
      watched = page.document;
      if (!page.errors.size) await delay(windowMs, null, { signal });
    } while (!page.errors.size && page.document !== watched);
    if (session.closed) throw new Error('The browser disconnected before the check completed.');
    const { document } = page;
    return {
      page: {
        url: document?.url ?? url.href,
        status: document?.status ?? null,
        scripts: page.scripts,
      },
      errors: [...page.errors],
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
  options: { windowMs: number; timeoutMs: number },
  signal: AbortSignal
): Promise<WebPageCheck> {
  const profile = await mkdtemp(join(tmpdir(), 'expo-smoke-chrome-'));
  const child = spawn(
    chrome,
    [
      '--headless',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--disable-background-networking',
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
  try {
    const running = AbortSignal.any([signal, gone.signal]);
    try {
      return await inspectPageAsync(await browserUrlAsync(profile, running), url, options, running);
    } catch (error) {
      throw running.aborted ? running.reason : error;
    }
  } finally {
    killProcessTree(child, 'SIGKILL');
    await closed;
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
