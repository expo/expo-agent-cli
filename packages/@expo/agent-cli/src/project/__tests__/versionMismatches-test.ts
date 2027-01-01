import { vol } from 'memfs';
import path from 'path';

import { versionMismatchesSync } from '../versionMismatches';

const projectRoot = path.resolve('/project');

afterEach(() => vol.reset());

function writePackageJson(contents: object) {
  vol.fromJSON({ [path.join(projectRoot, 'package.json')]: JSON.stringify(contents) });
}

describe(versionMismatchesSync, () => {
  const atRoot = path.join(projectRoot, 'node_modules', 'dep');
  const hoisted = path.resolve('/node_modules/dep');
  const pnpmStore = path.join(projectRoot, 'node_modules', '.pnpm', 'dep@1.0.0', 'node_modules');

  function install(packageRoot: string, version: string, linkedAt?: string) {
    vol.fromJSON({ [path.join(packageRoot, 'package.json')]: JSON.stringify({ version }) });
    if (linkedAt) {
      vol.mkdirSync(path.dirname(linkedAt), { recursive: true });
      vol.symlinkSync(packageRoot, linkedAt);
    }
  }

  it.each<[string, string, () => void]>([
    ['a version below the range', '~2.0.0', () => install(atRoot, '1.0.0')],
    ['a version above the range', '~0.9.0', () => install(atRoot, '1.0.0')],
    ['a prerelease of another version', '^1.1.0-beta.1', () => install(atRoot, '1.0.0')],
    ['a hoisted package', '~2.0.0', () => install(hoisted, '1.0.0')],
    [
      'a package that pnpm links from its store',
      '~2.0.0',
      () => install(path.join(pnpmStore, 'dep'), '1.0.0', atRoot),
    ],
  ])('names %s', (_case, range, installPackage) => {
    writePackageJson({ dependencies: { dep: range } });
    installPackage();

    expect(versionMismatchesSync(projectRoot)).toEqual([
      { name: 'dep', range, installed: '1.0.0' },
    ]);
  });

  it.each<[string, object, () => void]>([
    ['a version in the range', { dep: '^1.0.0' }, () => install(atRoot, '1.4.0')],
    ['a prerelease for *', { dep: '*' }, () => install(atRoot, '1.0.0-beta.1')],
    ['a tag', { dep: 'next' }, () => install(atRoot, '1.0.0')],
    ['a workspace range', { dep: 'workspace:^2.0.0' }, () => install(atRoot, '1.0.0')],
    ['an alias', { dep: 'npm:other@^2.0.0' }, () => install(atRoot, '1.0.0')],
    ['a package.json with no version', { dep: '^1.0.0' }, () => install(atRoot, '')],
    [
      'a workspace package that is linked by its range',
      { dep: '^2.0.0' },
      () => install(path.resolve('/packages/dep'), '1.0.0', hoisted),
    ],
  ])('leaves out %s', (_case, dependencies, installPackage) => {
    writePackageJson({ dependencies });
    installPackage();

    expect(versionMismatchesSync(projectRoot)).toEqual([]);
  });

  // An install brings the version of the override, also when package.json declares another range
  // [observed: npm 11, pnpm 10.34.11, bun 1.3.14, and yarn 1 for a glob].
  it.each<[string, string, object | string]>([
    ['overrides', 'package.json', { overrides: { dep: '1.0.0' } }],
    ['the range that the root declares', 'package.json', { overrides: { dep: '$dep' } }],
    ['a nested override', 'package.json', { overrides: { app: { dep: '1.0.0' } } }],
    ['an override with children', 'package.json', { overrides: { dep: { '.': '1.0.0' } } }],
    ['resolutions', 'package.json', { resolutions: { 'dep@^2.0.0': '1.0.0' } }],
    ['a resolutions glob', 'package.json', { resolutions: { '**/dep': '1.0.0' } }],
    ['pnpm.overrides', 'package.json', { pnpm: { overrides: { 'app@1>dep@>=2': '1.0.0' } } }],
    [
      'pnpm-workspace.yaml',
      'pnpm-workspace.yaml',
      'packages:\n  - app\noverrides: # pinned\n  dep: 1.0.0\n',
    ],
    ['a package.json that does not parse', 'package.json', '<<<<<<< HEAD'],
  ])('leaves out a package when the workspace root has %s', (_case, file, contents) => {
    writePackageJson({ dependencies: { dep: '^2.0.0' } });
    install(atRoot, '1.0.0');
    vol.fromJSON({
      [path.resolve('/', file)]: typeof contents === 'string' ? contents : JSON.stringify(contents),
    });

    expect(versionMismatchesSync(projectRoot)).toEqual([]);
  });

  it('names a package beside an override of another package', () => {
    writePackageJson({
      dependencies: { dep: '^2.0.0' },
      overrides: { dep: { other: '1.0.0' }, 'dep-other': '1.0.0', '@scope/dep': '1.0.0' },
    });
    install(atRoot, '1.0.0');

    expect(versionMismatchesSync(projectRoot)).toHaveLength(1);
  });

  // Only one of the two can be installed.
  it.each(['devDependencies', 'optionalDependencies'])(
    'leaves out a package that %s allows and dependencies does not',
    (section) => {
      writePackageJson({ dependencies: { dep: '^2.0.0' }, [section]: { dep: '^1.0.0' } });
      install(atRoot, '1.0.0');

      expect(versionMismatchesSync(projectRoot)).toEqual([]);
    }
  );
});
