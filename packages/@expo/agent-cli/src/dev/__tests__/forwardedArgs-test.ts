// @ref llp/0015-backend-selection-and-config.rfc.md §The plan approved is the plan run

import type { PlanStep, StartPlan } from '../../project/types';
import {
  forwardedStepArgs,
  withDevice,
  withDevServerPort,
  withForwardedExpoArgs,
  withoutPortArgs,
  withPortArg,
} from '../forwardedArgs';

function step(id: string, argv: string[]): PlanStep {
  return { id, argv, reason: 'because', timeClass: 'seconds', runsOn: null };
}

function plan(...steps: PlanStep[]): StartPlan {
  return { target: 'expo-go', steps, rule: 'test', reasons: [], buildLocation: null };
}

describe(forwardedStepArgs, () => {
  it.each([
    [
      'adds the options to the expo start step',
      step('start', ['expo', 'start', '--go']),
      ['--tunnel'],
      true,
      { args: ['start', '--go', '--tunnel'], dropped: [] },
    ],
    [
      'adds no flag the plan already sets',
      step('start', ['expo', 'start', '--go']),
      ['--go', '--tunnel'],
      true,
      { args: ['start', '--go', '--tunnel'], dropped: [] },
    ],
    [
      'leaves an earlier step alone',
      step('prebuild', ['expo', 'prebuild']),
      ['--tunnel'],
      false,
      { args: ['prebuild'], dropped: [] },
    ],
    [
      'reports what a non-start step cannot receive',
      step('run', ['expo', 'run:ios']),
      ['--ios', '--tunnel'],
      true,
      { args: ['run:ios'], dropped: ['--tunnel'] },
    ],
  ])(`%s`, (_case, one, forwarded, isLast, expected) => {
    expect(forwardedStepArgs(one, forwarded, { isLast })).toEqual(expected);
  });
});

describe(withForwardedExpoArgs, () => {
  it(`should carry the forwarded flags on the plan itself`, () => {
    const result = withForwardedExpoArgs(
      plan(step('prebuild', ['expo', 'prebuild']), step('start', ['expo', 'start', '--go'])),
      ['--tunnel', '--port', '8190']
    );

    expect(result.plan.steps.map((one) => one.argv)).toEqual([
      ['expo', 'prebuild'],
      ['expo', 'start', '--go', '--tunnel', '--port', '8190'],
    ]);
    expect(result.dropped).toEqual([]);
  });

  it(`should leave a plan with no forwarded flags untouched`, () => {
    const original = plan(step('start', ['expo', 'start', '--go']));

    expect(withForwardedExpoArgs(original, []).plan).toBe(original);
  });

  it(`should report the flags a run:* plan drops`, () => {
    expect(
      withForwardedExpoArgs(plan(step('run', ['expo', 'run:android'])), ['--android', '--tunnel'])
        .dropped
    ).toEqual(['--tunnel']);
  });
});

describe(withoutPortArgs, () => {
  it.each([
    [['--port', '8190', '--tunnel'], ['--tunnel']],
    [['-p', '8190', '--tunnel'], ['--tunnel']],
    [['--port=8190', '--tunnel'], ['--tunnel']],
    [['-p=8190', '--tunnel'], ['--tunnel']],
    [
      ['--go', '--', 'foo'],
      ['--go', '--', 'foo'],
    ],
    [
      ['--go', '--port', '8190', '--', 'foo', '--port', '9000'],
      ['--go', '--', 'foo', '--port', '9000'],
    ],
  ])(`should turn %j into %j`, (args, expected) => {
    expect(withoutPortArgs(args)).toEqual(expected);
  });
});

describe(withPortArg, () => {
  it.each([
    [
      ['start', '--go', '--port', '8081'],
      ['start', '--go', '--port', '8082'],
    ],
    [
      ['--go', '--', 'foo'],
      ['--go', '--port', '8082', '--', 'foo'],
    ],
  ])(`should turn %j into %j`, (args, expected) => {
    expect(withPortArg(args, 8082)).toEqual(expected);
  });
});

// @ref llp/0004-smart-start-and-project-state.rfc.md §A busy port
describe(withDevServerPort, () => {
  it(`should put the port on run:* and start, and leave the rest alone`, () => {
    const result = withDevServerPort(
      plan(
        step('prebuild', ['expo', 'prebuild', '--platform', 'ios']),
        step('run', ['expo', 'run:ios', '--device', 'UDID']),
        step('install', ['expo', 'run:android', '--no-bundler', '--device', 'emulator-5554']),
        step('eas-build', ['eas', 'build', '--platform', 'ios']),
        step('start', ['expo', 'start', '--dev-client'])
      ),
      8082
    );

    expect(result.steps.map((one) => one.argv)).toEqual([
      ['expo', 'prebuild', '--platform', 'ios'],
      ['expo', 'run:ios', '--device', 'UDID', '--port', '8082'],
      ['expo', 'run:android', '--no-bundler', '--device', 'emulator-5554'],
      ['eas', 'build', '--platform', 'ios'],
      ['expo', 'start', '--dev-client', '--port', '8082'],
    ]);
  });
});

// @ref llp/0035-one-device-per-worktree.rfc.md §How `dev` uses it
describe(withDevice, () => {
  it(`should pin run and install to the device, replacing one already named`, () => {
    const result = withDevice(
      plan(
        step('prebuild', ['expo', 'prebuild', '--platform', 'ios']),
        step('run', ['expo', 'run:ios', '--device', 'OLD', '--port', '8082']),
        step('install', ['expo', 'run:ios', '--no-bundler', '--device=OLD']),
        step('start', ['expo', 'start', '--dev-client', '--device', 'OLD'])
      ),
      'SIM-1'
    );

    expect(result.steps.map((one) => one.argv)).toEqual([
      ['expo', 'prebuild', '--platform', 'ios'],
      ['expo', 'run:ios', '--port', '8082', '--device', 'SIM-1'],
      ['expo', 'run:ios', '--no-bundler', '--device', 'SIM-1'],
      ['expo', 'start', '--dev-client', '--device', 'OLD'],
    ]);
  });

  it(`should leave a plan with neither step as it is`, () => {
    const serving = plan(step('start', ['expo', 'start']));

    expect(withDevice(serving, 'SIM-1')).toEqual(serving);
  });
});
