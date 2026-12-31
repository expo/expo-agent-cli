import { vol } from 'memfs';

import { readNpmStateSync, restoreNpmManifestSync } from '../npmManifest';

type Ranges = Record<string, string>;

const BEFORE = { mine: '1.0.0' };

const write = (file: string, json: object) =>
  vol.fromJSON({ [`/project/${file}`]: JSON.stringify(json) });

/** What npm writes when it completes an install. `package-lock=false` leaves the lockfile alone. */
function completeInstall(time: number, lockfile: Ranges | null) {
  write('node_modules/.package-lock.json', {});
  vol.utimesSync('/project/node_modules/.package-lock.json', time, time);
  if (lockfile) {
    write('package-lock.json', { packages: { '': { dependencies: lockfile } } });
    vol.utimesSync('/project/package-lock.json', time, time);
  }
}

describe(restoreNpmManifestSync, () => {
  it.each<
    [
      string,
      {
        packages?: string[];
        fixes?: boolean;
        exitCode?: number;
        /** The ranges in the lockfile, or null when npm writes no lockfile. */
        installs?: Ranges | null;
        manifest: Ranges;
        expected: Ranges;
      },
    ]
  >([
    [
      'keeps the change of another install that runs at the same time',
      {
        packages: ['mine@9.0.0'],
        installs: BEFORE,
        manifest: { mine: '9.0.0', other: '1.0.0' },
        expected: { mine: '1.0.0', other: '1.0.0' },
      },
    ],
    // `install expo@<version> --fix` does the next two, when the SDK wants a newer `expo`.
    [
      'goes back to the version that the run installed before the one that npm refused',
      {
        fixes: true,
        installs: { mine: '1.0.1' },
        manifest: { mine: '~1.0.9' },
        expected: { mine: '1.0.1' },
      },
    ],
    [
      'goes back to that version also when npm refused the range from before the run',
      { fixes: true, installs: { mine: '0.9.0' }, manifest: BEFORE, expected: { mine: '0.9.0' } },
    ],
    [
      'keeps a new package of another install when this run is a fix',
      {
        fixes: true,
        exitCode: 0,
        manifest: { ...BEFORE, other: '1.0.0' },
        expected: { ...BEFORE, other: '1.0.0' },
      },
    ],
    [
      'undoes an interrupted install of a package that another package brought',
      {
        packages: ['nested@1.0.0'],
        exitCode: 0,
        manifest: { ...BEFORE, nested: '1.0.0' },
        expected: BEFORE,
      },
    ],
    [
      'keeps a package that npm installed without a change to the lockfile',
      {
        packages: ['nested@1.0.0'],
        installs: null,
        manifest: { ...BEFORE, nested: '1.0.0' },
        expected: { ...BEFORE, nested: '1.0.0' },
      },
    ],
    [
      'undoes the entry of a file, which has no name in the command',
      {
        packages: ['../a.tgz'],
        manifest: { ...BEFORE, undefined: '../a.tgz' },
        expected: BEFORE,
      },
    ],
  ])('%s', (_, { packages = [], fixes = false, exitCode = 1, installs, manifest, expected }) => {
    vol.reset();
    write('package.json', { dependencies: BEFORE });
    write('node_modules/nested/package.json', { version: '1.0.0' });
    completeInstall(1, BEFORE);
    const before = readNpmStateSync('/project', [])!;
    write('package.json', { dependencies: manifest });
    if (installs !== undefined) {
      completeInstall(2, installs);
    }

    restoreNpmManifestSync('/project', before, { packages, fixes, exitCode });

    const { dependencies } = JSON.parse(
      vol.readFileSync('/project/package.json', 'utf8') as string
    );
    expect(dependencies).toEqual(expected);
  });
});
