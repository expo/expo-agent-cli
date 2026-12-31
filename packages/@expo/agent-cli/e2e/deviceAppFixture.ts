// An app on one stub device, for the tests of the commands that open it.
import fs from 'node:fs';
import path from 'node:path';

import {
  automationConnectUrl,
  devClientConnectUrl,
  expoGoConnectUrl,
} from '../src/navigate/connectUrl';
import {
  BOOTED_SIMULATOR,
  installStubAdbAsync,
  installStubXcrunAsync,
} from './__tests__/installedAppStubs';
import { DETACHED_LOG_PATH } from './detachUtils';
import { appRuntime, runtimeTarget } from './runtimeTargetFixtures';
import { startStubDevServerAsync } from './stubDevServer';
import {
  installStubEasAsync,
  stubEasArgs,
  writeCloudBindingAsync,
  writeCloudSessionFileAsync,
} from './stubEas';
import { executeAgentCliAsync, expoHomeOf, holdLockForAsync, setupFixtureAsync } from './utils';

const APP_ID = 'com.example.demo';
const TUNNEL_HOST = 'stub-tunnel.example';

export type Backend = 'local-ios' | 'local-android' | 'cloud';
const FLAGS: Record<Backend, string[]> = {
  'local-ios': ['--ios'],
  'local-android': ['--android'],
  cloud: ['--eas', '--ios'],
};

/**
 * `acts` lists what the commands did to the app, in order: `stop`, or the link that they opened.
 *
 * @param expoGo the project runs in Expo Go, and not in its own development build.
 * @param loadMs how long the app loads before it is on the target list.
 * @param attaches false for an app that runs the bundle and never gets on the target list.
 */
export async function deviceAppAsync(
  backend: Backend,
  { expoGo = false, tunnel = backend === 'cloud', loadMs = 0, attaches = true } = {}
) {
  const root = await fs.promises.realpath(
    await setupFixtureAsync(expoGo ? 'go-app' : 'dev-client-app')
  );
  const configPath = path.join(root, 'app.json');
  const { expo } = JSON.parse(await fs.promises.readFile(configPath, 'utf8'));
  await fs.promises.writeFile(
    configPath,
    JSON.stringify({
      expo: {
        ...expo,
        scheme: 'demoapp',
        ios: { bundleIdentifier: APP_ID },
        android: { package: APP_ID },
      },
    })
  );
  const xcrun = await installStubXcrunAsync(root, {
    simulators: backend === 'local-ios' ? [BOOTED_SIMULATOR] : [],
  });
  const adb = await installStubAdbAsync(root, APP_ID, { attached: backend === 'local-android' });
  if (backend === 'cloud') {
    await installStubEasAsync(root);
    await writeCloudSessionFileAsync(root, 'sess-e2e');
    await writeCloudBindingAsync(expoHomeOf(root), root, { id: 'sess-e2e', platform: 'ios' });
  }
  const unquote = (value: string) => value.replace(/^'|'$/g, '');
  const acts = (): string[] => {
    switch (backend) {
      case 'local-ios':
        return xcrun
          .calls()
          .filter((args) => args[1] === 'openurl' || args[1] === 'terminate')
          .map((args) => (args[1] === 'terminate' ? 'stop' : args[3]!));
      case 'local-android':
        return adb.calls().flatMap((args) => {
          if (args.includes('force-stop')) return ['stop'];
          return args.includes('start') && args.includes('-d')
            ? [unquote(args[args.indexOf('-d') + 1]!)]
            : [];
        });
      case 'cloud':
        return stubEasArgs(root)
          .filter((args) => args[0] === 'simulator:exec' && args[3] === 'open')
          .map((args) => (args.includes('--relaunch') ? 'stop' : args[4]!));
    }
  };
  const app = runtimeTarget(backend === 'local-android' ? 'android' : 'ios', {
    appId: APP_ID,
    deviceName:
      backend === 'local-android' ? 'sdk_gphone64_arm64 - 15 - API 35' : BOOTED_SIMULATOR.name,
  });
  let loadLink = '';
  const loadStarts = new Map<number, number>();
  const log = path.join(root, DETACHED_LOG_PATH);
  await fs.promises.mkdir(path.dirname(log), { recursive: true });
  await fs.promises.writeFile(log, 'Starting Metro Bundler\n');
  /** The app attaches only when a link named this dev server, and each such link loads it again. */
  const isLoaded = () => {
    const loads = acts().filter((act) => act === loadLink).length;
    if (loads > 0 && !loadStarts.has(loads)) {
      loadStarts.set(loads, Date.now());
      const platform = backend === 'local-android' ? 'Android' : 'iOS';
      fs.appendFileSync(log, `${platform} Bundled 25ms index.js (1 module)\n`);
    }
    return Date.now() - (loadStarts.get(loads) ?? Infinity) >= loadMs;
  };
  const server = await startStubDevServerAsync({
    projectRoot: root,
    targets: () => (isLoaded() && attaches ? [app] : []),
    messagePeers: {},
    inspectorEvaluate: appRuntime({ __r() {} }).evaluate,
    manifestOrigin: tunnel ? `https://${TUNNEL_HOST}` : undefined,
  });
  const host = tunnel ? TUNNEL_HOST : new URL(server.url).host;
  loadLink = expoGo
    ? automationConnectUrl(expoGoConnectUrl(host), true)
    : devClientConnectUrl('demoapp', host, tunnel ? 'tunnel' : null, true);
  const releaseLock = await holdLockForAsync(root, server);
  return {
    acts,
    loadLink,
    /** The link of `/explore`. */
    exploreLink: expoGo ? `exp://${host}/--/explore` : 'demoapp://explore',
    runAsync: (...args: string[]) =>
      executeAgentCliAsync(root, [...args, ...FLAGS[backend], '--json'], {
        reject: false,
        env: { ...adb.env, AGENT_CLI_NO_DEVICE: '0', STUB_SIM_PLATFORM: 'IOS' },
      }),
    async [Symbol.asyncDispose]() {
      await releaseLock();
      await server.close();
    },
  };
}
