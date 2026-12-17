import { execFileSync, spawnSync } from 'node:child_process';

import {
  BLOCK_END,
  BLOCK_START,
  applyManagedBlock,
} from '../packages/@expo/agent-cli/src/agents/agentsMd';
import { EMPTY_SKILLS } from '../packages/@expo/agent-cli/src/agents/skillIndex';

const repository = 'expo/llm-configs';
const file = 'expo-app/AGENTS.md';

export const templatePath = 'packages/@expo/agent-cli/src/agents/template.json';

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

export async function fetchTemplate() {
  const remote = execFileSync(
    'git',
    ['ls-remote', '--exit-code', 'https://github.com/' + repository + '.git', 'refs/heads/main'],
    { encoding: 'utf8', timeout: 30000 }
  );
  const [revision] = remote.split('\t');
  if (!revision || !/^[0-9a-f]{40}$/.test(revision)) {
    throw new Error('Cannot resolve expo/llm-configs main');
  }
  const url = `https://raw.githubusercontent.com/${repository}/${revision}/${file}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Cannot fetch ${url}: HTTP ${response.status}`);
  return { revision, lines: extractTemplate(await response.text()) };
}

export function templateDiff(filePath: string, contents: string): string {
  const result = spawnSync(
    'git',
    ['diff', '--no-index', '--no-ext-diff', '--no-color', '--', filePath, '-'],
    { input: contents, encoding: 'utf8' }
  );
  // git diff exits 1 when the inputs differ.
  if (result.status !== 1 || !result.stdout) {
    throw result.error ?? new Error(`Cannot show the template diff: ${result.stderr}`);
  }
  return result.stdout;
}
