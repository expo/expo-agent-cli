import { vol } from 'memfs';
import path from 'node:path';

import { mockPlatform } from '../../utils/__tests__/mockPlatform';
import { spawnCaptureAsync } from '../../utils/spawnCapture';
import { resolveLaunchTargetAsync } from '../../plan/launchTarget';

vi.mock('../../utils/spawnCapture', () => ({ spawnCaptureAsync: vi.fn() }));

afterEach(() => vol.reset());

it.each([
  ['com.example.app', 'com.example.app', 'native-build'],
  ['com.example.app.debug', null, 'native-build'],
  ['$(APP_ID)', null, 'native-build'],
  // The dependencies are not installed: the app is known, and how to install it is not.
  ['com.example.app', 'com.example.app', null],
])('uses a literal bundle ID shared by Debug (%s) and Release', async (debugId, appId, kind) => {
  mockPlatform('darwin');
  const projectFile = '/project/ios/App.xcodeproj/project.pbxproj';
  vol.fromJSON({
    '/project/package.json': JSON.stringify({ dependencies: { expo: '58.0.0' } }),
    ...(kind && { '/project/node_modules/expo/package.json': '{"version":"58.0.0"}' }),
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

  await expect(resolveLaunchTargetAsync('/project', 'ios', 'off')).resolves.toMatchObject({
    installWithKind: kind,
    appId,
  });
  expect(spawnCaptureAsync).toHaveBeenCalledWith(
    'plutil',
    ['-convert', 'json', '-o', '-', path.normalize(projectFile)],
    expect.objectContaining({ timeoutMs: expect.any(Number) })
  );
});
