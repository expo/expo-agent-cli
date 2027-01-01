import { vol } from 'memfs';

import { spawnCaptureAsync } from '../../utils/spawnCapture';
import { explainReleaseAgeAsync } from '../releaseAge';

vi.mock('../../utils/spawnCapture', () => ({ spawnCaptureAsync: vi.fn() }));

const refuses = (spec: string) =>
  `npm's min-release-age setting refuses versions that are less than 7 days old: ${spec}.`;

/** What npm has for the package `a`. */
interface Registry {
  /** The error code for the wanted range. Without a code, npm prints no JSON. */
  wanted?: string;
  /** The error code for the same range without the setting. */
  unset?: string;
  /** What `npm pack` prints for a range of older versions. */
  older?: Record<string, unknown>;
  config?: string;
  locked?: string;
}

// npm finds the version, and then stops at the folder that does not exist.
const FOUND = 'ENOENT';
const held: Registry = {
  wanted: 'ETARGET',
  unset: FOUND,
  older: { 'a@58.0.0 - 58.0.20': [{ version: '58.0.18' }] },
};

describe(explainReleaseAgeAsync, () => {
  it.each<[string, string, Registry, string | null, string[]?]>([
    [
      'reads the array of npm 11',
      'a@~58.0.20',
      { ...held, locked: '58.0.17' },
      `${refuses('a@~58.0.20')} npm accepts these versions now: a@58.0.18.`,
    ],
    [
      'reads the object of npm 12, and stays in the minor version of 0.x',
      'a@~0.5.2',
      { ...held, older: { 'a@0.5.0 - 0.5.2': { a: { version: '0.5.1' } } } },
      `${refuses('a@~0.5.2')} npm accepts these versions now: a@0.5.1.`,
    ],
    [
      'offers no version when npm accepts none',
      'a@~58.0.0',
      { ...held, older: { 'a@58.0.0 - 58.0.0': { error: { code: 'ETARGET' } } } },
      refuses('a@~58.0.0'),
    ],
    [
      'offers no version that is older than the one in the lockfile',
      'a@~58.0.20',
      { ...held, locked: '58.0.19' },
      refuses('a@~58.0.20'),
    ],
    // npm installs it, and does not look at its age.
    [
      'does not name a version that the lockfile has',
      'a@~58.0.20',
      { ...held, locked: '58.0.20' },
      null,
    ],
    ['does not name a version that npm accepts', 'a@~58.0.20', { ...held, wanted: FOUND }, null],
    [
      'does not blame the setting for a version that does not exist',
      'a@~58.0.99',
      { ...held, unset: 'ETARGET' },
      null,
    ],
    [
      'claims nothing when npm gives no answer for the range',
      'a@~58.0.20',
      { ...held, wanted: undefined },
      null,
    ],
    [
      'claims nothing when npm gives no answer without the setting',
      'a@~58.0.20',
      { ...held, unset: undefined },
      null,
    ],
    [
      'names a package of which each version is too young',
      'a@~58.0.20',
      { ...held, wanted: 'ENOVERSIONS', older: {} },
      refuses('a@~58.0.20'),
    ],
    ['claims nothing for a tag', 'a@next', held, null],
    [
      'does not blame the age when a fixed date is also set',
      'a@~58.0.20',
      { ...held, config: 'min-release-age=7\nbefore=Tue Dec 01 2026\n' },
      null,
    ],
    [
      'does not blame a setting that the command replaces',
      'a@~58.0.20',
      held,
      null,
      ['--', '--min-release-age=0'],
    ],
  ])('%s', async (_, spec, npm, note, flags = []) => {
    vol.reset();
    vol.fromJSON({
      '/project/package.json': '{}',
      '/project/package-lock.json': JSON.stringify({
        packages: { 'node_modules/a': { version: npm.locked } },
      }),
    });
    vi.mocked(spawnCaptureAsync).mockImplementation(async (_, args) => {
      const answer = () => {
        if (args[0] === 'config') {
          return npm.config ?? 'min-release-age=7\nbefore=null\n';
        }
        if (!args.includes(spec)) {
          return JSON.stringify(npm.older?.[args.find((arg) => arg.startsWith('a@'))!]) ?? '';
        }
        const code = args.includes('--min-release-age=0') ? npm.unset : npm.wanted;
        return code ? JSON.stringify({ error: { code } }) : '{';
      };
      return { stdout: answer(), stderr: '', exitCode: 0 };
    });

    const failed = [{ name: 'a', range: spec.slice('a@'.length) }];
    expect(await explainReleaseAgeAsync('/project', { expoArgs: ['a', ...flags], failed })).toBe(
      note
    );
  });
});
