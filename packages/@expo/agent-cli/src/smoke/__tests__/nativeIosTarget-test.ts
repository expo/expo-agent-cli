import { vol } from 'memfs';
import path from 'node:path';

import { mockPlatform } from '../../utils/__tests__/mockPlatform';
import { spawnCaptureAsync } from '../../utils/spawnCapture';
import { resolveSmokeTargetAsync } from '../deps/target';
import { resolveSmokeOptions } from '../resolveOptions';

vi.mock('../../utils/spawnCapture', () => ({ spawnCaptureAsync: vi.fn() }));

afterEach(() => vol.reset());

it.each([
  ['com.example.app', 'com.example.app'],
  ['com.example.app.debug', null],
  ['$(APP_ID)', null],
])('uses a literal bundle ID shared by Debug (%s) and Release', async (debugId, expected) => {
  mockPlatform('darwin');
  const projectFile = '/project/ios/App.xcodeproj/project.pbxproj';
  vol.fromJSON({
    '/project/package.json': JSON.stringify({ dependencies: { expo: '58.0.0' } }),
    [projectFile]: '',
  });
  vi.mocked(spawnCaptureAsync).mockResolvedValue({
    exitCode: 0,
    stderr: '',
    stdout: JSON.stringify({
      objects: {
        app: {
          isa: 'PBXNativeTarget',
          productType: 'com.apple.product-type.application',
          buildConfigurationList: 'appConfigs',
        },
        widget: {
          isa: 'PBXNativeTarget',
          productType: 'com.apple.product-type.app-extension',
          buildConfigurationList: 'widgetConfigs',
        },
        appConfigs: { buildConfigurations: ['debug', 'release'] },
        widgetConfigs: { buildConfigurations: ['widgetRelease'] },
        debug: { buildSettings: { PRODUCT_BUNDLE_IDENTIFIER: debugId } },
        release: { buildSettings: { PRODUCT_BUNDLE_IDENTIFIER: 'com.example.app' } },
        widgetRelease: { buildSettings: { PRODUCT_BUNDLE_IDENTIFIER: 'com.example.app.widget' } },
      },
    }),
  });

  await expect(
    resolveSmokeTargetAsync('/project', resolveSmokeOptions(['--ios']), 'off')
  ).resolves.toMatchObject({ installWithKind: 'native-build', appId: expected });
  expect(spawnCaptureAsync).toHaveBeenCalledWith(
    'plutil',
    ['-convert', 'json', '-o', '-', path.normalize(projectFile)],
    expect.objectContaining({ timeoutMs: expect.any(Number) })
  );
});
