import { vol } from 'memfs';

import { readNpmStateSync, undoUninstalledEntriesSync } from '../npmManifest';

type Ranges = Record<string, string>;

const write = (file: string, json: object) =>
  vol.fromJSON({ [`/project/${file}`]: JSON.stringify(json) });

/** What npm writes when it completes an install. */
function completeInstall(time: number, dependencies: Ranges) {
  write('package-lock.json', { packages: { '': { dependencies } } });
  write('node_modules/.package-lock.json', {});
  vol.utimesSync('/project/node_modules/.package-lock.json', time, time);
}

describe(undoUninstalledEntriesSync, () => {
  it.each<[string, { packages: string[]; installs?: Ranges; manifest: Ranges; expected: Ranges }]>([
    [
      'keeps the package of another install that runs at the same time',
      {
        packages: ['mine@9.0.0'],
        manifest: { mine: '9.0.0', other: '1.0.0' },
        expected: { mine: '1.0.0', other: '1.0.0' },
      },
    ],
    // `install expo@<version> --fix` does this when the SDK wants a newer `expo`.
    [
      'goes back to the version that the run installed before the one that npm refused',
      {
        packages: ['mine@1.0.1'],
        installs: { mine: '1.0.1' },
        manifest: { mine: '~1.0.9' },
        expected: { mine: '1.0.1' },
      },
    ],
    [
      'undoes the entry of a file, which has no name in the command',
      {
        packages: ['../a.tgz'],
        manifest: { mine: '1.0.0', undefined: '../a.tgz' },
        expected: { mine: '1.0.0' },
      },
    ],
  ])('%s', (_, { packages, installs, manifest, expected }) => {
    vol.reset();
    write('package.json', { dependencies: { mine: '1.0.0' } });
    completeInstall(1, { mine: '1.0.0' });
    const before = readNpmStateSync('/project', [])!;
    write('package.json', { dependencies: manifest });
    if (installs) {
      completeInstall(2, installs);
    }

    undoUninstalledEntriesSync('/project', before, { packages, exitCode: 1 });

    const { dependencies } = JSON.parse(
      vol.readFileSync('/project/package.json', 'utf8') as string
    );
    expect(dependencies).toEqual(expected);
  });
});
