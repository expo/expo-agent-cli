import { vol } from 'memfs';

import { applyManagedBlock } from '../agentsMd';
import { refreshProjectInstructionsAsync } from '../projectInstructions';
import { collectLinkedSkillsAsync, renderSkillIndex } from '../skillIndex';
import type { DiscoveredSkill } from '../../skills/types';

const skill: DiscoveredSkill = {
  packageName: 'expo-sqlite',
  name: 'usage',
  linkName: 'usage',
  path: '/app/node_modules/expo-sqlite/skills/usage',
};

beforeEach(() => {
  vol.reset();
  vol.fromJSON({ [skill.path + '/SKILL.md']: '# SQLite' });
  vol.mkdirSync('/app/.claude/skills', { recursive: true });
  vol.mkdirSync('/app/.agents/skills', { recursive: true });
});

describe('Indexing linked package skills', () => {
  it('should index a verified link once per package skill with the package file path', async () => {
    vol.symlinkSync(skill.path, '/app/.claude/skills/usage');
    vol.symlinkSync(skill.path, '/app/.agents/skills/usage');
    const entries = await collectLinkedSkillsAsync(
      '/app',
      [skill],
      ['.claude/skills', '.agents/skills', '.agents/skills']
    );
    expect(entries).toEqual([
      {
        packageName: 'expo-sqlite',
        name: 'usage',
        path: 'node_modules/expo-sqlite/skills/usage/SKILL.md',
      },
    ]);
    const table = renderSkillIndex(entries);
    expect(table).toContain('| Package | Skill | Read |');
    expect(table).toContain('(node_modules/expo-sqlite/skills/usage/SKILL.md)');
    expect(table).not.toContain('/app/');
  });

  it('should link the resolved package file when node_modules/<package> is not that package', async () => {
    const stored = {
      ...skill,
      path: '/app/node_modules/.pnpm/expo-sqlite@1.0.0/node_modules/expo-sqlite/skills/usage',
    };
    vol.fromJSON({ [stored.path + '/SKILL.md']: '# SQLite' });
    vol.symlinkSync(stored.path, '/app/.agents/skills/usage');
    expect(await collectLinkedSkillsAsync('/app', [stored], ['.agents/skills'])).toEqual([
      {
        packageName: 'expo-sqlite',
        name: 'usage',
        path: 'node_modules/.pnpm/expo-sqlite@1.0.0/node_modules/expo-sqlite/skills/usage/SKILL.md',
      },
    ]);
  });

  it('should omit occupied directories, wrong targets, and broken links', async () => {
    vol.mkdirSync('/app/.claude/skills/usage');
    vol.writeFileSync('/app/.claude/skills/usage/SKILL.md', '# User skill');
    vol.symlinkSync('/app/node_modules/other/skills/usage', '/app/.agents/skills/usage');
    expect(
      await collectLinkedSkillsAsync('/app', [skill], ['.claude/skills', '.agents/skills'])
    ).toEqual([]);
    vol.fromJSON({ '/app/node_modules/other/skills/usage/SKILL.md': '# Other' });
    expect(await collectLinkedSkillsAsync('/app', [skill], ['.agents/skills'])).toEqual([]);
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

  it('should rewrite an old block as a whole, keep the user text, and prune unlinked entries', async () => {
    vol.symlinkSync(skill.path, '/app/.agents/skills/usage');
    const oldBlock = applyManagedBlock(
      null,
      '- Expo Go: compatible\n- Dev client: `expo-dev-client` is not installed\n\n' +
        renderSkillIndex([])
    );
    vol.writeFileSync('/app/AGENTS.md', `User rules\n\n${oldBlock}\nUser footer\n`);

    await refreshProjectInstructionsAsync('/app', [skill], ['.agents/skills']);
    const refreshed = vol.readFileSync('/app/AGENTS.md', 'utf8') as string;
    expect(refreshed).toContain('| expo-sqlite | usage |');
    expect(refreshed).not.toContain('Expo Go: compatible');
    expect(refreshed).toMatch(/^User rules\n\n<!-- BEGIN/);
    expect(refreshed).toMatch(/-->\n\nUser footer\n$/);

    vol.unlinkSync('/app/.agents/skills/usage');
    await refreshProjectInstructionsAsync('/app', [skill], ['.agents/skills']);
    const pruned = vol.readFileSync('/app/AGENTS.md', 'utf8');
    expect(pruned).toContain('No linked package skills are available.');
    expect(pruned).not.toContain('| expo-sqlite | usage |');
  });

  // Git for Windows checks files out with CRLF line endings by default (core.autocrlf).
  it('should rewrite a block in a CRLF file and keep its line endings', async () => {
    vol.symlinkSync(skill.path, '/app/.agents/skills/usage');
    const oldBlock = applyManagedBlock(null, '- Expo Go: compatible\n' + renderSkillIndex([]));
    vol.writeFileSync('/app/AGENTS.md', `User rules\n\n${oldBlock}`.replace(/\n/g, '\r\n'));

    await refreshProjectInstructionsAsync('/app', [skill], ['.agents/skills']);

    const refreshed = vol.readFileSync('/app/AGENTS.md', 'utf8') as string;
    expect(refreshed).not.toContain('Expo Go: compatible');
    expect(refreshed).toContain('| expo-sqlite | usage |');
    expect(refreshed.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('should not create instruction files or edit an unmanaged file', async () => {
    await refreshProjectInstructionsAsync('/app', [skill], ['.agents/skills']);
    expect(vol.existsSync('/app/AGENTS.md')).toBe(false);
    vol.writeFileSync('/app/AGENTS.md', '# My instructions\n');
    await refreshProjectInstructionsAsync('/app', [skill], ['.agents/skills']);
    expect(vol.readFileSync('/app/AGENTS.md', 'utf8')).toBe('# My instructions\n');
  });

  it('should distinguish unavailable discovery from an empty index', () => {
    expect(renderSkillIndex(null)).toContain('Package skills could not be inspected.');
    expect(renderSkillIndex(null)).not.toContain('No linked package skills');
  });

  it('should only attribute a duplicate skill name to its actual linked package', async () => {
    const other = { ...skill, packageName: 'other', path: '/app/node_modules/other/skills/usage' };
    vol.fromJSON({ [other.path + '/SKILL.md']: '# Other usage' });
    vol.symlinkSync(skill.path, '/app/.agents/skills/usage');
    expect(await collectLinkedSkillsAsync('/app', [skill, other], ['.agents/skills'])).toEqual([
      {
        packageName: 'expo-sqlite',
        name: 'usage',
        path: 'node_modules/expo-sqlite/skills/usage/SKILL.md',
      },
    ]);
  });
});
