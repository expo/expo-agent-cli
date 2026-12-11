import { cleanUpDetachedAsync, detachEnv } from '../detachUtils';
import { executeAgentCliAsync, freePortAsync, setupFixtureAsync, stubExpoEnv } from '../utils';

it('reports Metro recovery for a successful install while the server is running', async () => {
  const projectRoot = await setupFixtureAsync('go-app');
  const port = await freePortAsync();
  const env = stubExpoEnv(projectRoot);
  const install = ['install', '--no-agent-skills'];
  const followUps = async (...args: string[]) =>
    JSON.parse(
      (await executeAgentCliAsync(projectRoot, [...install, '--json', ...args], { env })).stdout
    ).followups;
  const stop = expect.objectContaining({ id: 'dev-stop' });
  const restart = expect.objectContaining({
    id: 'dev-stop',
    command: 'npx @expo/agent-cli dev:stop',
    why: expect.stringMatching(/repeat the original dev or start command/),
  });

  try {
    expect(await followUps()).not.toContainEqual(stop);
    await executeAgentCliAsync(projectRoot, ['dev', '--web', '--detach', '--port', String(port)], {
      env: { ...detachEnv(projectRoot, port), STUB_EXPO_LISTEN: '1' },
    });
    expect(await followUps()).toEqual([restart]);
    expect(await followUps('fake-js-lib')).toEqual([
      restart,
      expect.objectContaining({ id: 'typecheck' }),
    ]);
    const named = await executeAgentCliAsync(projectRoot, [...install, 'fake-js-lib'], { env });
    expect(named.stdout).toContain('reload the app after Metro sees the installed packages');
    expect(await followUps('--check')).not.toContainEqual(stop);
    expect(await followUps('--no-followups')).not.toContainEqual(stop);
  } finally {
    await cleanUpDetachedAsync(projectRoot);
  }
});
