// @ref llp/0021-honest-reports.rfc.md §The rules
// Reads the detached child's verdict back out of its log. The child writes its failure to a file
// nobody watches, so without this the parent says `Bundler ready` and exits 0.
//
// The lines come from `reportCmdError` and `formatNeedsHumanBlock` (`src/utils/errors.ts`), and
// `__tests__/childVerdict-test.ts` pins the round trip. If the two drift, the parent's report goes
// silently wrong.

import { buildsBeforeServing } from './forwardedArgs';

/** How many lines of the child's log are searched for its verdict. */
export const VERDICT_LOG_LINES = 400;

/** The child's own conclusion about the run it was asked to perform. */
export interface DetachedChildVerdict {
  /** Needs-human scenario id the child named, or null. Only a process on its way out prints it. */
  scenario: string | null;
  /** The child's own message, without the handoff block under it. */
  message: string;
  /**
   * The child's `CommandError` code, so a device refusal reaches the parent's caller unchanged
   * (llp/0035 §Output and errors).
   */
  code: string | null;
  exitCode: number | null;
  /** The failure's `data`, so a `--json` envelope keeps its `reason`. */
  data: Record<string, unknown> | null;
  /** The child's `Try:` line. */
  suggestedCommand: string | null;
}

/** `NeedsHumanError: <message>`, as `Log.exception` prints it. */
const ERROR_LINE = /^([A-Za-z]*Error): (.*)$/;

/** `Needs a human   <scenario>`, the first row of {@link formatNeedsHumanBlock}'s block. */
const NEEDS_HUMAN_ROW = /^Needs a human\s{2,}(\S+)\s*$/;

/** `Error code      <code> exit <n>`, {@link formatErrorCodeRow}'s row. */
const ERROR_CODE_ROW = /^Error code\s{2,}(\S+) exit (\d+)(?: data (\{.*\}))?\s*$/;

const TRY_LINE = /^Try: (.+)$/;

/** The rest of that block, which the parent re-renders from the registry rather than quoting. */
const HANDOFF_ROW = /^(?:Ask the user|Or set|Error code|Try:)\s{2,}?\S/;

/**
 * Read the child's verdict out of its log, or null when the log holds none.
 *
 * The last error wins: a dev server prints plenty before it fails, and the caller needs the one
 * the child stopped on.
 *
 * @param lines the child's log, ANSI stripped, oldest first.
 */
export function parseDetachedChildVerdict(
  rawLines: readonly string[]
): DetachedChildVerdict | null {
  const lines = rawLines.flatMap((line) => line.split('\n'));
  let scenario: string | null = null;
  let code: string | null = null;
  let exitCode: number | null = null;
  let data: Record<string, unknown> | null = null;
  let suggestedCommand: string | null = null;
  let errorAt = -1;
  let tryAt = -1;
  let lastTry: string | null = null;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const handoff = NEEDS_HUMAN_ROW.exec(line);
    if (handoff) {
      scenario = handoff[1]!;
      continue;
    }
    const coded = ERROR_CODE_ROW.exec(line);
    if (coded) {
      code = coded[1]!;
      exitCode = Number(coded[2]);
      data = parseData(coded[3]);
      // `reportCmdError` writes the `Try:` line right above the code row. One elsewhere belongs to
      // another program or an earlier failure.
      suggestedCommand = tryAt === index - 1 ? lastTry : null;
      continue;
    }
    const tried = TRY_LINE.exec(line);
    if (tried) {
      tryAt = index;
      lastTry = tried[1]!.trim();
      continue;
    }
    if (ERROR_LINE.test(line)) {
      errorAt = index;
    }
  }

  if (scenario == null && errorAt < 0) {
    return null;
  }

  const message = lines
    .slice(errorAt < 0 ? lines.length : errorAt)
    .filter(
      (line) => !NEEDS_HUMAN_ROW.test(line) && !HANDOFF_ROW.test(line) && !TRY_LINE.test(line)
    )
    .join('\n')
    .trim();

  return { scenario, message, code, exitCode, data, suggestedCommand };
}

function parseData(json: string | undefined): Record<string, unknown> | null {
  if (json == null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(json);
    return parsed != null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** The codes the parent of a detached run rethrows unchanged (llp/0035 §Output and errors). */
export function isRelayedDeviceCode(code: string | null): code is string {
  return code != null && (code === 'NO_BOUND_DEVICE' || code.startsWith('DEVICE_'));
}

/** Local build outcomes use the same detached error envelope as the foreground command. */
export function isSharedBuildOutcome(code: string | null): code is string {
  return code === 'SHARED_BUILD_TIMEOUT' || code === 'SHARED_BUILD_FINGERPRINT_CHANGED';
}

/**
 * One numbered row of the plan table `formatStartPlan` prints: `  2. expo run:android  ~minutes`.
 * The columns are padded, so one space is inside an argument and two or more end the command.
 */
const PLAN_STEP_ROW = /^\s*\d+\.\s+((?:expo|eas)(?:\s\S+)*?)(?:\s{2,}|\s*$)/;

/**
 * Whether the detached child's dev-server step also opens the app, read from the plan table in
 * its log (`src/plan/format.ts`).
 *
 * @ref llp/0021-honest-reports.rfc.md §The rules
 * The dev server and the app opening are one subprocess. A macOS Automation refusal during the
 * opening kills that process after the bundler answers, so such a run still has risky work left.
 *
 * `run:ios` and `run:android` open the app. An `expo start` step never does, because `dev` opens
 * the app itself (llp/0026). A `run:* --no-bundler` install serves nothing, so it counts only when
 * no step serves.
 *
 * @param rawLines the child's log, ANSI stripped, oldest first.
 */
export function childOpensPlatform(rawLines: readonly string[]): boolean {
  let servingCommand: string | undefined;
  let sawBuild = false;
  for (const line of rawLines.flatMap((entry) => entry.split('\n'))) {
    const row = PLAN_STEP_ROW.exec(line)?.[1]?.trim();
    if (!row) {
      continue;
    }
    const command = row.split(/\s+/)[1];
    sawBuild ||= buildsBeforeServing(command);
    if ((command === 'start' || buildsBeforeServing(command)) && !row.includes('--no-bundler')) {
      servingCommand = command;
    }
  }
  return servingCommand != null ? buildsBeforeServing(servingCommand) : sawBuild;
}

/**
 * Line 1 of a detached child's log, printed by `devAsync` before anything else.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization
 * Only line 1 is read, so output written after it cannot fake it.
 */
export function detachedPidLine(pid: number): string {
  return `Detached dev run, pid ${pid}.`;
}

/**
 * What a run prints when it waits beside a run that plans. A `--detach` parent relays it from the
 * log of its child, which is the one place that says so.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run that plans.
 */
export const WAITS_BESIDE_PLANNING_RUN =
  'Another dev run of this project is starting. This run waits until that run names its dev server or ends.';

const PID_LINE = /^Detached dev run, pid (\d+)\.$/;

/** The pid line 1 of the child's log names, or null. */
export function parseDetachedChildPid(lines: readonly string[]): number | null {
  const match = PID_LINE.exec(lines[0]?.trim() ?? '');
  return match ? Number(match[1]) : null;
}

/** The `Dev server:` row of the plan table: `port 8082, because 8081 is taken.` */
const PLAN_PORT_ROW = /^\s*Dev server:\s+port (\d+)(?:, because (\d+) is taken)?/;

/**
 * The port the child's plan gave its dev server, and the busy port the plan moved it from.
 * The first row wins: the table is printed once, before any step runs.
 *
 * @param rawLines the child's log, ANSI stripped, oldest first.
 * @returns null when the log holds no plan, or a plan with no step that serves.
 */
export function parseDetachedChildPort(
  rawLines: readonly string[]
): { port: number; movedFrom: number | null } | null {
  for (const line of rawLines.flatMap((raw) => raw.split('\n'))) {
    const match = PLAN_PORT_ROW.exec(line);
    if (match) {
      return { port: Number(match[1]), movedFrom: match[2] == null ? null : Number(match[2]) };
    }
  }
  return null;
}
