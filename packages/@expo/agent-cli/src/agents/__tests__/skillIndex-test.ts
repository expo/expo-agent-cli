import { vol } from 'memfs';

import { collectPackageSkillsAsync, renderSkillIndex } from '../skillIndex';
import type { DiscoveredSkill } from '../../skills/types';

const skill: DiscoveredSkill = {
  packageName: 'expo-sqlite',
  name: 'usage',
  linkName: 'usage',
  path: '/app/node_modules/expo-sqlite/skills/usage',
  installedPath: '/app/node_modules/expo-sqlite/skills/usage',
};

beforeEach(() => {
  vol.reset();
  vol.fromJSON({ [skill.path + '/SKILL.md']: '# SQLite' });
});

describe('Indexing installed package skills', () => {
  it('should link the resolved package file when node_modules/<package> is not that package', async () => {
    const stored = {
      ...skill,
      path: '/app/node_modules/.pnpm/expo-sqlite@1.0.0/node_modules/expo-sqlite/skills/usage',
    };
    vol.fromJSON({ [stored.path + '/SKILL.md']: '# SQLite' });
    expect(await collectPackageSkillsAsync('/app', [stored])).toEqual([
      {
        packageName: 'expo-sqlite',
        name: 'usage',
        path: 'node_modules/.pnpm/expo-sqlite@1.0.0/node_modules/expo-sqlite/skills/usage/SKILL.md',
      },
    ]);
  });

  it('should omit a skill whose package file disappeared', async () => {
    vol.unlinkSync(skill.path + '/SKILL.md');
    expect(await collectPackageSkillsAsync('/app', [skill])).toEqual([]);
  });

  it('should escape package metadata without letting it add table rows or instructions', () => {
    const table = renderSkillIndex([
      {
        packageName: 'pkg|<tag>\n@secret',
        name: 'x`y',
        path: 'node_modules/.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg/skills/usage/SKILL.md',
      },
    ]);
    // `@` keeps a link from becoming a Claude import, and still opens the file it names.
    expect(table).toContain(
      '[node_modules/.pnpm/&#64;scope+pkg&#64;1.0.0/node_modules/&#64;scope/pkg/skills/usage/SKILL.md](node_modules/.pnpm/@scope+pkg@1.0.0/node_modules/@scope/pkg/skills/usage/SKILL.md)'
    );
    expect(table).toContain('pkg&#124;&lt;tag&gt; &#64;secret');
    expect(table).not.toContain('\n@secret');
    expect(table).toContain('x&#96;y');
  });

  it('should distinguish unavailable discovery from an empty index', () => {
    expect(renderSkillIndex(null)).toContain('Package skills could not be inspected.');
    expect(renderSkillIndex(null)).not.toContain('No package skills');
  });

  it('should index same-named skills from different packages', async () => {
    const other = { ...skill, packageName: 'other', path: '/app/node_modules/other/skills/usage' };
    vol.fromJSON({ [other.path + '/SKILL.md']: '# Other usage' });
    expect(await collectPackageSkillsAsync('/app', [skill, other])).toEqual([
      {
        packageName: 'expo-sqlite',
        name: 'usage',
        path: 'node_modules/expo-sqlite/skills/usage/SKILL.md',
      },
      {
        packageName: 'other',
        name: 'usage',
        path: 'node_modules/other/skills/usage/SKILL.md',
      },
    ]);
  });
});
