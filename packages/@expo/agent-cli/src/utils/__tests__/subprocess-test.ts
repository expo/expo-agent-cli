import { spawn } from 'child_process';

import fs from 'fs';

import { vol } from 'memfs';

import { spawnSubprocessAsync } from '../subprocess';
import { mockSpawnChild } from './fakeSpawn';

describe(spawnSubprocessAsync, () => {
  it('preserves an actor name split across UTF-8 chunks', async () => {
    const child = mockSpawnChild();
    const result = spawnSubprocessAsync('eas', ['whoami', '--json'], { output: 'capture' });
    const bytes = Buffer.from('Zoë Robot');
    child.stdout.write(bytes.subarray(0, 3));
    child.stdout.write(bytes.subarray(3));
    child.emit('close', 0, null);
    await expect(result).resolves.toMatchObject({ stdout: 'Zoë Robot' });
  });

  it(`should capture the output and never attach stdin`, async () => {
    const child = mockSpawnChild();

    const promise = spawnSubprocessAsync('eas', ['deploy'], { output: 'capture' });
    child.stdout!.emit('data', 'Deployment URL: https://app--123.expo.app\n');
    child.stderr!.emit('data', 'warning\n');
    child.emit('close', 0, null);

    await expect(promise).resolves.toEqual({
      exitCode: 0,
      stdout: 'Deployment URL: https://app--123.expo.app\n',
      stderr: 'warning\n',
    });
    expect(spawn).toHaveBeenCalledWith(
      'eas',
      ['deploy'],
      expect.objectContaining({ stdio: ['ignore', 'pipe', 'pipe'] })
    );
  });

  it(`should stream and capture at the same time in tee mode`, async () => {
    const stdoutWrite = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const child = mockSpawnChild();

    const promise = spawnSubprocessAsync('eas', ['deploy'], { output: 'tee' });
    child.stdout!.emit('data', 'exporting\n');
    child.stderr!.emit('data', 'slow\n');
    child.emit('close', 0, null);

    await expect(promise).resolves.toMatchObject({ stdout: 'exporting\n', stderr: 'slow\n' });
    expect(stdoutWrite).toHaveBeenCalledWith('exporting\n');
    expect(stderrWrite).toHaveBeenCalledWith('slow\n');
    stdoutWrite.mockRestore();
    stderrWrite.mockRestore();
  });

  it(`should keep stdout to itself and stream stderr in capture-stdout mode`, async () => {
    // The shape of a tool with machine-readable stdout and human progress on stderr: the payload
    // has to be parsed rather than printed, the progress belongs on the terminal as it happens, and
    // it is still captured because a failing tool says why on that same stream.
    const stdoutWrite = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderrWrite = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const child = mockSpawnChild();

    const promise = spawnSubprocessAsync('create-launch', ['--json'], {
      output: 'capture-stdout',
    });
    child.stdout!.emit('data', '{"id":"launch-1"}\n');
    child.stderr!.emit('data', 'Searching for relevant files\n');
    child.emit('close', 0, null);

    await expect(promise).resolves.toEqual({
      exitCode: 0,
      stdout: '{"id":"launch-1"}\n',
      stderr: 'Searching for relevant files\n',
    });
    expect(stdoutWrite).not.toHaveBeenCalled();
    expect(stderrWrite).toHaveBeenCalledWith('Searching for relevant files\n');
    stdoutWrite.mockRestore();
    stderrWrite.mockRestore();
  });

  it(`should hand the terminal to the child in inherit mode`, async () => {
    const child = mockSpawnChild({ piped: false });

    const promise = spawnSubprocessAsync('create-expo', ['my-app'], { output: 'inherit' });
    child.emit('close', 0, null);

    await expect(promise).resolves.toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(spawn).toHaveBeenCalledWith(
      'create-expo',
      ['my-app'],
      expect.objectContaining({ stdio: ['ignore', 'inherit', 'inherit'] })
    );
  });

  it(`should forward the exit code of a failed run`, async () => {
    const child = mockSpawnChild();

    const promise = spawnSubprocessAsync('eas', ['build'], { output: 'capture' });
    child.stderr!.emit('data', 'Build failed\n');
    child.emit('close', 7, null);

    await expect(promise).resolves.toMatchObject({ exitCode: 7 });
  });

  it(`should report a missing binary instead of rejecting`, async () => {
    const child = mockSpawnChild();

    const promise = spawnSubprocessAsync('eas', ['deploy'], { output: 'capture' });
    const error: NodeJS.ErrnoException = new Error('spawn eas ENOENT');
    error.code = 'ENOENT';
    child.emit('error', error);

    await expect(promise).resolves.toMatchObject({ exitCode: null, spawnError: error });
  });

  it(`should spawn nothing when the signal aborted before the spawn`, async () => {
    const abort = new AbortController();
    abort.abort(new Error('stopped'));

    await expect(spawnSubprocessAsync('eas', ['build'], { signal: abort.signal })).rejects.toThrow(
      'stopped'
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    { signal: 'SIGINT', exitCode: 130 },
    { signal: 'SIGTERM', exitCode: 143 },
    { signal: 'SIGHUP', exitCode: 129 },
    { signal: 'SIGQUIT', exitCode: 131 },
  ] as const)(
    `forwards $signal, and rejects also when the child then exits 0`,
    async ({ signal, exitCode }) => {
      const child = mockSpawnChild();
      const before = process.listenerCount(signal);

      const promise = spawnSubprocessAsync('expo', ['export'], { output: 'capture' });
      process.emit(signal, signal);
      expect(child.kill).toHaveBeenCalledWith(signal);
      child.emit('close', 0, null);

      await expect(promise).rejects.toMatchObject({ code: 'INTERRUPTED', exitCode });
      // The listener is removed once the child is gone, or `@expo/agent-cli` would keep ignoring signals.
      expect(process.listenerCount(signal)).toBe(before);
    }
  );

  it(`gives the result to a command that listens to the signal itself`, async () => {
    const child = mockSpawnChild();
    const listener = vi.fn();
    process.on('SIGTERM', listener);

    const promise = spawnSubprocessAsync('expo', ['export'], { output: 'capture' });
    process.emit('SIGTERM', 'SIGTERM');
    child.emit('close', 0, null);

    await expect(promise).resolves.toMatchObject({ exitCode: 143, signal: 'SIGTERM' });
    expect(listener).toHaveBeenCalledOnce();
    process.off('SIGTERM', listener);
  });

  // Layer 2 of the needs-human detection: a child is told that nobody can answer it, in the way
  // the tool understands (llp/0010 §Needs-human protocol).
  it(`should merge the given environment over this process' own`, async () => {
    const child = mockSpawnChild();

    const promise = spawnSubprocessAsync('expo', ['export'], { env: { CI: '1' } });
    child.emit('close', 0, null);
    await promise;

    const options = vi.mocked(spawn).mock.calls[0]![2] as any;
    expect(options.env.CI).toBe('1');
    // After spreading `process.env` the keys are a plain object. Windows stores the
    // search path as `Path`, and `process.env.PATH` only case-folds on the special env object.
    expect(options.env.PATH ?? options.env.Path).toBe(process.env.PATH ?? process.env.Path);
  });

  it(`should let the child inherit the environment when nothing is added`, async () => {
    const child = mockSpawnChild();

    const promise = spawnSubprocessAsync('expo', ['export']);
    child.emit('close', 0, null);
    await promise;

    expect((vi.mocked(spawn).mock.calls[0]![2] as any).env).toBeUndefined();
  });

  describe('the prompt-hang guard', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it(`kills a child that went silent on a question, and quotes the line`, async () => {
      const child = mockSpawnChild();

      const promise = spawnSubprocessAsync('eas', ['deploy'], { promptGuard: true });
      child.stderr!.emit('data', 'Resolving the project\n? Select a platform\n');
      vi.advanceTimersByTime(20_000);
      expect(child.kill).toHaveBeenCalled();
      child.emit('close', null, 'SIGTERM');

      await expect(promise).resolves.toMatchObject({
        exitCode: null,
        promptHang: '? Select a platform',
      });
    });

    it(`leaves a child that is silent without asking anything alone`, async () => {
      const child = mockSpawnChild();

      const promise = spawnSubprocessAsync('eas', ['build'], { promptGuard: true });
      child.stderr!.emit('data', 'Compiling native code\n');
      vi.advanceTimersByTime(120_000);
      expect(child.kill).not.toHaveBeenCalled();
      child.emit('close', 0, null);

      await expect(promise).resolves.toMatchObject({ exitCode: 0 });
    });

    it(`restarts the window every time the child writes something`, async () => {
      const child = mockSpawnChild();

      const promise = spawnSubprocessAsync('eas', ['deploy'], { promptGuard: true });
      child.stderr!.emit('data', '? Select a platform\n');
      vi.advanceTimersByTime(15_000);
      child.stderr!.emit('data', 'ios\nUploading\n');
      vi.advanceTimersByTime(15_000);

      expect(child.kill).not.toHaveBeenCalled();
      child.emit('close', 0, null);
      await promise;
    });

    it(`never runs in inherit mode, where a person can answer`, async () => {
      const child = mockSpawnChild({ piped: false });

      const promise = spawnSubprocessAsync('create-expo', ['my-app'], {
        output: 'inherit',
        promptGuard: true,
      });
      vi.advanceTimersByTime(120_000);
      expect(child.kill).not.toHaveBeenCalled();
      child.emit('close', 0, null);

      await expect(promise).resolves.toEqual({
        exitCode: 0,
        stdout: '',
        stderr: '',
      });
    });

    it(`is off unless the caller asks for it`, async () => {
      const child = mockSpawnChild();

      const promise = spawnSubprocessAsync('eas', ['deploy']);
      child.stderr!.emit('data', '? Select a platform\n');
      vi.advanceTimersByTime(120_000);
      expect(child.kill).not.toHaveBeenCalled();
      child.emit('close', 0, null);

      await promise;
    });
  });
});

// @ref llp/0012-build-explain.rfc.md §What ships
describe('logFile', () => {
  const logFile = '/project/.expo/dev/logs/build-ios.log';
  afterEach(() => vol.reset());

  it('replaces an older log with both streams, in arrival order', async () => {
    vol.fromJSON({ [logFile]: 'the build before\n' });
    const child = mockSpawnChild();

    const promise = spawnSubprocessAsync('expo', ['run:ios'], { output: 'capture', logFile });
    child.stdout!.emit('data', '› Compiling\n');
    child.stderr!.emit('data', 'error: no such module\n');
    child.stdout!.emit('data', '› Build Failed\n');
    child.emit('close', 65, null);
    await promise;

    expect(vol.readFileSync(logFile, 'utf8')).toBe(
      '› Compiling\nerror: no such module\n› Build Failed\n'
    );
  });

  it('publishes the finished log without writing through a destination symlink', async () => {
    const target = '/project/keep.txt';
    vol.fromJSON({ [target]: 'keep this', [logFile]: '' });
    vol.unlinkSync(logFile);
    vol.symlinkSync(target, logFile);
    const child = mockSpawnChild();

    const promise = spawnSubprocessAsync('expo', ['run:ios'], { output: 'capture', logFile });
    child.stderr!.emit('data', 'build failed\n');
    expect(vol.existsSync(logFile)).toBe(false);
    child.emit('close', 65, null);

    await expect(promise).resolves.toMatchObject({ exitCode: 65, logFileWritten: true });
    expect(vol.readFileSync(target, 'utf8')).toBe('keep this');
    expect(vol.readFileSync(logFile, 'utf8')).toBe('build failed\n');
  });

  it.each(['ios', 'android'])('freezes the %s build log before Metro exits', async (platform) => {
    const child = mockSpawnChild();
    const build = new AbortController();
    const file = `/project/.expo/dev/logs/build-${platform}.log`;
    const promise = spawnSubprocessAsync('expo', [`run:${platform}`], {
      logFile: file,
      logCaptureUntil: build.signal,
    });

    child.stdout!.emit('data', 'build output\n');
    build.abort();
    expect(vol.readFileSync(file, 'utf8')).toBe('build output\n');
    child.stderr!.emit('data', 'later Metro output\n');
    child.emit('close', 0, null);

    await expect(promise).resolves.toMatchObject({
      logFileWritten: true,
      stderr: 'later Metro output\n',
    });
    expect(vol.readFileSync(file, 'utf8')).toBe('build output\n');
  });

  it('discards an empty capture even if output arrives after the cutoff', async () => {
    const child = mockSpawnChild();
    const build = new AbortController();
    const promise = spawnSubprocessAsync('expo', ['run:ios'], {
      logFile,
      logCaptureUntil: build.signal,
    });
    build.abort();
    child.stdout!.emit('data', 'later Metro output\n');
    child.emit('close', 0, null);

    expect((await promise).logFileWritten).toBeUndefined();
    expect(vol.readdirSync('/project/.expo/dev/logs')).toEqual([]);
  });

  it('discards the whole log after a short write even when later output succeeds', async () => {
    const child = mockSpawnChild();
    const promise = spawnSubprocessAsync('expo', ['run:ios'], { logFile });
    child.stdout!.emit('data', 'first\n');
    const write = vi.spyOn(fs, 'writeSync').mockReturnValueOnce(1);
    try {
      child.stderr!.emit('data', 'incomplete\n');
    } finally {
      write.mockRestore();
    }
    child.stdout!.emit('data', 'last\n');
    child.emit('close', 0, null);

    expect((await promise).logFileWritten).toBeUndefined();
    expect(vol.readdirSync('/project/.expo/dev/logs')).toEqual([]);
  });

  it('writes nothing in inherit mode, where no byte passes through', async () => {
    const child = mockSpawnChild({ piped: false });

    const promise = spawnSubprocessAsync('expo', ['run:ios'], { output: 'inherit', logFile });
    child.emit('close', 0, null);
    await promise;

    expect(vol.existsSync(logFile)).toBe(false);
  });
});
