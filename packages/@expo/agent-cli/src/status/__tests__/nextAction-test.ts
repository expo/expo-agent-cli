import type { LastDevRequest } from '../../dev/lastRequest';
import { lockInfo, planningInfo } from '../../devLock/__tests__/fakeLock';
import type { BindingSummary } from '../../deviceBinding/summary';
import { decideStartPlan } from '../../plan/decide';
import { PROGRAM_PREFIX } from '../../programName';
import type { StartPlan } from '../../project/types';
import {
  chooseNextAction,
  resolveNextTargetAsync,
  type NextActionFacts,
  type NextActionHost,
  type NextTargetFacts,
} from '../nextAction';
import type { DevServerStatus, LocalDeviceStatus } from '../types';
import {
  createDevClientState,
  createProjectState,
} from '../../project/__tests__/projectStateFixture';

const state = createProjectState();
const mismatches = [
  { name: 'expo-camera', range: '~17.1.0', installed: '17.0.0' },
  { name: 'expo-sqlite', range: '~16.0.0', installed: '15.2.0' },
];

function server(overrides: Partial<DevServerStatus> = {}): DevServerStatus {
  return {
    url: 'http://127.0.0.1:8081',
    running: true,
    appsConnected: 1,
    appsListed: 1,
    appsStale: 0,
    source: 'default',
    ready: true,
    projectRootMatched: true,
    hostType: null,
    tunnelUrl: null,
    openUrls: [],
    ...overrides,
  };
}

const stopped = server({
  running: false,
  appsConnected: 0,
  appsListed: 0,
  ready: null,
  projectRootMatched: null,
});
const noApp = server({ appsConnected: 0, appsListed: 0 });
const foreign = server({ appsConnected: 0, appsListed: 0, projectRootMatched: false });
/** A booted simulator names the smoke platform; with no device, the host's platform would. */
const bootedIos: LocalDeviceStatus = {
  state: 'present',
  platform: 'ios',
  deviceId: 'SIM-1',
  name: 'iPhone 17',
  devices: [{ platform: 'ios', deviceId: 'SIM-1', name: 'iPhone 17' }],
  reason: null,
};

function binding(overrides: Partial<BindingSummary>): BindingSummary {
  return {
    platform: 'ios',
    backend: 'local-ios',
    id: 'local-ios',
    name: 'local-ios',
    origin: 'started',
    state: 'recorded',
    expiresAt: '2999-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const expired = '2026-01-01T00:00:00.000Z';
const own = lockInfo();
const easLock = (platform: 'ios' | 'android') => lockInfo({ easPlatform: platform });
const androidRequest: LastDevRequest = {
  platform: 'android',
  port: 19082,
  device: 'emulator-5556',
  buildBackend: 'local',
  runTarget: 'dev-build',
};
const dev = `${PROGRAM_PREFIX} dev`;
const easWhy = (platform: string, phase: 'is starting' | 'is not bound yet') =>
  `The dev server's EAS Simulator session for ${platform} ${phase}. This command waits for it, or reopens the app on the running Metro. No restart is needed.`;
const unbound = (platform: string) => `No ${platform} device is bound to this worktree.`;
const restart = (platform: string) =>
  `${unbound(platform)} The running dev server must restart to bind one.`;

/** A development-build project with no recorded build, a bound device, and an app on its own server. */
const staleBesideOwnServer = (platform: 'ios' | 'android'): Partial<Facts> => ({
  state: createDevClientState(),
  platform,
  devServer: server(),
  device: bootedIos,
  ownLock: own,
  bindings: [binding({ platform })],
});

type Facts = Omit<
  NextTargetFacts & NextActionFacts,
  'host' | 'bindings' | 'recoveryPort' | 'isPortHeldAsync'
> & {
  bindings: BindingSummary[] | null;
};

const defaults: Facts = {
  state,
  record: {},
  platform: 'ios',
  devServerUrl: 'http://127.0.0.1:8081',
  devServer: stopped,
  device: null,
  bindings: [],
  ownLock: null,
  request: null,
  deviceBackend: 'local',
  plan: null,
  installed: null,
};

const FAULT = {
  file: '/bindings/local-ios.json',
  why: 'The binding file /bindings/local-ios.json does not parse; a newer CLI may have written it.',
  remove: `rm -f '/bindings/local-ios.json'`,
};

const host: NextActionHost = {
  now: Date.parse('2026-10-30T00:00:00.000Z'),
  devicesDisabled: false,
  bindsPlatform: () => true,
  childStartsSession: () => false,
  bindingFault: () => null,
  runHasLog: () => true,
};

interface Row {
  name: string;
  facts?: Partial<Facts>;
  host?: Partial<NextActionHost>;
  plan?: (plan: StartPlan) => StartPlan;
  /** A port that a process with no lock of this project holds. */
  busyPort?: number;
  command: string;
  /** Null when the plan's own reason stands. */
  why: unknown;
  /** The `--port` value the first plan step carries, when the row is about it. */
  stepsPort?: string | null;
}

// @ref llp/0021-honest-reports.rfc.md §How they show up
describe(chooseNextAction, () => {
  it.each<Row>([
    {
      name: 'keeps a saved Android request before Metro published a lock',
      facts: { platform: undefined, request: androidRequest, devServerUrl: null },
      command: `${dev} --android --local --dev-client --port 19082 --device emulator-5556 --detach --wait-ready`,
      why: unbound('android'),
    },
    {
      name: 'takes the named platform when there is no saved request',
      facts: { devServerUrl: null },
      command: `${dev} --ios --detach --wait-ready`,
      why: unbound('ios'),
    },
    {
      name: 'takes the port of an explicit local URL and keeps the saved device',
      facts: {
        platform: undefined,
        request: androidRequest,
        devServerUrl: 'http://localhost:19090',
      },
      command: `${dev} --android --local --dev-client --port 19090 --device emulator-5556 --detach --wait-ready`,
      why: unbound('android'),
      stepsPort: '19090',
    },
    {
      name: 'takes the port of a current own lock over the saved one',
      facts: {
        platform: undefined,
        request: androidRequest,
        devServerUrl: null,
        ownLock: lockInfo({ port: 19091, url: 'http://127.0.0.1:19091' }),
      },
      command: `${dev}:stop && ${dev} --android --local --dev-client --port 19091 --device emulator-5556 --detach --wait-ready`,
      why: restart('android'),
    },
    {
      name: 'names no port that the own server picked by itself',
      facts: {
        platform: undefined,
        request: { ...androidRequest, port: null },
        devServerUrl: null,
        ownLock: lockInfo({ port: 19091, url: 'http://127.0.0.1:19091' }),
      },
      command: `${dev}:stop && ${dev} --android --local --dev-client --device emulator-5556 --detach --wait-ready`,
      why: restart('android'),
    },
    {
      name: 'names no local port for a remote URL',
      facts: {
        platform: undefined,
        request: androidRequest,
        devServerUrl: 'http://example.test:19090',
      },
      command: `${dev} --android --local --dev-client --device emulator-5556 --detach --wait-ready`,
      why: unbound('android'),
    },
    {
      name: 'names no saved port that something else holds',
      facts: { platform: undefined, request: androidRequest, devServerUrl: null },
      busyPort: 19082,
      command: `${dev} --android --local --dev-client --device emulator-5556 --detach --wait-ready`,
      why: unbound('android'),
      stepsPort: null,
    },
    {
      name: 'takes the platform of a sole binding',
      facts: {
        platform: undefined,
        devServerUrl: null,
        bindings: [binding({ platform: 'android', backend: 'local-android', expiresAt: expired })],
      },
      command: `${dev} --android --detach --wait-ready`,
      why: 'The lease on the bound android device expired.',
    },
    ...(['ios', 'android'] as const).flatMap((platform): Row[] => [
      {
        name: `binds a ${platform} device beside another project's server`,
        facts: { platform, devServer: foreign },
        command: `${dev} --${platform} --detach --wait-ready`,
        why: unbound(platform),
      },
      {
        name: `restarts an own ${platform} server with no app, keeping the plan's steps`,
        facts: { platform, devServer: noApp, ownLock: own },
        command: `${dev}:stop && ${dev} --${platform} --port 8081 --detach --wait-ready`,
        why: restart(platform),
        stepsPort: '8081',
      },
      {
        name: `waits for the ${platform} session of an own EAS server instead of a restart`,
        facts: { platform, devServer: noApp, ownLock: easLock(platform) },
        command: `${dev} --${platform} --eas --detach --wait-ready`,
        why: easWhy(platform, 'is not bound yet'),
      },
    ]),
    {
      name: 'says the session is starting while the detached child starts it',
      facts: { devServer: noApp, ownLock: easLock('ios') },
      host: { childStartsSession: () => true },
      command: `${dev} --ios --eas --detach --wait-ready`,
      why: easWhy('ios', 'is starting'),
    },
    {
      name: 'binds the session again, not smoke, for an app on an own EAS server',
      facts: { platform: 'android', devServer: server(), ownLock: easLock('android') },
      command: `${dev} --android --eas --detach --wait-ready`,
      why: easWhy('android', 'is not bound yet'),
    },
    {
      name: 'takes the platform of the EAS lock when nothing names one',
      facts: { platform: undefined, devServer: server(), ownLock: easLock('android') },
      command: `${dev} --android --eas --detach --wait-ready`,
      why: easWhy('android', 'is not bound yet'),
    },
    {
      name: 'stays smoke --eas for an app on an own EAS server with a live session binding',
      facts: {
        platform: 'android',
        devServer: server(),
        ownLock: easLock('android'),
        bindings: [binding({ platform: 'android', backend: 'cloud', id: 'sess-live' })],
      },
      command: `${PROGRAM_PREFIX} smoke --android --eas`,
      why: expect.stringContaining('an EAS Simulator session is on record'),
    },
    // @ref llp/0004-smart-start-and-project-state.rfc.md §Status
    {
      name: 'names dev:stop --eas for the server a killed run left beside its started session',
      facts: {
        devServer: server({ ownerEnded: true }),
        bindings: [binding({ backend: 'cloud', id: 'sess-7' })],
      },
      command: `${dev}:stop --eas`,
      why: 'the run that started this dev server and EAS session sess-7 ended; this stops both',
    },
    {
      name: 'stays smoke --eas when that server sits beside a session this CLI did not start',
      facts: {
        devServer: server({ ownerEnded: true }),
        bindings: [binding({ backend: 'cloud', id: 'sess-7', origin: 'dotenv' })],
      },
      command: `${PROGRAM_PREFIX} smoke --ios --eas`,
      why: expect.stringContaining('an EAS Simulator session is on record'),
    },
    {
      name: 'never stops an EAS server for a remembered request of the other platform',
      facts: {
        platform: undefined,
        devServer: noApp,
        ownLock: easLock('android'),
        request: { platform: 'ios', port: null, buildBackend: null, runTarget: null },
      },
      command: `${dev} --android --eas --detach --wait-ready`,
      why: easWhy('android', 'is not bound yet'),
    },
    ...(['ios', 'android'] as const).map((platform): Row => ({
      name: `restarts an EAS server for an explicit local ${platform} request`,
      facts: {
        platform,
        devServer: noApp,
        ownLock: easLock(platform === 'ios' ? 'android' : 'ios'),
      },
      command: `${dev}:stop --eas && ${dev} --${platform} --port 8081 --detach --wait-ready`,
      why: `${restart(platform)} The stop also ends the dev server's ${platform === 'ios' ? 'android' : 'ios'} EAS Simulator session, which bills until it stops.`,
    })),
    {
      name: 'binds the session of the lock on a host that binds no device',
      facts: { devServer: noApp, ownLock: easLock('ios') },
      host: { devicesDisabled: true },
      command: `${dev} --ios --eas --detach --wait-ready`,
      why: easWhy('ios', 'is not bound yet'),
    },
    {
      name: 'names no --port beside an EAS server for an explicit URL on another port',
      facts: { devServer: noApp, ownLock: easLock('ios'), devServerUrl: 'http://127.0.0.1:9000' },
      command: `${dev} --ios --eas --detach --wait-ready`,
      why: easWhy('ios', 'is not bound yet'),
    },
    {
      name: 'says nothing of an expired session row beside a live local binding',
      facts: {
        bindings: [
          binding({ backend: 'cloud', id: 'sess-old', state: 'gone', expiresAt: expired }),
          binding({}),
        ],
      },
      command: `${dev} --ios --port 8081 --detach --wait-ready`,
      why: null,
    },
    ...[noApp, server()].map((devServer): Row => ({
      name: `says an own session lease expired, with ${devServer.appsConnected} app connected`,
      facts: {
        devServer,
        ownLock: easLock('ios'),
        bindings: [
          binding({ backend: 'cloud', id: 'sess-old', state: 'gone', expiresAt: expired }),
        ],
      },
      command: `${dev} --ios --eas --detach --wait-ready`,
      why: 'The lease on the bound ios EAS Simulator session sess-old expired. This command binds a session again.',
    })),
    {
      name: "detaches the plan's own dev command",
      command: `${dev} --ios --port 8081 --detach --wait-ready`,
      why: unbound('ios'),
    },
    {
      name: "keeps the plan's flags when it detaches the plan's dev command",
      plan: (plan) => ({
        ...plan,
        buildLocation: {
          ...plan.buildLocation,
          runsOn: 'eas',
          selection: { implicit: true },
        } as StartPlan['buildLocation'],
      }),
      command: `${dev} --ios --eas --port 8081 --detach --wait-ready`,
      why: unbound('ios'),
    },
    ...[null, own].map((ownLock): Row => ({
      name: `recovers an expired binding (own server=${ownLock != null})`,
      facts: { ownLock, bindings: [binding({ state: 'gone', expiresAt: expired })] },
      command: `${ownLock ? `${PROGRAM_PREFIX} dev:stop && ` : ''}${dev} --ios --port 8081 --detach --wait-ready`,
      why: 'The lease on the bound ios device expired.',
    })),
    {
      name: "keeps the plan's next while an app is connected to this project's dev server",
      facts: {
        devServer: server(),
        device: bootedIos,
        bindings: [binding({ state: 'gone', expiresAt: expired })],
      },
      command: `${PROGRAM_PREFIX} smoke --ios`,
      why: expect.stringContaining('instead of starting a second server'),
    },
    // @ref llp/0004-smart-start-and-project-state.rfc.md §Dev-server lock — a run with no dev server
    // outranks the device steps, whose `dev` its lock would refuse.
    {
      name: 'shows the log of a run that plans',
      facts: { ownLock: planningInfo({ pid: 4242 }) },
      command: `${PROGRAM_PREFIX} dev:logs`,
      why: expect.stringMatching(/^This project's dev run \(pid 4242\) is starting: /),
    },
    {
      name: 'names no log for a run in a terminal that plans',
      facts: { ownLock: planningInfo({ pid: 4242 }) },
      host: { runHasLog: () => false },
      command: `${PROGRAM_PREFIX} status`,
      why: expect.stringMatching(/^This project's dev run \(pid 4242\) is starting: .* This says /),
    },
    {
      name: 'shows the build of a run that builds before it serves',
      facts: { ownLock: lockInfo({ phase: 'building', pid: 4242, port: 8090 }) },
      command: `${PROGRAM_PREFIX} dev:logs`,
      why: expect.stringMatching(
        /^This project's dev run \(pid 4242\) is building before it serves on port 8090\./
      ),
    },
    {
      name: "keeps the port of this project's own server that holds no lock",
      facts: { devServer: server({ appsConnected: 0, appsListed: 0 }) },
      command: `${dev} --ios --port 8081 --detach --wait-ready`,
      why: unbound('ios'),
    },
    // @ref llp/0004-smart-start-and-project-state.rfc.md §Dependencies not installed
    {
      name: 'puts the install before a restart, and keeps its reason',
      facts: {
        ...staleBesideOwnServer('ios'),
        state: createDevClientState({ versionMismatches: mismatches }),
        installed: 'rebuild-required',
      },
      command: `${PROGRAM_PREFIX} install && ${dev}:stop && ${dev} --ios --port 8081 --detach --wait-ready`,
      why: expect.stringMatching(
        /^package\.json asks for expo-camera ~17\.1\.0, and node_modules has 17\.0\.0 \(1 other package differs too\)\. Run ".* install" first to use the declared versions\. · The ios app/
      ),
    },
    {
      name: 'keeps a URL as it is, and names the install in the reason',
      facts: {
        state: createProjectState({ versionMismatches: mismatches }),
        devServer: {
          ...noApp,
          hostType: 'tunnel',
          tunnelUrl: 'http://abc.boltexpo.dev',
          openUrls: [{ target: 'expo-go', label: 'Expo Go', url: 'exp://abc.boltexpo.dev' }],
        },
        device: { ...bootedIos, state: 'absent', deviceId: null, name: null, devices: [] },
        bindings: null,
      },
      command: 'exp://abc.boltexpo.dev',
      why: expect.stringMatching(/ install" first .* open this URL in Expo Go/),
    },
    {
      name: 'names no install beside a run that builds',
      facts: {
        state: createProjectState({ versionMismatches: mismatches }),
        ownLock: lockInfo({ phase: 'building' }),
      },
      command: `${PROGRAM_PREFIX} dev:logs`,
      why: expect.any(String),
    },
    {
      name: 'waits for an own dev server that does not answer',
      facts: {
        devServer: { ...stopped, run: { phase: 'starting', pid: 4242, url: stopped.url } },
        ownLock: lockInfo({ pid: 4242 }),
      },
      command: `${PROGRAM_PREFIX} status`,
      why: expect.stringMatching(
        /^This project's dev server is starting on port 8081 \(pid 4242\)\./
      ),
    },
    {
      name: 'stops the session a finishing run binds',
      facts: { ownLock: lockInfo({ phase: 'finishing', pid: 4242, easPlatform: 'ios' }) },
      command: `${PROGRAM_PREFIX} dev:stop --eas`,
      why: expect.stringMatching(
        /^This project's last dev run \(pid 4242\) is finishing its EAS session start\./
      ),
    },
    {
      name: "keeps the plan's next under AGENT_CLI_NO_DEVICE",
      host: { devicesDisabled: true },
      command: `${dev} --ios --port 8081 --detach --wait-ready`,
      why: null,
    },
    {
      name: "keeps the plan's next on a host that cannot bind the platform",
      host: { bindsPlatform: () => false },
      command: `${dev} --ios --port 8081 --detach --wait-ready`,
      why: null,
    },
    {
      name: "keeps the plan's next while the project has an EAS session, on either platform",
      facts: {
        bindings: [binding({ platform: 'android', backend: 'cloud', id: 'session-1' })],
      },
      command: `${dev} --ios --port 8081 --detach --wait-ready`,
      why: null,
    },
    {
      name: "keeps the plan's next when the binding registry could not be read",
      facts: { bindings: null },
      command: `${dev} --ios --port 8081 --detach --wait-ready`,
      why: null,
    },
    {
      name: 'asks for no local device when the config puts the device on EAS',
      facts: { deviceBackend: 'eas', devServer: foreign },
      command: `${dev} --ios`,
      why: null,
    },
    {
      name: "keeps the plan's next for web",
      facts: { platform: 'web' },
      command: `${dev} --web --port 8081`,
      why: null,
    },
    {
      name: "carries a saved web request's port and flags without detaching",
      facts: {
        platform: undefined,
        devServerUrl: null,
        request: { platform: 'web', port: 19006, buildBackend: 'local', runTarget: 'expo-go' },
      },
      command: `${dev} --web --local --go --port 19006`,
      why: null,
    },
    {
      name: "binds a device beside another project's server that has an app connected",
      facts: { devServer: server({ projectRootMatched: false }) },
      command: `${dev} --ios --detach --wait-ready`,
      why: unbound('ios'),
    },
    {
      name: "names no port for this project's run when another project's server answers there",
      facts: {
        platform: 'web',
        devServerUrl: null,
        ownLock: own,
        devServer: { ...stopped, foreignServers: [{ port: 8081, projectRoot: '/other' }] },
      },
      busyPort: 8081,
      command: `${dev} --web`,
      why: null,
    },
    {
      name: "keeps a saved port that differs from the port of another project's server",
      facts: {
        platform: undefined,
        request: androidRequest,
        devServerUrl: null,
        devServer: foreign,
      },
      command: `${dev} --android --local --dev-client --port 19082 --device emulator-5556 --detach --wait-ready`,
      why: unbound('android'),
    },
    {
      name: 'names no saved device in the re-run of a saved EAS request',
      facts: {
        platform: undefined,
        devServerUrl: null,
        request: {
          platform: 'ios',
          port: 19083,
          device: 'SIM-1',
          buildBackend: 'eas',
          runTarget: null,
        },
        deviceBackend: 'eas',
      },
      command: `${dev} --ios --eas --port 19083 --detach --wait-ready`,
      why: null,
    },
    {
      name: 'gates on the session of the platform it names when two sessions are live',
      facts: {
        devServer: server(),
        bindings: [
          binding({ platform: 'android', backend: 'cloud', id: 'sess-android' }),
          binding({ platform: 'ios', backend: 'cloud', id: 'sess-ios' }),
        ],
      },
      command: `${PROGRAM_PREFIX} smoke --ios --eas`,
      why: expect.stringContaining('an EAS Simulator session is on record'),
    },
    {
      name: 'says nothing of an expired session while a session of the other platform is live',
      facts: {
        bindings: [
          binding({ platform: 'android', backend: 'cloud', id: 'sess-android' }),
          binding({ backend: 'cloud', id: 'sess-old', state: 'gone', expiresAt: expired }),
        ],
      },
      command: `${dev} --ios --port 8081 --detach --wait-ready`,
      why: null,
    },
    // @ref llp/0004-smart-start-and-project-state.rfc.md §A native change beside a running dev server
    ...(['ios', 'android'] as const).map((platform): Row => ({
      name: `stops an own ${platform} server whose app is older than the project, then builds`,
      facts: { ...staleBesideOwnServer(platform), installed: 'rebuild-required' },
      command: `${dev}:stop && ${dev} --${platform} --port 8081 --detach --wait-ready`,
      why: `The ${platform} app on the device was built before a native change. The plan builds, and the running dev server must stop first.`,
    })),
    {
      name: 'stops an own server when the plan builds and the device did not answer',
      facts: staleBesideOwnServer('ios'),
      command: `${dev}:stop && ${dev} --ios --port 8081 --detach --wait-ready`,
      why: 'No recorded ios build matches the project, and the device did not say what it has. The plan builds, and the running dev server must stop first.',
    },
    {
      name: 'never stops a server that runs an EAS session for a rebuild',
      facts: {
        ...staleBesideOwnServer('ios'),
        ownLock: easLock('android'),
        installed: 'rebuild-required',
      },
      command: `${PROGRAM_PREFIX} smoke --ios`,
      why: expect.stringContaining('instead of starting a second server'),
    },
    {
      name: 'never stops a local server for a rebuild while an EAS session is the device',
      facts: {
        ...staleBesideOwnServer('ios'),
        bindings: [binding({ backend: 'cloud', id: 'sess-live' })],
        installed: 'rebuild-required',
      },
      command: expect.not.stringContaining('dev:stop'),
      why: expect.any(String),
    },
    {
      name: 'binds an expired session again before a rebuild beside an own server',
      facts: {
        ...staleBesideOwnServer('ios'),
        bindings: [
          binding({ backend: 'cloud', id: 'sess-old', state: 'gone', expiresAt: expired }),
        ],
        installed: 'rebuild-required',
      },
      command: `${dev} --ios --eas --detach --wait-ready`,
      why: expect.stringContaining('sess-old expired'),
    },
    {
      name: 'mends an unreadable binding file before a rebuild beside an own server',
      facts: {
        ...staleBesideOwnServer('ios'),
        devServer: noApp,
        bindings: [],
        installed: 'rebuild-required',
      },
      host: { bindingFault: () => FAULT },
      command: `rm -f '/bindings/local-ios.json' && ${dev}:stop && ${dev} --ios --port 8081 --detach --wait-ready`,
      why: expect.stringContaining('does not parse'),
    },
    {
      name: 'removes an unreadable binding file before the dev command that would refuse on it',
      host: { bindingFault: () => FAULT },
      command: `rm -f '/bindings/local-ios.json' && ${dev} --ios --port 8081 --detach --wait-ready`,
      why: 'The binding file /bindings/local-ios.json does not parse; a newer CLI may have written it.',
    },
  ])(
    '$name',
    async ({ facts, host: hostOverrides, plan: editPlan, busyPort, command, why, stepsPort }) => {
      const input = { ...defaults, ...facts };
      const { platform, recoveryPort } = await resolveNextTargetAsync({
        ...input,
        // A running server holds its port, whoever it belongs to.
        isPortHeldAsync: async (port) =>
          port === busyPort ||
          (input.devServer?.running === true && input.devServer.url.endsWith(`:${port}`)),
        bindings: input.bindings ?? [],
      });
      const plan = decideStartPlan(input.state, { platform, lastBuild: input.record });

      const next = chooseNextAction({
        ...input,
        platform,
        recoveryPort,
        plan: editPlan ? editPlan(plan) : plan,
        host: { ...host, ...hostOverrides },
      });

      expect({ command: next.command, why: next.why }).toEqual({ command, why });
      if (stepsPort !== undefined) {
        const argv = next.steps[0]!.argv;
        expect(argv.includes('--port') ? argv[argv.indexOf('--port') + 1] : null).toBe(stepsPort);
      }
    }
  );
});
