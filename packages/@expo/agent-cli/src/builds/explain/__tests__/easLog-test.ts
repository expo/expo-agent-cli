// @ref llp/0012-build-explain.rfc.md §What ships
import zlib from 'node:zlib';

import { decodeLogBytes, parseBuildView } from '../easLog';

describe(parseBuildView, () => {
  it.each([
    ['logFileUrls, eas-cli 28', { platform: 'ANDROID', logFileUrls: ['https://a', 'https://b'] }],
    [
      'logFiles, eas-cli 27 and older',
      { platform: 'ANDROID', logFiles: ['https://a', 'https://b'] },
    ],
  ])('reads the platform and the log files from %s', (_name, build) => {
    expect(parseBuildView(`Fetching the build…\n${JSON.stringify(build)}`)).toEqual({
      platform: 'android',
      logFiles: ['https://a', 'https://b'],
    });
  });

  it.each([
    ['no JSON', 'Error: not linked'],
    ['broken JSON', '{"platform":'],
  ])('reads nothing from %s', (_name, stdout) => {
    expect(parseBuildView(stdout)).toBeNull();
  });
});

describe(decodeLogBytes, () => {
  const LOG = '[INSTALL_PODS] pod install\nerror: no such module\n';

  it.each([
    ['text', Buffer.from(LOG)],
    ['brotli bytes', zlib.brotliCompressSync(Buffer.from(LOG))],
  ])('reads %s as the log', (_name, bytes) => {
    expect(decodeLogBytes(bytes, 'build-1')).toBe(LOG);
  });

  it('refuses bytes that are neither', () => {
    expect(() => decodeLogBytes(Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]), 'build-1')).toThrow(
      expect.objectContaining({ code: 'EAS_BUILD_LOG_UNAVAILABLE' })
    );
  });
});
