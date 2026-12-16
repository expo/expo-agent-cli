// @ref llp/0035-one-device-per-worktree.rfc.md §Simulator report
import type { CleanupReport } from '../cleanup';
import { deviceReport } from '../records';
import {
  reportSimulatorsAsync,
  simulatorVerdicts,
  type BoundSimulator,
  type SimulatorVerdictInput,
} from '../simulatorVerdicts';
import { bindingFor, fakeTools } from './fakeTools';

const NOW = new Date('2026-10-08T10:00:00.000Z');
const LIVE = '2026-10-08T10:30:00.000Z';
const NAME = 'agent-cli 0b7d41c2';
const ROOT = '/work/app';

function sim(udid: string, name = NAME, state = 'Shutdown') {
  return { udid, name, state };
}

function bound(
  udid: string,
  {
    expiresAt = LIVE,
    ...rest
  }: Partial<Omit<BoundSimulator, 'binding'>> & { expiresAt?: string } = {}
): BoundSimulator {
  return {
    binding: bindingFor(ROOT, udid, { expiresAt, name: NAME }),
    rootDeleted: false,
    own: false,
    ...rest,
  };
}

function reaped(udid: string, overrides: Partial<CleanupReport> = {}): CleanupReport {
  return {
    ...deviceReport(bindingFor(ROOT, udid, { name: NAME })),
    released: true,
    shutDown: true,
    reason: 'deleted-worktree',
    projectRoot: ROOT,
    ...overrides,
  };
}

function verdicts(input: Partial<SimulatorVerdictInput>) {
  return simulatorVerdicts({
    simulators: [],
    bound: [],
    unreadableFiles: [],
    reaped: [],
    now: NOW,
    ...input,
  });
}

it.each<[string, Partial<SimulatorVerdictInput>, object]>([
  [
    'deleted: this run deleted it, also when simctl still lists it',
    { simulators: [sim('A')], reaped: [reaped('A')] },
    { kind: 'deleted', udid: 'A', name: NAME, projectRoot: ROOT },
  ],
  [
    'worktree-gone: the delete failed and the binding is back',
    {
      simulators: [sim('A')],
      bound: [bound('A', { rootDeleted: true })],
      reaped: [reaped('A', { released: false, shutDown: false, error: 'exited 1\nHow: retry' })],
    },
    { kind: 'worktree-gone', udid: 'A', name: NAME, projectRoot: ROOT, error: 'exited 1' },
  ],
  [
    'in-use: a live lease of this worktree',
    { simulators: [sim('A')], bound: [bound('A', { own: true })] },
    { kind: 'in-use', udid: 'A', name: NAME, projectRoot: ROOT, own: true },
  ],
  [
    'parked: an expired lease, with whole idle hours',
    { simulators: [sim('A')], bound: [bound('A', { expiresAt: '2026-10-08T07:00:01.000Z' })] },
    { kind: 'parked', udid: 'A', name: NAME, projectRoot: ROOT, own: false, idleHours: 2 },
  ],
  [
    'unbound: a created name that no binding names',
    { simulators: [sim('A', NAME, 'Booted')] },
    {
      kind: 'unbound',
      udid: 'A',
      name: NAME,
      state: 'Booted',
      deleteCommand: 'xcrun simctl delete A',
    },
  ],
])('%s', (_label, input, verdict) => {
  expect(verdicts(input)).toEqual({ verdicts: [verdict], error: null });
});

it('matches a binding by udid, of any origin, and never by name', () => {
  const explicit = bound('A');
  explicit.binding.device = { ...explicit.binding.device, origin: 'explicit' } as never;
  const renamed = bound('C');
  const report = verdicts({
    simulators: [sim('A'), sim('B'), sim('C', 'iPhone 17'), sim('D', 'iPhone 17')],
    bound: [explicit, renamed],
  });
  // A and B share a name and only A is bound; C has a `created` binding and another name; D is
  // not this CLI's.
  expect(report.verdicts.map(({ udid, kind }) => [udid, kind])).toEqual([
    ['A', 'in-use'],
    ['B', 'unbound'],
    ['C', 'in-use'],
  ]);
});

it('prints no delete command while a binding file that can name any simulator is unreadable', () => {
  const report = verdicts({ simulators: [sim('A')], unreadableFiles: ['/registry/x.json'] });
  expect(report.verdicts).toEqual([
    expect.objectContaining({ kind: 'unbound', deleteCommand: null }),
  ]);
  expect(report.error).toContain('/registry/x.json');
});

it('gives no verdict and one error when the simulator list does not answer', async () => {
  const tools = fakeTools({ listTimesOut: true });
  expect(await reportSimulatorsAsync(ROOT, [], { tools })).toEqual({
    verdicts: [],
    error: expect.stringContaining('did not answer'),
  });
});
