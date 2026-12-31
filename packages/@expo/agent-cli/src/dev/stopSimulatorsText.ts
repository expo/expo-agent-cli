// @ref llp/0035-one-device-per-worktree.rfc.md §Simulator report
import chalk from 'chalk';

import { IDLE_LIMIT_DAYS } from '../deviceBinding/types';
import type { SimulatorReport } from '../deviceBinding/simulatorVerdicts';
import { PROGRAM_PREFIX } from '../programName';

/** The simulator block of the `dev:stop --release` text report; empty when there is nothing to say. */
export function simulatorLines(report: SimulatorReport | null): string[] {
  if (report == null) return [];
  const title = chalk.bold('Simulators:');
  const { verdicts, unreadableFiles, error } = report;
  if (error) return [`${title} not checked. ${error}`];
  if (verdicts.length === 0) return [];
  const unbound = verdicts.flatMap((verdict) => (verdict.kind === 'unbound' ? [verdict] : []));
  const bound = verdicts.length - unbound.length;
  const unreadable = unreadableFiles.length > 0;
  // In print order.
  const groups = [
    {
      count: bound,
      label: 'bound to a worktree',
      heading: `"${PROGRAM_PREFIX} dev --ios" deletes a bound simulator when its worktree no longer exists or did not use it for ${IDLE_LIMIT_DAYS} days.`,
      rows: [],
    },
    {
      count: unbound.length,
      label: unreadable ? 'with no readable binding' : 'bound to no worktree',
      heading: unreadable
        ? `Not deleted. The CLI found no worktree for these, but it cannot read ${unreadableFiles.join(', ')}. An unreadable file can name any simulator, so the CLI prints no delete command:`
        : 'Not deleted. No worktree uses these, and the CLI does not delete them. To delete them, run:',
      rows: unbound.map(({ deleteCommand, name, udid }) => deleteCommand ?? `${name}  ${udid}`),
    },
  ].filter(({ count }) => count > 0);
  return [
    `${title} ${verdicts.length} named "agent-cli" remain. ${groups.map(({ count, label }) => `${count} ${label}`).join(', ')}`,
    ...groups.flatMap(({ heading, rows }) => [`  ${heading}`, ...rows.map((row) => `    ${row}`)]),
  ];
}
