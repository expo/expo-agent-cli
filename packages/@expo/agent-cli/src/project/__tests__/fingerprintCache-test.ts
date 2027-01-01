import { vol } from 'memfs';

import { resolveFingerprintCliVersion } from '../fingerprintCache';

const projectRoot = '/project';

beforeEach(() => {
  vol.reset();
  vol.fromJSON({
    [`${projectRoot}/package.json`]: '{"name":"app"}',
    [`${projectRoot}/node_modules/@expo/fingerprint/package.json`]: '{"version":"0.20.10"}',
  });
});

// One case per layout a package manager writes [observed — 2026-08-28, wave 27]:
//
// | manager | where `@expo/fingerprint` is | case below |
// | --- | --- | --- |
// | npm, bun, yarn (flat) | `<project>/node_modules/@expo/fingerprint` | "the project's own" |
// | npm/yarn workspaces (hoisted) | an ancestor's `node_modules` | "walks up to a workspace root" |
// | pnpm (isolated) | beside `expo` in the virtual store, through a symlink | the last two |
describe(resolveFingerprintCliVersion, () => {
  it("reads the version out of the project's own @expo/fingerprint", () => {
    expect(resolveFingerprintCliVersion(projectRoot)).toBe('0.20.10');
  });

  it('is null when the package is not installed', () => {
    vol.unlinkSync(`${projectRoot}/node_modules/@expo/fingerprint/package.json`);
    expect(resolveFingerprintCliVersion(projectRoot)).toBeNull();
  });

  it('walks up to a workspace root the install was hoisted to', () => {
    vol.unlinkSync(`${projectRoot}/node_modules/@expo/fingerprint/package.json`);
    vol.fromJSON({
      '/node_modules/@expo/fingerprint/package.json': '{"version":"0.20.10"}',
    });

    expect(resolveFingerprintCliVersion(projectRoot)).toBe('0.20.10');
  });

  // The pnpm shape, which the walk above does not reach: the package is not in any ancestor
  // `node_modules` at all, only beside `expo` in the virtual store.
  it("finds the copy beside the project's own expo package", () => {
    vol.unlinkSync(`${projectRoot}/node_modules/@expo/fingerprint/package.json`);
    vol.fromJSON({
      [`${projectRoot}/node_modules/expo/package.json`]: '{"name":"expo","version":"57.0.17"}',
      [`${projectRoot}/node_modules/expo/node_modules/@expo/fingerprint/package.json`]:
        '{"version":"0.20.10"}',
    });

    expect(resolveFingerprintCliVersion(projectRoot)).toBe('0.20.10');
  });

  // The shape pnpm actually writes, and the reason the case above is not enough: the project's
  // `node_modules/expo` is a **symlink** into the virtual store, and the sibling the fingerprint
  // package sits beside is the link's *target*, not the link.
  it('follows the symlink pnpm writes into its virtual store', () => {
    vol.unlinkSync(`${projectRoot}/node_modules/@expo/fingerprint/package.json`);
    vol.fromJSON({
      '/store/expo@57.0.17/node_modules/expo/package.json': '{"name":"expo","version":"57.0.17"}',
      '/store/expo@57.0.17/node_modules/@expo/fingerprint/package.json': '{"version":"0.20.10"}',
    });
    vol.symlinkSync('/store/expo@57.0.17/node_modules/expo', `${projectRoot}/node_modules/expo`);

    expect(resolveFingerprintCliVersion(projectRoot)).toBe('0.20.10');
  });
});
