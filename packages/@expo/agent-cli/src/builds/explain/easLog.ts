// @ref llp/0012-build-explain.rfc.md §What ships
// @ref llp/0010-agent-conventions.rfc.md §Upstream asks
// The log of an EAS build, fetched here because eas-cli has no `build:logs`.

import zlib from 'node:zlib';

import { buildViewArgs, describeLookupFailure, readBuildViewRecord } from '../../impact/buildCache';
import type { NativePlatform } from '../../plan/types';
import { PROGRAM_PREFIX } from '../../programName';
import { easCliArgs, easCliLabel, resolveEasCliOrThrow, type EasCli } from '../../utils/easCli';
import { readEasFailure, type EasFailureCause } from '../../utils/easFailure';
import { CommandError } from '../../utils/errors';
import { spawnSubprocessAsync } from '../../utils/subprocess';
import { looksLikeWrapperCrash, runnerCrashReason } from '../../utils/wrapperCrash';
import { looksLikeText } from './readLog';

const EAS_VIEW_TIMEOUT_MS = 45_000;

const EAS_LOG_FETCH_TIMEOUT_MS = 60_000;

export interface EasBuildLog {
  buildId: string;
  platform: NativePlatform | null;
  logFiles: number;
  text: string;
}

export interface FetchEasBuildLogOptions {
  buildId: string;
  platform: NativePlatform | null;
}

/** @param projectRoot the project the run is in, or null outside every project. */
export async function fetchEasBuildLogAsync(
  projectRoot: string | null,
  { buildId, platform }: FetchEasBuildLogOptions
): Promise<EasBuildLog> {
  if (!projectRoot) {
    throw new CommandError(
      'NO_PROJECT',
      [
        `EAS build ${buildId} can be read only from inside its project, and no project was found here.`,
        `Why: the log files are named by "eas build:view", and the EAS CLI looks a build up through the project in the current directory.`,
        `How: change to the directory of the app the build was made from, then run "${PROGRAM_PREFIX} inspect:build-log ${buildId}" again.`,
      ].join('\n')
    );
  }
  const easCli = resolveEasCliOrThrow(projectRoot);
  const view = await viewBuildAsync(easCli, projectRoot, buildId);

  if (view.platform && platform && view.platform !== platform) {
    const error = new CommandError(
      'EAS_BUILD_PLATFORM_MISMATCH',
      [
        `EAS build ${buildId} is an ${view.platform} build, and this run named --${platform}.`,
        `Why: the platform flag narrows the rule table to that platform's phases, and an ${view.platform} log read under ${platform} rules would miss the failure.`,
        `How: pass --${view.platform}, or leave the platform out and the build's own is used.`,
      ].join('\n')
    );
    error.suggestedCommand = `${PROGRAM_PREFIX} inspect:build-log --${view.platform} ${buildId}`;
    throw error;
  }
  if (view.logFiles.length === 0) {
    const error = new CommandError(
      'EAS_BUILD_LOG_UNAVAILABLE',
      [
        `EAS build ${buildId} has no log files to read.`,
        `Why: "eas build:view ${buildId} --json" named none. A build that never started, cancelled in the queue or refused before its first step, writes no log.`,
        `How: run "${easCliLabel(easCli)} build:view ${buildId}" to see what EAS has for it.`,
      ].join('\n')
    );
    error.suggestedCommand = `${easCliLabel(easCli)} build:view ${buildId}`;
    throw error;
  }

  const parts: string[] = [];
  for (const url of view.logFiles) {
    parts.push(decodeLogBytes(await downloadAsync(url, buildId), buildId));
  }
  return {
    buildId,
    platform: view.platform ?? platform,
    logFiles: view.logFiles.length,
    // Each file ends in a newline, so line numbers run through the files in the order EAS wrote them.
    text: parts.map((part) => (part && !part.endsWith('\n') ? `${part}\n` : part)).join(''),
  };
}

async function viewBuildAsync(
  easCli: EasCli,
  projectRoot: string,
  buildId: string
): Promise<{ platform: NativePlatform | null; logFiles: string[] }> {
  const args = buildViewArgs(buildId);
  const result = await spawnSubprocessAsync(easCli.command, easCliArgs(easCli, args), {
    cwd: projectRoot,
    output: 'capture',
    timeoutMs: EAS_VIEW_TIMEOUT_MS,
  });
  const label = easCliLabel(easCli);
  if (result.spawnError) {
    throw notFound(
      easCli,
      buildId,
      `the EAS CLI could not be run ("${label}": ${result.spawnError.message})`
    );
  }
  if (result.timedOut) {
    throw notFound(
      easCli,
      buildId,
      `"${label} build:view" did not answer within ${EAS_VIEW_TIMEOUT_MS}ms`
    );
  }
  if (result.exitCode !== 0) {
    if (looksLikeWrapperCrash({ tool: 'eas', ...result })) {
      throw notFound(
        easCli,
        buildId,
        runnerCrashReason({ tool: 'eas', exitCode: result.exitCode }, label)
      );
    }
    const said = readEasFailure(result);
    if (said.kind === 'cause') {
      throw refused(buildId, said.cause);
    }
    throw notFound(easCli, buildId, describeLookupFailure(result, label));
  }
  const build = parseBuildView(result.stdout);
  if (!build) {
    throw notFound(
      easCli,
      buildId,
      `"${label} build:view ${buildId} --json" printed no build this CLI can read`
    );
  }
  return build;
}

/**
 * eas-cli 28.0.0 prints the URLs as `logFileUrls`; older versions print `logFiles`
 * [observed — `BuildFragment` in eas-cli 27.11.0 and 28.0.0].
 */
export function parseBuildView(
  stdout: string
): { platform: NativePlatform | null; logFiles: string[] } | null {
  const build = readBuildViewRecord(stdout);
  if (!build) {
    return null;
  }
  const platform = typeof build.platform === 'string' ? build.platform.toLowerCase() : null;
  const urls = build.logFileUrls ?? build.logFiles;
  return {
    platform: platform === 'ios' || platform === 'android' ? platform : null,
    logFiles: Array.isArray(urls)
      ? urls.filter((url): url is string => typeof url === 'string' && url.length > 0)
      : [],
  };
}

async function downloadAsync(url: string, buildId: string): Promise<Buffer> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(EAS_LOG_FETCH_TIMEOUT_MS) });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return Buffer.from(await response.arrayBuffer());
  } catch (cause) {
    throw logUnavailable(buildId, cause instanceof Error ? cause.message : String(cause));
  }
}

/**
 * Text out of one log file. `fetch` decodes a body served with `content-encoding: br`; a file
 * stored compressed without that header arrives as brotli bytes, and is decoded here.
 */
export function decodeLogBytes(bytes: Buffer, buildId: string): string {
  const text = bytes.toString('utf8');
  if (looksLikeText(text)) {
    return text;
  }
  try {
    return zlib.brotliDecompressSync(bytes).toString('utf8');
  } catch {
    throw logUnavailable(buildId, 'the file is neither text nor brotli-compressed text');
  }
}

function notFound(easCli: EasCli, buildId: string, why: string): CommandError {
  const view = `${easCliLabel(easCli)} build:view ${buildId}`;
  const error = new CommandError(
    'EAS_BUILD_NOT_FOUND',
    [
      `EAS build ${buildId} could not be read: ${why.replace(/\.$/, '')}.`,
      `Why: the log files are named by "eas build:view", and it did not describe this build.`,
      `How: run "${view}" to see what EAS answers. "${easCliLabel(easCli)} build:list" lists this project's builds.`,
    ].join('\n')
  );
  error.suggestedCommand = view;
  return error;
}

/** A refusal the EAS CLI explained, such as an unlinked project, answered with its fix. */
function refused(buildId: string, cause: EasFailureCause): CommandError {
  const error = new CommandError(
    'EAS_BUILD_NOT_FOUND',
    [
      `EAS build ${buildId} could not be read, because the EAS CLI refused to look it up.`,
      `Why: ${cause.why}`,
      `How: ${cause.how}`,
    ].join('\n')
  );
  error.suggestedCommand = cause.command ?? undefined;
  return error;
}

function logUnavailable(buildId: string, why: string): CommandError {
  const error = new CommandError(
    'EAS_BUILD_LOG_UNAVAILABLE',
    [
      `A log file of EAS build ${buildId} could not be read: ${why}.`,
      `Why: "eas build:view" names the log files as signed URLs that expire, and this one did not come back as a log.`,
      `How: run this command again for fresh URLs, or open the build on expo.dev, save its log and pass it with --file.`,
    ].join('\n')
  );
  error.suggestedCommand = `${PROGRAM_PREFIX} inspect:build-log ${buildId}`;
  return error;
}
