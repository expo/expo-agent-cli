// @ref llp/0040-web-smoke.rfc.md
import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';

import { CdpClient } from '../runtime/cdpClient';
import { READ_EVERY_TARGET } from '../runtime/targetSelection';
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

function observePage(origin: string) {
  const errors = new Set<string>();
  const loaded = new Set<unknown>();
  const documents = new Map<unknown, { status: number; url: string; mimeType: unknown }>();
  const requests = new Map<unknown, string>();
  let scripts = 0;
  const add = (error: string) => {
    if (errors.size < 20) errors.add(error.slice(0, 2000));
  };
  return {
    add,
    errors,
    loaded,
    documents,
    get scripts() {
      return scripts;
    },
    onEvent(method: string, value: unknown) {
      const params = object(value);
      if (method === 'Page.lifecycleEvent' && params.name === 'load') loaded.add(params.loaderId);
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
      if (method === 'Network.requestWillBeSent') {
        const url = object(params.request).url;
        if (typeof url === 'string' && url.startsWith(`${origin}/`))
          requests.set(params.requestId, url);
      }
      if (method === 'Network.loadingFailed') {
        const url = requests.get(params.requestId);
        if (url && !params.canceled) add(`${String(params.errorText)} ${url}`);
      }
      if (method === 'Network.responseReceived') {
        const { status, url, mimeType } = object(params.response);
        if (typeof status !== 'number' || typeof url !== 'string') return;
        if (params.type === 'Document') documents.set(params.loaderId, { status, url, mimeType });
        if (params.type === 'Script' && status < 400) scripts++;
        if (
          status >= 400 &&
          (params.type === 'Script' ||
            (url.startsWith(`${origin}/`) && /\\.wasm(?:[?#]|$)/.test(url)))
        ) {
          add(`HTTP ${status} ${url}`);
        }
      }
    },
  };
}

async function inspectPageAsync(socket: string, url: URL, windowMs: number, signal: AbortSignal) {
  const observed = observePage(url.origin);
  const cdp = new CdpClient({
    selectedTarget: {
      id: '',
      type: 'page',
      title: '',
      description: '',
      appId: '',
      deviceName: '',
      devtoolsFrontendUrl: '',
      webSocketDebuggerUrl: socket,
    },
    targetSelection: READ_EVERY_TARGET,
    createWebSocket: (address) => new WebSocket(address),
    signal,
    onEvent: observed.onEvent,
  });
  const session = await cdp.openSessionAsync();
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
    while (!observed.errors.size && !observed.loaded.has(navigation.loaderId)) {
      if (session.closed) throw new Error('The browser disconnected during navigation.');
      await delay(50, undefined, { signal });
    }
    const document = observed.documents.get(navigation.loaderId);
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
