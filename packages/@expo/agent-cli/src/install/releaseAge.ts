// @ref llp/0010-agent-conventions.rfc.md §A version that npm does not install yet
// npm's `min-release-age` refuses versions that are younger than the setting, and `expo install`
// selects versions without it. Delete this file when `expo install` reads the setting. Only npm
// knows what its settings accept, so nothing here computes a date or reads npm's error text.

import { NPM_LOCK_FILE, resolveWorkspaceRoot } from '@expo/package-manager';
import path from 'path';
import semver from 'semver';

import { parsePackageName, readJsonFileSync } from '../project/nodeModules';
import { spawnExpoAsync } from '../utils/expoCli';
import { toPosixPath } from '../utils/filePath';
import { spawnCaptureAsync } from '../utils/spawnCapture';
import { parseCheckPayload } from './checkReport';
import { usesNpm } from './npmManifest';

const NPM_TIMEOUT_MS = 30_000;

interface WantedPackage {
  name: string;
  range: string;
  /** The installed version of a package that is out of date. */
  installed?: string;
}

/**
 * Name the versions that npm refuses only because of `min-release-age`, and what it accepts now.
 *
 * @param expoArgs the arguments of the `expo install` that failed, and the specs in them.
 * @param failed the packages that it did not install. Without them, the packages that are out of
 * date count.
 * @returns null when the setting refuses none of them, or when npm gives no answer.
 */
export async function explainReleaseAgeAsync(
  projectRoot: string,
  {
    expoArgs = [],
    packages = [],
    failed,
  }: { expoArgs?: string[]; packages?: string[]; failed?: WantedPackage[] } = {}
): Promise<string | null> {
  // A flag can change what npm accepts.
  const setsAge = expoArgs.some((arg) => /^--(min-release-age|before)\b/.test(arg));
  if (setsAge || !usesNpm(projectRoot, expoArgs)) {
    return null;
  }
  // npm refuses `config` in the folder of a workspace.
  const cwd = resolveWorkspaceRoot(projectRoot) ?? projectRoot;
  // With a `before` date too, npm uses one of the two, and the age is possibly not the cause.
  const settings = await npmAsync(cwd, ['config', 'get', 'min-release-age', 'before']);
  const days = Number(/^min-release-age=(\d+)\s+before=null/.exec(settings)?.[1]);
  if (!days) {
    return null;
  }

  const wanted = (failed ?? (await listOutdatedAsync(projectRoot, packages))).filter((it) =>
    semver.validRange(it.range)
  );
  const answers = await Promise.all(
    wanted.map(async ({ name, range, installed }) => {
      const locked = readLockedVersion(projectRoot, cwd, name);
      // npm installs the version of the lockfile, and does not look at its age.
      const isLocked = locked != null && semver.satisfies(locked, range);
      if (isLocked || !(await isHeldAsync(cwd, `${name}@${range}`))) {
        return null;
      }
      const accepted = await findAcceptedAsync(cwd, name, range);
      const current = semver.valid(locked ?? installed) ?? '0.0.0';
      return {
        refused: `${name}@${range}`,
        accepted: accepted && semver.gt(accepted, current) ? `${name}@${accepted}` : null,
      };
    })
  );
  const held = answers.flatMap((it) => it ?? []);
  if (!held.length) {
    return null;
  }
  const accepted = held.flatMap((it) => it.accepted ?? []);
  return [
    `npm's min-release-age setting refuses versions that are less than ${days} days old: ${held.map((it) => it.refused).join(', ')}.`,
    ...(accepted.length ? [`npm accepts these versions now: ${accepted.join(', ')}.`] : []),
  ].join(' ');
}

async function listOutdatedAsync(projectRoot: string, specs: string[]): Promise<WantedPackage[]> {
  // `--check expo@<version>` installs that version.
  const names = specs.filter((spec) => spec === parsePackageName(spec));
  const args = ['install', '--check', '--json', ...names];
  const { result } = await spawnExpoAsync(projectRoot, args, { output: 'capture' });
  const report = parseCheckPayload(result.stdout) as {
    dependencies?: { packageName: string; expectedVersionOrRange: string; actualVersion: string }[];
  } | null;
  return (report?.dependencies ?? []).map((it) => ({
    name: it.packageName,
    range: it.expectedVersionOrRange,
    installed: it.actualVersion,
  }));
}

/** The version of a package in the lockfile: of this project, or of its workspace. */
function readLockedVersion(projectRoot: string, root: string, name: string): string | undefined {
  const lock = readJsonFileSync<{ packages?: Record<string, { version?: string }> }>(
    path.join(root, NPM_LOCK_FILE)
  );
  const inProject = toPosixPath(path.join(path.relative(root, projectRoot), 'node_modules', name));
  return (lock?.packages?.[inProject] ?? lock?.packages?.[`node_modules/${name}`])?.version;
}

/** Whether npm refuses a spec only because of the setting. */
async function isHeldAsync(cwd: string, spec: string): Promise<boolean> {
  // npm finds a version for each argument before it downloads one. The folder does not exist, so npm
  // stops there, with `ENOENT`. Before that, it stops with `ETARGET` when it refuses each version of
  // the range, and with `ENOVERSIONS` when it refuses each version of the package.
  const findAsync = async (...flags: string[]) =>
    (await packAsync(cwd, spec, './no-such-folder', ...flags)).error?.code;
  const isRefused = ['ETARGET', 'ENOVERSIONS'].includes((await findAsync()) ?? '');
  return isRefused && (await findAsync('--min-release-age=0')) === 'ENOENT';
}

/** The newest version below a range that npm installs now, in the same major version. */
async function findAcceptedAsync(cwd: string, name: string, range: string): Promise<string | null> {
  const { major, minor, version } = semver.minVersion(range)!;
  // In 0.x, a minor version can break its users.
  const line = major ? `${major}.0.0` : `0.${minor}.0`;
  const [packed] = Object.values(await packAsync(cwd, `${name}@${line} - ${version}`));
  return packed?.version ?? null;
}

/**
 * What `npm pack --json` prints: an array in npm 11, an object with the package names as keys in
 * npm 12, or an `error`. Empty when npm gives no answer.
 */
async function packAsync(
  cwd: string,
  ...specs: string[]
): Promise<Record<string, { version?: string; code?: string }>> {
  const args = ['pack', '--dry-run', '--json', ...specs];
  try {
    return JSON.parse(await npmAsync(cwd, args));
  } catch {
    return {};
  }
}

async function npmAsync(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await spawnCaptureAsync('npm', [...args, '--fetch-retries=0'], {
    cwd,
    timeoutMs: NPM_TIMEOUT_MS,
  });
  return stdout;
}
