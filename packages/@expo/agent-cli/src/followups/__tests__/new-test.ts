import { buildNewFollowUps, type NewFollowUpInput } from '../new';

const makeInput = (overrides: Partial<NewFollowUpInput> = {}): NewFollowUpInput => ({
  directory: 'my-app',
  install: 'installed',
  installCommand: 'npm install',
  needsSwiftPMSetup: false,
  ...overrides,
});

describe(buildNewFollowUps, () => {
  it(`should name the commands that orient, run and wire up the new project`, () => {
    expect(buildNewFollowUps(makeInput())).toEqual([
      expect.objectContaining({ id: 'status', command: 'cd my-app && npx @expo/agent-cli status' }),
      expect.objectContaining({
        id: 'dev',
        command: `cd my-app && npx @expo/agent-cli dev --${process.platform === 'darwin' ? 'ios' : 'android'}`,
      }),
      expect.objectContaining({
        id: 'agents-setup',
        command: 'cd my-app && npx @expo/agent-cli agents:setup',
      }),
    ]);
  });

  // Nothing else in the list can work before `node_modules` exists, and no iOS build before its setup.
  it.each([
    {
      install: 'skipped',
      needsSwiftPMSetup: false,
      ids: ['install-dependencies', 'status', 'dev'],
    },
    { install: 'failed', needsSwiftPMSetup: false, ids: ['install-dependencies', 'status', 'dev'] },
    { install: 'installed', needsSwiftPMSetup: true, ids: ['ios-setup', 'status', 'dev'] },
    {
      install: 'skipped',
      needsSwiftPMSetup: true,
      ids: ['install-dependencies', 'ios-setup', 'status'],
    },
  ] as const)(
    'should start with what is missing: install $install, SwiftPM setup $needsSwiftPMSetup',
    ({ ids, ...input }) => {
      expect(buildNewFollowUps(makeInput(input)).map(({ id }) => id)).toEqual(ids);
    }
  );

  it.each([
    { directory: 'apps/my-app', cd: 'cd apps/my-app' },
    { directory: 'My Projects/my-app', cd: "cd 'My Projects/my-app'" },
  ])('should name a directory that the shell of the reader can open: $cd', ({ directory, cd }) => {
    expect(buildNewFollowUps(makeInput({ directory }))[0]!.command).toBe(
      `${cd} && npx @expo/agent-cli status`
    );
  });
});
