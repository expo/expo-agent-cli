// @ref llp/0039-worktree-dependencies.rfc.md
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { listDependencyNames, readProjectPackageJsonAsync } from '../project/nodeModules';
import { spawnCaptureAsync } from '../utils/spawnCapture';

const lockfile = 'package-lock.json';
const shrinkwrap = 'npm-shrinkwrap.json';
const modules = 'node_modules';
const installScripts = [
  'preinstall',
  'install',
  'postinstall',
  'prepublish',
  'preprepare',
  'prepare',
  'postprepare',
  'predependencies',
  'dependencies',
  'postdependencies',
];

function isInside(parent: string, child: string): boolean {
  return child.startsWith(parent + path.sep);
}

async function existsAsync(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

async function gitAsync(cwd: string, args: string[]): Promise<string> {
  const result = await spawnCaptureAsync('git', args, { cwd, timeoutMs: 3000 });
  if (result.exitCode !== 0) throw new Error('Git could not locate the checkout');
  return result.stdout;
}

async function mainProjectAsync(cwd: string): Promise<string | null> {
  const list = await gitAsync(cwd, ['worktree', 'list', '--porcelain', '-z']);
  const first = list.split('\0', 1)[0];
  if (!first?.startsWith('worktree ')) return null;
  const main = await fs.realpath(first.slice('worktree '.length));
  const root = await fs.realpath((await gitAsync(cwd, ['rev-parse', '--show-toplevel'])).trimEnd());
  if (main === root || isInside(main, root) || isInside(root, main)) return null;

  // A worktree placed inside another checkout can resolve that checkout's dependencies.
  for (let dir = path.dirname(root); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (await existsAsync(path.join(dir, '.git'))) return null;
  }

  const source = path.join(main, path.relative(root, cwd));
  if ((await fs.realpath(source)) !== source) return null;
  const sourceRoot = (await gitAsync(source, ['rev-parse', '--show-toplevel'])).trimEnd();
  return (await fs.realpath(sourceRoot)) === main ? source : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Ask npm because environment variables and user/global npmrc files also affect the install.
async function supportsNpmCloneAsync(cwd: string): Promise<boolean> {
  const result = await spawnCaptureAsync('npm', ['config', 'list', '--json'], {
    cwd,
    timeoutMs: 5000,
  });
  if (result.exitCode !== 0) return false;
  const config: unknown = JSON.parse(result.stdout);
  if (!isRecord(config)) return false;

  const defaults = {
    'bin-links': true,
    'dry-run': false,
    'engine-strict': false,
    force: false,
    global: false,
    'global-style': false,
    'ignore-scripts': false,
    include: [],
    'install-links': false,
    'install-strategy': 'hoisted',
    'legacy-bundling': false,
    'legacy-peer-deps': false,
    omit: [],
    'package-lock': true,
    'package-lock-only': false,
    'strict-peer-deps': false,
    workspace: [],
    workspaces: null,
  };
  return (
    Object.entries(defaults).every(([key, value]) => isDeepStrictEqual(config[key], value)) &&
    ['cpu', 'os', 'libc'].every((key) => config[key] == null)
  );
}

function lockPackages(text: string): Record<string, unknown> | null {
  const lock: unknown = JSON.parse(text);
  return isRecord(lock) && lock.lockfileVersion === 3 && isRecord(lock.packages)
    ? lock.packages
    : null;
}

function excludes(value: unknown, current: string): boolean {
  if (!Array.isArray(value)) return false;
  return (
    value.includes(`!${current}`) ||
    (!value.includes(current) &&
      value.some((entry) => typeof entry === 'string' && !entry.startsWith('!')))
  );
}

async function matchesInstalledLockAsync({
  lock,
  installedLock,
  manifest,
  source,
}: {
  lock: string;
  installedLock: string;
  manifest: string;
  source: string;
}): Promise<boolean> {
  const expected = lockPackages(lock);
  const manifestData: unknown = JSON.parse(manifest);
  const receipt = await fs.lstat(installedLock);
  if (!receipt.isFile()) return false;
  const installed = lockPackages(await fs.readFile(installedLock, 'utf8'));
  if (!expected || !installed || !isRecord(manifestData)) return false;

  const root = expected[''];
  const { scripts } = manifestData;
  if (
    !isRecord(root) ||
    manifestData.workspaces != null ||
    manifestData.overrides != null ||
    (isRecord(scripts) && installScripts.some((name) => name in scripts))
  )
    return false;

  for (const key of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ]) {
    if (!isDeepStrictEqual(root[key], manifestData[key])) return false;
  }

  for (const [location, entry] of Object.entries(expected)) {
    if (location === '') continue;
    if (
      !location.startsWith('node_modules/') ||
      path.posix.normalize(location) !== location ||
      !isRecord(entry) ||
      typeof entry.integrity !== 'string' ||
      typeof entry.resolved !== 'string' ||
      !entry.resolved.startsWith('https://') ||
      entry.hasInstallScript ||
      entry.link
    )
      return false;

    if (!Object.hasOwn(installed, location)) {
      if (
        entry.optional === true &&
        (excludes(entry.os, process.platform) || excludes(entry.cpu, process.arch))
      )
        continue;
      return false;
    }
    if (!isDeepStrictEqual(entry, installed[location])) return false;
  }

  for (const [location, entry] of Object.entries(installed)) {
    if (location === '' || !Object.hasOwn(expected, location)) return false;
    const directory = await fs.lstat(path.join(source, location));
    // npm's hidden lock describes an installed tree only while all the recorded packages exist
    // and their directories are no newer than the lock.
    if (!directory.isDirectory() || directory.mtimeMs > receipt.mtimeMs) return false;

    // npm can omit bin links without changing the installed lock (for example --no-bin-links).
    if (isRecord(entry) && isRecord(entry.bin)) {
      const modulesDir = location.match(/^(.*node_modules)\/(?:@[^/]+\/)?[^/]+$/)?.[1];
      if (!modulesDir) return false;
      for (const bin of Object.keys(entry.bin)) {
        if (path.basename(bin) !== bin || bin === '.' || bin === '..') return false;
        await fs.access(path.join(source, modulesDir, '.bin', bin), constants.X_OK);
      }
    }
  }
  return true;
}

// Node 22 on macOS reports ENOSYS for COPYFILE_FICLONE_FORCE. Use the system bridge
// to call clonefile directly, passing paths as arguments so the script stays constant.
const cloneScript = `function run(argv) {
  ObjC.bindFunction('clonefile', ['int', ['char *', 'char *', 'int']]);
  if ($.clonefile(argv[0], argv[1], 0) !== 0) throw Error('Filesystem clone failed');
}`;

async function relocatableAsync(root: string, dir = root): Promise<boolean> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === '.expo') return false;
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const target = await fs.readlink(file);
      if (
        path.isAbsolute(target) ||
        !isInside(root, path.resolve(dir, target)) ||
        !isInside(root, await fs.realpath(file))
      )
        return false;
    } else if (entry.isDirectory() && !(await relocatableAsync(root, file))) {
      return false;
    }
  }
  return true;
}

/** Attempt a copy-on-write clone. The caller runs the normal install on a false result. */
export async function tryCloneWorktreeDependenciesAsync(projectRoot: string): Promise<boolean> {
  if (process.platform !== 'darwin') return false;

  let stage: string | undefined;
  try {
    const cwd = await fs.realpath(projectRoot);
    const destination = path.join(cwd, modules);
    if (await existsAsync(destination)) return false;
    const source = await mainProjectAsync(cwd);
    if (!source) return false;
    const sourceModules = path.join(source, modules);
    if (!(await fs.lstat(sourceModules)).isDirectory()) return false;

    const lockPath = path.join(cwd, lockfile);
    const manifestPath = path.join(cwd, 'package.json');
    const installedLock = path.join(sourceModules, '.package-lock.json');
    const receipt = await fs.lstat(installedLock);
    const lock = await fs.readFile(lockPath, 'utf8');
    const manifest = await fs.readFile(manifestPath, 'utf8');
    if (
      lock !== (await fs.readFile(path.join(source, lockfile), 'utf8')) ||
      manifest !== (await fs.readFile(path.join(source, 'package.json'), 'utf8')) ||
      (await existsAsync(path.join(source, shrinkwrap))) ||
      (await existsAsync(path.join(cwd, shrinkwrap))) ||
      (await existsAsync(path.join(source, '.npmrc'))) ||
      (await existsAsync(path.join(cwd, '.npmrc'))) ||
      !(await matchesInstalledLockAsync({ lock, installedLock, manifest, source })) ||
      !(await supportsNpmCloneAsync(cwd))
    )
      return false;

    stage = await fs.mkdtemp(path.join(cwd, '.node_modules-clone-'));
    const stagedModules = path.join(stage, modules);
    const clone = await spawnCaptureAsync(
      '/usr/bin/osascript',
      ['-l', 'JavaScript', '-e', cloneScript, sourceModules, stagedModules],
      { cwd, timeoutMs: 30_000 }
    );
    if (clone.exitCode !== 0 || !(await relocatableAsync(stagedModules))) return false;

    for (const name of listDependencyNames(await readProjectPackageJsonAsync(cwd))) {
      if (!(await fs.stat(path.join(stagedModules, name, 'package.json'))).isFile()) return false;
    }

    const currentReceipt = await fs.lstat(installedLock);
    if (
      currentReceipt.ino !== receipt.ino ||
      currentReceipt.mtimeMs !== receipt.mtimeMs ||
      lock !== (await fs.readFile(lockPath, 'utf8')) ||
      lock !== (await fs.readFile(path.join(source, lockfile), 'utf8')) ||
      manifest !== (await fs.readFile(manifestPath, 'utf8')) ||
      manifest !== (await fs.readFile(path.join(source, 'package.json'), 'utf8')) ||
      (await existsAsync(destination))
    )
      return false;

    await fs.rename(stagedModules, destination);
    return true;
  } catch {
    return false;
  } finally {
    if (stage) await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}
