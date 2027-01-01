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
  EMULATOR_SERIAL,
  installStubAdbAsync,
  installStubXcrunAsync,
  stubEmulatorStatePath,
} from './__tests__/installedAppStubs';
import { DETACHED_LOG_PATH } from './detachUtils';
import { appRuntime, deviceLogGlobals, runtimeTarget } from './runtimeTargetFixtures';
import { NO_ANSWER, METHOD_NOT_FOUND, startStubDevServerAsync } from './stubDevServer';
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
 * @param attached the app is loaded from this dev server when the command starts.
 * @param twin a second emulator of the same model is attached, and the app is not on it.
 * @param globals the globals of the app now, from the route links that the running app got, or the
 * symbol of an app that cannot answer now.
 */
export async function deviceAppAsync(
  backend: Backend,
  {
    expoGo = false,
    tunnel = backend === 'cloud',
    loadMs = 0,
    attaches = true,
    attached = false,
    twin = false,
    globals = () => ({ __r() {} }),
  }: {
    expoGo?: boolean;
    tunnel?: boolean;
    loadMs?: number;
    attaches?: boolean;
    attached?: boolean;
    twin?: boolean;
    globals?: (app: {
      links: string[];
      bundleStart: number;
    }) => Record<string, unknown> | typeof NO_ANSWER | typeof METHOD_NOT_FOUND;
  } = {}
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
  if (twin) await fs.promises.writeFile(stubEmulatorStatePath(root), 'emulator-5556\n');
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
  let loadLink = '';
  // Each link of Expo Go names the dev server.
  const isLoadLink = (link: string) => link === loadLink || link.startsWith('exp://');
  const loadStarts = new Map<number, number>();
  const log = path.join(root, DETACHED_LOG_PATH);
  await fs.promises.mkdir(path.dirname(log), { recursive: true });
  await fs.promises.writeFile(log, 'Starting Metro Bundler\n');
  /** The process of the app that runs now. A stop ends it, and only a load link starts one. */
  const running = () => {
    const all = acts();
    const stops = all.filter((act) => act === 'stop').length;
    const links = all.slice(all.lastIndexOf('stop') + 1);
    if (links.some(isLoadLink) && !loadStarts.has(stops)) {
      loadStarts.set(stops, Date.now());
      const platform = backend === 'local-android' ? 'Android' : 'iOS';
      fs.appendFileSync(log, `${platform} Bundled 25ms index.js (1 module)\n`);
    }
    const isLoaded = Date.now() - (loadStarts.get(stops) ?? Infinity) >= loadMs;
    return { stops, links, isAttached: isLoaded || (attached && stops === 0) };
  };
  const targets = () => {
    const { stops, isAttached } = running();
    if (!isAttached || !attaches) return [];
    const id = `${backend === 'local-android' ? 'android' : 'ios'}-${stops}`;
    const deviceName =
      backend === 'local-android' ? 'sdk_gphone64_arm64 - 15 - API 35' : BOOTED_SIMULATOR.name;
    return [runtimeTarget(id, { appId: APP_ID, deviceName })];
  };
  const server = await startStubDevServerAsync({
    projectRoot: root,
    targets,
    messagePeers: {},
    inspectorEvaluate: (expression) => {
      const { stops, links } = running();
      const routes = links.filter((link) => link !== loadLink);
      const now = globals({ links: routes, bundleStart: stops });
      if (typeof now === 'symbol') return now;
      const deviceLog = twin ? deviceLogGlobals(root, EMULATOR_SERIAL) : {};
      return appRuntime({ ...now, ...deviceLog }).evaluate(expression);
    },
    manifestOrigin: tunnel ? `https://${TUNNEL_HOST}` : undefined,
  });
  const host = tunnel ? TUNNEL_HOST : new URL(server.url).host;
  loadLink = expoGo
    ? automationConnectUrl(expoGoConnectUrl(host), true)
    : devClientConnectUrl('demoapp', host, tunnel ? 'tunnel' : null, true);
  const releaseLock = await holdLockForAsync(root, server);
  return {
    acts,
    /** The ports that `adb reverse` gave to the device. */
    reversedPorts: () =>
      adb.calls().flatMap((args) => (args.includes('reverse') ? [args.at(-1)!] : [])),
    port: new URL(server.url).port,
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
