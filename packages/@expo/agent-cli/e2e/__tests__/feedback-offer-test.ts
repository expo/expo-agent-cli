// @ref llp/0029-feedback.rfc.md §Feedback offers
import { defaultAgents } from 'agent-cli-detector';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { startStubDevServerAsync } from '../stubDevServer';
import { executeAgentCliAsync, expoHomeOf, setupFixtureAsync } from '../utils';

const OFFER = /^Feedback {8}/m;
const NO_AGENT = Object.fromEntries(
  defaultAgents.flatMap((agent) => (agent.env ?? []).map(({ name }) => [name, undefined]))
);

/** A Claude Code session with telemetry on. EXPO_OFFLINE keeps telemetry off the network. */
function agentEnv(sessionId: string, overrides: Record<string, string | undefined> = {}) {
  return {
    ...NO_AGENT,
    EXPO_NO_TELEMETRY: '0',
    DO_NOT_TRACK: '0',
    EXPO_OFFLINE: '1',
    CLAUDECODE: '1',
    CLAUDE_CODE_SESSION_ID: sessionId,
    AGENT_CLI_FEEDBACK_OFFER_RATE: '1',
    ...overrides,
  };
}

describe('feedback offer', () => {
  let projectRoot: string;
  beforeAll(async () => {
    projectRoot = await setupFixtureAsync('go-app');
    await fs.mkdir(expoHomeOf(projectRoot), { recursive: true });
  });

  const run = (args: string[], env: Record<string, string | undefined>) =>
    executeAgentCliAsync(projectRoot, args, { env, reject: false });

  it('offers once per agent session for each error code, before the recovery line', async () => {
    const first = await run(['statuz"', '--json'], agentEnv('failure-1'));
    const lines = first.stderr.trimEnd().split('\n');
    expect(lines.slice(-3, -1)).toEqual([
      'Feedback        If the CLI caused this, or its message did not tell you what to do, ask the user: "May I send feedback to the Expo team? It describes what happened in this task and includes telemetry data."',
      '                If they agree, run: npx @expo/agent-cli feedback -c agent-cli -s "npx @expo/agent-cli" -m "Goal: <what you were doing>. Ran: <the full command with its arguments>. Got: UNKNOWN_COMMAND, <the error lines that matter>. Expected: <what should have happened>. Next: <what you did instead, or that you are blocked>."',
    ]);
    expect(lines.at(-1)).toMatch(/^Try: /);
    expect(JSON.parse(first.stdout).error.code).toBe('UNKNOWN_COMMAND');

    expect((await run(['statuz'], agentEnv('failure-1'))).stderr).not.toMatch(OFFER);
    expect((await run(['statuz'], agentEnv('failure-2'))).stderr).toMatch(OFFER);
  });

  it('offers once per agent session after a success, at the sampled rate', async () => {
    expect(
      (await run(['skills:list'], agentEnv('success-0', { AGENT_CLI_FEEDBACK_OFFER_RATE: '0' })))
        .stderr
    ).not.toMatch(OFFER);

    const first = await run(['skills:list'], agentEnv('success-1'));
    expect(first.exitCode).toBe(0);
    expect(first.stderr).toContain(
      'Feedback        To tell the Expo team how this command went, good or bad, ask the user: "May I send feedback'
    );
    expect(first.stderr).toContain(
      'If they agree, run: npx @expo/agent-cli feedback -c agent-cli -s "npx @expo/agent-cli skills:list" -m "Goal: <what you were doing>. Ran: <the full command with its arguments>. Result:'
    );
    expect((await run(['skills:list'], agentEnv('success-1'))).stderr).not.toMatch(OFFER);
  });

  it('puts the offer before an error that has no separate recovery line', async () => {
    const result = await run(['runtime:eval'], agentEnv('no-try'));
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(OFFER);
    expect(result.stderr.trimEnd().split('\n').at(-1)).toMatch('Missing expression.');
  });

  it('does not offer feedback for a thrown outcome exit', async () => {
    const stub = await startStubDevServerAsync({ targets: [] });
    try {
      const result = await run(
        ['runtime:eval', '1 + 1', '--dev-server-url', stub.url, '--json'],
        agentEnv('outcome')
      );
      expect(result.exitCode).toBe(22);
      expect(JSON.parse(result.stdout).error.code).toBe('NO_APP_CONNECTED');
      expect(result.stderr).not.toMatch(OFFER);
    } finally {
      await stub.close();
    }
  });

  it.each([
    { argv: ['help'], exitCode: 0 },
    { argv: ['skills:list', '--help'], exitCode: 0 },
    { argv: ['feedback'], exitCode: 1 },
  ])('does not offer feedback for $argv', async ({ argv, exitCode }) => {
    const result = await run(argv, agentEnv('excluded'));
    expect(result.exitCode).toBe(exitCode);
    expect(result.stderr).not.toMatch(OFFER);
  });

  it.each([
    { ci: '1', argv: ['skills:list'], exitCode: 0 },
    { ci: 'false', argv: ['skills:list'], exitCode: 0 },
    { ci: 'false', argv: ['statuz'], exitCode: 1 },
  ])(
    'does not offer feedback without an agent for $argv (CI=$ci)',
    async ({ ci, argv, exitCode }) => {
      const result = await run(argv, agentEnv('no-agent', { ...NO_AGENT, CI: ci }));
      expect(result.exitCode).toBe(exitCode);
      expect(result.stderr).not.toMatch(OFFER);
    }
  );

  it('caps offers by directory and day for a detected agent without a session ID', async () => {
    const env = agentEnv('no-session', { CLAUDE_CODE_SESSION_ID: undefined });
    expect((await run(['skills:list'], env)).stderr).toMatch(OFFER);
    expect((await run(['skills:list'], env)).stderr).not.toMatch(OFFER);
  });

  const scopeKey = createHash('sha256')
    .update('agent:claude-code:recover')
    .digest('hex')
    .slice(0, 32);
  it.each([
    ['null', null],
    ['missing marks', { [scopeKey]: { at: Date.now() } }],
    ['null entry', { [scopeKey]: null }],
  ])('recovers from feedback state with %s', async (_label, state) => {
    const home = await fs.mkdtemp(path.join(expoHomeOf(projectRoot), 'invalid-'));
    const dir = path.join(home, 'agent-cli');
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, 'feedback-offers.json'), JSON.stringify(state));
    const env = agentEnv('recover', { __UNSAFE_EXPO_HOME_DIRECTORY: home });
    expect((await run(['skills:list'], env)).stderr).toMatch(OFFER);
    expect((await run(['skills:list'], env)).stderr).not.toMatch(OFFER);
  });

  it('cleans up the temporary state file when rename fails', async () => {
    const home = await fs.mkdtemp(path.join(expoHomeOf(projectRoot), 'rename-'));
    const dir = path.join(home, 'agent-cli');
    const filename = 'feedback-offers.json';
    await fs.mkdir(path.join(dir, filename), { recursive: true });

    const result = await run(
      ['skills:list'],
      agentEnv('rename', { __UNSAFE_EXPO_HOME_DIRECTORY: home })
    );
    expect(result.exitCode).toBe(0);
    expect(await fs.readdir(dir)).toEqual([filename]);
  });

  it.each([['EXPO_NO_FEEDBACK_PROMPT'], ['DO_NOT_TRACK'], ['EXPO_NO_TELEMETRY']])(
    'offers nothing when %s=1',
    async (name) => {
      const result = await run(['statuz'], agentEnv(`opt-out-${name}`, { [name]: '1' }));
      expect(result.stderr).toMatch(/^Try: /m);
      expect(result.stderr).not.toMatch(OFFER);
    }
  );
});
