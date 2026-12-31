// @ref llp/0030-local-docs.rfc.md §Local cache
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { writeFileAtomicAsync } from '../utils/atomicWrite';
import { CommandError } from '../utils/errors';
import { getAgentCliHomeDirectory } from '../utils/expoHome';
import {
  bundleTargetDir,
  isVersionBundleName,
  pageRelativeFile,
  versionNames,
  type BundleName,
  type BundlePage,
  type VersionBundleName,
} from './bundle';
import type { DocPage } from './search';

export const MANIFEST_FILE = 'manifest.json';
export const LOCK_FILE = '.lock';
export const DOCS_LOCK_STALE_MS = 10 * 60_000;
/** A version that no sync or search selects for this long leaves the cache. */
export const VERSION_RETENTION_MS = 60 * 24 * 60 * 60_000;
/** A search records its version at most this often, so most searches write nothing. */
const USED_AT_REFRESH_MS = 24 * 60 * 60_000;
/** Far below the 256 open files a macOS shell allows by default. */
const READ_CONCURRENCY = 32;
/** How long Windows can refuse a call on `.lock` before the directory counts as not writable. */
const WINDOWS_LOCK_RETRY_MS = 1000;

export interface ManifestBundle {
  sha256: string;
  pages: number;
  /** When a sync or a search last selected this version. Only on version bundles. */
  usedAt?: string;
  /** Shared only: the SDK its pages' note names. */
  latest?: VersionBundleName;
}

/**
 * `manifest.json`: what the cache holds. A bundle is listed only while its files are complete: it is
 * removed before its swap and added back after it.
 */
export interface DocsManifest {
  baseUrl: string;
  latest: VersionBundleName;
  /** The versions the host published at the last sync, so search selects the version sync did. */
  available?: VersionBundleName[];
  syncedAt: string;
  bundles: { [name in BundleName]?: ManifestBundle };
}

export function docsCacheDir(): string {
  const dir = process.env.AGENT_CLI_DOCS_DIR;
  return dir ? path.resolve(dir) : path.join(getAgentCliHomeDirectory(), 'docs');
}

export function versionDir(dir: string, version: VersionBundleName): string {
  return path.join(dir, 'versions', version);
}

/** The manifest, or null when there is none or it cannot be read: then nothing counts as synced. */
export async function readManifestAsync(dir: string): Promise<DocsManifest | null> {
  let raw: any;
  try {
    raw = JSON.parse(await fs.promises.readFile(path.join(dir, MANIFEST_FILE), 'utf8'));
  } catch {
    return null;
  }
  if (
    raw == null ||
    typeof raw.baseUrl !== 'string' ||
    !isVersionBundleName(raw.latest) ||
    typeof raw.syncedAt !== 'string' ||
    raw.bundles == null ||
    typeof raw.bundles !== 'object'
  ) {
    return null;
  }
  const bundles: DocsManifest['bundles'] = {};
  for (const [name, entry] of Object.entries(raw.bundles as Record<string, any>)) {
    if (
      (name === 'shared' || isVersionBundleName(name)) &&
      typeof entry?.sha256 === 'string' &&
      typeof entry?.pages === 'number'
    ) {
      bundles[name] = {
        sha256: entry.sha256,
        pages: entry.pages,
        ...(isVersionBundleName(entry.latest) && { latest: entry.latest }),
      };
      if (typeof entry.usedAt === 'string' && !Number.isNaN(Date.parse(entry.usedAt))) {
        bundles[name].usedAt = entry.usedAt;
      }
    }
  }
  const available = Array.isArray(raw.available)
    ? raw.available.filter(isVersionBundleName)
    : undefined;
  return { baseUrl: raw.baseUrl, latest: raw.latest, available, syncedAt: raw.syncedAt, bundles };
}

export async function writeManifestAsync(dir: string, manifest: DocsManifest): Promise<void> {
  const file = path.join(dir, MANIFEST_FILE);
  await writeFileAtomicAsync(file, JSON.stringify(manifest, null, 2) + '\n');
}

export interface DocsLockOptions {
  staleMs?: number;
  pollMs?: number;
  /** Called once when another run holds the lock. */
  onWait?: () => void;
}

export interface DocsLock {
  /** Whether another run held the lock first. */
  waited: boolean;
  release(): Promise<void>;
}

/**
 * Take `.lock` by exclusive create. The file names its holder as `<pid> <host> <token>`.
 *
 * @ref llp/0030-local-docs.rfc.md §Concurrency
 */
export async function acquireDocsLockAsync(
  dir: string,
  { staleMs = DOCS_LOCK_STALE_MS, pollMs = 200, onWait }: DocsLockOptions = {}
): Promise<DocsLock> {
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, LOCK_FILE);
  const token = lockToken();
  let waited = false;

  for (;;) {
    if (await createLockFileAsync(dir, file, token, retryWindowsDeleteAsync)) {
      return heldLock(file, token, waited);
    }
    const stat = await fs.promises.stat(file).catch(() => null);
    const holder = await fs.promises.readFile(file, 'utf8').catch(() => null);
    if (stat && holder != null && isLockAbandoned(holder, Date.now() - stat.mtimeMs, staleMs)) {
      await retryWindowsDeleteAsync(() => reclaimLockAsync(file, holder));
      continue;
    }
    if (!waited) {
      waited = true;
      onWait?.();
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** Take `.lock` only when it is free at once, or return null. */
export async function tryAcquireDocsLockAsync(dir: string): Promise<DocsLock | null> {
  const file = path.join(dir, LOCK_FILE);
  const token = lockToken();
  return (await createLockFileAsync(dir, file, token)) ? heldLock(file, token, false) : null;
}

function lockToken(): string {
  return `${process.pid} ${os.hostname()} ${crypto.randomUUID()}`;
}

/**
 * Windows answers EPERM to a create or a delete of a file that another run is deleting. A directory
 * that is not writable answers the same, so the retry has a limit.
 */
async function retryWindowsDeleteAsync<T>(call: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + WINDOWS_LOCK_RETRY_MS;
  for (;;) {
    try {
      return await call();
    } catch (error: any) {
      if (process.platform !== 'win32' || error.code !== 'EPERM' || Date.now() >= deadline) {
        throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Whether the exclusive create took the lock. Another holder returns false. */
async function createLockFileAsync(
  dir: string,
  file: string,
  token: string,
  retryAsync: typeof retryWindowsDeleteAsync = (call) => call()
): Promise<boolean> {
  try {
    const handle = await retryAsync(() => fs.promises.open(file, 'wx'));
    try {
      await handle.writeFile(token);
    } finally {
      await handle.close();
    }
    return true;
  } catch (error: any) {
    if (error.code === 'EEXIST') {
      return false;
    }
    throw new CommandError(
      'DOCS_CACHE_UNWRITABLE',
      `Could not lock the docs cache at ${dir}: ${error.message}. Set AGENT_CLI_DOCS_DIR to a writable directory.`
    );
  }
}

function heldLock(file: string, token: string, waited: boolean): DocsLock {
  return {
    waited,
    async release() {
      const holder = await fs.promises.readFile(file, 'utf8').catch(() => null);
      if (holder === token) {
        await fs.promises.rm(file, { force: true });
      }
    },
  };
}

/**
 * Whether a lock's holder can no longer release it.
 *
 * A holder on this host is asked directly, so a sync stopped with Ctrl-C frees the lock at once,
 * and a live sync keeps it however long its download takes. Only a holder this host cannot ask (on
 * another machine that shares the directory, or an unreadable file) falls back to `staleMs`.
 */
export function isLockAbandoned(holder: string, ageMs: number, staleMs: number): boolean {
  const [pidText, host] = holder.split(' ');
  const pid = Number(pidText);
  if (Number.isInteger(pid) && pid > 0 && host === os.hostname()) {
    return !isProcessAlive(pid);
  }
  return ageMs > staleMs;
}

/** A process this user cannot signal (EPERM) is alive. */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error.code !== 'ESRCH';
  }
}

/**
 * Delete an abandoned lock, unless another run replaced it since it was read: two runs that read
 * the same dead holder must not both delete, or the second deletes the first one's new lock.
 * Node has no OS file locks, so a window of one read and one delete remains.
 */
export async function reclaimLockAsync(file: string, abandoned: string): Promise<void> {
  const current = await fs.promises.readFile(file, 'utf8').catch(() => null);
  if (current === abandoned) {
    await fs.promises.rm(file, { force: true });
  }
}

/**
 * Clean up after a run that was killed. Only call it while holding the lock.
 *
 * A parked entry whose replacement never arrived goes back first, so a stop between the two renames
 * of a swap loses nothing. Its bundle is already missing from the manifest, so the sync reinstalls it.
 */
export async function removeLeftoversAsync(dir: string): Promise<void> {
  const entries = await fs.promises.readdir(dir).catch(() => [] as string[]);
  for (const parkedDir of entries.filter((name) => name.startsWith('.old-'))) {
    const parked = await fs.promises.readdir(path.join(dir, parkedDir)).catch(() => [] as string[]);
    for (const name of parked) {
      const target = isVersionBundleName(name) ? versionDir(dir, name) : path.join(dir, name);
      if (!(await existsAsync(target))) {
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.rename(path.join(dir, parkedDir, name), target);
      }
    }
  }
  await Promise.all(
    entries
      .filter(
        (name) =>
          name.startsWith('.tmp-') ||
          name.startsWith('.old-') ||
          /^manifest\.json\..*\.tmp$/.test(name)
      )
      .map((name) => fs.promises.rm(path.join(dir, name), { recursive: true, force: true }))
  );
}

async function existsAsync(file: string): Promise<boolean> {
  return fs.promises.lstat(file).then(
    () => true,
    () => false
  );
}

/** Put `source` at `target`, whether or not `target` exists, keeping the old one until it is replaced. */
async function swapEntryAsync(source: string, target: string, parked: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(parked), { recursive: true });
  const hadOld = await existsAsync(target);
  if (hadOld) {
    await fs.promises.rename(target, parked);
  }
  try {
    await fs.promises.rename(source, target);
  } catch (error) {
    if (hadOld) {
      await fs.promises.rename(parked, target);
    }
    throw error;
  }
  await fs.promises.rm(parked, { recursive: true, force: true });
}

/**
 * Unpack one bundle into a temporary directory, then swap it in one top-level entry at a time.
 * Only call it while holding the lock.
 *
 * @ref llp/0030-local-docs.rfc.md §Swap
 */
export async function installBundleAsync(
  dir: string,
  bundle: BundleName,
  pages: BundlePage[],
  /** Runs after every page is unpacked and before the first entry is swapped. */
  beforeSwap?: () => Promise<void>
): Promise<void> {
  const tmp = path.join(dir, `.tmp-${process.pid}`);
  const parked = path.join(dir, `.old-${process.pid}`);
  await fs.promises.rm(tmp, { recursive: true, force: true });
  await fs.promises.mkdir(path.join(tmp, bundleTargetDir(bundle)), { recursive: true });

  try {
    for (const page of pages) {
      const file = path.join(tmp, pageRelativeFile(page.path, bundle));
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, page.content);
    }
    await beforeSwap?.();

    if (bundle !== 'shared') {
      await fs.promises.mkdir(path.join(dir, 'versions'), { recursive: true });
      await swapEntryAsync(
        path.join(tmp, bundleTargetDir(bundle)),
        versionDir(dir, bundle),
        path.join(parked, bundle)
      );
      return;
    }

    const entries = await fs.promises.readdir(tmp);
    for (const name of entries) {
      await swapEntryAsync(path.join(tmp, name), path.join(dir, name), path.join(parked, name));
    }
    const current = await fs.promises.readdir(dir);
    for (const name of current) {
      if (
        !name.startsWith('.') &&
        name !== 'versions' &&
        name !== MANIFEST_FILE &&
        !entries.includes(name)
      ) {
        await fs.promises.rm(path.join(dir, name), { recursive: true, force: true });
      }
    }
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
    await fs.promises.rm(parked, { recursive: true, force: true });
  }
}

/**
 * Record that a search or an install selected `version`. Best effort: when a sync holds the lock, nothing is
 * written, and a search never waits for a download only to record its version.
 */
export async function markVersionUsedAsync(
  dir: string,
  version: VersionBundleName,
  now = Date.now()
): Promise<void> {
  const isFresh = (manifest: DocsManifest | null) => {
    const usedAt = manifest?.bundles[version]?.usedAt;
    const age = usedAt == null ? NaN : now - Date.parse(usedAt);
    // A `usedAt` in the future came from a wrong clock: write `now` over it.
    return !manifest?.bundles[version] || (age >= 0 && age < USED_AT_REFRESH_MS);
  };
  if (isFresh(await readManifestAsync(dir))) {
    return;
  }
  const lock = await tryAcquireDocsLockAsync(dir);
  if (!lock) {
    return;
  }
  try {
    const manifest = await readManifestAsync(dir);
    if (manifest && !isFresh(manifest)) {
      manifest.bundles[version]!.usedAt = new Date(now).toISOString();
      await writeManifestAsync(dir, manifest);
    }
  } finally {
    await lock.release();
  }
}

/**
 * Delete each version that no sync or search selected for `VERSION_RETENTION_MS`, except `keep`.
 * Only call it while holding the lock. A version without `usedAt` gets `now`, so an old cache loses
 * nothing on its first sync with retention. A `usedAt` in the future gets `now` too.
 *
 * The entry leaves the manifest before the folder goes, so a stop between the two leaves a folder
 * with no entry. Such a folder is deleted here too, unless it is in `keep`: a sync reinstalls that one.
 *
 * @ref llp/0030-local-docs.rfc.md §Retention
 */
export async function pruneVersionsAsync(
  dir: string,
  manifest: DocsManifest,
  keep: VersionBundleName[],
  now = Date.now()
): Promise<VersionBundleName[]> {
  const stale: VersionBundleName[] = [];
  for (const name of versionNames(manifest.bundles)) {
    const entry = manifest.bundles[name]!;
    if (entry.usedAt == null || Date.parse(entry.usedAt) > now) {
      entry.usedAt = new Date(now).toISOString();
    }
    if (!keep.includes(name) && now - Date.parse(entry.usedAt) > VERSION_RETENTION_MS) {
      stale.push(name);
      delete manifest.bundles[name];
    }
  }
  await writeManifestAsync(dir, manifest);

  const onDisk = await fs.promises.readdir(path.join(dir, 'versions')).catch(() => [] as string[]);
  const orphans = onDisk.filter(
    (name): name is VersionBundleName =>
      isVersionBundleName(name) && !manifest.bundles[name] && !keep.includes(name)
  );
  await Promise.all(
    orphans.map((name) => fs.promises.rm(versionDir(dir, name), { recursive: true, force: true }))
  );
  return stale;
}

/**
 * Point `versions/latest` at the latest version, so the `versions/latest/...` links of shared pages
 * resolve. Without that version in the cache there is no link: a dangling one reads as a directory.
 */
export async function linkLatestAsync(dir: string, latest: VersionBundleName): Promise<void> {
  const link = path.join(dir, 'versions', 'latest');
  await fs.promises.unlink(link).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!(await existsAsync(versionDir(dir, latest)))) {
    return;
  }
  if (process.platform === 'win32') {
    await fs.promises.symlink(versionDir(dir, latest), link, 'junction');
  } else {
    await fs.promises.symlink(latest, link, 'dir');
  }
}

/** Every page in the search scope: all of the cache outside `versions/`, plus `versions/<version>/`. */
export async function readDocPagesAsync(
  dir: string,
  version: VersionBundleName
): Promise<(DocPage & { file: string })[]> {
  const files: { path: string; file: string }[] = [];

  async function walk(absolute: string, relative: string): Promise<void> {
    const entries = await fs.promises.readdir(absolute, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (!relative && entry.name === 'versions') {
        await walk(versionDir(dir, version), `versions/${version}`);
      } else if (entry.isDirectory()) {
        await walk(path.join(absolute, entry.name), childRelative);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        files.push({
          path: childRelative.slice(0, -'.md'.length),
          file: path.join(absolute, entry.name),
        });
      }
    }
  }

  await walk(dir, '');
  const pages: (DocPage & { file: string })[] = [];
  let next = 0;
  async function readNext(): Promise<void> {
    while (next < files.length) {
      const { path: pagePath, file } = files[next++]!;
      // A sync can replace a folder between the walk and the read. That page is skipped.
      const content = await fs.promises.readFile(file, 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (content != null) pages.push({ path: pagePath, file, content });
    }
  }
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, files.length) }, readNext));
  return pages;
}
