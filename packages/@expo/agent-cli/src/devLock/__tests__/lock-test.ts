// @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock
// The lock roundtrip, against the real socket implementation of the host platform. `node:net` is
// not mockable in any way that would still prove the property under test — that liveness is the
// connection — so these tests bind a real address in a real temporary project.

import fs from 'fs';
import net from 'net';
import path from 'path';

import { lockAddressFor } from '../address';
import { lockServesExpoGo, probeDevServerLockAsync, readDevServerLockAsync } from '../client';
import { readDevRunRecord, writeDevRunRecord } from '../runRecord';
import { acquireDevServerLockAsync } from '../server';
import type { DevServerLockInfo } from '../types';
import { cleanupTempProjects, makeTempProject as makeProjectRoot } from './tempProject';
import { lockInfo as fakeLock } from './fakeLock';

// The suite-wide `fs` mock is memfs, which the kernel cannot bind a socket inside.
vi.unmock('fs');
vi.unmock('node:fs');

function lockInfo(projectRoot: string, port: number): DevServerLockInfo {
  return {
    ...fakeLock(),
    url: `http://127.0.0.1:${port}`,
    port,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    projectRoot,
  };
}

const acquired: { release(): void }[] = [];

/** Acquire and register for release, so a failing assertion never leaves an address bound. */
async function acquireAsync(info: DevServerLockInfo) {
  const result = await acquireDevServerLockAsync(info);
  if (result.status === 'acquired') {
    acquired.push(result.lock);
  }
  return result;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const lock of acquired.splice(0)) {
    lock.release();
  }
  cleanupTempProjects();
});

describe('dev server lock', () => {
  it(`answers the info it was acquired with`, async () => {
    const projectRoot = makeProjectRoot();
    const info = lockInfo(projectRoot, 8087);

    const result = await acquireAsync(info);

    expect(result).toMatchObject({ status: 'acquired' });
    expect(await readDevServerLockAsync(projectRoot)).toEqual(info);
  });

  // @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
  it(`answers the open platforms of the run, easOpenFinished, expoGo and the phase`, async () => {
    const projectRoot = makeProjectRoot();
    const info: DevServerLockInfo = {
      ...lockInfo(projectRoot, 8097),
      easPlatform: 'android',
      localOpenPlatform: 'ios',
      easOpenFinished: true,
      expoGo: true,
      phase: 'finishing',
    };

    await acquireAsync(info);

    expect(await readDevServerLockAsync(projectRoot)).toEqual(info);
  });

  it(`reads an answer with no open platforms, easOpenFinished, expoGo or phase as a serving run with none`, async () => {
    const projectRoot = makeProjectRoot();
    const info = lockInfo(projectRoot, 8098);
    await acquireAsync({
      ...info,
      easPlatform: undefined,
      localOpenPlatform: undefined,
      easOpenFinished: undefined,
      expoGo: undefined,
      phase: undefined,
    } as unknown as DevServerLockInfo);

    expect(await readDevServerLockAsync(projectRoot)).toEqual(info);
  });

  it.each([
    ['its own dev server', 'http://localhost:8081', true],
    ['another dev server', 'http://127.0.0.1:8082', false],
    ['a remote URL', 'https://x8fj2.on.expo.app', false],
  ])(`says that a server started with --go serves Expo Go for %s`, (_name, url, expected) => {
    expect(lockServesExpoGo(fakeLock({ expoGo: true }), url)).toBe(expected);
    expect(lockServesExpoGo(fakeLock({ expoGo: false }), url)).toBe(false);
  });

  it(`stops answering once released`, async () => {
    const projectRoot = makeProjectRoot();
    const result = await acquireAsync(lockInfo(projectRoot, 8088));
    if (result.status !== 'acquired') {
      throw new Error(`expected the lock to be acquired, got ${result.status}`);
    }

    result.lock.release();

    // Liveness is the connection, so a released lock is indistinguishable from one that never
    // existed. There is no stale answer to read, by construction.
    expect(await readDevServerLockAsync(projectRoot)).toBeNull();
    expect(await probeDevServerLockAsync(lockAddressFor(projectRoot).address)).toEqual({
      status: 'gone',
    });
  });

  // @ref llp/0004-smart-start-and-project-state.rfc.md §Daemonization — the trace a SIGKILL leaves.
  describe('the run record', () => {
    async function heldAsync(port: number) {
      const projectRoot = makeProjectRoot();
      const info = lockInfo(projectRoot, port);
      const result = await acquireAsync(info);
      if (result.status !== 'acquired') throw new Error(result.status);
      return { projectRoot, info, lock: result.lock };
    }

    it(`names the holder, the port it answers for now, and that port's listener; nothing after release`, async () => {
      const { projectRoot, info, lock } = await heldAsync(8091);
      expect(readDevRunRecord(projectRoot)).toBeNull();

      lock.update({ ...info, port: 8092, url: 'http://127.0.0.1:8092' });
      // Found on the port the lock moved away from: not the listener of the port it names now.
      lock.noteServerPid(8091, 776);
      expect(readDevRunRecord(projectRoot)).toBeNull();
      lock.noteServerPid(8092, 777);
      expect(readDevRunRecord(projectRoot)).toEqual({
        pid: process.pid,
        port: 8092,
        serverPid: 777,
      });

      lock.release();
      lock.noteServerPid(8092, 778);
      expect(readDevRunRecord(projectRoot)).toBeNull();
    });

    it.each([
      ['its own record', 0, null],
      ['a record a later holder wrote', 1, 'kept'],
    ] as const)(`removes %s on release`, async (_, pidOffset, kept) => {
      const { projectRoot, lock } = await heldAsync(8094);
      lock.noteServerPid(8094, 777);
      if (pidOffset) {
        writeDevRunRecord(projectRoot, {
          pid: process.pid + pidOffset,
          port: 8094,
          serverPid: 777,
        });
      }

      lock.release();

      expect(readDevRunRecord(projectRoot)?.pid ?? null).toBe(
        kept ? process.pid + pidOffset : null
      );
    });
  });

  it(`reports no lock for a project that never had one`, async () => {
    expect(await readDevServerLockAsync(makeProjectRoot())).toBeNull();
  });

  it(`refuses a second lock for the same project and names the holder`, async () => {
    const projectRoot = makeProjectRoot();
    const first = lockInfo(projectRoot, 8089);
    await acquireAsync(first);

    const second = await acquireAsync(lockInfo(projectRoot, 8090));

    expect(second).toMatchObject({ status: 'in-use', holder: first });
    // The first holder still owns the address, and still answers with its own port.
    expect(await readDevServerLockAsync(projectRoot)).toEqual(first);
  });

  // macOS answers a bind that lost a simultaneous bind with EEXIST. One process cannot race
  // itself, so the kernel's answer is put in place of the listen.
  it(`refuses a lock that another process bound at the same moment`, async () => {
    const projectRoot = makeProjectRoot();
    const first = lockInfo(projectRoot, 8089);
    await acquireAsync(first);
    vi.spyOn(net.Server.prototype, 'listen').mockImplementationOnce(function (this: net.Server) {
      const error = Object.assign(new Error('listen EEXIST'), { code: 'EEXIST' });
      queueMicrotask(() => this.emit('error', error));
      return this;
    });

    const second = await acquireAsync(lockInfo(projectRoot, 8090));

    expect(second).toMatchObject({ status: 'in-use', holder: first });
    expect(await readDevServerLockAsync(projectRoot)).toEqual(first);
  });

  it(`locks two projects independently`, async () => {
    const one = makeProjectRoot();
    const other = makeProjectRoot();
    const oneInfo = lockInfo(one, 8081);
    const otherInfo = lockInfo(other, 8082);

    expect(await acquireAsync(oneInfo)).toMatchObject({ status: 'acquired' });
    expect(await acquireAsync(otherInfo)).toMatchObject({ status: 'acquired' });

    expect(await readDevServerLockAsync(one)).toEqual(oneInfo);
    expect(await readDevServerLockAsync(other)).toEqual(otherInfo);
  });

  it(`creates the .expo directory it needs`, async () => {
    const projectRoot = makeProjectRoot();
    fs.rmSync(path.join(projectRoot, '.expo'), { recursive: true, force: true });

    expect(await acquireAsync(lockInfo(projectRoot, 8091))).toMatchObject({ status: 'acquired' });
  });
});

// A leftover socket file is the only artifact the lock can leave behind, and it is inert:
// connecting to it fails, so no reader is ever misled. It is still removed on the next
// acquisition, so the address does not stay unusable.
describe('dev server lock — a stale address', () => {
  const posixOnly = lockAddressFor(process.cwd()).kind === 'unix' ? it : it.skip;

  posixOnly(`is not a lock, whatever the file says`, async () => {
    const projectRoot = makeProjectRoot();
    const { address } = lockAddressFor(projectRoot);
    // A plausible-looking answer, written by nothing: the failure mode a JSON file would have.
    fs.writeFileSync(address, `${JSON.stringify(lockInfo(projectRoot, 4242))}\n`);

    expect(await readDevServerLockAsync(projectRoot)).toBeNull();
  });

  posixOnly(`is replaced by the next acquisition`, async () => {
    const projectRoot = makeProjectRoot();
    const { address } = lockAddressFor(projectRoot);
    fs.writeFileSync(address, `${JSON.stringify(lockInfo(projectRoot, 4242))}\n`);
    const info = lockInfo(projectRoot, 8092);

    const result = await acquireAsync(info);

    expect(result).toMatchObject({ status: 'acquired' });
    if (result.status === 'acquired') {
      expect(result.lock.replacedStale).toBe(true);
    }
    expect(await readDevServerLockAsync(projectRoot)).toEqual(info);
  });

  // Without a guard, the second removal takes the first take's live socket.
  posixOnly(`is replaced by one of the takes that find it at the same moment`, async () => {
    const projectRoot = makeProjectRoot();
    const { address } = lockAddressFor(projectRoot);
    fs.writeFileSync(address, '');
    const infos = [8097, 8098, 8099].map((port) => lockInfo(projectRoot, port));

    const results = await Promise.all(infos.map((info) => acquireAsync(info)));

    const winners = results.filter((result) => result.status === 'acquired');
    expect(results.map((result) => result.status).sort()).toEqual(['acquired', 'in-use', 'in-use']);
    expect(await readDevServerLockAsync(projectRoot)).toEqual(winners[0]?.lock.info);
  });

  posixOnly(`is removed on release, so nothing outlives the process`, async () => {
    const projectRoot = makeProjectRoot();
    const { address } = lockAddressFor(projectRoot);
    const result = await acquireAsync(lockInfo(projectRoot, 8093));
    if (result.status !== 'acquired') {
      throw new Error(`expected the lock to be acquired, got ${result.status}`);
    }
    expect(fs.existsSync(address)).toBe(true);

    result.lock.release();

    expect(fs.existsSync(address)).toBe(false);
  });
});

describe('dev server lock — a garbled answer', () => {
  it(`is read as no lock at all`, async () => {
    const projectRoot = makeProjectRoot();
    const info = lockInfo(projectRoot, 8094);
    // A port is required, so an answer without one is not an answer.
    await acquireAsync({ ...info, port: undefined as unknown as number });

    const probe = await probeDevServerLockAsync(lockAddressFor(projectRoot).address);

    // The connection still proves a live owner; only its payload was unusable.
    expect(probe).toEqual({ status: 'unreadable' });
    expect(await readDevServerLockAsync(projectRoot)).toBeNull();
  });

  it(`does not free the address, because the owner is alive`, async () => {
    const projectRoot = makeProjectRoot();
    await acquireAsync({
      ...lockInfo(projectRoot, 8095),
      port: undefined as unknown as number,
    });

    expect(await acquireAsync(lockInfo(projectRoot, 8096))).toMatchObject({ status: 'in-use' });
  });
});
