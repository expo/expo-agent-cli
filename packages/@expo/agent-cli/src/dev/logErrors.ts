// @ref llp/0005-runtime-loop-tools.rfc.md §Android
// The dev server prints the app's errors symbolicated, with a code frame, also when the runtime has
// no debugger. The format is `logLikeMetro` in `@expo/cli` `serverLogLikeMetro.ts`. With escape
// codes stripped, an entry is `[<platform> ] <LEVEL>  <message>` and the lines under it. A
// bridgeless app writes no platform prefix.

const LOG_LEVELS = ['LOG', 'INFO', 'WARN', 'ERROR', 'DEBUG', 'TRACE'] as const;

/** A warning is not something a gate may fail on. */
const ERROR_LEVELS = new Set(['ERROR']);

/**
 * ` ?LEVEL {2}`: a leading space from `chalk.inverse`'s padding, and two spaces after it because
 * the level and the message are separate `console.error` arguments.
 */
const LOG_LINE = new RegExp(`^(?:([A-Za-z][A-Za-z0-9]*) )? ?(${LOG_LEVELS.join('|')}) {2}(.*)$`);

/** A bundle that failed. The error has no level when an import does not resolve. */
const BUNDLE_FAILED = /^(?:(\S+) )?Bundling failed .*\(\d+ modules?\)$/;

export interface DevServerLogEntry {
  level: string;
  /** The tag, as `iOS` or `RSC(iOS)`. Null for an error of a bridgeless app. */
  platform: string | null;
  message: string;
  /** The code frame and the call stack, with trailing blanks removed. */
  details: string;
  /** Index of the entry's first line in the log. */
  line: number;
}

/** Expects ANSI-stripped lines, as `readDetachedLogSync` returns them. */
export function parseDevServerLogEntries(lines: readonly string[]): DevServerLogEntry[] {
  const entries: DevServerLogEntry[] = [];
  let open: DevServerLogEntry | null = null;
  let details: string[] = [];
  /** The platform of a bundle whose failure is the line before this one. */
  let failedOn: string | null = null;

  const close = () => {
    if (open) {
      // After a failed bundle, the first line is the error. With none, an `ERROR` entry follows.
      if (!open.message) open.message = details.shift()?.trim() ?? '';
      open.details = details.join('\n').replace(/^\n+|\s+$/g, '');
      if (open.message) entries.push(open);
    }
    open = null;
    details = [];
  };

  for (let index = 0; index < lines.length; index++) {
    // Git may check log fixtures out with CRLF on Windows, and callers split on `\n`.
    const line = lines[index]!.replace(/\r$/, '');
    const match = LOG_LINE.exec(line);
    if (match) {
      close();
      const [, tag, level, message] = match;
      if (ERROR_LEVELS.has(level!)) {
        open = {
          level: level!,
          platform: tag ?? failedOn,
          message: message!.trim(),
          details: '',
          line: index,
        };
      }
      failedOn = null;
      continue;
    }
    const failed = BUNDLE_FAILED.exec(line);
    if (failed) {
      close();
      failedOn = failed[1] ?? null;
      open = { level: 'ERROR', platform: failedOn, message: '', details: '', line: index };
      continue;
    }
    failedOn = null;
    if (open) {
      details.push(line);
    }
  }
  close();

  return entries;
}

/** What a tag of Expo CLI can name. `λ` is a server. `DOM` names a part of an app, and no platform. */
const TAG_NAMES = ['ios', 'android', 'web', 'λ'];

/**
 * @param markedAtLine the line count when the window opened.
 * @param platforms the platforms the app can have. The bundle of a website or of another app says
 * nothing about it.
 */
export function readDevServerLogErrors(
  lines: readonly string[],
  markedAtLine: number,
  platforms: readonly string[]
): { errors: DevServerLogEntry[]; older: number } {
  const others = TAG_NAMES.filter((name) => !platforms.includes(name));
  const all = parseDevServerLogEntries(lines).filter(
    ({ platform }) => !others.some((name) => platform?.toLowerCase().includes(name))
  );
  return {
    errors: all.filter((entry) => entry.line >= markedAtLine),
    older: all.filter((entry) => entry.line < markedAtLine).length,
  };
}
