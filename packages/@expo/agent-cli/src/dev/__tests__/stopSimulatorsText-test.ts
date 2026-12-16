// @ref llp/0035-one-device-per-worktree.rfc.md §Simulator report
import chalk from 'chalk';

import type { SimulatorReport, SimulatorVerdict } from '../../deviceBinding/simulatorVerdicts';
import { simulatorLines } from '../stopSimulatorsText';

const sim = { udid: 'A', name: 'agent-cli 0b7d41c2' };
const parked = (name: string, idleHours: number): SimulatorVerdict => ({
  kind: 'parked',
  udid: name,
  name,
  projectRoot: `/work/${name}`,
  own: false,
  idleHours,
});
const PARKED =
  '  Kept. The worktree still exists and does not use it now. To remove one, delete its worktree, then run "dev:stop --release" again:';

// The states that the e2e stub machine cannot hold; the e2e test asserts the other groups.
it.each<[string, SimulatorReport, string[]]>([
  [
    'a report that did not run',
    { verdicts: [], error: 'the list did not answer' },
    ['Simulators not checked: the list did not answer'],
  ],
  [
    'no delete command while a file is unreadable',
    {
      verdicts: [{ ...sim, kind: 'unbound', state: 'Shutdown', deleteCommand: null }],
      error: 'E.',
    },
    [
      'Simulators 1 named "agent-cli": 1 that no worktree uses',
      '  Kept. The CLI found no worktree for these. E.',
      '    agent-cli 0b7d41c2  A',
    ],
  ],
  [
    'a delete that failed, with and without an error',
    {
      verdicts: [
        { ...sim, kind: 'worktree-gone', projectRoot: '/gone/a', error: 'exited 1' },
        { ...sim, kind: 'worktree-gone', projectRoot: '/gone/b', error: null },
      ],
      error: null,
    },
    [
      'Simulators 2 named "agent-cli": 2 not deleted',
      '  Not deleted. The worktree no longer exists. The next "dev:stop" tries the delete again:',
      '    agent-cli 0b7d41c2  /gone/a  exited 1',
      '    agent-cli 0b7d41c2  /gone/b',
    ],
  ],
  [
    'the longest idle time first',
    { verdicts: [parked('b', 1), parked('c', 203), parked('a', 0)], error: null },
    [
      'Simulators 3 named "agent-cli": 3 kept for a worktree',
      PARKED,
      '    c  /work/c  idle for 203 hours',
      '    b  /work/b  idle for 1 hour',
      '    a  /work/a  idle for less than 1 hour',
    ],
  ],
])('%s', (_label, report, lines) => {
  chalk.level = 0;
  expect(simulatorLines(report)).toEqual(lines);
});
