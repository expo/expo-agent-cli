// @ref llp/0035-one-device-per-worktree.rfc.md §Preserved sessions
import { generateFingerprintAsync } from '../../project/fingerprint';
import { sessionAppAsync } from '../sessionApp';

vi.mock('../../project/fingerprint', () => ({ generateFingerprintAsync: vi.fn() }));

it.each([
  ['the project before the build', 'build-1', 'before', { fingerprint: 'before' }],
  ['nothing, when that project could not be hashed', 'build-1', null, undefined],
  ['the project of now, for a build found earlier', 'build-1', undefined, { fingerprint: 'now' }],
  ['the project of now, for a build not named yet', null, 'before', { fingerprint: 'now' }],
])(`records %s`, async (_name, buildId, buildFingerprint, app) => {
  vi.mocked(generateFingerprintAsync).mockResolvedValue({ hash: 'now', sources: null });
  const session = { platform: 'ios', expoGo: false, buildId, buildFingerprint } as const;
  expect(await sessionAppAsync('/project', session)).toEqual(app);
});
