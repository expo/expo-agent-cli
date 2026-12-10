import fs from 'node:fs/promises';
import path from 'node:path';

import { executeAgentCliAsync, readStubExpoInvocations, setupFixtureAsync } from '../utils';

it('runs lint without prompting when output is a terminal and input is closed', async () => {
  const projectRoot = await setupFixtureAsync('go-app');
  try {
    const preload = path.join(projectRoot, 'stdout-terminal.cjs');
    // Match a terminal launch with stdin redirected while keeping the test portable.
    await fs.writeFile(preload, 'process.stdout.isTTY = true;\n');
    const result = await executeAgentCliAsync(projectRoot, ['lint', '--fix'], {
      env: { CI: 'false', NODE_OPTIONS: `--require "${preload.replaceAll('\\', '/')}"` },
    });

    expect(result.exitCode).toBe(0);
    // SDK 58's Expo CLI checks stdout and CI when deciding whether to prompt.
    expect(readStubExpoInvocations(projectRoot)).toMatchObject([
      { args: ['lint', '--fix'], ci: '1', isTTY: true },
    ]);
  } finally {
    await fs.rm(path.dirname(projectRoot), { recursive: true, force: true });
  }
});
