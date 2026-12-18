// @ref llp/0035-one-device-per-worktree.rfc.md §Simulator report
// `e2e/__tests__/device-lifecycle-test.ts` has the text of a run with no failure.
import chalk from 'chalk';

import type { SimulatorReport } from '../../deviceBinding/simulatorVerdicts';
import { simulatorLines } from '../stopSimulatorsText';

const sim = { udid: 'A', name: 'agent-cli 0b7d41c2' };

it.each<[string, SimulatorReport, string[]]>([
  [
    'a report that did not run',
    { verdicts: [], unreadableFiles: [], error: 'The list did not answer.' },
    ['Simulators: not checked. The list did not answer.'],
  ],
  [
    'the unreadable file in place of a delete command',
    {
      verdicts: [{ ...sim, kind: 'unbound', deleteCommand: null }],
      unreadableFiles: ['/registry/x.json'],
      error: null,
    },
    [
      'Simulators: 1 named "agent-cli" remain. 1 with no readable binding',
      '  Not deleted. The CLI found no worktree for these, but it cannot read /registry/x.json. An unreadable file can name any simulator, so the CLI prints no delete command:',
      '    agent-cli 0b7d41c2  A',
    ],
  ],
])('%s', (_label, report, lines) => {
  chalk.level = 0;
  expect(simulatorLines(report)).toEqual(lines);
});
