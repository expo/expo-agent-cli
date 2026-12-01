import { stripVTControlCharacters } from 'util';

import { needsHumanError } from '../../needsHuman/error';
import { formatStartPlan } from '../../plan/format';
import type { StartPlan } from '../../project/types';
import { noBoundDeviceError } from '../../deviceBinding/errors';
import { formatErrorCodeRow, formatNeedsHumanBlock } from '../../utils/errors';
import {
  detachedPidLine,
  childOpensPlatform,
  parseDetachedChildPid,
  parseDetachedChildPort,
  parseDetachedChildVerdict,
} from '../childVerdict';
import { childLogOf } from './childLog';

vi.mock('../../log');
vi.mock('../../events', () => ({ event: vi.fn() }));

/** A failing child's log: `Error.toString()`, then the handoff block `reportCmdError` prints. */
function childLog(error: Error, needsHuman: ReturnType<typeof formatNeedsHumanBlock> | null) {
  return [
    'Starting project at /project',
    'Waiting on http://127.0.0.1:8081',
    error.toString(),
    ...(needsHuman ?? []),
  ];
}

describe(parseDetachedChildVerdict, () => {
  it(`should read the scenario the child named`, () => {
    const error = needsHumanError('macos-automation', {
      message:
        'The plan stopped at "start": macOS refused "npx expo start --go --ios" permission to control Simulator.app.\nWhy: automation permission is granted per app.\nHow: grant it in System Settings.',
      detectedBy: 'exit-signature',
    });

    const verdict = parseDetachedChildVerdict(
      childLog(error, formatNeedsHumanBlock(error.needsHuman))
    );

    expect(verdict?.scenario).toBe('macos-automation');
    expect(verdict?.message).toContain('macOS refused');
    // The parent renders the block again from the registry.
    expect(verdict?.message).not.toContain('Needs a human');
  });

  it(`should read a failure that is not a needs-human one`, () => {
    const verdict = parseDetachedChildVerdict([
      'Starting project at /project',
      'CommandError: The plan stopped at "start".',
      'Why: the bundler could not start.',
    ]);

    expect(verdict).toEqual({
      scenario: null,
      message: 'CommandError: The plan stopped at "start".\nWhy: the bundler could not start.',
      code: null,
      exitCode: null,
      data: null,
      suggestedCommand: null,
    });
  });

  // @ref llp/0035-one-device-per-worktree.rfc.md §Output and errors
  it(`should read the code, the exit, the data and the Try line of a device refusal`, () => {
    const refusal = noBoundDeviceError('none', { platform: 'ios' });
    const verdict = parseDetachedChildVerdict(childLogOf(refusal));

    expect(verdict).toMatchObject({
      scenario: null,
      code: 'NO_BOUND_DEVICE',
      exitCode: 20,
      data: { reason: 'none' },
      suggestedCommand: 'npx @expo/agent-cli dev --ios --detach --wait-ready',
    });
    expect(verdict?.message).toBe(`CommandError: ${refusal.message}`);
  });

  it(`should take only the Try line next to the code row`, () => {
    const verdict = parseDetachedChildVerdict([
      'Try: npx something-earlier',
      'Waiting on http://127.0.0.1:8081',
      'CommandError: No ios device is bound to this worktree.',
      'How: run the dev command.',
      formatErrorCodeRow('NO_BOUND_DEVICE', 20),
    ]);

    expect(verdict).toMatchObject({ code: 'NO_BOUND_DEVICE', suggestedCommand: null });
  });

  it(`should keep the last error, which is the one the child stopped on`, () => {
    const verdict = parseDetachedChildVerdict([
      'CommandError: the first one, recovered from',
      'Waiting on http://127.0.0.1:8081',
      'CommandError: the one it stopped on',
    ]);

    expect(verdict?.message).toBe('CommandError: the one it stopped on');
  });

  it.each([
    [
      'the log of a healthy run',
      [
        'Starting project at /project',
        'Waiting on http://127.0.0.1:8081',
        ' ERROR  [Error: boom from HomeScreen]',
        'Android Bundled 1200ms',
      ],
    ],
    ['an empty log', []],
  ])(`should answer null for %s`, (_name, lines) => {
    expect(parseDetachedChildVerdict(lines)).toBeNull();
  });
});

describe(childOpensPlatform, () => {
  /** The child's log, as `formatStartPlan` writes it, for a plan of the given steps. */
  function planLog(steps: { argv: string[]; reason: string }[], ...after: string[]): string[] {
    const plan: StartPlan = {
      rule: 'bare-stale',
      target: 'bare',
      reasons: ['Expo SDK 57.0.17.'],
      buildLocation: null,
      steps: steps.map((step, index) => ({
        id: `step-${index}`,
        argv: step.argv,
        reason: step.reason,
        timeClass: 'minutes',
        runsOn: null,
      })),
    };
    return [...formatStartPlan(plan).split('\n'), ...after];
  }

  const RUN_ANDROID = { argv: ['expo', 'run:android'], reason: 'Builds and installs the app.' };
  const PREBUILD = { argv: ['expo', 'prebuild', '--platform', 'android'], reason: 'Generates it.' };
  const START = { argv: ['expo', 'start', '--dev-client'], reason: 'Starts the dev server.' };
  const START_IOS = {
    argv: ['expo', 'start', '--go', '--ios', '--port', '9201'],
    reason: 'Serves the project and opens it on a booted iOS simulator.',
  };

  // @ref llp/0021-honest-reports.rfc.md §The rules
  // An `expo start` step opens nothing: `dev` opens the app itself (llp/0026).
  it.each([
    ['a plan that serves from its build step', planLog([PREBUILD, RUN_ANDROID]), true],
    [
      'an install before a start step',
      planLog([{ ...RUN_ANDROID, argv: [...RUN_ANDROID.argv, '--no-bundler'] }, START]),
      false,
    ],
    ['a plan whose only step is the dev server', planLog([START]), false],
    ['a start step with a platform flag', planLog([START_IOS]), false],
    ['a run:ios step', planLog([{ argv: ['expo', 'run:ios'], reason: 'Builds it.' }]), true],
    [
      'a start step with the short platform flag',
      planLog([{ argv: ['expo', 'start', '--go', '-i'], reason: 'Serves it.' }]),
      false,
    ],
    ['a plan that only prebuilds', planLog([PREBUILD]), false],
    ['a log with no plan in it', ['Starting project at /project'], false],
  ] as const)(`reads %s`, (_name, lines, opens) => {
    expect(childOpensPlatform(lines)).toBe(opens);
  });
});

describe(parseDetachedChildPid, () => {
  // App output reaches the same log after Metro starts, so only line 1 counts.
  it.each([
    [[detachedPidLine(4242), 'Smart start plan'], 4242],
    [['Smart start plan', detachedPidLine(4242)], null],
    [[], null],
  ])(`reads %j as %s`, (lines, pid) => {
    expect(parseDetachedChildPid(lines)).toBe(pid);
  });
});

// @ref llp/0021-honest-reports.rfc.md §The rules
// @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
describe(parseDetachedChildPort, () => {
  function portLog(devServerPort: StartPlan['devServerPort']): string[] {
    const plan: StartPlan = {
      rule: 'expo-go',
      target: 'expo-go',
      reasons: [],
      buildLocation: null,
      steps: [
        { id: 'start', argv: ['expo', 'start'], reason: 'r', timeClass: 'seconds', runsOn: null },
      ],
      devServerPort,
    };
    return [...stripVTControlCharacters(formatStartPlan(plan)).split('\n'), 'Waiting on 8083'];
  }

  it.each([
    [
      'a moved plan',
      portLog({ port: 8082, movedFrom: 8081, state: 'picked' }),
      { port: 8082, movedFrom: 8081 },
    ],
    [
      'a picked port',
      portLog({ port: 8082, movedFrom: null, state: 'picked' }),
      { port: 8082, movedFrom: null },
    ],
    [
      'a named port that was taken',
      portLog({ port: 8180, movedFrom: null, state: 'named', taken: true }),
      { port: 8180, movedFrom: null },
    ],
    ['a plan with no dev-server port', portLog(undefined), null],
    ['an empty log', [], null],
  ])(`should read %s`, (_name, lines, expected) => {
    expect(parseDetachedChildPort(lines)).toEqual(expected);
  });
});
