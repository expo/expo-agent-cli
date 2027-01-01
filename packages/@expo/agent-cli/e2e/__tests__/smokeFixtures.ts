import fs from 'node:fs';
import path from 'node:path';

import {
  executeAgentCliAsync,
  holdLockForAsync,
  installStubBinAsync,
  installStubPackageAsync,
  pathEnvVars,
  readJsonLines,
  setupFixtureAsync,
  stubExpoEnv,
} from '../utils';
import { startStubDevServerAsync, type StubDevServerOptions } from '../stubDevServer';
import {
  androidBindingFixture,
  installStubXcrunAsync as installStatefulXcrunAsync,
  PNG_HEADER_ESCAPE,
} from './installedAppStubs';

export const SIMULATOR_UDID = 'E2E-SIM-SMOKE';

export const EXPO_GO_TARGET = {
  id: '1',
  appId: 'host.exp.Exponent',
  webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=1&page=1',
};

export const DEV_BUILD_TARGET = {
  id: '1',
  appId: 'com.example.devclientfreshapp',
  // A development build's app id names no platform, so the booted simulator's name makes it iOS.
  deviceName: 'iPhone 17 Pro',
  webSocketDebuggerUrl: 'ws://127.0.0.1:8081/inspector/debug?device=1&page=1',
};

export function phaseOf(report: any, id: string): any {
  return report.phases.find((phase: { id: string }) => phase.id === id);
}

/**
 * Run `smoke <args>` against a stub dev server that holds this project's dev-server lock, then
 * release the lock and close the server.
 */
export async function runSmokeAsync(
  projectRoot: string,
  args: string[],
  {
    env = {},
    ...server
  }: Omit<StubDevServerOptions, 'projectRoot'> & { env?: Record<string, string> } = {}
) {
  const stub = await startStubDevServerAsync({ projectRoot, ...server });
  const release = await holdLockForAsync(projectRoot, stub);
  try {
    const result = await executeAgentCliAsync(projectRoot, ['smoke', ...args], {
      env: { ...stubExpoEnv(projectRoot), ...env },
      reject: false,
    });
    return { result, report: JSON.parse(result.stdout), stub };
  } finally {
    release();
    await stub.close();
  }
}

/** The flags of a run that reads the apps of the dev server at `url` for 100 ms. */
export function attachArgs(url: string): string[] {
  return [
    '--dev-server-url',
    url,
    '--no-screenshot',
    '--window',
    '100ms',
    '--json',
    '--no-followups',
  ];
}

/** The stub `expo` env for a run that starts a dev server that listens on `port`. */
export function startedDevServerEnv(port: number): Record<string, string> {
  return {
    STUB_EXPO_DELAY_MS: '30000',
    STUB_EXPO_DEV_SERVER_PORT: String(port),
    STUB_EXPO_LISTEN: '1',
  };
}

/** Set the fixture's `expo["agent-cli"]` config in `package.json`. */
export async function writeAgentCliConfigAsync(
  projectRoot: string,
  config: Record<string, string>
): Promise<void> {
  const file = path.join(projectRoot, 'package.json');
  const manifest = JSON.parse(await fs.promises.readFile(file, 'utf8'));
  manifest.expo = { ...manifest.expo, 'agent-cli': config };
  await fs.promises.writeFile(file, JSON.stringify(manifest, null, 2));
}

/** A `dev-client-fresh-app` fixture whose `app.json` names these app ids. */
export async function devClientFixtureAsync(ids: {
  ios?: string;
  android?: string;
}): Promise<string> {
  const projectRoot = await setupFixtureAsync('dev-client-fresh-app');
  const configPath = path.join(projectRoot, 'app.json');
  const config = JSON.parse(await fs.promises.readFile(configPath, 'utf8'));
  if (ids.ios) config.expo.ios = { bundleIdentifier: ids.ios };
  if (ids.android) config.expo.android = { package: ids.android };
  await fs.promises.writeFile(configPath, JSON.stringify(config, null, 2));
  return projectRoot;
}

/** The stateful stub `xcrun` with one booted simulator, and its argv reader. */
export async function installStubXcrunAsync(projectRoot: string): Promise<() => string[][]> {
  const { calls } = await installStatefulXcrunAsync(projectRoot, {
    simulators: [{ udid: SIMULATOR_UDID, name: 'iPhone 17 Pro', state: 'Booted' }],
  });
  return calls;
}

/**
 * A stub `adb` with one bound emulator that records every call and writes a PNG to stdout for
 * `exec-out screencap -p`.
 *
 * @ref llp/0005-runtime-loop-tools.rfc.md §The Expo Go on the device is not the Expo Go the SDK wants
 * With `expoGoVersion` (null for none) it answers `pm path`, `dumpsys package` and `install` as a
 * real emulator does: `pm path` exits 1 for a missing package, `dumpsys` exits 0 either way.
 */
export async function installStubAdbAsync(
  projectRoot: string,
  expoGoVersion?: string | null
): Promise<{ env: Record<string, string>; read: () => string[][] }> {
  const recordPath = path.join(projectRoot, '.adb-calls.jsonl');
  const scriptPath = path.join(projectRoot, '.stub-bin', 'adb-stub.js');
  await fs.promises.mkdir(path.dirname(scriptPath), { recursive: true });
  await androidBindingFixture(projectRoot, 'emulator-5554');
  await fs.promises.writeFile(
    scriptPath,
    [
      `const fs = require('fs');`,
      `const args = process.argv.slice(2);`,
      `fs.appendFileSync(${JSON.stringify(recordPath)}, JSON.stringify(args) + '\\n');`,
      `const expoGo = ${expoGoVersion === undefined ? 'undefined' : JSON.stringify(expoGoVersion)};`,
      `if (args[0] === 'devices') {`,
      `  process.stdout.write('List of devices attached\\nemulator-5554\\tdevice\\n');`,
      `  process.exit(0);`,
      `}`,
      `if (args[2] === 'get-state') { process.stdout.write('device\\n'); process.exit(0); }`,
      `if (args.includes('screencap')) {`,
      // A pty would rewrite these bytes, so a path through `adb shell` would corrupt them.
      `  process.stdout.write(Buffer.from("${PNG_HEADER_ESCAPE}\\r\\n\\x00\\xff", 'binary'));`,
      `  process.exit(0);`,
      `}`,
      `if (expoGo !== undefined && args.includes('pm') && args.includes('path')) {`,
      `  if (expoGo == null) { process.exit(1); }`,
      `  process.stdout.write('package:/data/app/~~abc==/host.exp.exponent-def==/base.apk\\n');`,
      `  process.exit(0);`,
      `}`,
      `if (expoGo !== undefined && args.includes('dumpsys')) {`,
      `  if (expoGo == null) { process.stdout.write('Unable to find package: host.exp.exponent\\n'); process.exit(0); }`,
      `  process.stdout.write('  Package [host.exp.exponent] (abc):\\n    versionCode=444 minSdk=24\\n    versionName=' + expoGo + '\\n');`,
      `  process.exit(0);`,
      `}`,
      `if (expoGo !== undefined && args.includes('install')) {`,
      `  process.stdout.write('Performing Streamed Install\\nSuccess\\n');`,
      `  process.exit(0);`,
      `}`,
      `process.exit(0);`,
    ].join('\n')
  );
  await installStubBinAsync(path.join(projectRoot, '.stub-bin'), 'adb', scriptPath);
  // ANDROID_HOME beats PATH, so a runner with a real SDK would otherwise reach a real emulator.
  const sdk = path.join(projectRoot, '.stub-android-sdk');
  await installStubBinAsync(path.join(sdk, 'platform-tools'), 'adb', scriptPath);
  return { env: { ANDROID_HOME: sdk }, read: () => readJsonLines(recordPath) };
}

export async function writeRouterManifestAsync(projectRoot: string): Promise<void> {
  await installStubPackageAsync(projectRoot, 'expo-router', '6.0.0');
  const manifestPath = path.join(projectRoot, 'package.json');
  const manifest = JSON.parse(await fs.promises.readFile(manifestPath, 'utf8'));
  manifest.main = 'expo-router/entry';
  await fs.promises.writeFile(manifestPath, JSON.stringify(manifest));
}

/** Give the fixture an Expo Router `app/` directory with the named route files. */
export async function writeRoutesAsync(projectRoot: string, files: string[]): Promise<void> {
  await writeRouterManifestAsync(projectRoot);
  const configPath = path.join(projectRoot, 'app.json');
  const config = JSON.parse(await fs.promises.readFile(configPath, 'utf8'));
  config.expo.plugins = [...(config.expo.plugins ?? []), 'expo-router'];
  await fs.promises.writeFile(configPath, JSON.stringify(config));
  for (const file of files) {
    const target = path.join(projectRoot, 'app', file);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, 'export default function Route() { return null; }\n');
  }
}

/**
 * A stub `npx` that records its calls, so no test downloads Expo Go (423 MB).
 *
 * @ref llp/0005-runtime-loop-tools.rfc.md §Putting Expo Go on a simulator that has not got it
 */
export async function installStubNpxAsync(projectRoot: string): Promise<() => string[][]> {
  const recordPath = path.join(projectRoot, '.npx-calls.jsonl');
  const scriptPath = path.join(projectRoot, '.stub-bin', 'npx-stub.js');
  await fs.promises.mkdir(path.dirname(scriptPath), { recursive: true });
  await fs.promises.writeFile(
    scriptPath,
    [
      `const fs = require('fs');`,
      `const path = require('path');`,
      `const args = process.argv.slice(2);`,
      `fs.appendFileSync(${JSON.stringify(recordPath)}, JSON.stringify(args) + '\\n');`,
      `if (args.includes('download')) {`,
      `  if (process.env.STUB_NPX_DOWNLOAD_HANGS) {`,
      `    fs.writeFileSync(process.env.STUB_NPX_DOWNLOAD_HANGS, String(process.pid));`,
      `    return setTimeout(() => {}, 60000);`,
      `  }`,
      `  const target = path.join(process.cwd(), 'Expo-Go-57.0.9.tar.app');`,
      `  fs.mkdirSync(target, { recursive: true });`,
      `  process.stdout.write(JSON.stringify({ path: target }));`,
      `  process.exit(0);`,
      `}`,
      `if (args.includes('url')) {`,
      `  process.stdout.write(JSON.stringify({ url: 'https://example.com/Expo-Go-57.0.9/Expo-Go-57.0.9.tar.gz' }));`,
      `  process.exit(0);`,
      `}`,
      `process.exit(0);`,
    ].join('\n')
  );
  await installStubBinAsync(path.join(projectRoot, '.stub-bin'), 'npx', scriptPath);
  return () => readJsonLines(recordPath);
}

/**
 * An empty `PATH`, so a run that gets past the dev server cannot reach this machine's real `xcrun`
 * and boot its simulator. The stub `expo` resolves through `node_modules`, not `PATH`.
 */
export function devServerOnlyEnv(projectRoot: string): Record<string, string> {
  return pathEnvVars(path.join(projectRoot, '.no-bin'));
}
