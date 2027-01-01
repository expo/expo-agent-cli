// @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
// Worktrees of one machine share an Expo home, and with it the record of which worktree has which
// dev server port.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { isPortBindableAsync } from '../../src/dev/portCollision';
import { cleanUpDetachedAsync, STUB_ALIVE_MS } from '../detachUtils';
import {
  executeAgentCliAsync,
  expoHomeOf,
  freePortAsync,
  readStubExpoInvocations,
  setupFixtureAsync,
  stubExpoEnv,
} from '../utils';
import { installStubAdbAsync } from './installedAppStubs';

/**
 * The first of three free ports in a row. They are below the ports that a system gives out for port
 * 0, so a test that runs at the same time takes none of them.
 */
async function freePortRowAsync(): Promise<number> {
  for (;;) {
    const first = 20_000 + Math.floor(Math.random() * 10_000);
    const free = await Promise.all([first, first + 1, first + 2].map(isPortBindableAsync));
    if (!free.includes(false)) return first;
  }
}

/** Worktrees with one Expo home. `dev` starts to look for a port at `first`, which is free. */
async function worktreesAsync(count: number) {
  const roots = await Promise.all(
    Array.from({ length: count }, async () =>
      fs.promises.realpath(await setupFixtureAsync('go-app'))
    )
  );
  const first = await freePortRowAsync();
  const env = (root: string, extra: Record<string, string> = {}) => ({
    ...stubExpoEnv(root),
    STUB_EXPO_LISTEN: '1',
    STUB_EXPO_DELAY_MS: STUB_ALIVE_MS,
    RCT_METRO_PORT: String(first),
    __UNSAFE_EXPO_HOME_DIRECTORY: expoHomeOf(roots[0]!),
    ...extra,
  });
  return {
    roots,
    first,
    env,
    dev: async (root: string, args: string[], extra?: Record<string, string>) =>
      await executeAgentCliAsync(root, ['dev', '--json', ...args], {
        env: env(root, extra),
        reject: false,
      }),
    stop: async (root: string, args: string[] = [], extra?: Record<string, string>) =>
      await executeAgentCliAsync(root, ['dev:stop', ...args, '--json'], { env: env(root, extra) }),
    cleanUp: async () => void (await Promise.all(roots.map((root) => cleanUpDetachedAsync(root)))),
  };
}

/** The first worktree served on `port`, stopped, and keeps its emulator. */
async function keepDeviceOnAsync(
  { roots, dev, stop }: Awaited<ReturnType<typeof worktreesAsync>>,
  port: number
) {
  const adb = await installStubAdbAsync(roots[0]!, 'host.exp.exponent');
  const started = await dev(roots[0]!, ['--web', '--detach', '--port', String(port)], adb.env);
  expect(started.exitCode, started.all).toBe(0);
  await stop(roots[0]!);
  return { ...adb.env, AGENT_CLI_NO_DEVICE: '0' };
}

const startedPorts = (root: string) =>
  readStubExpoInvocations(root)
    .filter(({ args }) => args[0] === 'start')
    .map(({ args }) => Number(args.at(-1)));

it('gives each of three runs at the same time its own port, which a fourth cannot take and status does not suggest', async () => {
  const { roots, env, dev, cleanUp } = await worktreesAsync(4);
  const fourth = roots.pop()!;
  try {
    // A stub that never listens is a run that builds: it has its port and did not bind it yet.
    const runs = await Promise.all(
      roots.map((root) => dev(root, ['--web', '--detach'], { STUB_EXPO_LISTEN: '' }))
    );

    for (const run of runs) expect(run.exitCode, run.all).toBe(0);
    const ports = runs.map((run) => JSON.parse(run.stdout).port);
    expect(new Set(ports).size).toBe(3);
    expect(roots.map(startedPorts)).toEqual(ports.map((port) => [port]));

    const refused = await dev(fourth, ['--web', '--detach', '--port', String(ports[0])]);
    expect(refused.exitCode, refused.all).toBe(20);
    const { code, message } = JSON.parse(refused.stdout).error;
    expect(code).toBe('PORT_IN_USE');
    expect(message).toContain(`"npx @expo/agent-cli dev:stop" in ${roots[0]}`);
    expect(startedPorts(fourth)).toEqual([]);

    const url = ['--dev-server-url', `http://127.0.0.1:${ports[0]}`];
    const status = await executeAgentCliAsync(fourth, ['status', '--json', ...url], {
      env: env(fourth),
    });
    const { command } = JSON.parse(status.stdout).next;
    expect(command).toContain(' dev --');
    expect(command).not.toContain(String(ports[0]));
  } finally {
    await cleanUp();
  }
});

it('gives a port to one of three runs that name it at the same time', async () => {
  const { roots, first, dev, cleanUp } = await worktreesAsync(3);
  try {
    const args = ['--web', '--detach', '--port', String(first)];
    const runs = await Promise.all(roots.map((root) => dev(root, args, { STUB_EXPO_LISTEN: '' })));
    expect(runs.map((run) => run.exitCode).sort()).toEqual([0, 20, 20]);
  } finally {
    await cleanUp();
  }
});

it('keeps the port of a stopped worktree while it keeps a device, and a named --port still wins', async () => {
  const worktrees = await worktreesAsync(2);
  const { roots, first, dev, stop, cleanUp } = worktrees;
  const [kept, other] = roots as [string, string];
  const planned = async (root: string) =>
    JSON.parse((await dev(root, ['--web', '--plan'])).stdout).devServerPort;
  try {
    await keepDeviceOnAsync(worktrees, first);

    const picked = { port: first + 1, movedFrom: first, state: 'picked', keptFor: kept };
    expect(await planned(other)).toEqual(picked);
    expect((await planned(kept)).port).toBe(first);

    const busy = { STUB_EXPO_PORT_BUSY: String(first + 1), STUB_EXPO_DELAY_MS: '500' };
    const retried = await dev(other, ['--web'], busy);
    expect(JSON.parse(retried.stdout).devServerPort).toEqual({
      ...picked,
      port: expect.any(Number),
    });

    const moved = await dev(other, ['--web', '--detach']);
    expect(moved.exitCode, moved.all).toBe(0);
    expect(JSON.parse(moved.stdout).portMoved).toEqual({
      from: first,
      to: expect.any(Number),
      keptFor: kept,
    });
    await stop(other);

    const named = await dev(other, ['--web', '--detach', '--port', String(first)]);
    expect(named.exitCode, named.all).toBe(0);
    expect(JSON.parse(named.stdout)).toMatchObject({ port: first, portMoved: null });
    expect(await planned(kept)).toMatchObject({ movedFrom: first, keptFor: other });
    await stop(other);

    // The other worktree has no device, so nothing of it is left on the port.
    expect((await planned(kept)).port).toBe(first);
  } finally {
    await cleanUp();
  }
});

it('keeps the earlier port of a worktree that moved, while it keeps the device that was on it', async () => {
  const worktrees = await worktreesAsync(2);
  const { roots, first, dev, cleanUp } = worktrees;
  const [moved, other] = roots as [string, string];
  try {
    await keepDeviceOnAsync(worktrees, first + 1);
    const run = await dev(moved, ['--web', '--detach']);
    expect(JSON.parse(run.stdout).port, run.all).toBe(first);

    const plan = await dev(other, ['--web', '--plan']);
    expect(JSON.parse(plan.stdout).devServerPort.port).toBeGreaterThan(first + 1);
  } finally {
    await cleanUp();
  }
});

it('gives the port back with dev:stop --release', async () => {
  const worktrees = await worktreesAsync(2);
  const { roots, first, dev, stop, cleanUp } = worktrees;
  try {
    const devices = await keepDeviceOnAsync(worktrees, first);
    await stop(roots[0]!, ['--release'], devices);

    const plan = await dev(roots[1]!, ['--web', '--plan']);
    expect(JSON.parse(plan.stdout).devServerPort).toEqual({
      port: first,
      movedFrom: null,
      state: 'picked',
    });
  } finally {
    await cleanUp();
  }
});

it('keeps no port for a dev server that listens on the one named after --', async () => {
  const { roots, first, dev, cleanUp } = await worktreesAsync(2);
  const served = await freePortAsync();
  try {
    const run = await dev(roots[0]!, ['--web', '--detach', '--', '--port', String(served)]);
    expect(JSON.parse(run.stdout).port, run.all).toBe(served);

    const plan = await dev(roots[1]!, ['--web', '--plan']);
    expect(JSON.parse(plan.stdout).devServerPort.port).toBe(first);
  } finally {
    await cleanUp();
  }
});

it.each(['the busy-port retry', 'the command PORT_IN_USE suggests'])(
  '%s skips the port that another worktree keeps',
  async (source) => {
    const worktrees = await worktreesAsync(2);
    const { roots, first, dev, cleanUp } = worktrees;
    const other = roots[1]!;
    const holder = net.createServer((socket) => socket.destroy());
    try {
      await keepDeviceOnAsync(worktrees, first + 1);
      let run;
      if (source === 'the busy-port retry') {
        run = await dev(other, ['--web', '--detach'], { STUB_EXPO_PORT_BUSY: String(first) });
      } else {
        await new Promise<void>((resolve) => holder.listen(first, () => resolve()));
        const refused = await dev(other, ['--web', '--detach', '--port', String(first)]);
        expect(refused.exitCode, refused.all).toBe(20);
        const { code, suggestedCommand } = JSON.parse(refused.stdout).error;
        expect(code).toBe('PORT_IN_USE');
        const args: string[] = suggestedCommand.split(' ').slice(3);
        run = await dev(
          other,
          args.filter((arg) => arg !== '--json')
        );
      }
      expect(run.exitCode, run.all).toBe(0);
      expect(JSON.parse(run.stdout).port).toBeGreaterThan(first + 1);
    } finally {
      await cleanUp();
      if (holder.listening) await new Promise((resolve) => holder.close(resolve));
    }
  }
);

// An agent sandbox can make the home directory read-only.
it('starts, and says so, when the port cannot be recorded', async () => {
  const { roots, first, dev, cleanUp } = await worktreesAsync(1);
  const [root] = roots as [string];
  const file = path.join(root, 'not-a-directory');
  await fs.promises.writeFile(file, '');
  try {
    const run = await dev(root, ['--web', '--detach'], {
      __UNSAFE_EXPO_HOME_DIRECTORY: path.join(file, 'home'),
    });
    expect(run.exitCode, run.all).toBe(0);
    expect(JSON.parse(run.stdout).port).toBe(first);
  } finally {
    await cleanUp();
  }
});
