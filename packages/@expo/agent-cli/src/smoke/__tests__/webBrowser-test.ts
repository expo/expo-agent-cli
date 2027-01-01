import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { checkBrowserPageAsync } from '../webBrowser';

vi.unmock('node:fs');
vi.unmock('node:fs/promises');
vi.unmock('node:child_process');

// A long `--timeout` is also for a slow computer, so it never gives the browser less time.
// Windows cannot start a script as a browser.
it.skipIf(process.platform === 'win32').each([
  { minStartMs: 200, pageMs: 10 },
  { minStartMs: 10, pageMs: 200 },
])('gives a browser the longer of $minStartMs ms and $pageMs ms to start', async (limits) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silent-chrome-'));
  const silentChrome = path.join(directory, 'chrome');
  fs.writeFileSync(silentChrome, '#!/bin/sh\nexec sleep 60\n', { mode: 0o755 });
  try {
    await expect(
      checkBrowserPageAsync(
        silentChrome,
        new URL('http://127.0.0.1/'),
        { ...limits, windowMs: 10 },
        new AbortController().signal
      )
    ).rejects.toThrow('within 200ms. A --timeout above');
  } finally {
    fs.rmSync(directory, { recursive: true });
  }
});
