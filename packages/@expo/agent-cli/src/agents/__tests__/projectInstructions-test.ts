import { vol } from 'memfs';

import { applyManagedBlock } from '../agentsMd';
import { discoverSkillsAsync } from '../../skills/discovery';
import { refreshProjectInstructionsAsync } from '../projectInstructions';
import { renderSkillIndex } from '../skillIndex';
import { EMPTY_SKILLS } from '../templateFormat';
import type { DiscoveredSkill } from '../../skills/types';

vi.mock('../../skills/discovery', () => ({ discoverSkillsAsync: vi.fn() }));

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

describe('Refreshing the managed block after a skill sync', () => {
  it('should rewrite an old block as a whole, keep the user text, and prune removed package entries', async () => {
    const oldBlock = applyManagedBlock(
      null,
      '- Expo Go: compatible\n- Dev client: `expo-dev-client` is not installed\n\n' +
        renderSkillIndex([])
    );
    vol.writeFileSync('/app/AGENTS.md', `Run \`npx expo lint\`\n\n${oldBlock}\nUser footer\n`);

    await refreshProjectInstructionsAsync('/app', [skill]);
    const refreshed = vol.readFileSync('/app/AGENTS.md', 'utf8') as string;
    expect(refreshed).toContain('| expo-sqlite | usage |');
    expect(refreshed).not.toContain('Expo Go: compatible');
    expect(refreshed).toMatch(/^Run `npx expo lint`\n\n<!-- BEGIN/);
    expect(refreshed).toMatch(/-->\n\nUser footer\n$/);

    await refreshProjectInstructionsAsync('/app', []);
    const pruned = vol.readFileSync('/app/AGENTS.md', 'utf8');
    expect(pruned).toContain(EMPTY_SKILLS);
    expect(pruned).not.toContain('| expo-sqlite | usage |');
  });

  // Another sync, an editor or a git checkout can write AGENTS.md during the skill discovery.
  it.each(['', null])('should write no block when the file holds %j at the write', async (left) => {
    vol.writeFileSync('/app/AGENTS.md', `User rules\n\n${applyManagedBlock(null, 'Old.')}`);
    vi.mocked(discoverSkillsAsync).mockImplementationOnce(async () => {
      if (left == null) vol.unlinkSync('/app/AGENTS.md');
      else vol.writeFileSync('/app/AGENTS.md', left);
      return [skill];
    });

    await refreshProjectInstructionsAsync('/app');

    expect(
      vol.existsSync('/app/AGENTS.md') ? vol.readFileSync('/app/AGENTS.md', 'utf8') : null
    ).toBe(left);
  });

  it('should show no half-written file to another reader', async () => {
    const before = `User rules\n\n${applyManagedBlock(null, 'Old.')}`;
    vol.writeFileSync('/app/AGENTS.md', before);
    const reader = vol.openSync('/app/AGENTS.md', 'r');

    await refreshProjectInstructionsAsync('/app', [skill]);

    expect(vol.readFileSync(reader, 'utf8')).toBe(before);
    expect(vol.readdirSync('/app')).not.toContainEqual(expect.stringContaining('.tmp'));
  });

  it('should not create instruction files or edit an unmanaged file', async () => {
    await refreshProjectInstructionsAsync('/app', [skill]);
    expect(vol.existsSync('/app/AGENTS.md')).toBe(false);
    vol.writeFileSync('/app/AGENTS.md', '# My instructions\n');
    await refreshProjectInstructionsAsync('/app', [skill]);
    expect(vol.readFileSync('/app/AGENTS.md', 'utf8')).toBe('# My instructions\n');
  });
});
