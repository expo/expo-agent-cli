import { getParentCommand, markAsParentCommand } from '../parentCommand';

afterEach(() => {
  vi.unstubAllEnvs();
});

// The inherited and unset cases are covered end to end in e2e/__tests__/telemetry-test.ts.
it('has no parent command when the inherited value is empty', () => {
  vi.stubEnv('__EXPO_PARENT_COMMAND', '');

  markAsParentCommand('expo-agent-cli prebuild');

  expect(getParentCommand()).toBeUndefined();
});
