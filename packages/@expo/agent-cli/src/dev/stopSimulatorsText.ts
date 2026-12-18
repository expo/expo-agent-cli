// @ref llp/0035-one-device-per-worktree.rfc.md §Simulator report
import chalk from 'chalk';

import type { SimulatorReport, SimulatorVerdict } from '../deviceBinding/simulatorVerdicts';
import { PROGRAM_PREFIX } from '../programName';

const idle = (hours: number) =>
  hours < 1 ? 'idle' : `idle for at least ${hours} ${hours === 1 ? 'hour' : 'hours'}`;

function row(verdict: SimulatorVerdict): string {
  switch (verdict.kind) {
    case 'in-use':
      return `${verdict.name}  ${verdict.projectRoot}  used in the last hour`;
    case 'parked':
      return `${verdict.name}  ${verdict.projectRoot}  ${idle(verdict.idleHours)}`;
    case 'worktree-gone':
      return `${verdict.name}  ${verdict.projectRoot}  the worktree no longer exists`;
    case 'unbound':
      return verdict.deleteCommand ?? `${verdict.name}  ${verdict.udid}`;
  }
}

const idleOrder = (verdict: SimulatorVerdict) =>
  verdict.kind === 'parked' ? verdict.idleHours : -1;

/** The simulator block of the `dev:stop --release` text report; empty when there is nothing to say. */
export function simulatorLines(report: SimulatorReport | null): string[] {
  if (report == null) return [];
  const title = chalk.bold('Simulators:');
  const { verdicts, unreadableFiles, error } = report;
  if (error) return [`${title} not checked. ${error}`];
  if (verdicts.length === 0) return [];
  // In print order.
  const groups = [
    {
      label: 'bound to a worktree',
      heading: `Not deleted. A worktree binds each of these. After a worktree no longer exists, "${PROGRAM_PREFIX} dev:stop --release" deletes the simulator that the CLI made for it:`,
      rows: verdicts
        .filter(({ kind }) => kind !== 'unbound')
        .sort((left, right) => idleOrder(right) - idleOrder(left)),
    },
    {
      label: unreadableFiles.length > 0 ? 'with no readable binding' : 'bound to no worktree',
      heading:
        unreadableFiles.length > 0
          ? `Not deleted. The CLI found no worktree for these, but it cannot read ${unreadableFiles.join(', ')}. An unreadable file can name any simulator, so the CLI prints no delete command:`
          : 'Not deleted. No worktree uses these, and the CLI does not delete them. To delete them, run:',
      rows: verdicts.filter(({ kind }) => kind === 'unbound'),
    },
  ].filter(({ rows }) => rows.length > 0);
  return [
    `${title} ${verdicts.length} named "agent-cli" remain. ${groups.map(({ rows, label }) => `${rows.length} ${label}`).join(', ')}`,
    ...groups.flatMap(({ heading, rows }) => [
      `  ${heading}`,
      ...rows.map((each) => `    ${row(each)}`),
    ]),
  ];
}
