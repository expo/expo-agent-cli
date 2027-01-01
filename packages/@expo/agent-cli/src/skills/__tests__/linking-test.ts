import fs from 'fs';
import { vol } from 'memfs';
import path from 'path';

import { Log } from '../../log';
import { toPosixPath } from '../../utils/filePath';
import { cleanSkillLinksAsync, syncSkillLinksAsync } from '../linking';
import type { DiscoveredSkill } from '../types';
import type { MockInstance } from 'vitest';
import { mockPlatform } from '../../utils/__tests__/mockPlatform';

vi.mock('../../log');

const projectRoot = '/project';

/**
 * The reported paths as posix paths.
 *
 * `created` and `pruned` hold project-relative paths built with `path.relative`, so on Windows they
 * are spelled with backslashes. Which entries are reported is the contract; how the platform spells
 * a separator is not, so the received value is normalized instead of the expectation being written
 * twice.
 */
const asPosix = (paths: string[]) => paths.map(toPosixPath);

/** A path inside the project, spelled the way the running platform spells it. */
const inProject = (...segments: string[]) => path.join(projectRoot, ...segments);

const uiSkill: DiscoveredSkill = {
  name: 'expo-ui',
  path: '/project/node_modules/@expo/ui/skills/expo-ui',
  installedPath: '/project/node_modules/@expo/ui/skills/expo-ui',
  packageName: '@expo/ui',
  linkName: 'expo-ui',
};

const routerSkill: DiscoveredSkill = {
  name: 'routing',
  path: '/project/node_modules/expo-router/skills/routing',
  installedPath: '/project/node_modules/expo-router/skills/routing',
  packageName: 'expo-router',
  linkName: 'routing',
};

let symlinkSpy: MockInstance;

beforeEach(() => {
  vol.reset();
  vol.fromJSON(
    {
      'node_modules/@expo/ui/skills/expo-ui/SKILL.md': '# expo-ui',
      'node_modules/expo-router/skills/routing/SKILL.md': '# routing',
    },
    projectRoot
  );

  // memfs@3 resolves a relative symlink target against `process.cwd()` instead of the link's own
  // directory, which would leave every link broken. Store an absolute target so the volume behaves
  // like a real file system, and assert the relative target through the spy instead.
  const symlinkAsync = fs.promises.symlink;
  symlinkSpy = vi
    .spyOn(fs.promises, 'symlink')
    .mockImplementation((target, linkPath, type) =>
      symlinkAsync(path.resolve(path.dirname(linkPath as string), target as string), linkPath, type)
    );
});

afterEach(() => {
  vi.restoreAllMocks();
});

// A link is a symlink, and on Windows a copy. Each rule holds for both.
describe.each(['darwin', 'win32'] as const)('syncSkillLinksAsync on %s', (platform) => {
  beforeEach(() => mockPlatform(platform));

  it('should create a link named after the skill in every agent directory', async () => {
    const results = await syncSkillLinksAsync(
      projectRoot,
      [uiSkill, routerSkill],
      ['.claude/skills', '.agents/skills']
    );

    expect(asPosix(results.created)).toEqual([
      '.claude/skills/expo-ui',
      '.claude/skills/routing',
      '.agents/skills/expo-ui',
      '.agents/skills/routing',
    ]);
    expect(results.pruned).toEqual([]);

    for (const link of results.created) {
      expect(vol.lstatSync(inProject(link)).isSymbolicLink()).toBe(platform !== 'win32');
      expect(vol.existsSync(inProject(link, 'SKILL.md'))).toBe(true);
    }
  });

  it('should link only the first package when two skills share a name', async () => {
    vol.fromJSON({ 'node_modules/other/skills/expo-ui/SKILL.md': '# other' }, projectRoot);
    const duplicate: DiscoveredSkill = {
      name: 'expo-ui',
      path: '/project/node_modules/other/skills/expo-ui',
      installedPath: '/project/node_modules/other/skills/expo-ui',
      packageName: 'other',
      linkName: 'expo-ui',
    };

    const results = await syncSkillLinksAsync(
      projectRoot,
      [uiSkill, duplicate],
      ['.claude/skills']
    );

    expect(asPosix(results.created)).toEqual(['.claude/skills/expo-ui']);
    expect(vol.readFileSync('/project/.claude/skills/expo-ui/SKILL.md', 'utf8')).toBe('# expo-ui');
    expect(Log.warn).toHaveBeenCalledWith(expect.stringContaining('other'));
    // The other half of F131: which package lost the name is a fact about the project, and a
    // caller reading the report rather than the terminal used to get no sign of it at all.
    expect(results.skipped).toMatchObject([
      { package: 'other', skill: 'expo-ui', reason: 'duplicate-name' },
    ]);
  });

  it('should create nothing on a second run', async () => {
    await syncSkillLinksAsync(projectRoot, [uiSkill, routerSkill], ['.claude/skills']);
    const results = await syncSkillLinksAsync(
      projectRoot,
      [uiSkill, routerSkill],
      ['.claude/skills']
    );

    expect(results).toEqual({ created: [], pruned: [], skipped: [] });
  });

  it('should replace a managed link that points at the wrong target', async () => {
    vol.mkdirSync('/project/.claude/skills', { recursive: true });
    vol.symlinkSync(routerSkill.path, '/project/.claude/skills/expo-ui');

    const results = await syncSkillLinksAsync(projectRoot, [uiSkill], ['.claude/skills']);

    expect(asPosix(results.created)).toEqual(['.claude/skills/expo-ui']);
    expect(results.pruned).toEqual([]);
    expect(vol.readFileSync('/project/.claude/skills/expo-ui/SKILL.md', 'utf8')).toBe('# expo-ui');
  });

  it('should prune a managed link that is no longer wanted', async () => {
    await syncSkillLinksAsync(projectRoot, [uiSkill, routerSkill], ['.claude/skills']);

    const results = await syncSkillLinksAsync(projectRoot, [uiSkill], ['.claude/skills']);

    expect(results.created).toEqual([]);
    expect(asPosix(results.pruned)).toEqual(['.claude/skills/routing']);
    expect(vol.existsSync('/project/.claude/skills/routing')).toBe(false);
    expect(vol.existsSync('/project/.claude/skills/expo-ui')).toBe(true);
  });

  it('should keep stale managed links when prune is disabled', async () => {
    await syncSkillLinksAsync(projectRoot, [uiSkill, routerSkill], ['.claude/skills']);

    const results = await syncSkillLinksAsync(projectRoot, [uiSkill], ['.claude/skills'], {
      prune: false,
    });

    expect(results).toEqual({ created: [], pruned: [], skipped: [] });
    expect(vol.existsSync('/project/.claude/skills/routing')).toBe(true);
  });

  it('should prune a managed link whose target no longer exists', async () => {
    await syncSkillLinksAsync(projectRoot, [uiSkill, routerSkill], ['.claude/skills']);
    vol.rmSync('/project/node_modules/expo-router', { recursive: true });

    const results = await syncSkillLinksAsync(projectRoot, [uiSkill], ['.claude/skills']);

    expect(asPosix(results.pruned)).toEqual(['.claude/skills/routing']);
    expect(
      vol.lstatSync('/project/.claude/skills/routing', {
        throwIfNoEntry: false,
      })
    ).toBeUndefined();
  });

  it('should keep entries that are not links into node_modules', async () => {
    vol.fromJSON(
      {
        '.claude/skills/my-own-skill/SKILL.md': '# mine',
        '.claude/skills/notes.md': 'notes',
        'shared/skills/local/SKILL.md': '# local',
      },
      projectRoot
    );
    vol.mkdirSync('/project/.claude/skills', { recursive: true });
    vol.symlinkSync('/project/shared/skills/local', '/project/.claude/skills/local');

    const results = await syncSkillLinksAsync(projectRoot, [uiSkill], ['.claude/skills']);

    expect(results.pruned).toEqual([]);
    expect(vol.existsSync('/project/.claude/skills/my-own-skill/SKILL.md')).toBe(true);
    expect(vol.existsSync('/project/.claude/skills/notes.md')).toBe(true);
    expect(vol.lstatSync('/project/.claude/skills/local').isSymbolicLink()).toBe(true);
  });

  // F131 [live, wave 31]: the guard held — the user's directory was untouched — and the run
  // reported `linked: []`, `removed: []` and nothing else, so the one fact worth acting on lived
  // only in a warning on stderr [`wave31-open-cells/evidence/44-skills-sync-collision.*`]. A
  // `--json` caller reads "there was nothing to do" off an object that means "one skill of yours
  // is not linked and only you can fix it".
  it('should keep a wanted name that is a real directory instead of a link', async () => {
    vol.fromJSON({ '.claude/skills/expo-ui/SKILL.md': '# not ours' }, projectRoot);

    const results = await syncSkillLinksAsync(projectRoot, [uiSkill], ['.claude/skills']);

    expect(results.created).toEqual([]);
    expect(results.pruned).toEqual([]);
    expect(results.skipped).toEqual([
      {
        link: path.join('.claude', 'skills', 'expo-ui'),
        package: '@expo/ui',
        skill: 'expo-ui',
        reason: 'occupied',
      },
    ]);
    expect(vol.readFileSync('/project/.claude/skills/expo-ui/SKILL.md', 'utf8')).toBe('# not ours');
    expect(Log.warn).toHaveBeenCalledWith(
      expect.stringContaining(path.join('.claude', 'skills', 'expo-ui'))
    );
  });

  it('should keep a wanted name that is a user symlink outside node_modules', async () => {
    vol.fromJSON({ 'shared/skills/expo-ui/SKILL.md': '# not ours' }, projectRoot);
    vol.mkdirSync('/project/.claude/skills', { recursive: true });
    vol.symlinkSync('/project/shared/skills/expo-ui', '/project/.claude/skills/expo-ui');

    const results = await syncSkillLinksAsync(projectRoot, [uiSkill], ['.claude/skills']);

    expect(results.created).toEqual([]);
    expect(results.pruned).toEqual([]);
    expect(results.skipped).toMatchObject([{ package: '@expo/ui', reason: 'occupied' }]);
    expect(vol.readFileSync('/project/.claude/skills/expo-ui/SKILL.md', 'utf8')).toBe('# not ours');
    expect(Log.warn).toHaveBeenCalledWith(
      expect.stringContaining(path.join('.claude', 'skills', 'expo-ui'))
    );
  });

  // Each step starts the second sync later, so it meets the first one in each of its states.
  it.each([
    ['no link', null],
    ['the link of an older version', uiSkill.path],
    ['a link to a removed package', '/project/node_modules/old/skills/expo-ui'],
  ])('should link each skill when two syncs start at the same time from %s', async (_, target) => {
    const sync = () => syncSkillLinksAsync(projectRoot, [uiSkill, routerSkill], ['.claude/skills']);
    for (let steps = 0; steps < 60; steps++) {
      vol.rmSync('/project/.claude', { recursive: true, force: true });
      vol.mkdirSync('/project/.claude/skills', { recursive: true });
      if (target) vol.symlinkSync(target, '/project/.claude/skills/expo-ui');
      const first = sync();
      for (let i = 0; i < steps; i++) await new Promise(setImmediate);
      const results = await Promise.all([first, sync()]);

      const after = `after ${steps} steps`;
      expect(
        results.flatMap((result) => [...result.skipped, ...result.pruned]),
        after
      ).toEqual([]);
      for (const name of ['expo-ui', 'routing']) {
        expect(vol.existsSync(`/project/.claude/skills/${name}/SKILL.md`), after).toBe(true);
      }
    }
  });

  it('should not create an agent directory when there are no skills', async () => {
    const results = await syncSkillLinksAsync(projectRoot, [], ['.claude/skills']);

    expect(results).toEqual({ created: [], pruned: [], skipped: [] });
    expect(vol.existsSync('/project/.claude')).toBe(false);
  });

  it('should report planned changes without writing when dryRun is true', async () => {
    await syncSkillLinksAsync(projectRoot, [routerSkill], ['.claude/skills']);
    const before = vol.toJSON();

    const results = await syncSkillLinksAsync(projectRoot, [uiSkill], ['.claude/skills'], {
      dryRun: true,
    });

    expect(asPosix(results.created)).toEqual(['.claude/skills/expo-ui']);
    expect(asPosix(results.pruned)).toEqual(['.claude/skills/routing']);
    expect(vol.toJSON()).toEqual(before);
  });
});

describe('a symlink', () => {
  beforeEach(() => mockPlatform('darwin'));

  it('should keep a link of the user to the same skill', async () => {
    const skillPath = '/project/packages/mine/skills/mine';
    vol.fromJSON({ [`${skillPath}/SKILL.md`]: '# mine', '/project/.claude/skills/own.md': '' });
    vol.symlinkSync(skillPath, '/project/.claude/skills/mine');
    const skill = { ...uiSkill, name: 'mine', linkName: 'mine', path: skillPath };

    const results = await syncSkillLinksAsync(projectRoot, [skill], ['.claude/skills']);

    expect(results).toEqual({ created: [], pruned: [], skipped: [] });
    expect(vol.readlinkSync('/project/.claude/skills/mine')).toBe(skillPath);
  });

  it('should have a relative target through node_modules', async () => {
    const skillPath = '/project/packages/mine/skills/mine';
    vol.fromJSON({ [`${skillPath}/SKILL.md`]: '# mine' });
    vol.symlinkSync('/project/packages/mine', '/project/node_modules/mine');
    const installedPath = '/project/node_modules/mine/skills/mine';
    const skill = {
      name: 'mine',
      linkName: 'mine',
      packageName: 'mine',
      path: skillPath,
      installedPath,
    };

    await syncSkillLinksAsync(projectRoot, [skill], ['.claude/skills']);

    expect(symlinkSpy.mock.calls[0]).toEqual([
      path.join('..', '..', 'node_modules', 'mine', 'skills', 'mine'),
      inProject('.claude', 'skills', 'mine'),
    ]);
  });
});

describe('a copy', () => {
  beforeEach(() => mockPlatform('win32'));
  const copy = '/project/.claude/skills/expo-ui';
  const sync = () => syncSkillLinksAsync(projectRoot, [uiSkill], ['.claude/skills']);
  const files = () =>
    Object.fromEntries(
      Object.entries(vol.toJSON(copy)).map(([file, contents]) => [
        toPosixPath(path.relative(copy, file)),
        contents,
      ])
    );

  it('should follow the files of the package', async () => {
    vol.fromJSON({ [`${uiSkill.path}/references/old.md`]: 'old' });
    await sync();
    expect(files()).toMatchObject({ 'SKILL.md': '# expo-ui', 'references/old.md': 'old' });

    vol.unlinkSync(`${uiSkill.path}/references/old.md`);
    vol.fromJSON({ [`${uiSkill.path}/SKILL.md`]: '# v2', [`${uiSkill.path}/a/new.md`]: 'new' });
    expect((await sync()).created).toHaveLength(1);

    expect(files()).toMatchObject({ 'SKILL.md': '# v2', 'a/new.md': 'new' });
    expect(files()).not.toHaveProperty(['references/old.md']);
    expect((await sync()).created).toEqual([]);
  });

  it('should replace the junction of an older version, also to a workspace package', async () => {
    const workspaceSkill = { ...uiSkill, path: '/project/packages/ui/skills/expo-ui' };
    vol.fromJSON({ [`${workspaceSkill.path}/SKILL.md`]: '# expo-ui' });
    for (const skill of [uiSkill, workspaceSkill]) {
      vol.rmSync(copy, { recursive: true, force: true });
      vol.mkdirSync(path.dirname(copy), { recursive: true });
      vol.symlinkSync(skill.path, copy, 'junction');

      const results = await syncSkillLinksAsync(projectRoot, [skill], ['.claude/skills']);

      expect(results.created).toHaveLength(1);
      expect(vol.lstatSync(copy).isSymbolicLink()).toBe(false);
      expect(vol.readFileSync(`${skill.path}/SKILL.md`, 'utf8')).toBe('# expo-ui');
    }
  });

  it('should not replace a symbolic link that git made', async () => {
    vol.mkdirSync(path.dirname(copy), { recursive: true });
    vol.symlinkSync(uiSkill.path, copy);
    // memfs stores an absolute target, which is what a junction has.
    const target = path.join('..', '..', 'node_modules', '@expo', 'ui', 'skills', 'expo-ui');
    vi.spyOn(fs.promises, 'readlink').mockResolvedValue(target);

    expect((await sync()).created).toEqual([]);

    expect(vol.lstatSync(copy).isSymbolicLink()).toBe(true);
  });

  it('should keep a skill that the user made from a copy', async () => {
    await sync();
    const own = inProject('.claude', 'skills', 'my-ui');
    vol.fromJSON({ 'SKILL.md': '# mine', '.gitignore': files()['.gitignore']! }, own);

    expect((await sync()).pruned).toEqual([]);

    expect(vol.readFileSync(path.join(own, 'SKILL.md'), 'utf8')).toBe('# mine');
  });

  it('should follow a file that becomes a directory, and back', async () => {
    const shapes: Record<string, string>[] = [
      { examples: 'a' },
      { 'examples/web/a.md': 'b' },
      { examples: 'c' },
    ];
    for (const shape of shapes) {
      vol.rmSync(`${uiSkill.path}/examples`, { recursive: true, force: true });
      vol.fromJSON(shape, uiSkill.path);
      await sync();
      expect(files()).toMatchObject(shape);
    }
  });
});

describe(cleanSkillLinksAsync, () => {
  it('should remove every managed link in the agent directories', async () => {
    await syncSkillLinksAsync(
      projectRoot,
      [uiSkill, routerSkill],
      ['.claude/skills', '.agents/skills']
    );

    const results = await cleanSkillLinksAsync(projectRoot, ['.claude/skills', '.agents/skills']);

    expect(asPosix(results.pruned).sort()).toEqual([
      '.agents/skills/expo-ui',
      '.agents/skills/routing',
      '.claude/skills/expo-ui',
      '.claude/skills/routing',
    ]);
    expect(vol.readdirSync('/project/.claude/skills')).toEqual([]);
    expect(vol.readdirSync('/project/.agents/skills')).toEqual([]);
  });

  it('should keep entries that are not managed links', async () => {
    await syncSkillLinksAsync(projectRoot, [uiSkill], ['.claude/skills']);
    vol.fromJSON(
      {
        '.claude/skills/my-own-skill/SKILL.md': '# mine',
        'shared/skills/local/SKILL.md': '# local',
      },
      projectRoot
    );
    vol.symlinkSync('/project/shared/skills/local', '/project/.claude/skills/local');

    const results = await cleanSkillLinksAsync(projectRoot, ['.claude/skills']);

    expect(asPosix(results.pruned)).toEqual(['.claude/skills/expo-ui']);
    expect(vol.existsSync('/project/.claude/skills/my-own-skill/SKILL.md')).toBe(true);
    expect(vol.lstatSync('/project/.claude/skills/local').isSymbolicLink()).toBe(true);
  });

  it('should return no removals when the agent directory does not exist', async () => {
    const results = await cleanSkillLinksAsync(projectRoot, ['.claude/skills']);

    expect(results).toEqual({ pruned: [] });
  });

  it('should report removals without writing when dryRun is true', async () => {
    await syncSkillLinksAsync(projectRoot, [uiSkill], ['.claude/skills']);
    const before = vol.toJSON();

    const results = await cleanSkillLinksAsync(projectRoot, ['.claude/skills'], { dryRun: true });

    expect(asPosix(results.pruned)).toEqual(['.claude/skills/expo-ui']);
    expect(vol.toJSON()).toEqual(before);
  });
});

describe('the .gitignore beside the managed links', () => {
  const ignoreFile = '/project/.claude/skills/.gitignore';

  it('should list the managed links of its own directory and itself', async () => {
    vol.fromJSON({ '.claude/skills/mine/SKILL.md': '# mine' }, projectRoot);
    await syncSkillLinksAsync(projectRoot, [uiSkill, routerSkill], ['.claude/skills']);
    expect(ignoredBy(ignoreFile)).toEqual(['/.gitignore', '/expo-ui', '/routing']);

    await syncSkillLinksAsync(projectRoot, [uiSkill], ['.claude/skills']);
    expect(ignoredBy(ignoreFile)).toEqual(['/.gitignore', '/expo-ui']);
  });

  it('should come back for a link that a sync does not change, also of another agent', async () => {
    await syncSkillLinksAsync(projectRoot, [uiSkill], ['.claude/skills']);
    vol.unlinkSync(ignoreFile);

    await syncSkillLinksAsync(projectRoot, [uiSkill], ['.agents/skills']);

    expect(ignoredBy(ignoreFile)).toEqual(['/.gitignore', '/expo-ui']);
  });
});

/** The patterns of an ignore file, without its comments. */
function ignoredBy(file: string): string[] {
  return (vol.readFileSync(file, 'utf8') as string)
    .split('\n')
    .filter((line) => line && !line.startsWith('#'));
}
