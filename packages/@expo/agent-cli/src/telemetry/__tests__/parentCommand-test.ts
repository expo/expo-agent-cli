import { getParentCommand, markAsParentCommand } from '../parentCommand';

beforeEach(() => {
  vi.stubEnv('__EXPO_PARENT_COMMAND', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it('reads the inherited parent command, then marks child processes', () => {
  vi.stubEnv('__EXPO_PARENT_COMMAND', 'eas build');

  expect(markAsParentCommand('expo-agent-cli prebuild')).toBe('eas build');

  expect(getParentCommand()).toBe('eas build');
  expect(process.env.__EXPO_PARENT_COMMAND).toBe('expo-agent-cli prebuild');
});

it.each([undefined, ''])('has no parent command when the inherited value is %j', (value) => {
  vi.stubEnv('__EXPO_PARENT_COMMAND', value);

  markAsParentCommand('expo-agent-cli prebuild');

  expect(getParentCommand()).toBeUndefined();
});
