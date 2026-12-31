// @ref llp/0041-web-smoke.rfc.md
import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? { ...value } : {};
}

/** The document in the main frame. A redirect or a reload replaces the whole value. */
interface MainDocument {
  loaderId: unknown;
  url: string;
  status: number | null;
  loaded: boolean;
}

function observePage(origin: string, mainFrameId: unknown) {
  const errors = new Set<string>();
  const requests = new Map<unknown, { url: string; scriptOk: boolean }>();
  let document: MainDocument | null = null;
  let scripts = 0;

  const add = (error: string) => {
    if (errors.size < MAX_ERRORS) errors.add(error.slice(0, 2000));
  };

  const onResponse = (params: Record<string, unknown>) => {
    const { url, status, mimeType } = record(params.response);
    if (typeof url !== 'string' || typeof status !== 'number') return;
    const isScript = params.type === 'Script';
    const isMain = params.type === 'Document' && params.frameId === mainFrameId;
    const { origin: responseOrigin, pathname } = new URL(url);
    if (isMain && document) Object.assign(document, { url, status });
    if (status >= 400) {
      if (isMain || isScript || (responseOrigin === origin && pathname.endsWith('.wasm'))) {
        add(`HTTP ${status} ${url}`);
      }
    } else if (isMain && responseOrigin !== origin) {
      add(`The route redirected to another origin: ${url}`);
    } else if (isMain && mimeType !== 'text/html') {
      add(`Expected HTML at ${url}, got ${String(mimeType)}.`);
    }
    const request = requests.get(params.requestId);
    if (request) request.scriptOk = isScript && status < 400;
  };

  const onEvent = (method: string, value: unknown) => {
    const params = record(value);
    switch (method) {
      case 'Network.requestWillBeSent': {
        const url = String(record(params.request).url);
        requests.set(params.requestId, { url, scriptOk: false });
        if (params.type === 'Document' && params.frameId === mainFrameId) {
          document = { loaderId: params.loaderId, url, status: null, loaded: false };
        }
        return;
      }
      case 'Network.responseReceived':
        return onResponse(params);
      case 'Network.loadingFinished':
        if (requests.get(params.requestId)?.scriptOk) scripts++;
        return;
      case 'Network.loadingFailed': {
        const url = requests.get(params.requestId)?.url ?? '';
        // A page that navigates away cancels what it still loads.
        if (!params.canceled && (params.type === 'Script' || url.startsWith(`${origin}/`))) {
          add(`${String(params.errorText)} ${url}`);
        }
        return;
      }
      case 'Page.lifecycleEvent':
        if (params.name === 'load' && document?.loaderId === params.loaderId) {
          document!.loaded = true;
        }
        return;
      case 'Inspector.targetCrashed':
        return add('The browser page crashed.');
      case 'Runtime.exceptionThrown': {
        const { exception, text } = record(params.exceptionDetails);
        return add(String(record(exception).description ?? text));
      }
      case 'Runtime.consoleAPICalled': {
        // An Error object fails the check and plain text does not, as in native smoke.
        const args = Array.isArray(params.args) ? params.args.map(record) : [];
        const error = args.find((arg) => arg.subtype === 'error');
        if (params.type === 'error' && error) add(String(error.description));
      }
    }
  };

  return {
    add,
    errors,
    onEvent,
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
): Promise<WebPageReport> {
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
      const { sessionId, targetInfo } = record(params);
      if (method === 'Target.attachedToTarget' && typeof sessionId === 'string') {
        if (record(targetInfo).type === 'worker') {
          void observeWorkerAsync(session, sessionId, timeoutMs);
        }
        return;
      }
      observed?.onEvent(method, params);
    },
  }).openSessionAsync();
  const send = (method: string, params: object = {}) =>
    session.sendAsync(method, params, timeoutMs);

  try {
    const { frameTree } = record(await send('Page.getFrameTree'));
    const page = observePage(url.origin, record(record(frameTree).frame).id);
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

    const { errorText } = record(await send('Page.navigate', { url: url.href }));
    if (errorText && !page.errors.size) page.add(`${String(errorText)} ${url.href}`);

    // Each document that the page navigates to gets the whole window.
    let watched: MainDocument | null;
    do {
      while (!page.errors.size && !page.document?.loaded) await delay(POLL_MS, null, { signal });
      watched = page.document;
      if (!page.errors.size) await delay(windowMs, null, { signal });
    } while (!page.errors.size && page.document !== watched);
    if (session.closed) throw new Error('The browser disconnected before the check completed.');
    return {
      url: page.document?.url ?? url.href,
      status: page.document?.status ?? null,
      scripts: page.scripts,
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
): Promise<WebPageReport> {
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
