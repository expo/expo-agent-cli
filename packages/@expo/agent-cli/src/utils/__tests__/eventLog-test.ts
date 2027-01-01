// @ref llp/0004-smart-start-and-project-state.rfc.md §Decision table
// Follow this process's own event log, against a real `2g` session.

import net from 'net';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'path';
import { events, getEventLoggerInfo, installEventLogger } from '2g';

import { followEvents, readEventFile } from '../eventLog';

vi.unmock('fs');
vi.unmock('node:fs');

const logEvent = events('follow') as unknown as (name: string, data: object) => void;

beforeAll(() => installEventLogger({ command: 'eventLog-test' }));

/** Follow the marks in the background. `followed` fills as they arrive. */
function followMarks(intervalMs?: number) {
  const done = new AbortController();
  const followed: unknown[] = [];
  const following = (async () => {
    const options = { since: startedAt, signal: done.signal, intervalMs };
    for await (const { n } of followEvents('follow:mark', options)) followed.push(n);
  })();
  const stopAsync = async () => {
    done.abort();
    await following;
  };
  return { followed, stopAsync };
}

/** A failure tells a mark that is older than `startedAt` from one that the follower did not see. */
function waitForMarks(check: () => void, options?: { interval: number }) {
  return vi.waitFor(check, options).catch((error: Error) => {
    const log = path.join(getEventLoggerInfo()!.sessionDir!, '0.jsonl');
    const marks = readEventFile(log, { name: 'follow:mark' }).map(({ n, _t }) => `${n} at ${_t}`);
    error.message += `\nstartedAt: ${startedAt}, marks in the log: ${marks.join(', ') || 'none'}`;
    throw error;
  });
}

// The clock of `2g`. On Windows, `Date.now()` can be some milliseconds ahead of it.
let startedAt: number;
beforeEach(async () => {
  await delay(5);
  startedAt = Math.floor(performance.timeOrigin + performance.now());
});

// `2g` 1.0.1 writes log lines to the descriptor of a session's follower after the follower left. By
// then the descriptor can be the output pipe of a child process.
it(`follows the session of this process without a connection to it`, async () => {
  const connect = vi.spyOn(net, 'connect');
  const { followed, stopAsync } = followMarks();

  logEvent('mark', { n: 1 });
  await waitForMarks(() => expect(followed).toEqual([1]));
  // More than a session keeps: three files of 512 KB. The first mark is gone after these lines.
  for (let line = 0; line < 1700; line++) logEvent('pad', { pad: 'x'.repeat(1024) });
  logEvent('mark', { n: 2 });
  await waitForMarks(() => expect(followed).toEqual([1, 2]));

  await delay(120);
  await stopAsync();
  expect(followed).toEqual([1, 2]);
  expect(connect).not.toHaveBeenCalled();
});

// The port watch leaves while the install watch still reads. In `2g` 1.0.1, a flush that starts during
// another one can stay without an end, so a follower that flushes can stop here.
it(`goes on after another follower left`, async () => {
  const install = followMarks(0);
  for (let n = 1; n <= 60; n++) {
    const port = followMarks(0);
    for (let pad = 0; pad < 4; pad++) {
      logEvent('pad', { pad });
      await new Promise((resolve) => setImmediate(resolve));
    }
    logEvent('mark', { n });
    await waitForMarks(() => expect(port.followed.at(-1)).toBe(n), { interval: 1 });
    await port.stopAsync();
    await waitForMarks(() => expect(install.followed.at(-1)).toBe(n), { interval: 1 });
  }
  await install.stopAsync();
});
