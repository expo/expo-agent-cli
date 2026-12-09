import { vol } from 'memfs';
import path from 'path';

import { applyManagedBlock } from '../../agents/agentsMd';
import * as Log from '../../log';
import { getAgentTelemetryContext } from '../../utils/agent';
import {
  detectInstalledAgentsAsync,
  getAllAgents,
  getPersistedAgentIdsAsync,
  persistAgentSelectionAsync,
  resolveAgentsAsync,
} from '../agents';
import { discoverSkillsAsync } from '../discovery';
import { cleanSkillLinksAsync, syncSkillLinksAsync, updateGitIgnoreAsync } from '../linking';
import {
  autoSyncSkillsAsync,
  cleanSkillsAsync,
  listSkillsAsync,
  printSkillsForAgentAsync,
  showSkillsAsync,
  syncSkillsAsync,
} from '../skillsAsync';
import type { DiscoveredSkill, SkillsAgent } from '../types';
import { printed } from '../../utils/__tests__/printed';

vi.mock('../../log');
vi.mock('../../utils/agent', () => ({
  getAgentTelemetryContext: vi.fn(() => null),
}));
vi.mock('../discovery', () => ({ discoverSkillsAsync: vi.fn() }));
vi.mock('../agents', () => ({
  getAllAgents: vi.fn(),
  detectInstalledAgentsAsync: vi.fn(),
  getPersistedAgentIdsAsync: vi.fn(),
  resolveAgentsAsync: vi.fn(),
  persistAgentSelectionAsync: vi.fn(),
}));
vi.mock('../linking', () => ({
  syncSkillLinksAsync: vi.fn(),
  cleanSkillLinksAsync: vi.fn(),
  updateGitIgnoreAsync: vi.fn(),
}));

const claudeAgent: SkillsAgent = {
  id: 'claude-code',
  displayName: 'Claude Code',
  skillsDir: '.claude/skills',
};
const cursorAgent: SkillsAgent = {
  id: 'cursor',
  displayName: 'Cursor',
  skillsDir: '.agents/skills',
};
const codexCliAgent: SkillsAgent = {
  id: 'codex',
  displayName: 'Codex',
  skillsDir: '.agents/skills',
};

const testSkill: DiscoveredSkill = {
  name: 'my-skill',
  path: '/root/node_modules/@acme/tool/skills/my-skill',
  packageName: '@acme/tool',
  linkName: 'my-skill',
};

beforeEach(() => {
  // The sync refreshes the gitignore block for every known agent directory.
  vi.mocked(getAllAgents).mockReturnValue([claudeAgent, cursorAgent, codexCliAgent]);
  vi.mocked(detectInstalledAgentsAsync).mockResolvedValue([]);
});

describe('syncSkillsAsync', () => {
  afterEach(() => vol.reset());

  it('should link discovered skills into deduped agent directories', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);
    vi.mocked(resolveAgentsAsync).mockResolvedValueOnce({
      agents: [claudeAgent, cursorAgent, codexCliAgent],
      source: 'cache',
    });
    vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({
      created: ['x'],
      pruned: [],
      skipped: [],
    });

    await syncSkillsAsync('/root', { agents: [], dryRun: false });

    expect(syncSkillLinksAsync).toHaveBeenCalledWith(
      '/root',
      [testSkill],
      ['.claude/skills', '.agents/skills'],
      { dryRun: false }
    );
  });

  it('should not persist a selection that came from detection, which is recomputed each run', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);
    vi.mocked(resolveAgentsAsync).mockResolvedValueOnce({
      agents: [claudeAgent],
      source: 'detected',
    });
    vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({ created: [], pruned: [], skipped: [] });

    await syncSkillsAsync('/root', { agents: [], dryRun: false });

    expect(persistAgentSelectionAsync).not.toHaveBeenCalled();
  });

  it('should persist the selection from --agent flags as the new cache', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);
    vi.mocked(resolveAgentsAsync).mockResolvedValueOnce({
      agents: [cursorAgent],
      source: 'flags',
    });
    vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({ created: [], pruned: [], skipped: [] });

    await syncSkillsAsync('/root', { agents: ['cursor'], dryRun: false });

    expect(persistAgentSelectionAsync).toHaveBeenCalledWith('/root', [cursorAgent]);
  });

  it('should not persist agent selection when resolved from the cache or detection', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);
    vi.mocked(resolveAgentsAsync).mockResolvedValueOnce({
      agents: [claudeAgent],
      source: 'cache',
    });
    vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({ created: [], pruned: [], skipped: [] });

    await syncSkillsAsync('/root', { agents: [], dryRun: false });

    expect(persistAgentSelectionAsync).not.toHaveBeenCalled();
  });

  it('should refresh the gitignore block for all known agent directories', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);
    vi.mocked(resolveAgentsAsync).mockResolvedValueOnce({
      agents: [claudeAgent],
      source: 'cache',
    });
    vi.mocked(getAllAgents).mockReturnValueOnce([claudeAgent, cursorAgent]);
    vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({
      created: ['x'],
      pruned: [],
      skipped: [],
    });

    await syncSkillsAsync('/root', { agents: [], dryRun: false });

    expect(updateGitIgnoreAsync).toHaveBeenCalledWith(
      '/root',
      ['.claude/skills', '.agents/skills'],
      { dryRun: false }
    );
  });

  it('should not persist agent selection during a dry run', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);
    vi.mocked(resolveAgentsAsync).mockResolvedValueOnce({
      agents: [claudeAgent],
      source: 'flags',
    });
    vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({
      created: ['x'],
      pruned: [],
      skipped: [],
    });

    await syncSkillsAsync('/root', { agents: [], dryRun: true });

    expect(persistAgentSelectionAsync).not.toHaveBeenCalled();
    expect(syncSkillLinksAsync).toHaveBeenCalledWith('/root', [testSkill], ['.claude/skills'], {
      dryRun: true,
    });
  });

  it('should return early when no skills exist and no agents are configured', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([]);
    vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(null);

    await syncSkillsAsync('/root', { agents: [], dryRun: false });

    expect(resolveAgentsAsync).not.toHaveBeenCalled();
    expect(syncSkillLinksAsync).not.toHaveBeenCalled();
  });

  it('should still prune stale links when no skills exist but agents are configured', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([]);
    vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(['claude-code']);
    vi.mocked(resolveAgentsAsync).mockResolvedValueOnce({
      agents: [claudeAgent],
      source: 'cache',
    });
    vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({
      created: [],
      pruned: ['stale'],
      skipped: [],
    });

    await syncSkillsAsync('/root', { agents: [], dryRun: false });

    expect(syncSkillLinksAsync).toHaveBeenCalledWith('/root', [], ['.claude/skills'], {
      dryRun: false,
    });
  });

  it('should prune stale links for detected agents when the last skill disappears', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([]);
    vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(null);
    vi.mocked(detectInstalledAgentsAsync).mockResolvedValueOnce([claudeAgent]);
    vi.mocked(resolveAgentsAsync).mockResolvedValueOnce({
      agents: [claudeAgent],
      source: 'detected',
    });
    vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({
      created: [],
      pruned: ['.claude/skills/stale'],
      skipped: [],
    });

    await syncSkillsAsync('/root', { agents: [], dryRun: false, json: true });

    expect(syncSkillLinksAsync).toHaveBeenCalledWith('/root', [], ['.claude/skills'], {
      dryRun: false,
    });
    expect(JSON.parse(printed(Log.log)).removed).toEqual(['.claude/skills/stale']);
    expect(persistAgentSelectionAsync).not.toHaveBeenCalled();
  });

  // @ref llp/0009-smart-followups.rfc.md §Examples per command — `skills:sync`.
  describe('follow-ups', () => {
    /** A sync that linked one skill of one package for one agent. */
    function mockSuccessfulSync() {
      vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);
      vi.mocked(resolveAgentsAsync).mockResolvedValueOnce({
        agents: [claudeAgent],
        source: 'cache',
      });
      vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({
        created: ['x'],
        pruned: [],
        skipped: [],
      });
    }

    it('should offer the skill list', async () => {
      mockSuccessfulSync();

      await syncSkillsAsync('/root', { agents: [], dryRun: false });

      expect(printed(Log.log)).toContain('Suggested next:');
      expect(printed(Log.log)).toContain('npx @expo/agent-cli skills:list');
    });

    it('should note that a detected agent loads the linked skills by itself', async () => {
      mockSuccessfulSync();
      // `mockReturnValueOnce`, because `clearMocks` resets calls but keeps implementations.
      vi.mocked(getAgentTelemetryContext).mockReturnValueOnce({
        id: 'claude-code',
        sessionId: undefined,
      });

      await syncSkillsAsync('/root', { agents: [], dryRun: false });

      expect(printed(Log.log)).toContain('npx @expo/agent-cli skills:show @acme/tool');
      expect(printed(Log.log)).toContain('claude-code');
    });

    it('should not name a skill when no agent is driving the CLI', async () => {
      mockSuccessfulSync();

      await syncSkillsAsync('/root', { agents: [], dryRun: false });

      expect(printed(Log.log)).not.toContain('skills:show');
    });

    it('should print nothing with --no-followups', async () => {
      mockSuccessfulSync();

      await syncSkillsAsync('/root', { agents: [], dryRun: false, followups: false });

      expect(printed(Log.log)).not.toContain('Suggested next:');
    });

    it('should offer nothing when there was nothing to sync', async () => {
      vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([]);
      vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(null);

      await syncSkillsAsync('/root', { agents: [], dryRun: false });

      expect(printed(Log.log)).not.toContain('Suggested next:');
    });
  });
});

describe('listSkillsAsync', () => {
  afterEach(() => vol.reset());

  it('should not throw when no skills are discovered', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([]);
    await expect(listSkillsAsync('/root')).resolves.toBeUndefined();
  });

  it('should list discovered skills without prompting', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);
    vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(null);
    vi.mocked(detectInstalledAgentsAsync).mockResolvedValueOnce([claudeAgent]);

    await listSkillsAsync('/root');

    expect(resolveAgentsAsync).not.toHaveBeenCalled();
  });
});

describe('listSkillsAsync with json output', () => {
  afterEach(() => vol.reset());

  it('should print machine readable skill metadata', async () => {
    vol.fromJSON({ '/root/.claude/skills/my-skill/SKILL.md': '# my-skill' });
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([
      { ...testSkill, title: 'My skill', description: 'Does things' },
    ]);
    vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(['claude-code']);
    vi.mocked(getAllAgents).mockReturnValueOnce([claudeAgent]);

    await listSkillsAsync('/root', { json: true });

    const output = vi.mocked(Log.log).mock.calls.at(-1)?.[0];
    expect(JSON.parse(output!)).toEqual({
      skills: [
        {
          package: '@acme/tool',
          skill: 'my-skill',
          name: 'My skill',
          description: 'Does things',
          path: testSkill.path,
          linkName: 'my-skill',
          linkedIn: ['.claude/skills'],
        },
      ],
    });
  });

  it('should print an empty json array when nothing is discovered', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([]);
    vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(null);
    vi.mocked(detectInstalledAgentsAsync).mockResolvedValueOnce([]);

    await listSkillsAsync('/root', { json: true });

    const output = vi.mocked(Log.log).mock.calls.at(-1)?.[0];
    expect(JSON.parse(output!)).toEqual({ skills: [] });
  });
});

describe('showSkillsAsync', () => {
  afterEach(() => vol.reset());

  it('should print the skill contents for a package', async () => {
    vol.fromJSON({
      '/root/node_modules/@acme/tool/skills/my-skill/SKILL.md': '---\nname: my-skill\n---\nBody',
    });
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);

    await showSkillsAsync('/root', '@acme/tool');

    const output = vi
      .mocked(Log.log)
      .mock.calls.map((call) => call[0])
      .join('\n');
    expect(output).toContain('Body');
  });

  it('should filter to a single skill by name', async () => {
    const secondSkill: DiscoveredSkill = {
      name: 'second-skill',
      path: '/root/node_modules/@acme/tool/skills/second-skill',
      packageName: '@acme/tool',
      linkName: 'second-skill',
    };
    vol.fromJSON({
      '/root/node_modules/@acme/tool/skills/my-skill/SKILL.md': 'First body',
      '/root/node_modules/@acme/tool/skills/second-skill/SKILL.md': 'Second body',
    });
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill, secondSkill]);

    await showSkillsAsync('/root', '@acme/tool', 'second-skill');

    const output = vi
      .mocked(Log.log)
      .mock.calls.map((call) => call[0])
      .join('\n');
    expect(output).toContain('Second body');
    expect(output).not.toContain('First body');
  });

  it('should throw when the package ships no skills', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);

    await expect(showSkillsAsync('/root', 'expo-sqlite')).rejects.toThrow(
      /No skills found for "expo-sqlite"/
    );
  });

  it('should throw and list available names when the skill name is unknown', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);

    await expect(showSkillsAsync('/root', '@acme/tool', 'bogus')).rejects.toThrow(/my-skill/);
  });
});

// F23: both actions accepted `--json` and printed an English sentence on stdout, so a caller that
// parsed the output of `skills:list --json` could not parse either of the two that change anything.
describe('skills --json reports', () => {
  afterEach(() => vol.reset());

  /** The one object the command printed on stdout. */
  function parsed(): any {
    const calls = vi.mocked(Log.log).mock.calls;
    expect(calls).toHaveLength(1);
    return JSON.parse(String(calls[0]![0]));
  }

  it('should report the discovered skills, the agents, and both link lists for a sync', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);
    vi.mocked(resolveAgentsAsync).mockResolvedValueOnce({
      agents: [claudeAgent],
      source: 'cache',
    });
    vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({
      created: ['.claude/skills/my-skill'],
      pruned: ['.claude/skills/x'],
      skipped: [],
    });

    await syncSkillsAsync('/root', { agents: [], dryRun: false, json: true });

    expect(parsed()).toEqual({
      dryRun: false,
      agents: [{ id: 'claude-code', name: 'Claude Code', skillsDir: '.claude/skills' }],
      discovered: [
        {
          package: '@acme/tool',
          skill: 'my-skill',
          name: 'my-skill',
          description: null,
          path: '/root/node_modules/@acme/tool/skills/my-skill',
          linkName: 'my-skill',
        },
      ],
      linked: ['.claude/skills/my-skill'],
      removed: ['.claude/skills/x'],
      skipped: [],
      followups: [
        {
          id: 'skills-list',
          command: 'npx @expo/agent-cli skills:list',
          why: 'Lists every discovered skill and the agent directories it is linked into.',
        },
      ],
    });
  });

  // F131 [live, wave 31]: the guard that refuses to replace a directory the user created reported
  // `linked: []`, `removed: []` and nothing else, so the object said "nothing to do" about a run
  // in which a skill the project ships is not linked and only the user can unblock it
  // [`wave31-open-cells/evidence/44-skills-sync-collision.out`].
  it('should report a skill it could not link, and why', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);
    vi.mocked(resolveAgentsAsync).mockResolvedValueOnce({
      agents: [claudeAgent],
      source: 'cache',
    });
    vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({
      created: [],
      pruned: [],
      skipped: [
        {
          link: '.claude/skills/my-skill',
          package: '@acme/tool',
          skill: 'my-skill',
          reason: 'occupied',
        },
      ],
    });

    await syncSkillsAsync('/root', { agents: [], dryRun: false, json: true });

    expect(parsed().skipped).toEqual([
      {
        link: '.claude/skills/my-skill',
        package: '@acme/tool',
        skill: 'my-skill',
        reason: 'occupied',
      },
    ]);
    // And the two lists that used to be the whole answer still say what they said.
    expect(parsed().linked).toEqual([]);
    expect(parsed().removed).toEqual([]);
  });

  // The English this replaced: "No agent skills found in the project dependencies."
  it('should report the same shape when a sync had nothing to do', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([]);
    vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(null);

    await syncSkillsAsync('/root', { agents: [], dryRun: false, json: true });

    expect(parsed()).toEqual({
      dryRun: false,
      agents: [],
      discovered: [],
      linked: [],
      removed: [],
      skipped: [],
      followups: [],
    });
  });

  it('should say that a dry run wrote nothing', async () => {
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);
    vi.mocked(resolveAgentsAsync).mockResolvedValueOnce({ agents: [claudeAgent], source: 'cache' });
    vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({
      created: ['a'],
      pruned: [],
      skipped: [],
    });

    await syncSkillsAsync('/root', { agents: [], dryRun: true, json: true });

    expect(parsed()).toMatchObject({ dryRun: true, linked: ['a'] });
  });

  // The English this replaced: "Removed 0 managed skill link(s)."
  it('should report the swept directories and the removed links for a clean', async () => {
    vi.mocked(cleanSkillLinksAsync).mockResolvedValueOnce({ pruned: ['.claude/skills/gone'] });

    await cleanSkillsAsync('/root', { agents: [], dryRun: false, json: true });

    expect(parsed()).toEqual({
      dryRun: false,
      skillsDirs: ['.claude/skills', '.agents/skills'],
      removed: ['.claude/skills/gone'],
    });
  });
});

describe('cleanSkillsAsync', () => {
  afterEach(() => vol.reset());

  it('should clean managed links from all known agent directories', async () => {
    vi.mocked(getAllAgents).mockReturnValueOnce([claudeAgent, cursorAgent, codexCliAgent]);
    vi.mocked(cleanSkillLinksAsync).mockResolvedValueOnce({ pruned: [] });

    await cleanSkillsAsync('/root', { agents: [], dryRun: false });

    expect(cleanSkillLinksAsync).toHaveBeenCalledWith(
      '/root',
      ['.claude/skills', '.agents/skills'],
      { dryRun: false }
    );
  });
});

describe('autoSyncSkillsAsync', () => {
  it('should do nothing when no agents are cached or detected', async () => {
    vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(null);

    await autoSyncSkillsAsync('/root');

    expect(discoverSkillsAsync).not.toHaveBeenCalled();
    expect(syncSkillLinksAsync).not.toHaveBeenCalled();
  });

  it('should refresh an existing index when no agents are detected', async () => {
    vol.fromJSON({
      '/root/AGENTS.md': applyManagedBlock(null, ''),
      [path.join(testSkill.path, 'SKILL.md')]: '# Guidance',
    });
    try {
      vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(null);
      vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);

      await autoSyncSkillsAsync('/root');

      expect(vol.readFileSync('/root/AGENTS.md', 'utf8')).toContain(
        '(node_modules/@acme/tool/skills/my-skill/SKILL.md)'
      );
      expect(syncSkillLinksAsync).not.toHaveBeenCalled();
    } finally {
      vol.reset();
    }
  });

  it('should link installed package skills for detected agents without saving a selection', async () => {
    vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(null);
    vi.mocked(detectInstalledAgentsAsync).mockResolvedValueOnce([cursorAgent]);
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);
    vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({
      created: ['x'],
      pruned: [],
      skipped: [],
    });

    await autoSyncSkillsAsync('/root', { packages: ['@acme/tool'] });

    expect(syncSkillLinksAsync).toHaveBeenCalledWith('/root', [testSkill], ['.agents/skills'], {
      prune: false,
    });
    expect(persistAgentSelectionAsync).not.toHaveBeenCalled();
  });

  it('should honor an explicitly empty selection without detecting agents', async () => {
    vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce([]);

    await autoSyncSkillsAsync('/root');

    expect(detectInstalledAgentsAsync).not.toHaveBeenCalled();
    expect(discoverSkillsAsync).not.toHaveBeenCalled();
  });

  it('should handle detected agents when installed packages ship no skills', async () => {
    vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(null);
    vi.mocked(detectInstalledAgentsAsync).mockResolvedValueOnce([cursorAgent]);
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([]);
    vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({ created: [], pruned: [], skipped: [] });

    await autoSyncSkillsAsync('/root', { packages: ['uuid'] });

    expect(syncSkillLinksAsync).toHaveBeenCalledWith('/root', [], ['.agents/skills'], {
      prune: false,
    });
    expect(updateGitIgnoreAsync).not.toHaveBeenCalled();
  });

  it('should warn instead of failing when agent detection fails', async () => {
    vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(null);
    vi.mocked(detectInstalledAgentsAsync).mockRejectedValueOnce(new Error('detection failed'));

    await expect(autoSyncSkillsAsync('/root')).resolves.toBeUndefined();

    expect(Log.warn).toHaveBeenCalledWith('Skipping agent skills auto-sync: detection failed');
    expect(discoverSkillsAsync).not.toHaveBeenCalled();
  });

  it('should sync without prompting for the cached agents', async () => {
    vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(['claude-code']);
    vi.mocked(getAllAgents).mockReturnValueOnce([claudeAgent, cursorAgent, codexCliAgent]);
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);
    vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({
      created: ['x'],
      pruned: [],
      skipped: [],
    });

    await autoSyncSkillsAsync('/root');

    expect(resolveAgentsAsync).not.toHaveBeenCalled();
    expect(detectInstalledAgentsAsync).not.toHaveBeenCalled();
    expect(syncSkillLinksAsync).toHaveBeenCalledWith('/root', [testSkill], ['.claude/skills'], {});
  });

  it('should only link skills from the given packages and skip pruning', async () => {
    const otherSkill: DiscoveredSkill = {
      name: 'other-skill',
      path: '/root/node_modules/other/skills/other-skill',
      packageName: 'other',
      linkName: 'other-skill',
    };
    vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(['claude-code']);
    vi.mocked(getAllAgents).mockReturnValueOnce([claudeAgent]);
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill, otherSkill]);
    vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({ created: [], pruned: [], skipped: [] });

    await autoSyncSkillsAsync('/root', { packages: ['@acme/tool'] });

    expect(syncSkillLinksAsync).toHaveBeenCalledWith('/root', [testSkill], ['.claude/skills'], {
      prune: false,
    });
  });

  it('should parse versioned package specs when scoping the sync', async () => {
    vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(['claude-code']);
    vi.mocked(getAllAgents).mockReturnValueOnce([claudeAgent]);
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);
    vi.mocked(syncSkillLinksAsync).mockResolvedValueOnce({ created: [], pruned: [], skipped: [] });

    await autoSyncSkillsAsync('/root', { packages: ['@acme/tool@~1.2.0'] });

    expect(syncSkillLinksAsync).toHaveBeenCalledWith('/root', [testSkill], ['.claude/skills'], {
      prune: false,
    });
  });

  it('should warn instead of throwing when the sync fails', async () => {
    vi.mocked(getPersistedAgentIdsAsync).mockResolvedValueOnce(['claude-code']);
    vi.mocked(getAllAgents).mockReturnValueOnce([claudeAgent]);
    vi.mocked(discoverSkillsAsync).mockRejectedValueOnce(new Error('boom'));

    await expect(autoSyncSkillsAsync('/root')).resolves.toBeUndefined();
    expect(syncSkillLinksAsync).not.toHaveBeenCalled();
  });
});

describe('printSkillsForAgentAsync', () => {
  afterEach(() => vol.reset());

  it('should do nothing when no agent is detected', async () => {
    vi.mocked(getAgentTelemetryContext).mockReturnValueOnce(null);

    await printSkillsForAgentAsync('/root', { packages: ['@acme/tool'] });

    expect(discoverSkillsAsync).not.toHaveBeenCalled();
    expect(Log.log).not.toHaveBeenCalled();
  });

  // ENG-29586: the whole SKILL.md made a 227-line install output.
  it('should print one line per skill of the installed packages, not the skill text', async () => {
    vi.mocked(getAgentTelemetryContext).mockReturnValueOnce({
      id: 'claude-code',
      sessionId: undefined,
    });
    const skill = (packageName: string, name: string): DiscoveredSkill => ({
      name,
      path: `/root/node_modules/${packageName}/skills/${name}`,
      packageName,
      linkName: name,
    });
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([
      testSkill,
      skill('multi', 'first'),
      skill('multi', 'second'),
      skill('other', 'other-skill'),
    ]);

    await printSkillsForAgentAsync('/root', { packages: ['@acme/tool@~1.2.0', 'multi'] });

    expect(printed(Log.log).split('\n')).toEqual([
      'The installed packages ship agent skills. Read a skill before you write code against its package:',
      `  my-skill: ${path.join('/root/node_modules/@acme/tool/skills/my-skill', 'SKILL.md')} (npx @expo/agent-cli skills:show @acme/tool)`,
      `  first: ${path.join('/root/node_modules/multi/skills/first', 'SKILL.md')} (npx @expo/agent-cli skills:show multi first)`,
      `  second: ${path.join('/root/node_modules/multi/skills/second', 'SKILL.md')} (npx @expo/agent-cli skills:show multi second)`,
    ]);
  });

  it('should print nothing when the installed packages ship no skills', async () => {
    vi.mocked(getAgentTelemetryContext).mockReturnValueOnce({
      id: 'claude-code',
      sessionId: undefined,
    });
    vi.mocked(discoverSkillsAsync).mockResolvedValueOnce([testSkill]);

    await printSkillsForAgentAsync('/root', { packages: ['uuid'] });

    expect(Log.log).not.toHaveBeenCalled();
  });

  it('should warn instead of throwing when the discovery fails', async () => {
    vi.mocked(getAgentTelemetryContext).mockReturnValueOnce({
      id: 'claude-code',
      sessionId: undefined,
    });
    vi.mocked(discoverSkillsAsync).mockRejectedValueOnce(new Error('boom'));

    await expect(
      printSkillsForAgentAsync('/root', { packages: ['@acme/tool'] })
    ).resolves.toBeUndefined();
    expect(Log.warn).toHaveBeenCalled();
  });
});
