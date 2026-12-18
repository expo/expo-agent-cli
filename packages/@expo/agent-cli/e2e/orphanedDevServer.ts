import {
  freePortAsync,
  spawnAgentCli,
  waitForDevLockAsync,
  waitForAsync,
  readRunRecord,
  readDevLockAsync,
} from './utils';
export async function answersStatusAsync(port: number): Promise<boolean> {
  try {
    return (await fetch(`http://127.0.0.1:${port}/status`)).ok;
  } catch {
    return false;
  }
}

export function killGroup(pid: number) {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The group is already gone.
  }
}

/**
 * A foreground `dev` whose CLI process gets SIGKILL. Its `expo start` child keeps serving the port
 * with no lock. Only the CLI pid is signalled, never its process group.
 */
export async function startOrphanedDevServerAsync(
  projectRoot: string,
  platform: 'ios' | 'web' = 'ios'
): Promise<{ port: number; cleanup(): void }> {
  const port = await freePortAsync();
  // A named port, as a person passes it: Metro reports its port only to the CLI that dies.
  const child = spawnAgentCli(projectRoot, ['dev', `--${platform}`, '--port', String(port)], {
    env: { STUB_EXPO_LISTEN: '1', STUB_EXPO_DELAY_MS: '120000' },
  });
  const cleanup = () => killGroup(child.pid!);
  try {
    expect(await waitForDevLockAsync(projectRoot)).toMatchObject({ port, pid: child.pid });
    // The run notes which process listens once Metro answers.
    await waitForAsync(() => readRunRecord(projectRoot) != null, 5000);
    expect(readRunRecord(projectRoot)).toEqual({
      version: 1,
      pid: child.pid,
      port,
      serverPid: expect.any(Number),
    });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    process.kill(child.pid!, 'SIGKILL');
    await exited;
    expect(await readDevLockAsync(projectRoot)).toBeNull();
    expect(await answersStatusAsync(port)).toBe(true);
    return { port, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
