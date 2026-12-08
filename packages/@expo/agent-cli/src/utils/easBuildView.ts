import type { NativePlatform } from '../plan/types';
import { easCliArgs, type EasCli } from './easCli';
import { readEasFailure } from './easFailure';
import { spawnSubprocessAsync } from './subprocess';
import { runnerNoiseReason } from './wrapperCrash';

const REASON_MAX_LENGTH = 160;

export interface EasBuildView {
  platform: NativePlatform | null;
  logFiles: string[];
}

/** `build:view` accepts `--json` only [observed — eas-cli 24.10.0]. */
export function buildViewArgs(buildId: string): string[] {
  return ['build:view', buildId, '--json'];
}

export function runBuildViewAsync(
  cli: EasCli,
  projectRoot: string,
  buildId: string,
  timeoutMs: number
) {
  return spawnSubprocessAsync(cli.command, easCliArgs(cli, buildViewArgs(buildId)), {
    cwd: projectRoot,
    output: 'capture',
    timeoutMs,
  });
}

/** Accept both the build object and the older list shape. */
export function parseBuildView(stdout: string): EasBuildView | null {
  const start = stdout.search(/[[{]/);
  if (start < 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.slice(start));
  } catch {
    return null;
  }
  const build: unknown = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!build || typeof build !== 'object') return null;

  const platform =
    'platform' in build && typeof build.platform === 'string' ? build.platform.toLowerCase() : null;
  // eas-cli 28 uses logFileUrls. Older versions use logFiles.
  const urls =
    ('logFileUrls' in build ? build.logFileUrls : undefined) ??
    ('logFiles' in build ? build.logFiles : undefined);
  return {
    platform: platform === 'ios' || platform === 'android' ? platform : null,
    logFiles: Array.isArray(urls)
      ? urls.filter((url): url is string => typeof url === 'string' && url.length > 0)
      : [],
  };
}

/**
 * Why a lookup that ran did not answer, in the words the EAS CLI used (`readEasFailure` in
 * `src/utils/easFailure.ts`).
 *
 * What this returns is printed as what EAS answered about the caller's builds, so a line the
 * *package runner* wrote is the one thing it may not quote: `reason: "Resolving dependencies"` is bun
 * installing, and reads as a sentence about the account that no Expo service ever said
 * [observed — live, 2026-08-27]. That run says the runner failed to deliver the CLI instead.
 *
 * Exported for the tests.
 *
 * @param invocation how the runner and package spec are written, for the sentence about them.
 */
export function describeLookupFailure(
  result: { exitCode: number | null; stdout: string; stderr: string },
  invocation: string
): string {
  const said = readEasFailure(result);
  switch (said.kind) {
    case 'runner-only':
      return runnerNoiseReason(
        { tool: 'eas', exitCode: result.exitCode },
        invocation,
        said.runnerLine
      );
    case 'cause':
      return said.cause.summary;
    case 'line':
      return said.line.length > REASON_MAX_LENGTH
        ? `${said.line.slice(0, REASON_MAX_LENGTH).trimEnd()}…`
        : said.line;
    case 'nothing':
      return 'the EAS CLI refused the lookup and printed nothing';
  }
}
