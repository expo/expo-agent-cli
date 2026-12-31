import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { getTelemetryIdentityAsync } from '../identity';

// memfs does not have the Windows rules for a file that another worker has open.
vi.unmock('node:fs/promises');
vi.unmock('node:os');

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), 'telemetry identity '));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it.each([
  ['missing', undefined],
  ['corrupt', 'corrupt'],
])(
  'gives concurrent workers one ID when the file is %s',
  { timeout: 30_000 },
  async (_state, content) => {
    for (let round = 0; round < 100; round++) {
      const home = path.join(root, String(round));
      await fs.mkdir(home);
      if (content) await fs.writeFile(path.join(home, 'agent-cli-telemetry-id'), content);
      vi.stubEnv('__UNSAFE_EXPO_HOME_DIRECTORY', home);

      const identities = await Promise.all(
        Array.from({ length: 8 }, () => getTelemetryIdentityAsync())
      );

      expect(new Set(identities.map((identity) => identity.anonymousId)).size).toBe(1);
    }
  }
);
