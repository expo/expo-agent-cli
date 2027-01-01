// @ref llp/0012-build-explain.rfc.md §What ships
// @ref llp/0010-agent-conventions.rfc.md §Upstream asks
// The log of an EAS build, fetched here because eas-cli has no `build:logs`.

import { Readable } from 'node:stream';
import { createBrotliDecompress } from 'node:zlib';

import { findEasBlockerAsync, type EasBlocker } from '../../needsHuman/easBlocker';
import type { NativePlatform } from '../../plan/types';
import { PROGRAM_PREFIX } from '../../programName';
import { easCliLabel, resolveEasCliOrThrow, type EasCli } from '../../utils/easCli';
import {
  describeLookupFailure,
  parseBuildView,
  runBuildViewAsync,
  type EasBuildView,
} from '../../utils/easBuildView';
import { CommandError } from '../../utils/errors';
import { looksLikeWrapperCrash, runnerCrashReason } from '../../utils/wrapperCrash';
import { looksLikeText } from './readLog';

const EAS_VIEW_TIMEOUT_MS = 45_000;

const EAS_LOG_FETCH_TIMEOUT_MS = 60_000;
const LOG_SAMPLE_BYTES = 8 * 1024;
const MAX_DECODED_BYTES = 128 * 1024 * 1024;

export interface EasBuildLog {
  buildId: string;
  platform: NativePlatform | null;
  logFiles: number;
  chunks: AsyncIterable<string>;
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

  return {
    buildId,
    platform: view.platform ?? platform,
    logFiles: view.logFiles.length,
    chunks: downloadLogsAsync(view.logFiles, buildId),
  };
}

async function viewBuildAsync(
  easCli: EasCli,
  projectRoot: string,
  buildId: string
): Promise<EasBuildView> {
  const result = await runBuildViewAsync(easCli, projectRoot, buildId, EAS_VIEW_TIMEOUT_MS);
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
    const why = describeLookupFailure(result, label);
    const blocker = await findEasBlockerAsync(projectRoot, result);
    throw blocker ? blocked(buildId, why, blocker) : notFound(easCli, buildId, why);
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

async function* downloadLogsAsync(urls: string[], buildId: string): AsyncGenerator<string> {
  let totalBytes = 0;
  for (const url of urls) {
    const signal = AbortSignal.timeout(EAS_LOG_FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(url, { signal });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
      }

      const body = response.body.getReader();
      let lastByte: number | undefined;
      try {
        const input = readResponseBytes(body);
        const chunks = await decodeBodyAsync(input, response.headers.get('content-encoding'));
        const counted = async function* () {
          for await (const chunk of chunks) {
            totalBytes += chunk.length;
            if (totalBytes > MAX_DECODED_BYTES) {
              throw new Error('decoded logs exceed the 128 MiB limit');
            }
            lastByte = chunk.at(-1) ?? lastByte;
            yield chunk;
          }
        };
        // Decode across network and Brotli chunk boundaries, including split UTF-8 characters.
        yield* Readable.from(counted()).setEncoding('utf8');
      } finally {
        await body.cancel().catch(() => undefined);
        body.releaseLock();
      }

      // Each file contributes its own final line, even when it lacks a trailing newline.
      if (lastByte != null && lastByte !== 10) yield '\n';
    } catch (cause) {
      throw logUnavailable(buildId, cause instanceof Error ? cause.message : String(cause));
    }
  }
}

async function* readResponseBytes(
  reader: ReadableStreamDefaultReader<Uint8Array>
): AsyncGenerator<Buffer> {
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
}

/** Fetch decodes HTTP content encodings. Unlabelled files may still contain raw Brotli. */
async function decodeBodyAsync(
  input: AsyncGenerator<Buffer>,
  encoding: string | null
): Promise<AsyncIterable<Buffer>> {
  if (encoding && encoding !== 'identity') return input;

  const prefix: Buffer[] = [];
  let length = 0;
  while (length < LOG_SAMPLE_BYTES) {
    const next = await input.next();
    if (next.done) break;
    prefix.push(next.value);
    length += next.value.length;
  }

  async function* replay() {
    yield* prefix;
    yield* input;
  }

  const sample = Buffer.concat(prefix).subarray(0, LOG_SAMPLE_BYTES);
  return looksLikeText(sample.toString('utf8'))
    ? replay()
    : Readable.from(replay()).compose(createBrotliDecompress());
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

/** A lookup that a person must unblock first, such as one in an unlinked project. */
function blocked(buildId: string, why: string, blocker: EasBlocker): CommandError {
  const error = new CommandError(
    'EAS_BUILD_NOT_FOUND',
    [
      `EAS build ${buildId} could not be read: ${why.replace(/\.$/, '')}.`,
      `Why: a check after that failure found that ${blocker.why}`,
      `How: ${blocker.how}`,
    ].join('\n')
  );
  error.suggestedCommand = blocker.needsHuman.command ?? undefined;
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
