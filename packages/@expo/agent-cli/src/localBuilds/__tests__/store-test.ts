import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { renameSync } from 'node:fs';
import { mkdtemp, mkdir, truncate, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { acquireBuildLockAsync, tryBuildLock } from '../lock';
import {
  buildKey,
  buildStoreDirectory,
  findBuildAsync,
  pruneBuildStore,
  publishBuildAsync,
  readStore,
} from '../store';

vi.unmock('node:child_process');
vi.unmock('child_process');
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

it('does not steal a live lock for a one-second clock discrepancy', async () => {
  const key = buildKey('android', 'a'.repeat(40))!;
  const lock = path.join(buildStoreDirectory(), key + '.lock');
  await mkdir(lock, { recursive: true });
  await writeFile(
    path.join(lock, process.pid + '-.lock-live'),
    String(Math.floor((Date.now() - process.uptime() * 1000) / 1000) * 1000 - 1000)
  );
  expect(tryBuildLock(key)).toBeNull();
});

it.each(['legacy', 'timestamp'])(
  'reclaims a %s lock from a previous process using the same PID',
  async (kind) => {
    const key = buildKey('android', 'a'.repeat(40))!;
    const lock = path.join(buildStoreDirectory(), key + '.lock');
    await mkdir(lock, { recursive: true });
    const marker = path.join(lock, process.pid + '-.lock-previous');
    const previous = new Date(Date.now() - process.uptime() * 1000 - 60_000);
    await writeFile(marker, kind === 'legacy' ? '' : String(previous.getTime()));
    if (kind === 'legacy') await utimes(marker, previous, previous);
    const release = tryBuildLock(key);
    expect(release).not.toBeNull();
    try {
      expect(tryBuildLock(key)).toBeNull();
    } finally {
      release?.();
    }
  }
);

it('distinguishes a live peer from a stale marker with the same peer PID', async () => {
  const peer = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  const exited = once(peer, 'exit');
  try {
    await once(peer, 'spawn');
    const key = buildKey('android', 'b'.repeat(40))!;
    const lock = path.join(buildStoreDirectory(), key + '.lock');
    await mkdir(lock, { recursive: true });
    const marker = path.join(lock, peer.pid + '-.lock-live');
    await writeFile(marker, String(Date.now()));
    // Age the live marker past the two-second tolerance so Windows actually
    // compares the peer's OS creation time before deciding to keep the lock.
    if (process.platform === 'win32') await delay(2100);
    expect(tryBuildLock(key)).toBeNull();
    await rm(marker);
    await writeFile(path.join(lock, peer.pid + '-.lock-previous'), String(Date.now() - 60000));
    if (process.platform === 'win32') {
      // An expired wait cannot start PowerShell or prevent a later probe.
      await expect(acquireBuildLockAsync(key, { timeoutMs: 0 })).rejects.toMatchObject({
        code: 'SHARED_BUILD_TIMEOUT',
        exitCode: 22,
      });
    }
    const release = tryBuildLock(key);
    expect(release).not.toBeNull();
    release?.();
  } finally {
    peer.stdin.end();
    await exited;
  }
}, 30_000);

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

it.each(['missing', 'malformed', 'wrong size'])(
  'counts and reclaims a publication with %s metadata',
  async (problem) => {
    const key = buildKey('android', 'a'.repeat(40))!;
    const source = path.join(home, 'sample.apk');
    await writeFile(source, 'native build');
    const release = await acquireBuildLockAsync(key, { timeoutMs: 1000 });
    const directory = path.join(buildStoreDirectory(), key);
    const manifest = path.join(directory, 'integrity.json');
    try {
      await publishBuildAsync(key, source);
      if (problem === 'missing') await rm(manifest);
      else if (problem === 'malformed') await writeFile(manifest, '{');
      else await writeFile(path.join(directory, 'development.apk'), 'lost');
      expect(await findBuildAsync(key)).toBeNull();
      pruneBuildStore(tryBuildLock);
      expect.soft(readStore().bytes).toBe(problem === 'wrong size' ? 4 : 12);
    } finally {
      release();
    }
    pruneBuildStore(tryBuildLock);
    await expect(readFile(path.join(directory, 'development.apk'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  }
);

it.each([false, true])(
  'evicts only to quota when another pruner starts during eviction (new publication: %s)',
  async (publish) => {
    const keys = ['d', 'e', 'f', 'a'].map((digit) => buildKey('android', digit.repeat(40))!);
    const source = path.join(home, 'sample.apk');
    await writeFile(source, 'native build');
    const bytes = 2 * 1024 ** 3;
    for (const [index, key] of keys.entries()) {
      const release = await acquireBuildLockAsync(key, { timeoutMs: 1000 });
      try {
        await publishBuildAsync(key, source);
        const directory = path.join(buildStoreDirectory(), key);
        await truncate(path.join(directory, 'development.apk'), bytes);
        const manifest = path.join(directory, 'integrity.json');
        const data = JSON.parse(await readFile(manifest, 'utf8'));
        await writeFile(manifest, JSON.stringify({ ...data, bytes }));
        const time = new Date(Date.now() - (keys.length - index) * 1000);
        await utimes(directory, time, time);
      } finally {
        release();
      }
    }

    const incoming = path.join(buildStoreDirectory(), keys[3]!);
    const staged = path.join(home, 'staged');
    renameSync(incoming, staged);
    pruneBuildStore((key) => {
      const release = tryBuildLock(key);
      if (key === keys[0] && release) {
        if (publish) renameSync(staged, incoming);
        pruneBuildStore(tryBuildLock);
      }
      return release;
    });
    expect(
      readStore()
        .entries.map(({ key }) => key)
        .sort()
    ).toEqual((publish ? keys.slice(2) : keys.slice(1, 3)).sort());
  }
);
