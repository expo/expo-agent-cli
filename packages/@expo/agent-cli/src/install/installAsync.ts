import { readDevServerLockAsync } from '../devLock';
import { refreshDocsAfterInstallAsync } from '../docs/autoSync';
import { buildInstallFollowUps, followUpsEnabled, reportFollowUps } from '../followups';
import type { FollowUp } from '../followups/types';
import * as Log from '../log';
import { PROGRAM_PREFIX } from '../programName';
import { dependenciesNotInstalledError, missingDependenciesSync } from '../project/expoApp';
import { parsePackageName } from '../project/nodeModules';
import type { InstallImpactReport } from '../project/types';
import {
  autoSyncSkillsAsync,
  listSkillPackagesAsync,
  printSkillsForAgentAsync,
} from '../skills/skillsAsync';
import { runExpoAsync, spawnExpoAsync } from '../utils/expoCli';
import { isInteractive } from '../utils/interactive';
import { shellLine } from '../utils/shellLine';
import { diagnoseCheckedPackagesAsync, type InstallCheckReport } from './checkReport';
import { runBareInstallAsync } from './bareInstall';
import { reportInstallImpactAsync } from './impactReport';
import { readManagerFilesSync, readManagerRunSync } from './managerFiles';
import { isRequestedVersion, readNamedPackagesSync } from './namedPackages';
import { readManifestStateSync, undoUninstalledEntriesSync } from './npmManifest';
import type { InstallPlan } from './resolveOptions';
import type { InstallReport } from './types';

/** What an `expo install` subprocess left: its code, and the `--check` report when there is one. */
interface InstallRun extends Pick<InstallReport, 'method' | 'exitCode'> {
  /** The signal that asked this command to stop. */
  signal: NodeJS.Signals | null;
  checkPayload: unknown;
  checkOutput: string | null;
}

/**
 * Run `expo install` as a subprocess — or the lockfile's own install, for an app whose dependencies
 * are not installed yet — then report what it changed and link the skills of what it installed.
 *
 * Both post-install steps run after the subprocess, never inside `@expo/cli`. They are
 * best-effort and never throw, so neither a skill problem nor an unclassifiable package can fail
 * a good install.
 *
 * @returns the exit code of the install run (llp/0010 §Forwarded codes), or 1 when that is 0 and the
 * project does not have the packages.
 */
export async function installAsync(projectRoot: string, plan: InstallPlan): Promise<number> {
  // @ref llp/0010-agent-conventions.rfc.md §Forwarded codes, and the exception — only the bare
  // form runs: it installs the lockfile, which is the one answer to this state, and every other
  // form is `expo install`, which cannot read the SDK on a fresh clone. A package after `--` would
  // go to the package.json of the workspace root.
  const missing = missingDependenciesSync(projectRoot);
  const [first = '--', ...managerFlags] = plan.expoArgs;
  const isBare = first === '--' && managerFlags.every((arg) => arg.startsWith('-'));
  if (missing.length && !isBare) {
    throw dependenciesNotInstalledError(missing, 'nothing was installed or checked');
  }
  // `--check` installs a named version of `expo`, and what a person accepts in its prompt.
  const installs =
    !plan.check ||
    plan.packages.some((spec) => spec.startsWith('expo@')) ||
    (!plan.json && isInteractive());
  const files =
    installs && !missing.length ? readManagerFilesSync(projectRoot, plan.expoArgs) : null;
  const manifest = files?.manager === 'npm' ? readManifestStateSync(projectRoot) : null;
  const run: InstallRun = missing.length
    ? {
        ...(await runBareInstallAsync(projectRoot, {
          json: plan.json,
          flags: managerFlags,
          canAsk: !plan.json && process.stdin.isTTY,
        })),
        signal: null,
        checkPayload: null,
        checkOutput: null,
      }
    : await watchSignalsAsync(() => runInstallAsync(projectRoot, plan));
  const { method, signal, checkPayload, checkOutput } = run;
  const managerRun = files && readManagerRunSync(projectRoot, files);
  // @ref llp/0010-agent-conventions.rfc.md §A failed install leaves package.json as it was
  const undone =
    managerRun && manifest
      ? undoUninstalledEntriesSync(projectRoot, manifest, managerRun, {
          ...plan,
          exitCode: run.exitCode,
        })
      : [];

  // @ref llp/0010-agent-conventions.rfc.md §The project says what is installed
  const named = plan.check ? [] : readNamedPackagesSync(projectRoot, plan.packages);
  const isFix = plan.expoArgs.includes('--fix');
  const isExpo = (spec: string) => parsePackageName(spec) === 'expo';
  const isSuccess = run.exitCode === 0 && !signal;
  const absent = named.filter(
    (item) =>
      item.version == null ||
      // `--fix` skips a package that package.json does not list, and a version that the SDK does not
      // want. It installs `expo` first, and then the version of `expo` that the SDK wants.
      (isFix && !isExpo(item.spec) && (!item.isListed || !isRequestedVersion(item)))
  );
  // The step after the install can fail. With `--fix`, and for `expo` with other packages, the Expo
  // CLI makes more than one install, so a completed install does not show that each one completed.
  const isOneInstall = !isFix && (plan.packages.length < 2 || !plan.packages.some(isExpo));
  const isInstalledAnyway = !plan.check && isOneInstall && managerRun?.isCompleted === true;
  const ok = !undone.length && !absent.length && (isSuccess || isInstalledAnyway);
  const exitCode = ok ? run.exitCode : run.exitCode || 1;

  if (undone.length) {
    Log.error(
      `npm did not install ${undone.map(({ name, range }) => `${name}@${range}`).join(', ')}, so this command undid those changes to package.json.`
    );
  } else if (!ok && (signal || run.exitCode === 0)) {
    // The Expo CLI exits 0 on a signal too, so it did not say that something is wrong.
    const names = absent.map(({ spec }) => spec).join(', ');
    const command = shellLine(['install', ...plan.expoArgs.filter((arg) => arg !== '--fix')]);
    Log.error(
      signal
        ? `${signal} stopped this command before it was complete. Run it again.`
        : `The Expo CLI exited 0 and did not install ${names}.${isFix ? ` Run "${PROGRAM_PREFIX} ${command}".` : ''}`
    );
  }
  if (!ok) {
    // The install did not finish, so there is nothing to classify and nothing to link — but a caller
    // that asked for JSON still gets one object, the way a successful run does.
    await reportAsync(projectRoot, plan, {
      ok,
      exitCode,
      method,
      impact: [],
      checkPayload,
      checkOutput,
    });
    return exitCode;
  }

  // @ref llp/0011-impact-and-freshness.rfc.md §What an installed package needs
  const impact = plan.impact
    ? await reportInstallImpactAsync(projectRoot, plan.packages, { silent: plan.json })
    : [];

  if (plan.syncScope !== 'none') {
    await autoSyncSkillsAsync(projectRoot, {
      ...(plan.syncScope === 'packages' ? { packages: plan.packages } : null),
      silent: plan.json,
    });

    // Dumping skills only makes sense for a known set of new packages, so a full sync
    // (`expo install --fix`, a bare `expo install`) prints nothing.
    if (plan.skillContext && plan.syncScope === 'packages') {
      await printSkillsForAgentAsync(projectRoot, { packages: plan.packages });
    }
  }

  if (!plan.check) {
    await refreshDocsAfterInstallAsync(projectRoot);
  }

  await reportAsync(projectRoot, plan, {
    ok: true,
    exitCode,
    method,
    impact,
    checkPayload,
    checkOutput,
  });
  return exitCode;
}

/**
 * Add the signal that asked this command to stop. The Expo CLI exits 0 on a signal, so the exit code
 * of a run with the terminal does not show it. `runAsync` must send the signal to its child, because
 * nothing here stops it.
 */
async function watchSignalsAsync(runAsync: () => Promise<InstallRun>): Promise<InstallRun> {
  let signal: NodeJS.Signals | null = null;
  const onSignal = (received: NodeJS.Signals) => {
    signal = received;
  };
  process.on('SIGINT', onSignal).on('SIGTERM', onSignal);
  try {
    const run = await runAsync();
    return { ...run, signal: run.signal ?? signal };
  } finally {
    process.off('SIGINT', onSignal).off('SIGTERM', onSignal);
  }
}

/**
 * Run `expo install`, and read the `--check` report out of it when there is one.
 *
 * The subprocess inherits this terminal for a human run, because watching an install is the point
 * of watching one. In `--json` mode it is captured instead: stdout belongs to the one object this
 * command prints, and a package manager writing into the middle of it is exactly what makes such
 * output unparseable.
 */
async function runInstallAsync(projectRoot: string, plan: InstallPlan): Promise<InstallRun> {
  const args = ['install', ...plan.expoArgs];

  if (!plan.json) {
    return {
      exitCode: await runExpoAsync(projectRoot, args),
      signal: null,
      method: 'expo',
      checkPayload: null,
      checkOutput: null,
    };
  }

  const { result } = await spawnExpoAsync(projectRoot, args, { output: 'capture' });
  const exitCode = result.exitCode ?? 1;
  const checkPayload = plan.check ? parseJsonOrNull(result.stdout) : null;
  // What the tool printed is for a person, not for the caller's parser, so it goes to stderr. A
  // `--check` run that produced its report is the exception: there stdout *is* the answer, and it
  // travels in `check.report`. A `--check` run that produced no report is **not** an exception —
  // suppressing it there is what left an agent with exit 1, a success-shaped object and zero bytes
  // of diagnosis anywhere (F29).
  const printed = `${result.stdout}${result.stderr}`.trim();
  const suppressed = plan.check && checkPayload != null;
  if (printed && !suppressed) {
    Log.error(printed);
  }
  return {
    exitCode,
    signal: result.signal ?? null,
    method: 'expo',
    checkPayload,
    checkOutput: plan.check && checkPayload == null ? printed || null : null,
  };
}

/**
 * The last JSON value on a stream, or null when it holds none.
 *
 * A value may span several lines, and for this caller that is the case that matters: the Expo CLI
 * prints the *passing* `--check` report on one line and the *failing* one pretty-printed
 * [observed — `@expo/cli` `src/install/checkPackages.ts`, SDK 57]. A one-line parse therefore
 * carried the report that says nothing and dropped the only one with content in it (F130). So a
 * candidate is a line beginning at **column zero** — an indented `{` is inside a value, never the
 * start of one — and the parse runs from there to the end of the stream, falling back to the line
 * alone for a stream that has something after its payload.
 */
function parseJsonOrNull(stdout: string): unknown {
  const lines = stdout.split('\n');
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!;
    if (!line.startsWith('{') && !line.startsWith('[')) {
      continue;
    }
    const rest = lines.slice(index).join('\n').trim();
    const value = tryParse(rest) ?? tryParse(line.trim());
    if (value !== undefined) {
      return value;
    }
  }
  return null;
}

/** `JSON.parse`, with `undefined` for input that is not JSON — so a parsed `null` stays a value. */
function tryParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Print what the run amounts to: the JSON report for a caller, and the next actions either way.
 *
 * @ref llp/0009-smart-followups.rfc.md §Examples per command — `install`. The classification the
 * impact report already made is the whole input, so no probe runs twice.
 */
async function reportAsync(
  projectRoot: string,
  plan: InstallPlan,
  {
    ok,
    exitCode,
    method,
    impact,
    checkPayload,
    checkOutput,
  }: {
    /** The project has what the plan says, or the check passed. */
    ok: boolean;
    exitCode: number;
    method: InstallReport['method'];
    impact: InstallImpactReport[];
    checkPayload: unknown;
    checkOutput: string | null;
  }
): Promise<void> {
  // Only when something reads it: the follow-up wording, or the JSON report. Walking the
  // dependency graph for an answer nobody prints is work an install does not owe anyone.
  const wanted = followUpsEnabled(plan.followups);
  const skillPackages =
    plan.agentSkills && ok && (plan.json || (wanted && impact.length > 0))
      ? await listSkillPackagesAsync(projectRoot, plan.packages)
      : [];

  const server = wanted && ok && !plan.check ? await readDevServerLockAsync(projectRoot) : null;
  const followups: FollowUp[] = wanted
    ? buildInstallFollowUps({
        reports: impact,
        packagesWithSkills: skillPackages,
        metroRunning: server?.phase === 'serving',
      })
    : [];

  // The project's own manifest, read only when the check failed: a passing check has nothing to
  // clarify, and the Expo CLI's report already says what a failing version check found.
  const check: InstallCheckReport | null = plan.check
    ? {
        ok,
        report: checkPayload,
        output: checkOutput,
        notes: ok ? [] : await diagnoseCheckedPackagesAsync(projectRoot, plan.packages),
      }
    : null;

  if (plan.json) {
    const report: InstallReport = {
      projectRoot,
      packages: plan.packages,
      installed: ok && !plan.check,
      exitCode,
      method,
      impact,
      skillPackages,
      check,
      followups,
    };
    Log.log(JSON.stringify(report, null, 2));
  } else if (check?.notes.length) {
    // The Expo CLI had the terminal and has already printed its own account, which for this case
    // states something about package.json that this CLI has just read and found untrue. The
    // correction goes last, where it is the line a reader acts on.
    Log.error(`\n${check.notes.join('\n')}`);
  }

  reportFollowUps('install', followups, { json: plan.json });
}
