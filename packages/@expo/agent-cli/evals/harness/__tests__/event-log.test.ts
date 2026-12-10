import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';

import { withEventLogFile } from '../../event-log.mjs';
import { runProcess } from '../process';
import { packageRoot } from '../workspace';

it('keeps Tier 0 evidence when the evaluator is already logging to 2g', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'eval-event-log-'));
  const require = createRequire(import.meta.url);
  const twoG = pathToFileURL(require.resolve('2g')).href;
  const preload = `import { installEventLogger } from ${JSON.stringify(twoG)};
    installEventLogger({ command: 'tier-zero evaluator' });`;
  try {
    const result = await runProcess(
      process.execPath,
      [
        '--import',
        `data:text/javascript,${encodeURIComponent(preload)}`,
        'evals/run.mjs',
        '--tier',
        '0',
        '--scenario',
        'dev-plan',
      ],
      {
        cwd: packageRoot,
        env: withEventLogFile({ ...process.env, TMPDIR: temp }, path.join(temp, 'parent.jsonl')),
      }
    );

    expect(result.stdout).toContain('PASS jsonl-event cli:followups');
    expect(result.exitCode).toBe(0);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
});
