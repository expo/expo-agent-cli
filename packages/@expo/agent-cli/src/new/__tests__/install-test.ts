import { resolveNewProjectManager, tailLines } from '../install';

describe(resolveNewProjectManager, () => {
  it.each([
    { userAgent: 'yarn/1.22.22 npm/? node/v24.3.0', manager: 'yarn' },
    { userAgent: 'npm/11.21.3 node/v24.3.0', manager: 'npm' },
    { userAgent: 'other/1.0.0', manager: 'npm' },
    { userAgent: undefined, manager: 'npm' },
  ])('should use $manager for the user agent $userAgent', ({ userAgent, manager }) => {
    expect(resolveNewProjectManager('/work/my-app', { npm_config_user_agent: userAgent })).toBe(
      manager
    );
  });
});

describe(tailLines, () => {
  it(`should keep the last non-empty lines`, () => {
    const output = Array.from({ length: 30 }, (_, index) => `line ${index + 1}\n\n`).join('');

    const lines = tailLines(output, 20).split('\n');

    expect(lines).toHaveLength(20);
    expect(lines[0]).toBe('line 11');
    expect(lines.at(-1)).toBe('line 30');
  });
});
