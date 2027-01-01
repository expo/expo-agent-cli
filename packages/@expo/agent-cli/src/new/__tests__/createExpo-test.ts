import { vol } from 'memfs';
import path from 'path';

import { buildCreateExpoArgs, resolveCreateExpoCli } from '../createExpo';

afterEach(() => {
  vol.reset();
});

describe(buildCreateExpoArgs, () => {
  it(`should answer the prompts, leave the install out, and pass the directory as typed`, () => {
    // create-expo names the app from the directory.
    expect(buildCreateExpoArgs('apps/my-app', {})).toEqual([
      'apps/my-app',
      '--yes',
      '--no-install',
    ]);
  });

  it.each([
    { template: 'blank-typescript', flag: '--template', value: 'blank-typescript' },
    { template: 'default@sdk-55', flag: '--template', value: 'default@sdk-55' },
    { template: './local template.tgz', flag: '--template', value: './local template.tgz' },
    { example: 'with-router', flag: '--example', value: 'with-router' },
  ])('should forward $flag $value with headless options', ({ flag, value, ...options }) => {
    expect(buildCreateExpoArgs('my-app', options)).toEqual([
      'my-app',
      '--yes',
      '--no-install',
      flag,
      value,
    ]);
  });
});

describe(resolveCreateExpoCli, () => {
  it(`should prefer a create-expo on PATH`, () => {
    vol.fromJSON({ '/usr/local/bin/create-expo': '#!/bin/sh' });

    expect(resolveCreateExpoCli({ env: { PATH: '/usr/local/bin' } })).toEqual({
      command: path.join('/usr/local/bin', 'create-expo'),
      args: [],
    });
  });

  it(`should fall back to npx create-expo@latest`, () => {
    expect(resolveCreateExpoCli({ env: { PATH: '/usr/local/bin' } })).toEqual({
      command: expect.stringMatching(/^npx(\.cmd)?$/),
      args: ['create-expo@latest'],
    });
  });
});
