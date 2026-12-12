import type { WebSocket } from 'ws';

import { debugEvent } from './events';

/**
 * A request the runtime answered with a JSON-RPC error.
 *
 * The code is carried instead of being flattened into the message because callers branch on it:
 * "this runtime has no handler for the method" and "this runtime refused the call" need different
 * answers, and only the code tells them apart.
 */
export class CdpRequestError extends Error {
  readonly isCdpRequestError = true;

  constructor(
    message: string,
    public readonly rpcCode?: number
  ) {
    super(message);
    this.name = 'CdpRequestError';
  }
}

/** The app did not answer a request in time: it may still have acted on it. */
export class CdpTimeoutError extends Error {
  override name = 'CdpTimeoutError';
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message?: string; code?: number };
}

/** One debugger connection, with the request/response bookkeeping done. */
export interface CdpSession {
  sendAsync(method: string, params: object, timeoutMs: number): Promise<unknown>;
  /** The connection dropped or was closed: every request on it fails from now on. */
  readonly closed: boolean;
  close(): void;
}

/** Reject a request the app never answered, naming the caller's whole budget. */
function withDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  method: string,
  budgetMs: number = timeoutMs
): Promise<T> {
  let handle: NodeJS.Timeout;
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      handle = setTimeout(
        () =>
          reject(
            new CdpTimeoutError(
              `The app did not answer the ${method} request within ${budgetMs}ms. The JavaScript thread may be blocked, or the expression may still be pending. Try a smaller expression or a longer timeout.`
            )
          ),
        timeoutMs
      );
    }),
  ]).finally(() => clearTimeout(handle));
}

export function openCdpSession(
  ws: WebSocket,
  url: string,
  { signal, onEvent }: { signal?: AbortSignal; onEvent?: (method: string, params: unknown) => void }
): CdpSession {
  const pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: Error) => void }
  >();
  let nextId = 1;
  let closedWith: Error | null = null;

  const failAll = (error: Error) => {
    closedWith ??= error;
    for (const [, handlers] of pending) {
      handlers.reject(error);
    }
    pending.clear();
  };

  // Socket failures settle the handshake and are carried by closedWith, even before a request.
  const opened = new Promise<void>((resolve) => {
    ws.on('open', resolve);
    ws.on('error', (error) => {
      debugEvent('cdp_socket_error', { url, error: error.message });
      failAll(error);
      resolve();
    });
    ws.on('close', () => {
      signal?.removeEventListener('abort', abort);
      const error = new Error(
        'The debugger connection closed before the app answered the request.'
      );
      failAll(error);
      resolve();
    });
  });

  const abort = () => {
    failAll(signal?.reason ?? new Error('Debugger operation cancelled.'));
    ws.close();
  };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();

  ws.on('message', (data) => {
    debugEvent('cdp_message', { url, message: data.toString() });
    let message: CdpMessage;
    try {
      message = JSON.parse(data.toString());
    } catch (error) {
      failAll(error as Error);
      ws.close();
      return;
    }
    if (typeof message.method === 'string') {
      onEvent?.(message.method, message.params);
    }
    const handlers = message.id == null ? undefined : pending.get(message.id);
    if (!handlers) {
      return;
    }
    pending.delete(message.id!);
    if (message.error) {
      handlers.reject(
        new CdpRequestError(
          `The app rejected the evaluate request: ${message.error.message ?? 'unknown error'}`,
          message.error.code
        )
      );
      return;
    }
    handlers.resolve(message.result);
  });

  return {
    async sendAsync(method, params, timeoutMs) {
      if (closedWith) {
        throw closedWith;
      }
      // The open handshake counts against the caller's budget, so a dead socket does not wait
      // for a request that was never sent.
      const deadline = Date.now() + timeoutMs;
      await withDeadline(opened, timeoutMs, method);
      if (closedWith) throw closedWith;
      const id = nextId++;
      const answer = new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject });
      });
      ws.send(JSON.stringify({ id, method, params }));
      try {
        return await withDeadline(answer, Math.max(1, deadline - Date.now()), method, timeoutMs);
      } finally {
        pending.delete(id);
      }
    },
    get closed() {
      return closedWith != null;
    },
    close() {
      signal?.removeEventListener('abort', abort);
      failAll(new Error('The debugger connection was closed.'));
      ws.close();
    },
  };
}
