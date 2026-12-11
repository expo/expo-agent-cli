// @ref llp/0039-shared-local-development-builds.rfc.md
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { NativePlatform } from '../plan/types';
import { buildStoreDirectory, tryBuildPruneLock } from './lock';

export { buildStoreDirectory } from './lock';

const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_BYTES = 5 * 1024 ** 3;
const KEY = /^(ios|android)-[a-f0-9]{40,64}$/;

export type LocalBuildKey = `${NativePlatform}-${string}`;

function isBuildKey(value: string): value is LocalBuildKey {
  return KEY.test(value);
}

export function buildKey(platform: NativePlatform, hash: string | null): LocalBuildKey | null {
  const key = `${platform}-${hash}`;
  return isBuildKey(key) ? key : null;
}

function artifactName(key: LocalBuildKey): string {
  return key.startsWith('ios-') ? 'development.app' : 'development.apk';
}

interface Integrity {
  digest: string;
  bytes: number;
}

interface StoredBuild extends Integrity {
  key: LocalBuildKey;
  path: string;
  createdAt: number;
}

function readEntry(key: LocalBuildKey): StoredBuild | null {
  const directory = path.join(buildStoreDirectory(), key);
  try {
    const data: unknown = JSON.parse(
      fs.readFileSync(path.join(directory, 'integrity.json'), 'utf8')
    );
    if (
      !data ||
      typeof data !== 'object' ||
      !('digest' in data) ||
      typeof data.digest !== 'string' ||
      !('bytes' in data) ||
      typeof data.bytes !== 'number' ||
      !Number.isSafeInteger(data.bytes) ||
      data.bytes <= 0
    ) {
      return null;
    }
    return {
      key,
      path: path.join(directory, artifactName(key)),
      createdAt: fs.statSync(directory).mtimeMs,
      digest: data.digest,
      bytes: data.bytes,
    };
  } catch {
    return null;
  }
}

function storeNames(): string[] {
  try {
    return fs.readdirSync(buildStoreDirectory());
  } catch {
    return [];
  }
}

function partialKeys(names: string[]): LocalBuildKey[] {
  return names
    .filter((name) => name.endsWith('.partial'))
    .map((name) => name.slice(0, -'.partial'.length))
    .filter(isBuildKey);
}

function partialDirectory(key: LocalBuildKey): string {
  return path.join(buildStoreDirectory(), `${key}.partial`);
}

function sizeOnDisk(file: string): number {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) {
      return fs
        .readdirSync(file)
        .reduce((sum, child) => sum + sizeOnDisk(path.join(file, child)), 0);
    }
    return stat.isFile() ? stat.size : 0;
  } catch {
    // Publication may have finished while status was reading its staging copy.
    return 0;
  }
}

export function readStore() {
  const names = storeNames();
  const entries = names.filter(isBuildKey).flatMap((key) => readEntry(key) ?? []);
  const partialBytes = partialKeys(names).reduce(
    (sum, key) => sum + sizeOnDisk(partialDirectory(key)),
    0
  );
  return {
    entries,
    bytes: entries.reduce((sum, entry) => sum + entry.bytes, partialBytes),
    limitBytes: MAX_BYTES,
  };
}

function expired(entry: StoredBuild): boolean {
  return Date.now() - entry.createdAt >= MAX_AGE_MS;
}

export async function findBuildAsync(key: LocalBuildKey): Promise<string | null> {
  const entry = readEntry(key);
  if (!entry || expired(entry)) return null;
  try {
    const actual = await artifactIntegrityAsync(entry.path);
    return actual.digest === entry.digest && actual.bytes === entry.bytes ? entry.path : null;
  } catch {
    return null;
  }
}

/** Publish a complete copy while holding the fingerprint's lock. */
export async function publishBuildAsync(key: LocalBuildKey, source: string): Promise<void> {
  const directory = path.join(buildStoreDirectory(), key);
  const temporary = partialDirectory(key);
  await fs.promises.rm(temporary, { recursive: true, force: true });
  await fs.promises.mkdir(temporary, { mode: 0o700 });
  try {
    const destination = path.join(temporary, artifactName(key));
    await fs.promises.cp(source, destination, { recursive: true, verbatimSymlinks: true });
    const integrity = await artifactIntegrityAsync(destination);
    if (integrity.bytes === 0 || integrity.bytes > MAX_BYTES) return;
    await fs.promises.writeFile(path.join(temporary, 'integrity.json'), JSON.stringify(integrity));
    await fs.promises.rm(directory, { recursive: true, force: true });
    await fs.promises.rename(temporary, directory);
  } finally {
    await fs.promises.rm(temporary, { recursive: true, force: true });
  }
}

/** Run after releasing the published entry. Active installs and builds hold the same locks. */
export function pruneBuildStore(tryLock: (key: LocalBuildKey) => (() => void) | null): void {
  // One size snapshot drives one eviction loop. Per-entry locks still protect active builds and
  // installs. A pruner never holds an entry lock while asking for the store-wide lock.
  const unlock = tryBuildPruneLock();
  if (!unlock) return;
  try {
    pruneUnlocked(tryLock);
  } finally {
    unlock();
  }
}

function pruneUnlocked(tryLock: (key: LocalBuildKey) => (() => void) | null): void {
  for (const key of partialKeys(storeNames())) {
    const release = tryLock(key);
    if (!release) continue;
    try {
      fs.rmSync(partialDirectory(key), { recursive: true, force: true });
    } finally {
      release();
    }
  }
  const store = readStore();
  let bytes = store.bytes;
  for (const entry of store.entries.sort((a, b) => a.createdAt - b.createdAt)) {
    if (!expired(entry) && bytes <= MAX_BYTES) break;
    const release = tryLock(entry.key);
    if (!release) continue;
    try {
      const current = readEntry(entry.key);
      if (current?.createdAt !== entry.createdAt || current.digest !== entry.digest) continue;
      fs.rmSync(path.dirname(entry.path), { recursive: true, force: true });
      bytes -= entry.bytes;
    } finally {
      release();
    }
  }
}

async function artifactIntegrityAsync(root: string): Promise<Integrity> {
  const checksum = createHash('sha256');
  let bytes = 0;
  async function visit(file: string): Promise<void> {
    const stat = await fs.promises.lstat(file);
    const relative = path.relative(root, file);
    checksum.update(JSON.stringify([relative, stat.mode, stat.isFile() ? stat.size : null]));
    if (stat.isDirectory()) {
      for (const child of (await fs.promises.readdir(file)).sort()) {
        await visit(path.join(file, child));
      }
    } else if (stat.isFile()) {
      for await (const chunk of fs.createReadStream(file)) checksum.update(chunk);
      bytes += stat.size;
    } else if (stat.isSymbolicLink() && relative) {
      const link = await fs.promises.readlink(file);
      const target = path.relative(root, path.resolve(path.dirname(file), link));
      if (path.isAbsolute(link) || target === '..' || target.startsWith(`..${path.sep}`)) {
        throw new Error('Artifact contains a link outside the app bundle.');
      }
      checksum.update(JSON.stringify(link));
    } else {
      throw new Error('Unsupported file in the development build.');
    }
  }
  await visit(root);
  return { digest: checksum.digest('hex'), bytes };
}
