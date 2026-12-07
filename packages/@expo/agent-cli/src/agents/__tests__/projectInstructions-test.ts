import { vol } from 'memfs';

import { applyManagedBlock } from '../agentsMd';
import { refreshProjectInstructionsAsync } from '../projectInstructions';
import { renderSkillIndex } from '../skillIndex';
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

describe('Refreshing the managed block after a skill sync', () => {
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
});
