// @ref llp/0040-web-smoke.rfc.md
import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';

import { openCdpSession } from '../runtime/cdpSession';
import { CommandError } from '../utils/errors';
import { killProcessTree, USE_PROCESS_GROUP } from '../utils/processGroup';

export function resolveChrome(): string {
  const configured = process.env.EXPO_AGENT_CLI_CHROME;
  const candidates = configured
    ? [configured]
    : [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ...[process.env.PROGRAMFILES, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
          .filter((directory) => directory != null)
          .map((directory) => join(directory, 'Google', 'Chrome', 'Application', 'chrome.exe')),
        ...(process.env.PATH ?? '')
          .split(delimiter)
          .filter(Boolean)
          .flatMap((directory) =>
            [
              'google-chrome',
              'google-chrome-stable',
              'chromium',
              'chromium-browser',
              'chrome.exe',
            ].map((name) => join(directory, name))
          ),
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
    'Web smoke requires Chrome or Chromium. Install it or set EXPO_AGENT_CLI_CHROME to its executable path.'
  );
}

async function browserOriginAsync(profile: string, signal: AbortSignal) {
  while (true) {
    signal.throwIfAborted();
    try {
      const [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n');
      if (port && /^\d+$/.test(port)) return `http://127.0.0.1:${port}`;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    await delay(50, undefined, { signal });
  }
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? { ...value } : {};
}

async function pageSocketAsync(origin: string, signal: AbortSignal): Promise<string> {
  const response = await fetch(`${origin}/json/list`, { signal });
  const targets: unknown = await response.json();
  if (Array.isArray(targets)) {
    for (const target of targets) {
      const page = object(target);
      if (page.type === 'page' && typeof page.webSocketDebuggerUrl === 'string') {
        return page.webSocketDebuggerUrl;
      }
    }
  }
  throw new Error('Headless Chrome did not expose a page.');
}

function isId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0;
}

function trackRequests(origin: string, add: (error: string) => void) {
  const pending = new Map<string, { url: string; script: boolean; success: boolean }>();
  let scripts = 0;
  return {
    get scripts() {
      return scripts;
    },
    onEvent(method: string, params: Record<string, unknown>) {
      const { requestId } = params;
      if (!isId(requestId)) return;
      if (method === 'Network.requestWillBeSent') {
        const { url } = object(params.request);
        if (typeof url === 'string' && (params.type === 'Script' || url.startsWith(`${origin}/`))) {
          pending.set(requestId, { url, script: params.type === 'Script', success: false });
        }
      }
      if (method === 'Network.responseReceived') {
        const { status, url } = object(params.response);
        if (typeof status !== 'number' || typeof url !== 'string') return;
        const script = params.type === 'Script';
        if (script) pending.set(requestId, { url, script, success: status >= 200 && status < 400 });
        if (
          status >= 400 &&
          (script || (url.startsWith(`${origin}/`) && new URL(url).pathname.endsWith('.wasm')))
        ) {
          add(`HTTP ${status} ${url}`);
        }
      }
      if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
        const request = pending.get(requestId);
        pending.delete(requestId);
        if (!request) return;
        if (method === 'Network.loadingFinished' && request.script && request.success) scripts++;
        if (method === 'Network.loadingFailed' && (!params.canceled || request.script)) {
          add(`${String(params.errorText)} ${request.url}`);
        }
      }
    },
  };
}

function observePage(origin: string) {
  const errors = new Set<string>();
  const loaded = new Set<string>();
  const documents = new Map<string, { status: number; url: string; mimeType: unknown }>();
  const add = (error: string) => {
    if (errors.size < 20) errors.add(error.slice(0, 2000));
  };
  const requests = trackRequests(origin, add);
  return {
    add,
    errors,
    loaded,
    documents,
    get scripts() {
      return requests.scripts;
    },
    onEvent(method: string, value: unknown) {
      const params = object(value);
      requests.onEvent(method, params);
      const { loaderId } = params;
      if (method === 'Page.lifecycleEvent' && params.name === 'load' && isId(loaderId)) {
        loaded.add(loaderId);
      }
      if (method === 'Inspector.targetCrashed') add('The browser page crashed.');
      if (method === 'Runtime.exceptionThrown') {
        const details = object(params.exceptionDetails);
        add(
          String(
            object(details.exception).description ?? details.text ?? 'Uncaught JavaScript exception'
          )
        );
      }
      if (
        method === 'Runtime.consoleAPICalled' &&
        params.type === 'error' &&
        Array.isArray(params.args)
      ) {
        add(
          params.args
            .map((arg) => {
              const entry = object(arg);
              return String(entry.description ?? entry.value ?? 'Browser console error');
            })
            .join(' ')
        );
      }
      if (
        method === 'Network.responseReceived' &&
        params.type === 'Document' &&
        isId(loaderId) &&
        isId(params.requestId)
      ) {
        const { status, url, mimeType } = object(params.response);
        if (typeof status === 'number' && typeof url === 'string') {
          documents.set(loaderId, { status, url, mimeType });
        }
      }
    },
  };
}

async function inspectPageAsync(socket: string, url: URL, windowMs: number, signal: AbortSignal) {
  const observed = observePage(url.origin);
  const session = openCdpSession(new WebSocket(socket), socket, {
    signal,
    onEvent: observed.onEvent,
  });
  try {
    await Promise.all(
      ['Page.enable', 'Network.enable', 'Runtime.enable', 'Inspector.enable'].map((method) =>
        session.sendAsync(method, {}, 5000)
      )
    );
    await session.sendAsync('Page.setLifecycleEventsEnabled', { enabled: true }, 5000);
    const navigation = object(
      await session.sendAsync('Page.navigate', { url: url.href }, 2147483647)
    );
    if (navigation.errorText) observed.add(String(navigation.errorText));
    const loaderId = navigation.loaderId;
    if (!isId(loaderId) && !observed.errors.size)
      observed.add('The browser did not identify a document navigation.');
    while (isId(loaderId) && !observed.errors.size && !observed.loaded.has(loaderId)) {
      if (session.closed) throw new Error('The browser disconnected during navigation.');
      await delay(50, undefined, { signal });
    }
    const document = isId(loaderId) ? observed.documents.get(loaderId) : undefined;
    if (!document) observed.add('The browser did not receive a page response.');
    else if (document.status >= 400) observed.add(`HTTP ${document.status} ${document.url}`);
    else if (document.mimeType !== 'text/html')
      observed.add(`Expected HTML at ${document.url}, got ${String(document.mimeType)}.`);
    else if (new URL(document.url).origin !== url.origin)
      observed.add(`The route redirected to another origin: ${document.url}`);
    if (!observed.errors.size) await delay(windowMs, undefined, { signal });
    if (session.closed) observed.add('The browser disconnected before the check completed.');
    return {
      url: document?.url ?? url.href,
      status: document?.status ?? null,
      scripts: observed.scripts,
      errors: [...observed.errors],
    };
  } finally {
    session.close();
  }
}

export async function checkBrowserPageAsync(
  chrome: string,
  url: URL,
  windowMs: number,
  signal: AbortSignal
) {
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
    { detached: USE_PROCESS_GROUP, stdio: 'ignore' }
  );
  const gone = new AbortController();
  const closed = new Promise<void>((resolve) => child.once('close', resolve));
  child.once('error', (error) => gone.abort(error));
  child.once('exit', (code) => gone.abort(new Error(`Headless Chrome exited (${code}).`)));
  try {
    const browserSignal = AbortSignal.any([signal, gone.signal]);
    const origin = await browserOriginAsync(profile, browserSignal);
    const socket = await pageSocketAsync(origin, browserSignal);
    return await inspectPageAsync(socket, url, windowMs, browserSignal);
  } finally {
    killProcessTree(child, 'SIGKILL');
    await closed;
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
