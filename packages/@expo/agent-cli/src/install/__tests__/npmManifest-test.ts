import { vol } from 'memfs';

import { readManagerFilesSync, readManagerRunSync } from '../managerFiles';
import { readManifestStateSync, undoUninstalledEntriesSync } from '../npmManifest';

type Ranges = Record<string, string>;

const write = (file: string, json: object) =>
  vol.fromJSON({ [`/project/${file}`]: JSON.stringify(json) });

/** What npm writes when it completes an install. */
function completeInstall(time: number, dependencies: Ranges) {
  write('package-lock.json', { packages: { '': { dependencies } } });
  write('node_modules/.package-lock.json', {});
  for (const file of ['package-lock.json', 'node_modules/.package-lock.json']) {
    vol.utimesSync(`/project/${file}`, time, time);
  }
}

describe(undoUninstalledEntriesSync, () => {
  const old: Ranges = { mine: '1.0.0', other: '1.0.0' };

  it.each<[string, { packages: string[]; installs?: Ranges; changes: Ranges; expected: Ranges }]>([
    [
      'keeps what another install changes at the same time',
      {
        packages: ['mine@9.0.0'],
        changes: { mine: '9.0.0', other: '1.0.1', added: '1.0.0' },
        expected: { mine: '1.0.0', other: '1.0.1', added: '1.0.0' },
      },
    ],
    // `install expo@<version> --fix` does this when the SDK wants a newer `expo`.
    [
      'goes back to the version that the run installed before the one that npm refused',
      {
        packages: ['mine@1.0.1'],
        installs: { mine: '1.0.1' },
        changes: { mine: '~1.0.9' },
        expected: { mine: '1.0.1' },
      },
    ],
    [
      'undoes the entry of a file, which has no name in the command',
      { packages: ['../a.tgz'], changes: { undefined: '../a.tgz' }, expected: {} },
    ],
  ])('%s', (_, { packages, installs, changes, expected }) => {
    vol.reset();
    write('package.json', { dependencies: old });
    completeInstall(1, old);
    const files = readManagerFilesSync('/project', []);
    const manifest = readManifestStateSync('/project');
    write('package.json', { dependencies: { ...old, ...changes } });
    if (installs) {
      completeInstall(2, { ...old, ...installs });
    }

    undoUninstalledEntriesSync('/project', manifest, readManagerRunSync('/project', files), {
      packages,
      expoArgs: packages,
      exitCode: 1,
    });

    const { dependencies } = JSON.parse(
      vol.readFileSync('/project/package.json', 'utf8') as string
    );
    expect(dependencies).toEqual({ ...old, ...expected });
  });
});
