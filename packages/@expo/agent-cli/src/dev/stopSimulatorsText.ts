// @ref llp/0035-one-device-per-worktree.rfc.md §Simulator report
import chalk from 'chalk';

import type { SimulatorReport, SimulatorVerdict } from '../deviceBinding/simulatorVerdicts';

type Kind = SimulatorVerdict['kind'];
type Of<K extends Kind> = Extract<SimulatorVerdict, { kind: K }>;

const COUNT: Record<Kind, string> = {
  deleted: 'deleted',
  'in-use': 'in use',
  parked: 'kept for a worktree',
  'worktree-gone': 'not deleted',
  unbound: 'that no worktree uses',
};

const idle = (hours: number) =>
  hours < 1 ? 'idle for less than 1 hour' : `idle for ${hours} ${hours === 1 ? 'hour' : 'hours'}`;

function group<K extends Kind>(
  kind: K,
  heading: string,
  row: (verdict: Of<K>) => string,
  when: (verdict: Of<K>) => boolean = () => true
) {
  const rows = (verdicts: SimulatorVerdict[]) =>
    verdicts
      .filter((verdict): verdict is Of<K> => verdict.kind === kind)
      .filter(when)
      .map(row);
  return { kind: kind as Kind, heading, rows };
}

/** In print order. The heading is the verdict, so each group states it once. */
const GROUPS = [
  group(
    'deleted',
    'Deleted. The worktree no longer exists:',
    (verdict) => `${verdict.name}  ${verdict.projectRoot}`
  ),
  group(
    'in-use',
    'Kept. A worktree uses it now:',
    (verdict) => `${verdict.name}  ${verdict.own ? 'this worktree' : verdict.projectRoot}`
  ),
  group(
    'parked',
    'Kept for this worktree. "dev" starts it again:',
    (verdict) => `${verdict.name}  ${idle(verdict.idleHours)}`,
    (verdict) => verdict.own
  ),
  // A simulator that a worktree chose with --device is never deleted: its command is printed.
  group(
    'parked',
    'Kept. The worktree still exists and does not use it now. To remove one, delete its worktree, then run "dev:stop --release" again:',
    (verdict) => `${verdict.name}  ${verdict.projectRoot}  ${idle(verdict.idleHours)}`,
    (verdict) => !verdict.own
  ),
  group(
    'worktree-gone',
    'Not deleted. The worktree no longer exists. The next "dev:stop" tries the delete again:',
    (verdict) =>
      `${verdict.name}  ${verdict.projectRoot}${verdict.error ? `  ${verdict.error}` : ''}`
  ),
  group(
    'unbound',
    'Kept. No worktree uses these, and the CLI does not delete them. To delete them, run:',
    (verdict) => verdict.deleteCommand ?? `${verdict.name}  ${verdict.udid}`
  ),
];

/** The simulator block of the `dev:stop --release` text report; empty when there is nothing to say. */
export function simulatorLines(report: SimulatorReport | null): string[] {
  if (report == null) return [];
  const label = chalk.bold('Simulators');
  const { verdicts, error } = report;
  if (verdicts.length === 0) return error ? [`${label} not checked: ${error}`] : [];
  const counts = (Object.keys(COUNT) as Kind[])
    .map((kind) => ({ kind, count: verdicts.filter((each) => each.kind === kind).length }))
    .filter(({ count }) => count > 0)
    .map(({ kind, count }) => `${count} ${COUNT[kind]}`);
  const longestIdleFirst = [...verdicts].sort(
    (left, right) =>
      (right.kind === 'parked' ? right.idleHours : 0) -
      (left.kind === 'parked' ? left.idleHours : 0)
  );
  return [
    `${label} ${verdicts.length} named "agent-cli": ${counts.join(', ')}`,
    ...GROUPS.flatMap(({ kind, heading, rows }) => {
      const lines = rows(longestIdleFirst);
      if (lines.length === 0) return [];
      const text =
        kind === 'unbound' && error
          ? `Kept. The CLI found no worktree for these. ${error}`
          : heading;
      return [`  ${text}`, ...lines.map((line) => `    ${line}`)];
    }),
  ];
}
