// @ref llp/0005-runtime-loop-tools.rfc.md §The app of an EAS session
import { createServer } from 'http';
import type { AddressInfo } from 'net';

import { spawnCaptureAsync } from '../../utils/spawnCapture';
import { scopedAppReaderAsync } from '../scopedAppReader';
import { makeTarget, makeTargetSelection } from './targetSelectionFixtures';

vi.mock('../../utils/spawnCapture', () => ({ spawnCaptureAsync: vi.fn() }));

const target = (id: string, deviceName: string) =>
  makeTarget({ id, deviceName, reactNative: { logicalDeviceId: id } });

it('gives no possible app of a session while the app that it read is out of the list', async () => {
  const simulators = { 'iOS-26-0': [{ udid: 'LOCAL', name: 'iPhone 16e', state: 'Booted' }] };
  vi.mocked(spawnCaptureAsync).mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify({ devices: simulators }),
    stderr: '',
  });
  const local = target('local', 'iPhone 16e');
  let listed = [local];
  const server = createServer((_, response) => response.end(JSON.stringify(listed)));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const readerAsync = () =>
    scopedAppReaderAsync(
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      makeTargetSelection({
        platform: { value: 'ios', by: 'flag' },
        device: { backend: 'cloud', deviceId: 'sess-1' },
      }),
      null
    );
  try {
    expect((await readerAsync()).possibleSessionApps()).toMatchObject([{ id: 'local' }]);

    listed = [local, target('session', 'iPhone 17')];
    const reader = await readerAsync();
    expect(reader.decisionTargets).toMatchObject([{ id: 'session' }]);
    listed = [local];
    await reader.waitAsync(Date.now() + 100);
    expect(reader.possibleSessionApps()).toEqual([]);

    // The app that was read is not placed any more: another app has no device of this machine too.
    listed = [target('session', 'iPhone 17'), target('phone', 'My iPhone')];
    await reader.waitAsync(Date.now() + 100);
    expect(reader.possibleSessionApps()).toMatchObject([{ id: 'session' }, { id: 'phone' }]);
  } finally {
    server.close();
  }
});
