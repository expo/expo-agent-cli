import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import {
  BLOCK_END,
  BLOCK_START,
  applyManagedBlock,
} from '../packages/@expo/agent-cli/src/agents/agentsMd';
import { EMPTY_SKILLS } from '../packages/@expo/agent-cli/src/agents/skillIndex';

const repository = 'expo/llm-configs';
const file = 'expo-app/AGENTS.md';

// Release the CLI before llm-configs#10. Only the exact pre-merge main may use this reviewed snapshot.
export function templateRevision(main: string): string {
  if (!/^[0-9a-f]{40}$/.test(main)) throw new Error('Cannot resolve expo/llm-configs main');
  return main === '4f76f6a5679fd1947db162f3539d225a9030dc98'
    ? '66dbe6c5a8e645928f0b873c0bb57a9c5e82c2b9'
    : main;
}

export function extractTemplate(markdown: string): string[] {
  const lines = markdown.split('\n');
  const markers = [
    BLOCK_START,
    '<!-- BEGIN EXPO PACKAGE SKILLS -->',
    EMPTY_SKILLS,
    '<!-- END EXPO PACKAGE SKILLS -->',
    BLOCK_END,
  ];
  let previous = -1;
  for (const marker of markers) {
    const index = lines.indexOf(marker);
    if (index <= previous || index !== lines.lastIndexOf(marker)) {
      throw new Error(`Expected exactly one ordered "${marker}" in ${file}`);
    }
    previous = index;
  }

  const body = lines.slice(lines.indexOf(BLOCK_START) + 1, lines.indexOf(BLOCK_END) - 1);
  if (applyManagedBlock(markdown, body.join('\n')) !== markdown) {
    throw new Error(`Refreshing the managed block would change ${file}`);
  }
  return body;
}

if (import.meta.main) {
  const remote = execFileSync(
    'git',
    ['ls-remote', '--exit-code', 'https://github.com/' + repository + '.git', 'refs/heads/main'],
    { encoding: 'utf8', timeout: 30000 }
  );
  const revision = templateRevision(remote.split('\t')[0] ?? '');
  const url = `https://raw.githubusercontent.com/${repository}/${revision}/${file}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Cannot fetch ${url}: HTTP ${response.status}`);
  const lines = extractTemplate(await response.text());
  const root = join(import.meta.dir, '../packages/@expo/agent-cli');
  await Bun.write(
    join(root, 'src/agents/template.json'),
    JSON.stringify({ revision, lines }, null, 2) + '\n'
  );
  await Bun.write(join(root, 'build/llm-configs-revision.txt'), revision + '\n');
  console.log(`Using Expo instructions from ${url}`);
}
