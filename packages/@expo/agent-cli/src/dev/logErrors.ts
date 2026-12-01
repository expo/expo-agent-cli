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

export interface DevServerLogEntry {
  level: string;
  /** Usually null: a bridgeless app writes no platform. */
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

  const close = () => {
    if (open) {
      open.details = details.join('\n').replace(/^\n+|\s+$/g, '');
      entries.push(open);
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
      const [, platform, level, message] = match;
      if (ERROR_LEVELS.has(level!)) {
        open = {
          level: level!,
          platform: platform ?? null,
          message: message!.trim(),
          details: '',
          line: index,
        };
      }
      continue;
    }
    if (open) {
      details.push(line);
    }
  }
  close();

  return entries;
}

/** @param markedAtLine the line count when the window opened. */
export function readDevServerLogErrors(
  lines: readonly string[],
  markedAtLine: number
): { errors: DevServerLogEntry[]; older: number } {
  const all = parseDevServerLogEntries(lines);
  return {
    errors: all.filter((entry) => entry.line >= markedAtLine),
    older: all.filter((entry) => entry.line < markedAtLine).length,
  };
}
