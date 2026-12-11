import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { acquireBuildLockAsync, tryBuildLock } from '../lock';
import {
  buildKey,
  buildStoreDirectory,
  findBuildAsync,
  pruneBuildStore,
  publishBuildAsync,
  readStore,
} from '../store';

vi.unmock('node:fs');
vi.unmock('node:fs/promises');
vi.unmock('fs');

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'agent-cli-shared-builds-'));
  vi.stubEnv('__UNSAFE_EXPO_HOME_DIRECTORY', home);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

it.each(['android', 'ios'] as const)(
  'shares a verified %s artifact with a waiter after the owner publishes it',
  async (platform) => {
    const key = buildKey(platform, 'a'.repeat(40))!;
    const release = await acquireBuildLockAsync(key, { timeoutMs: 1000 });
    const waiting = vi.fn();
    const waiter = acquireBuildLockAsync(key, { timeoutMs: 3000, waiting });
    const source = path.join(home, platform === 'ios' ? 'sample.app' : 'sample.apk');
    if (platform === 'ios') await mkdir(source);
    const binary = platform === 'ios' ? path.join(source, 'sample') : source;
    await writeFile(binary, 'native build', { mode: 0o755 });
    try {
      await expect(acquireBuildLockAsync(key, { timeoutMs: 0 })).rejects.toMatchObject({
        exitCode: 22,
      });
      expect(await findBuildAsync(key)).toBeNull();
      await publishBuildAsync(key, source);
    } finally {
      release();
    }

    const unlock = await waiter;
    try {
      expect(waiting).toHaveBeenCalledOnce();
      const stored = (await findBuildAsync(key))!;
      const storedBinary = platform === 'ios' ? path.join(stored, 'sample') : stored;
      expect(await readFile(storedBinary, 'utf8')).toBe('native build');
      expect(readStore().bytes).toBe(12);
      await writeFile(storedBinary, 'broken data!');
      expect(await findBuildAsync(key)).toBeNull();
    } finally {
      unlock();
    }
  }
);

it('expires entries and prunes them after their last reader releases the lock', async () => {
  const key = buildKey('android', 'b'.repeat(40))!;
  const source = path.join(home, 'sample.apk');
  await writeFile(source, 'native build');
  const release = await acquireBuildLockAsync(key, { timeoutMs: 1000 });
  try {
    await publishBuildAsync(key, source);
    const [entry] = readStore().entries;
    const expired = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
    await utimes(path.dirname(entry!.path), expired, expired);
    expect(await findBuildAsync(key)).toBeNull();
    pruneBuildStore(tryBuildLock);
    expect(readStore().bytes).toBe(12);
  } finally {
    release();
  }
  pruneBuildStore(tryBuildLock);
  expect(readStore().bytes).toBe(0);
});

it('accounts for and removes an abandoned publication without touching an active one', async () => {
  const key = buildKey('android', 'c'.repeat(40))!;
  const release = await acquireBuildLockAsync(key, { timeoutMs: 1000 });
  const partial = path.join(buildStoreDirectory(), `${key}.partial`);
  try {
    await mkdir(partial);
    await writeFile(path.join(partial, 'development.apk'), 'copy');
    pruneBuildStore(tryBuildLock);
    expect(readStore().bytes).toBe(4);
  } finally {
    release();
  }
  pruneBuildStore(tryBuildLock);
  expect(readStore().bytes).toBe(0);
  await expect(readFile(path.join(partial, 'development.apk'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

it('evicts only to quota when another pruner starts during eviction', async () => {
  const keys = ['d', 'e', 'f'].map((digit) => buildKey('android', digit.repeat(40))!);
  const source = path.join(home, 'sample.apk');
  await writeFile(source, 'native build');
  const bytes = 2 * 1024 ** 3;
  for (const [index, key] of keys.entries()) {
    const release = await acquireBuildLockAsync(key, { timeoutMs: 1000 });
    try {
      await publishBuildAsync(key, source);
      const directory = path.join(buildStoreDirectory(), key);
      const manifest = path.join(directory, 'integrity.json');
      const data = JSON.parse(await readFile(manifest, 'utf8'));
      await writeFile(manifest, JSON.stringify({ ...data, bytes }));
      const time = new Date(Date.now() - (keys.length - index) * 1000);
      await utimes(directory, time, time);
    } finally {
      release();
    }
  }

  pruneBuildStore((key) => {
    const release = tryBuildLock(key);
    if (key === keys[0] && release) pruneBuildStore(tryBuildLock);
    return release;
  });
  expect(
    readStore()
      .entries.map(({ key }) => key)
      .sort()
  ).toEqual(keys.slice(1));
});
