import { vol } from 'memfs';
import path from 'path';

import * as Log from '../../log';
import type { InstallImpactReport } from '../../project/types';
import {
  autoSyncSkillsAsync,
  listSkillPackagesAsync,
  printSkillsForAgentAsync,
} from '../../skills/skillsAsync';
import { runExpoAsync, spawnExpoAsync } from '../../utils/expoCli';
import { reportInstallImpactAsync } from '../impactReport';
import { installAsync } from '../installAsync';
import { resolveInstallPlan } from '../resolveOptions';
import { printed } from '../../utils/__tests__/printed';

vi.mock('../../log');
vi.mock('../../utils/expoCli', () => ({ runExpoAsync: vi.fn(), spawnExpoAsync: vi.fn() }));
vi.mock('../impactReport', () => ({ reportInstallImpactAsync: vi.fn() }));
vi.mock('../../skills/skillsAsync', () => ({
  autoSyncSkillsAsync: vi.fn(),
  listSkillPackagesAsync: vi.fn(),
  printSkillsForAgentAsync: vi.fn(),
}));

const projectRoot = '/project';

function report(overrides: Partial<InstallImpactReport> = {}): InstallImpactReport {
  return {
    packageName: 'expo-sqlite',
    impact: 'js-only',
    expoGoBundled: false,
    action: 'reload',
    platforms: [],
    nativeModules: [],
    configPlugin: null,
    isDev: false,
    missingPeers: [],
    homepage: null,
    ...overrides,
  };
}

/** Send SIGINT to the command while the Expo CLI runs, which then exits 0. A captured run gives 130. */
function stopWithSignal(installs: () => void = () => {}) {
  const listeners = process.listeners('SIGINT');
  vi.mocked(runExpoAsync).mockImplementation(async () => {
    installs();
    for (const listener of process.listeners('SIGINT')) {
      if (!listeners.includes(listener)) listener('SIGINT');
    }
    return 0;
  });
  vi.mocked(spawnExpoAsync).mockImplementation(async () => {
    installs();
    return {
      cli: { command: 'expo', args: [] },
      result: { exitCode: 130, signal: 'SIGINT', stdout: '', stderr: '' },
    };
  });
}

beforeEach(() => {
  // A project whose dependencies are installed: `installAsync` runs `expo install` only then.
  vol.reset();
  const installed = ['expo', 'expo-sqlite', 'react-native-fancy', '@expo/ui'];
  vol.fromJSON({
    [path.join(projectRoot, 'package.json')]: JSON.stringify({
      dependencies: Object.fromEntries(installed.map((name) => [name, '1.0.0'])),
    }),
    ...Object.fromEntries(
      installed.map((name) => [
        path.join(projectRoot, 'node_modules', name, 'package.json'),
        JSON.stringify({ name, version: '1.0.0' }),
      ])
    ),
  });
  // `clearMocks` empties the call log but keeps implementations, so every mock whose *answer*
  // matters is given its default back here — otherwise one test's answer leaks into the next.
  vi.mocked(runExpoAsync).mockResolvedValue(0);
  vi.mocked(spawnExpoAsync).mockResolvedValue({
    cli: { command: 'expo', args: [] },
    result: { exitCode: 0, stdout: '', stderr: '' },
  });
  vi.mocked(reportInstallImpactAsync).mockResolvedValue([report()]);
  vi.mocked(listSkillPackagesAsync).mockResolvedValue([]);
});

describe(installAsync, () => {
  it(`should run expo install with the forwarded arguments`, async () => {
    await installAsync(projectRoot, resolveInstallPlan(['expo-sqlite', '--dev']));

    expect(runExpoAsync).toHaveBeenCalledWith(projectRoot, ['install', 'expo-sqlite', '--dev']);
  });

  it(`should sync only the installed packages and dump their skills`, async () => {
    await installAsync(projectRoot, resolveInstallPlan(['expo-sqlite', '@expo/ui@~1.0.0']));

    expect(autoSyncSkillsAsync).toHaveBeenCalledWith(projectRoot, {
      packages: ['expo-sqlite', '@expo/ui@~1.0.0'],
      silent: false,
    });
    expect(printSkillsForAgentAsync).toHaveBeenCalledWith(projectRoot, {
      packages: ['expo-sqlite', '@expo/ui@~1.0.0'],
    });
  });

  it(`should run a full sync when no package is named`, async () => {
    await installAsync(projectRoot, resolveInstallPlan(['--fix']));

    expect(autoSyncSkillsAsync).toHaveBeenCalledWith(projectRoot, { silent: false });
    expect(printSkillsForAgentAsync).not.toHaveBeenCalled();
  });

  it(`should skip the sync with --no-agent-skills`, async () => {
    await installAsync(projectRoot, resolveInstallPlan(['expo-sqlite', '--no-agent-skills']));

    expect(runExpoAsync).toHaveBeenCalled();
    expect(autoSyncSkillsAsync).not.toHaveBeenCalled();
    expect(printSkillsForAgentAsync).not.toHaveBeenCalled();
  });

  it(`should sync but not dump skills with --no-skill-context`, async () => {
    await installAsync(projectRoot, resolveInstallPlan(['expo-sqlite', '--no-skill-context']));

    expect(autoSyncSkillsAsync).toHaveBeenCalled();
    expect(printSkillsForAgentAsync).not.toHaveBeenCalled();
  });

  it(`should skip the sync when expo install fails and forward the exit code`, async () => {
    vi.mocked(runExpoAsync).mockResolvedValue(1);

    await expect(installAsync(projectRoot, resolveInstallPlan(['expo-sqlite']))).resolves.toBe(1);
    expect(autoSyncSkillsAsync).not.toHaveBeenCalled();
  });

  // The Expo CLI exits 0 when a signal stops it. The package can be there before the run.
  it.each([
    { args: ['expo-sqlite'], exitCode: 1 },
    { args: ['expo-sqlite', '--bun'], exitCode: 1 },
    { args: ['--fix'], exitCode: 1 },
    { args: ['--check'], exitCode: 1 },
    { args: ['expo-sqlite', '--json'], exitCode: 130 },
  ])(
    `should exit $exitCode when a signal stops an install with $args`,
    async ({ args, exitCode }) => {
      const listeners = process.listeners('SIGINT');
      stopWithSignal();

      await expect(installAsync(projectRoot, resolveInstallPlan(args))).resolves.toBe(exitCode);

      expect(printed(Log.error)).toContain('SIGINT stopped');
      expect(reportInstallImpactAsync).not.toHaveBeenCalled();
      expect(process.listeners('SIGINT')).toEqual(listeners);
    }
  );

  it.each([
    { args: ['expo-sqlite'], exitCode: 0 },
    { args: ['expo-sqlite', '--json'], exitCode: 130 },
  ])(
    `should report the package when the signal comes after npm completed the install with $args`,
    async ({ args, exitCode }) => {
      stopWithSignal(() =>
        vol.fromJSON({ [path.join(projectRoot, 'node_modules/.package-lock.json')]: '{}' })
      );

      await expect(installAsync(projectRoot, resolveInstallPlan(args))).resolves.toBe(exitCode);

      expect(reportInstallImpactAsync).toHaveBeenCalled();
    }
  );

  it(`should fail when expo exits 0 and the project does not have the package`, async () => {
    await expect(installAsync(projectRoot, resolveInstallPlan(['zustand']))).resolves.toBe(1);

    expect(printed(Log.error)).toContain('zustand');
    // The same command gives the same result.
    expect(printed(Log.error)).not.toContain('Run "');
    expect(reportInstallImpactAsync).not.toHaveBeenCalled();
  });

  // For example `-- --no-save`: the package manager installs the package and does not list it.
  it(`should trust exit code 0 for a package that is only in node_modules`, async () => {
    vol.fromJSON({ [path.join(projectRoot, 'node_modules/zustand/package.json')]: '{}' });

    const plan = resolveInstallPlan(['zustand', '--', '--no-save']);
    await expect(installAsync(projectRoot, plan)).resolves.toBe(0);
    // `--fix` skips a package that package.json does not list.
    await expect(installAsync(projectRoot, resolveInstallPlan(['--fix', 'zustand']))).resolves.toBe(
      1
    );
  });

  // `--fix` installs the version of the SDK, not the version that the command names.
  it.each([
    ['expo-sqlite@2.0.0', 1],
    ['expo-sqlite@^1.0.0', 0],
    ['expo-sqlite@latest', 0],
    ['expo-sqlite', 0],
    // The Expo CLI installs this version, and then `--fix` installs the version of the SDK.
    ['expo@2.0.0', 0],
  ])(`should compare the version of "--fix %s" with the installed one`, async (spec, code) => {
    await expect(installAsync(projectRoot, resolveInstallPlan(['--fix', spec]))).resolves.toBe(
      code
    );
  });

  // The package manager reads the name of these from the package, and the command does not show it.
  it.each([
    './local.tgz',
    'github:expo/status',
    'expo/status',
    'git@github.com:expo/status.git',
    'https://example.com/a.tgz',
  ])(`should trust the exit code for %s`, async (spec) => {
    await expect(installAsync(projectRoot, resolveInstallPlan([spec]))).resolves.toBe(0);
  });

  it(`should report the impact of the installed packages`, async () => {
    await installAsync(projectRoot, resolveInstallPlan(['expo-sqlite']));

    expect(reportInstallImpactAsync).toHaveBeenCalledWith(projectRoot, ['expo-sqlite'], {
      silent: false,
    });
  });

  it(`should report the impact even when the skill sync is off`, async () => {
    await installAsync(projectRoot, resolveInstallPlan(['expo-sqlite', '--no-agent-skills']));

    expect(reportInstallImpactAsync).toHaveBeenCalledWith(projectRoot, ['expo-sqlite'], {
      silent: false,
    });
    expect(autoSyncSkillsAsync).not.toHaveBeenCalled();
  });

  it(`should skip the impact report with --no-impact`, async () => {
    await installAsync(projectRoot, resolveInstallPlan(['expo-sqlite', '--no-impact']));

    expect(reportInstallImpactAsync).not.toHaveBeenCalled();
    expect(autoSyncSkillsAsync).toHaveBeenCalled();
  });

  it(`should skip the impact report when the install fails`, async () => {
    vi.mocked(runExpoAsync).mockResolvedValue(1);

    await installAsync(projectRoot, resolveInstallPlan(['expo-sqlite']));

    expect(reportInstallImpactAsync).not.toHaveBeenCalled();
  });

  it(`should return the exit code of a successful install`, async () => {
    await expect(installAsync(projectRoot, resolveInstallPlan(['expo-sqlite']))).resolves.toBe(0);
  });

  // @ref llp/0009-smart-followups.rfc.md §Examples per command — `install`.
  describe('follow-ups', () => {
    it(`should say a reload is enough after a JavaScript only install`, async () => {
      await installAsync(projectRoot, resolveInstallPlan(['expo-sqlite']));

      expect(printed(Log.log)).toContain('Suggested next:');
      expect(printed(Log.log)).toContain('npx @expo/agent-cli runtime:reload');
      expect(printed(Log.log)).toContain('reload');
    });

    it(`should warn that the running app cannot load a new native module`, async () => {
      vi.mocked(reportInstallImpactAsync).mockResolvedValue([
        report({
          packageName: 'react-native-fancy',
          impact: 'native-module',
          action: 'native-build',
        }),
      ]);

      await installAsync(projectRoot, resolveInstallPlan(['react-native-fancy']));

      expect(printed(Log.log)).toContain('npx @expo/agent-cli dev');
      expect(printed(Log.log)).toContain('react-native-fancy');
    });

    it(`should point at the skill of a package that ships one`, async () => {
      vi.mocked(listSkillPackagesAsync).mockResolvedValue(['@expo/ui']);

      await installAsync(projectRoot, resolveInstallPlan(['@expo/ui@~1.0.0']));

      expect(listSkillPackagesAsync).toHaveBeenCalledWith(projectRoot, ['@expo/ui@~1.0.0']);
      expect(printed(Log.log)).toContain('npx @expo/agent-cli skills:show @expo/ui');
    });

    it(`should not look for skills when the skill sync is off`, async () => {
      await installAsync(projectRoot, resolveInstallPlan(['expo-sqlite', '--no-agent-skills']));

      expect(listSkillPackagesAsync).not.toHaveBeenCalled();
      // The impact report is independent of the skill flags, so it still drives a follow-up.
      expect(printed(Log.log)).toContain('Suggested next:');
    });

    it(`should print nothing with --no-followups`, async () => {
      await installAsync(projectRoot, resolveInstallPlan(['expo-sqlite', '--no-followups']));

      expect(printed(Log.log)).not.toContain('Suggested next:');
      expect(listSkillPackagesAsync).not.toHaveBeenCalled();
    });

    it(`should print nothing when there was no impact to classify`, async () => {
      vi.mocked(reportInstallImpactAsync).mockResolvedValue([]);

      await installAsync(projectRoot, resolveInstallPlan(['--fix']));

      expect(printed(Log.log)).not.toContain('Suggested next:');
    });

    it(`should print nothing when the install itself failed`, async () => {
      vi.mocked(runExpoAsync).mockResolvedValue(1);

      await installAsync(projectRoot, resolveInstallPlan(['expo-sqlite']));

      expect(printed(Log.log)).not.toContain('Suggested next:');
    });
  });

  // @ref llp/0006-agent-native-cli-surface.rfc.md §Output contract
  // The one machine-readable answer this command never had. Everything the human output knows
  // travels in it, and nothing else reaches stdout.
  describe('--json', () => {
    /** The one object the command printed on stdout. */
    function payload(): any {
      const calls = vi.mocked(Log.log).mock.calls;
      expect(calls).toHaveLength(1);
      return JSON.parse(calls[0]![0]!);
    }

    it(`should print one object carrying what the human output knows`, async () => {
      vi.mocked(listSkillPackagesAsync).mockResolvedValue(['@expo/ui']);

      await installAsync(projectRoot, resolveInstallPlan(['expo-sqlite', '--json']));

      expect(payload()).toEqual({
        projectRoot,
        packages: ['expo-sqlite'],
        installed: true,
        exitCode: 0,
        method: 'expo',
        impact: [report()],
        skillPackages: ['@expo/ui'],
        check: null,
        followups: expect.any(Array),
      });
    });

    it(`should keep every other line off stdout`, async () => {
      await installAsync(projectRoot, resolveInstallPlan(['expo-sqlite', '--json']));

      // The impact table and the skill sync notice each stay away by asking the thing that
      // prints them not to.
      expect(reportInstallImpactAsync).toHaveBeenCalledWith(projectRoot, ['expo-sqlite'], {
        silent: true,
      });
      expect(autoSyncSkillsAsync).toHaveBeenCalledWith(
        projectRoot,
        expect.objectContaining({ silent: true })
      );
      expect(printSkillsForAgentAsync).not.toHaveBeenCalled();
      expect(printed(Log.log)).not.toContain('Suggested next:');
    });

    it(`should capture the subprocess instead of letting it write into the object`, async () => {
      vi.mocked(spawnExpoAsync).mockResolvedValue({
        cli: { command: 'expo', args: [] },
        result: { exitCode: 0, stdout: 'added 3 packages\n', stderr: '' },
      });

      await installAsync(projectRoot, resolveInstallPlan(['expo-sqlite', '--json']));

      expect(runExpoAsync).not.toHaveBeenCalled();
      expect(spawnExpoAsync).toHaveBeenCalledWith(projectRoot, ['install', 'expo-sqlite'], {
        output: 'capture',
      });
      // What the tool printed is a person's answer, so it goes where nothing is parsing.
      expect(printed(Log.error)).toContain('added 3 packages');
      expect(payload().installed).toBe(true);
    });

    it(`should print one object for a failed install too`, async () => {
      vi.mocked(spawnExpoAsync).mockResolvedValue({
        cli: { command: 'expo', args: [] },
        result: { exitCode: 4, stdout: '', stderr: 'no such package\n' },
      });

      await expect(installAsync(projectRoot, resolveInstallPlan(['nope', '--json']))).resolves.toBe(
        4
      );
      expect(payload()).toMatchObject({ installed: false, exitCode: 4, impact: [] });
    });

    // The `--check` report belongs to the Expo CLI, so it is carried rather than restated.
    it(`should carry the Expo CLI's own report for a --check run`, async () => {
      vi.mocked(spawnExpoAsync).mockResolvedValue({
        cli: { command: 'expo', args: [] },
        result: { exitCode: 0, stdout: '{"dependencies":[],"upToDate":true}\n', stderr: '' },
      });

      await installAsync(projectRoot, resolveInstallPlan(['--check', '--json']));

      expect(payload()).toMatchObject({
        installed: false,
        check: {
          ok: true,
          report: { dependencies: [], upToDate: true },
          output: null,
          notes: [],
        },
      });
      // A passing check has nothing to add, and the CLI's own report is the answer, so its stdout
      // does not also arrive on stderr.
      expect(vi.mocked(Log.error)).not.toHaveBeenCalled();
    });

    // F130 [live, wave 31]: the Expo CLI prints the *passing* report on one line and the *failing*
    // one pretty-printed — `JSON.stringify({dependencies: [], upToDate: true})` against
    // `JSON.stringify({dependencies, upToDate: false}, null, 2)` [observed —
    // `@expo/cli` `src/install/checkPackages.ts`, SDK 57]. A parse that reads one line at a time
    // therefore carried the report that says nothing and dropped the only one with content in it:
    // live on a project pinned to `expo-haptics@14.0.1`, `check.report` was null and the answer —
    // which package, which version, which range — survived only as a string in `check.output`
    // [`wave31-open-cells/evidence/10-install-check-mismatch.out`].
    it(`should carry the Expo CLI's report when it is pretty-printed over several lines`, async () => {
      const stdout = `${JSON.stringify(
        {
          dependencies: [
            {
              packageName: 'expo-haptics',
              packageType: 'dependencies',
              expectedVersionOrRange: '~57.0.2',
              actualVersion: '14.0.1',
            },
          ],
          upToDate: false,
        },
        null,
        2
      )}\n`;
      vi.mocked(spawnExpoAsync).mockResolvedValue({
        cli: { command: 'expo', args: [] },
        result: { exitCode: 1, stdout, stderr: '' },
      });

      await expect(
        installAsync(projectRoot, resolveInstallPlan(['--check', '--json']))
      ).resolves.toBe(1);

      const check = payload().check;
      expect(check.ok).toBe(false);
      expect(check.report).toEqual({
        dependencies: [
          {
            packageName: 'expo-haptics',
            packageType: 'dependencies',
            expectedVersionOrRange: '~57.0.2',
            actualVersion: '14.0.1',
          },
        ],
        upToDate: false,
      });
      // A report that was carried is not also echoed as prose, the same as the passing case.
      expect(check.output).toBeNull();
      expect(vi.mocked(Log.error)).not.toHaveBeenCalled();
    });

    // F29: the Expo CLI throws `PACKAGE_NOT_FOUND` before it prints its report, so stdout is empty
    // and the whole diagnosis is in what it wrote to stderr — which this command used to suppress,
    // leaving an agent with exit 1, a success-shaped object and zero bytes anywhere.
    it(`should carry the diagnosis when the check failed before printing a report`, async () => {
      vi.mocked(spawnExpoAsync).mockResolvedValue({
        cli: { command: 'expo', args: [] },
        result: {
          exitCode: 1,
          stdout: '',
          stderr:
            '"@react-native-async-storage/async-storage" is added as a dependency in your project\'s package.json but it doesn\'t seem to be installed.\n',
        },
      });

      await expect(
        installAsync(
          projectRoot,
          resolveInstallPlan(['--check', '--json', '@react-native-async-storage/async-storage'])
        )
      ).resolves.toBe(1);

      const check = payload().check;
      expect(check.ok).toBe(false);
      expect(check.report).toBeNull();
      expect(check.output).toContain("doesn't seem to be installed");
      // And the Expo CLI's claim about package.json is corrected, because this command read it.
      expect(check.notes).toHaveLength(1);
      expect(check.notes[0]).toContain(
        `"@react-native-async-storage/async-storage" is not in this project's package.json`
      );
      expect(check.notes[0]).toContain('npx @expo/agent-cli install');
      // The verdict is never only in a key the caller might not read.
      expect(printed(Log.error)).toContain("doesn't seem to be installed");
    });
  });

  // The same correction reaches the terminal, where the Expo CLI printed the claim itself.
  it(`should correct the Expo CLI's package.json claim in a human --check run`, async () => {
    vi.mocked(runExpoAsync).mockResolvedValue(1);

    await expect(
      installAsync(projectRoot, resolveInstallPlan(['--check', 'expo-camera']))
    ).resolves.toBe(1);

    expect(printed(Log.error)).toContain(`"expo-camera" is not in this project's package.json`);
  });

  it(`should change no file in a check, also when another install writes package.json`, async () => {
    const manifest = '{"dependencies":{"expo":"1.0.0","expo-camera":"1.0.1"}}';
    vi.mocked(spawnExpoAsync).mockImplementation(async () => {
      vol.fromJSON({ [path.join(projectRoot, 'package.json')]: manifest });
      return {
        cli: { command: 'expo', args: [] },
        result: { exitCode: 0, stdout: '', stderr: '' },
      };
    });

    await installAsync(projectRoot, resolveInstallPlan(['--check', 'expo-camera', '--json']));

    expect(vol.readFileSync(path.join(projectRoot, 'package.json'), 'utf8')).toBe(manifest);
  });

  it(`should stay quiet about a check that passed`, async () => {
    vi.mocked(runExpoAsync).mockResolvedValue(0);

    await installAsync(projectRoot, resolveInstallPlan(['--check', 'expo-camera']));

    expect(vi.mocked(Log.error)).not.toHaveBeenCalled();
  });
});
