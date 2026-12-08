// @ref llp/0012-build-explain.rfc.md §What ships
import { parseBuildView } from '../../../utils/easBuildView';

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
