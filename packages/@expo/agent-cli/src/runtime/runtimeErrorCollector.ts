// @ref llp/0005-runtime-loop-tools.rfc.md
// Collects runtime errors the app reports over the debugger protocol during a time window.
//
// Both sources are captured on purpose: React Native delivers some uncaught errors through
// `Runtime.exceptionThrown` and others through the console path, and which one is used differs
// per React Native version (observed live, 2026-08-22).
import type CdpMessageType from 'devtools-protocol';
import { type WebSocket } from 'ws';

import { APP_LOADED_EXPRESSION, appLoadedFromAnswer } from './appLoaded';
import {
  CdpClient,
  RPC_METHOD_NOT_FOUND,
  type CdpClientOptions,
  type RuntimeAppObservation,
} from './cdpClient';
import {
  cdpStackFrames,
  formatCdpConsoleArgs,
  formatCdpExceptionDetails,
  formatCdpStackTrace,
} from './cdpFormat';
import { debugEvent } from './events';
import {
  formatStackFrames,
  parseStackFrames,
  splitTextStack,
  type StackFrame,
} from './symbolicate';

/** A single runtime error reported by the running app. */
export interface RuntimeErrorRecord {
  /**
   * Where the error came from.
   *
   * `exception` and `console` are the two debugger channels. `dev-server-log` is not a debugger
   * channel at all: it is a line the **dev server** printed, read back out of the detached log
   * (`src/dev/logErrors.ts`). It exists for a runtime with no CDP debugger: the two channels above
   * are silent there while the dev server's log carries the same error, symbolicated and with a
   * code frame [friction run 6, F52]. A record from that source has no structured stack
   * and does not say which platform reported it — the log does not label one.
   * `native-crash` comes from the bound device and carries its native stack.
   */
  source: 'exception' | 'console' | 'dev-server-log' | 'native-crash';

  /** Epoch timestamp in milliseconds, as the runtime reported it. */
  timestamp: number;

  /** Error message. */
  message: string;

  /**
   * Stack, one frame per line, when the runtime reported one.
   *
   * Rendered from {@link frames} once the dev server has mapped them onto project files, so what a
   * reader sees is `src/app/index.tsx:42:13` rather than an offset into a bundle.
   */
  stack?: string;

  /**
   * The frames behind {@link stack}, so a caller does not have to parse the text back apart.
   *
   * Present whenever the runtime reported a stack at all. `file` is project-relative for a frame
   * the dev server mapped into this project, absolute for one it mapped elsewhere, and the bundle
   * URL with its query string dropped for one it could not map.
   */
  frames?: StackFrame[];

  /** Whether the dev server mapped any frame of this stack onto a file on disk. */
  symbolicated?: boolean;

  /**
   * Whether this record is an `Error` the app reported, rather than a line of text it logged.
   *
   * **This is what `source` cannot answer, and the reason it exists** [observed — 2026-08-24,
   * notesapp on SDK 57 in Expo Go on an iOS 26.5 simulator]. An uncaught `throw` on this runtime
   * does **not** arrive as `Runtime.exceptionThrown` at all: React Native catches it and reports it
   * through the console path, so it is `source: 'console'` exactly like a `console.error("hello")`
   * is. Three cases were measured side by side in one window:
   *
   * | what the app did              | `source`  | `message`               | the stack           |
   * | ----------------------------- | --------- | ----------------------- | ------------------- |
   * | `console.error("some text")`  | `console` | `some text`             | `console.js`, `backend.js` |
   * | `console.error(new Error(x))` | `console` | `Error: x`              | the project's own frame |
   * | `throw new Error(x)`          | `console` | `Error: x`              | the project's own frame |
   *
   * So the difference a gate can act on is not the source, it is whether the record carries **the
   * error's own stack**: React Native reports an Error through the console path as one string
   * holding the message *and* its frames, and `splitTextStack` is what lifts them out. A plain
   * text log has no such frames — the `stackTrace` CDP sends alongside describes the console
   * machinery that reported it, which names no file of this project.
   *
   * The limit, stated because it decides a gate's behaviour: **a logged Error and an uncaught one
   * are the same bytes here.** Nothing over this protocol tells them apart, so a consumer that
   * fails on this flag fails on `console.error(new Error(…))` too. That is the honest trade —
   * the alternative is a gate that passes a crash, which is worse than one that reports a
   * deliberate log with the record printed next to it.
   */
  isError?: boolean;

  /** Source location as `url:line:column`, when the runtime reported a url. */
  location?: string;
}

export type CdpRuntimeErrorCollectorConfig = CdpClientOptions & {
  /** How long to listen for errors before resolving, in milliseconds (default: 2000). */
  durationMs?: number;

  /**
   * How long to wait for the debugger connection to open, and for the app to say at the end of the
   * window that its bundle ran, in milliseconds (default: 2000).
   */
  timeoutMs?: number;
};

interface CdpMessage {
  id?: number;
  method?: string;
  params?: any;
  result?: { result?: { value?: unknown } };
  error?: { message?: string; code?: number };
}

/**
 * The last answer of the app to "did a bundle run?". Null: it answered nothing.
 *
 * @ref llp/0005-runtime-loop-tools.rfc.md §Android.
 * `refused`: it answered only "method not found". Such an app acknowledges the calls that open a
 * window and then sends nothing. One value outweighs each refusal of the same window.
 */
export type BundleAnswer = 'ran' | 'none' | 'refused' | null;

/** @ref llp/0005-runtime-loop-tools.rfc.md §A window that ends early */
export interface RuntimeErrorWindow {
  errors: RuntimeErrorRecord[];
  /** How long the app was observed, in milliseconds. */
  observedMs: number;
  /**
   * - `duration`: the window ran to its end, and the app was there.
   * - `no-answer`: the runtime was gone at the end. The socket can stay open for an app that went:
   *   `@react-native/dev-middleware` before 0.89 keeps it when the app registers a new page.
   * - `disconnect`: the debugger connection closed first.
   */
  endedBy: 'duration' | 'no-answer' | 'disconnect';
  /** One clause that says why the window ended early. Null for `duration`. */
  endEvidence: string | null;
  answer: BundleAnswer;
}

/** Why an empty window is no proof of a healthy app, in one clause. Null: the app ran its bundle to the end. */
export function whyNotObserved({
  endEvidence,
  answer,
}: Pick<RuntimeErrorWindow, 'endEvidence' | 'answer'>): string | null {
  if (endEvidence != null) return endEvidence;
  if (answer === 'ran') return null;
  return answer === 'none'
    ? 'the app answered that it ran no JavaScript bundle, and did not say before the end of the window that one ran'
    : 'the app answered Runtime.evaluate only with "method not found"';
}

/** The question of one window to the app: did a bundle run? Each answer also says "here". */
class BundleQuestion {
  answer: BundleAnswer = null;
  /** When the app first said that a bundle ran. */
  answeredAt?: number;
  private id = 0;

  constructor(private readonly send: (method: string, params: object) => number) {}

  /** The app answered, and never that a bundle ran. */
  get saidNoBundle(): boolean {
    return this.answer != null && this.answeredAt == null;
  }

  ask() {
    const params = { expression: APP_LOADED_EXPRESSION, returnByValue: true };
    this.id = this.send('Runtime.evaluate', params);
  }

  /** What `message` says about the last question. Null when it is not the reply. */
  read(message: CdpMessage): BundleAnswer | 'error' {
    if (message.id !== this.id) return null;
    const loaded = appLoadedFromAnswer(message.result?.result?.value);
    if (loaded != null) {
      if (loaded) this.answeredAt ??= Date.now();
      return (this.answer = loaded ? 'ran' : 'none');
    }
    if (message.error?.code !== RPC_METHOD_NOT_FOUND) return 'error';
    this.answer ??= 'refused';
    return 'refused';
  }
}

/** How often an app that did not say that its bundle ran is asked again. */
const BUNDLE_POLL_MS = 250;

/**
 * Collects runtime errors from the running app over a time window, over the debugger protocol.
 *
 * Kept separate from log collection because errors carry a stack and a source location, while
 * logs are flattened to text lines.
 */
export class CdpRuntimeErrorCollector {
  public readonly name = 'cdp-runtime-errors';
  private client?: CdpClient;
  private question?: BundleQuestion;

  get observation(): RuntimeAppObservation | undefined {
    const app = this.client?.selectedApp;
    return app && { ...app, answeredAt: this.question?.answeredAt };
  }

  constructor(private readonly config: CdpRuntimeErrorCollectorConfig) {}

  get metadata(): Record<string, unknown> {
    return {
      ...(this.config.metroUrl === undefined ? {} : { metroUrl: this.config.metroUrl }),
      webSocketDebuggerUrl: this.client?.getWebSocketDebuggerUrl() ?? '',
    };
  }

  /**
   * Listens for runtime errors for `durationMs` and resolves with what that window observed.
   *
   * Rejects when the app cannot be reached, so callers can tell "no errors" from "not connected".
   */
  async collectAsync(): Promise<RuntimeErrorWindow> {
    const { durationMs = 2000, timeoutMs = 2000, ...clientOptions } = this.config;

    // @ref llp/0005-runtime-loop-tools.rfc.md §Android — F100.
    // Every `CdpClientOptions` key is forwarded, and that is the point: this used to name the four
    // it wanted and so silently dropped the platform scope, which both callers pass. The result was
    // `runtime:errors --android` reading the iOS runtime and reporting it as Android's —
    // not by accident, but because the default selector ranks a runtime that answers above one that
    // answers `-32601`. A rest spread cannot go stale the next time an option is added to the client.
    const client = new CdpClient(clientOptions);
    this.client = client;
    const ws: WebSocket = await client.createWebSocketAsync();

    const errors: RuntimeErrorRecord[] = [];
    let requestId = 0;
    let openedAt = 0;
    let lastHeardAt = 0;
    let ending = false;
    /** The last reply after the end of the window. */
    let endReply: ReturnType<BundleQuestion['read']> = null;

    const send = (method: string, params?: object) => {
      ws.send(JSON.stringify({ id: ++requestId, method, params }));
      return requestId;
    };
    const question = new BundleQuestion(send);
    this.question = question;
    /** The part of the window up to `at`. */
    const observedUntil = (at: number) => Math.min(at - openedAt, durationMs);

    return new Promise<RuntimeErrorWindow>((resolve, reject) => {
      let timer: NodeJS.Timeout;
      let pollTimer: NodeJS.Timeout | undefined;
      const stop = () => {
        clearTimeout(timer);
        clearTimeout(pollTimer);
        ws.close();
      };
      // Only the first end counts: a promise settles once.
      const endWindow = (
        endedBy: RuntimeErrorWindow['endedBy'],
        observedMs: number,
        endEvidence: string | null
      ) => {
        resolve({ errors, observedMs, endedBy, endEvidence, answer: question.answer });
        stop();
      };
      const endAtLimit = () => {
        if (endReply != null && endReply === question.answer) {
          return endWindow('duration', durationMs, null);
        }
        const heardMs = observedUntil(lastHeardAt);
        endWindow('no-answer', heardMs, noAnswerEvidence(endReply, durationMs, heardMs));
      };

      timer = setTimeout(() => {
        reject(
          new Error(
            `The debugger connection to the app did not open within ${timeoutMs}ms. Make sure the app is running and connected to the dev server.`
          )
        );
        stop();
      }, timeoutMs);

      ws.on('open', () => {
        clearTimeout(timer);
        openedAt = lastHeardAt = Date.now();
        send('Runtime.enable');
        question.ask();

        timer = setTimeout(() => {
          clearTimeout(pollTimer);
          // An app that said only that it has no bundle gets no more time: a bundle that runs now
          // proves nothing about the window.
          if (question.saidNoBundle) return endWindow('duration', durationMs, null);
          ending = true;
          timer = setTimeout(endAtLimit, timeoutMs);
          question.ask();
        }, durationMs);
      });

      ws.on('error', (error) => {
        reject(error);
        stop();
      });

      ws.on('close', (code: number, reason: Buffer) => {
        const openMs = observedUntil(Date.now());
        endWindow(
          'disconnect',
          openMs,
          `the debugger disconnected after ${openMs}ms of the ${durationMs}ms window (${[`code ${code}`, reason.toString()].filter(Boolean).join(', ')})`
        );
      });

      ws.on('message', (data) => {
        try {
          const message: CdpMessage = JSON.parse(data.toString());

          const reply = question.read(message);
          if (reply == null || reply === question.answer) {
            lastHeardAt = Date.now();
          }
          if (ending) endReply = reply ?? endReply;
          if (ending && (reply === 'ran' || question.saidNoBundle)) {
            endAtLimit();
          } else if (reply != null && reply !== 'ran') {
            pollTimer = setTimeout(() => question.ask(), BUNDLE_POLL_MS);
          }

          const record = parseRuntimeErrorMessage(message);
          if (record) {
            errors.push(record);
          }
        } catch (error) {
          debugEvent('cdp_parse_failed', {
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      });
    });
  }
}

/** Why a window ended with no proof, when the last reply of the app at its end was `reply`. */
function noAnswerEvidence(
  reply: ReturnType<BundleQuestion['read']>,
  durationMs: number,
  heardMs: number
): string {
  const gone =
    reply == null
      ? `the runtime did not answer at the end of the ${durationMs}ms window`
      : `the app had no JavaScript runtime at the end of the ${durationMs}ms window, as an app that reloads`;
  return `${gone}, and it was last heard after ${heardMs}ms`;
}

const ERROR_CONSOLE_TYPES = new Set(['error', 'assert']);

/** Turns a CDP event into a runtime error record, or returns null when the event is not an error. */
export function parseRuntimeErrorMessage(message: CdpMessage): RuntimeErrorRecord | null {
  if (message.method === 'Runtime.exceptionThrown') {
    const params = (message.params ?? {}) as CdpMessageType.Runtime.ExceptionThrownEvent;
    if (!params.exceptionDetails) {
      return null;
    }
    const { message: text, stack, location } = formatCdpExceptionDetails(params.exceptionDetails);
    return {
      source: 'exception',
      timestamp: params.timestamp || Date.now(),
      message: text,
      stack,
      // Structured frames when the runtime sent them, and the text stack read back apart when the
      // stack only exists inside the exception's description — both need symbolicating.
      frames: framesOf(params.exceptionDetails.stackTrace, stack),
      // An exception is an error by construction, whatever else is true of it.
      isError: true,
      location,
    };
  }

  if (message.method === 'Runtime.consoleAPICalled') {
    const params = (message.params ?? {}) as CdpMessageType.Runtime.ConsoleAPICalledEvent;
    if (!ERROR_CONSOLE_TYPES.has(params.type)) {
      return null;
    }
    // React Native reports a thrown error through the console path as one string with the error's
    // own frames inside it. Those name the project function that threw, while `stackTrace`
    // describes the console machinery that reported it — so the message's stack wins when it has
    // one, and is lifted out to be symbolicated like any other.
    const { message: text, frames: embedded } = splitTextStack(formatCdpConsoleArgs(params.args));
    return {
      source: 'console',
      timestamp: params.timestamp || Date.now(),
      message: text,
      stack:
        embedded.length > 0 ? formatStackFrames(embedded) : formatCdpStackTrace(params.stackTrace),
      frames: embedded.length > 0 ? embedded : framesOf(params.stackTrace, undefined),
      // The frames were inside the message, so the app reported an `Error` rather than logging a
      // line — which on this runtime is the only way an uncaught throw ever arrives. See the
      // field's own documentation for the three cases that were measured to settle this.
      isError: embedded.length > 0,
    };
  }

  return null;
}

/** The frames of a stack, whichever of the two ways the runtime reported it. */
function framesOf(
  stackTrace: CdpMessageType.Runtime.StackTrace | undefined,
  textStack: string | undefined
): StackFrame[] | undefined {
  const frames = cdpStackFrames(stackTrace);
  if (frames.length > 0) {
    return frames;
  }
  const parsed = textStack == null ? [] : parseStackFrames(textStack);
  return parsed.length > 0 ? parsed : undefined;
}
