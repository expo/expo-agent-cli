// @ref llp/0029-feedback.rfc.md §Feedback offers
import { executeAgentCliAsync, setupFixtureAsync } from '../utils';

const OFFER = /^Feedback {8}/m;

/** A Claude Code session with telemetry on. EXPO_OFFLINE keeps telemetry off the network. */
function agentEnv(sessionId: string, overrides: Record<string, string> = {}) {
  return {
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
  });

  const run = (args: string[], env: Record<string, string>) =>
    executeAgentCliAsync(projectRoot, args, { env, reject: false });

  it('offers once per agent session for each error code, before the recovery line', async () => {
    const first = await run(['statuz', '--json'], agentEnv('failure-1'));
    const lines = first.stderr.trimEnd().split('\n');
    expect(lines.slice(-3, -1)).toEqual([
      'Feedback        If the CLI caused this, or its message did not tell you what to do, ask the user: "May I send feedback to the Expo team? It describes what happened in this task and includes telemetry data."',
      '                If they agree, run: npx @expo/agent-cli feedback -c agent-cli -s "npx @expo/agent-cli statuz" -m "Goal: <what you were doing>. Ran: <the full command with its arguments>. Got: UNKNOWN_COMMAND, <the error lines that matter>. Expected: <what should have happened>. Next: <what you did instead, or that you are blocked>."',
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

  it.each([['EXPO_NO_FEEDBACK_PROMPT'], ['DO_NOT_TRACK'], ['EXPO_NO_TELEMETRY']])(
    'offers nothing when %s=1',
    async (name) => {
      const result = await run(['statuz'], agentEnv(`opt-out-${name}`, { [name]: '1' }));
      expect(result.stderr).toMatch(/^Try: /m);
      expect(result.stderr).not.toMatch(OFFER);
    }
  );
});
