import type { SmokeDeps, SmokeRun, SmokeRunContext } from '../contract';
import { UNREAD_COVER } from '../../runtime/interact/screenCover';
import { coldWaitMs, type SmokeOptions } from '../resolveOptions';
import { noReload, noScreenshot } from '../results';
import { APP_ATTACH_TIMEOUT_MS } from '../timeouts';
import { SMOKE_CONDITIONAL_PHASE_IDS } from '../types';
import type { SmokeOutcome, SmokePhase, SmokePhaseId, SmokePhaseStatus } from '../types';
import { AppSession } from './appSession';

export type Step<T> = { stop: WalkRun } | { next: T };

export type WalkRun = Omit<SmokeRun, 'durationMs'>;

export interface RecordOptions {
  budgetMs?: number | null;
  /** Charge the phase to the bootstrap, not to `--timeout`. Asked after the phase ran. */
  bootstrap?: boolean | (() => boolean);
}

export type SmokeRunReport = Omit<SmokeRun, 'outcome' | 'durationMs' | 'cloudRoute'>;

const PHASE_ORDER = [
  'start-dev-server',
  'dev-server',
  'bundler-ready',
  'bundle',
  // @ref llp/0027-everything-on-eas.rfc.md §smoke — the EAS device's counterpart of the boot.
  'start-session',
  'boot-device',
  // @ref llp/0005-runtime-loop-tools.rfc.md §Putting Expo Go on a simulator that has not got it.
  // After the boot: `simctl install` fails on a device that is not up.
  'install-app',
  'app',
  // @ref llp/0005-runtime-loop-tools.rfc.md §The app under test is the code on disk. Before
  // `route`: a reload sends the app back to its initial route.
  'reload',
  'route',
  'runtime',
  'errors',
  'screenshot',
] as const satisfies readonly SmokePhaseId[];

// Fails to compile when `PHASE_ORDER` lacks a `SmokePhaseId`.
const _everyPhaseIsOrdered: [Exclude<SmokePhaseId, (typeof PHASE_ORDER)[number]>] extends [never]
  ? true
  : never = true;
void _everyPhaseIsOrdered;

// @ref llp/0005-runtime-loop-tools.rfc.md §The run brings its own environment
const CONDITIONAL_PHASES = new Set<SmokePhaseId>(SMOKE_CONDITIONAL_PHASE_IDS);

export interface PhaseWalk extends SmokeRunContext {
  deps: SmokeDeps;
  options: SmokeOptions;
  phases: SmokePhase[];
  report: SmokeRunReport;
  app: AppSession;
  remaining(): number;
  record<T>(
    id: SmokePhaseId,
    run: () => Promise<{ status: SmokePhaseStatus; reason?: string | null; value: T }>,
    options?: RecordOptions
  ): Promise<{ value: T; phase: SmokePhase }>;
  skipRest(from: SmokePhaseId, reason: string, stopBefore?: SmokePhaseId): void;
  done(outcome: SmokeOutcome, extra?: Partial<SmokeRunReport>): WalkRun;
  coldEnvironment(): boolean;
  attachBudget(): number;
}

export function createPhaseWalk(
  deps: SmokeDeps,
  options: SmokeOptions,
  ctx: SmokeRunContext
): PhaseWalk {
  const { startedAt, environment } = ctx;
  const phases: SmokePhase[] = [];
  const report: SmokeRunReport = {
    phases,
    devServerUrl: '',
    discovery: null,
    projectRootMatched: null,
    started: false,
    environment,
    appsConnected: null,
    skippedApps: [],
    bundle: null,
    route: options.route,
    routeCheck: null,
    deviceId: null,
    deviceBackend: null,
    runtimeSupported: null,
    focusedScreen: null,
    shown: null,
    coveredBy: UNREAD_COVER,
    reload: noReload(),
    appMismatch: null,
    appMismatchKind: null,
    buildAttempted: false,
    windowMs: null,
    errors: [],
    screenshot: noScreenshot('nothing was photographed'),
  };
  // A cold boot's minute must not come out of the budget the caller named.
  let bootstrapMs = 0;
  const remaining = () => Math.max(0, options.timeoutMs - (deps.now() - startedAt - bootstrapMs));

  // @ref llp/0005-runtime-loop-tools.rfc.md §The gate says what it is doing while it does it
  const record: PhaseWalk['record'] = async (id, run, { budgetMs, bootstrap } = {}) => {
    deps.progress(id, budgetMs ?? null);
    const at = deps.now();
    const { status, reason, value } = await run();
    const phase: SmokePhase = { id, status, ms: deps.now() - at, reason: reason ?? null };
    phases.push(phase);
    if (typeof bootstrap === 'function' ? bootstrap() : bootstrap) {
      bootstrapMs += phase.ms;
    }
    return { value, phase };
  };

  // `stopBefore` keeps a phase from appearing twice. Conditional phases are never skipped.
  const skipRest = (from: SmokePhaseId, reason: string, stopBefore?: SmokePhaseId): void => {
    const end = stopBefore == null ? PHASE_ORDER.length : PHASE_ORDER.indexOf(stopBefore);
    for (const id of PHASE_ORDER.slice(PHASE_ORDER.indexOf(from), end)) {
      if (!CONDITIONAL_PHASES.has(id) && !phases.some((phase) => phase.id === id)) {
        phases.push({ id, status: 'skipped', ms: 0, reason });
      }
    }
  };

  const done = (outcome: SmokeOutcome, extra: Partial<SmokeRunReport> = {}): WalkRun => ({
    outcome,
    ...report,
    ...extra,
    cloudRoute: deps.cloudRoute.current,
  });

  // @ref ../timeouts §APP_ATTACH_TIMEOUT_MS
  const coldEnvironment = () =>
    environment.devServer === 'started' || environment.device === 'booted';

  const attachBudget = () => (coldEnvironment() ? coldWaitMs(APP_ATTACH_TIMEOUT_MS) : remaining());

  return {
    ...ctx,
    deps,
    options,
    phases,
    report,
    app: new AppSession(deps, report, remaining),
    remaining,
    record,
    skipRest,
    done,
    coldEnvironment,
    attachBudget,
  };
}
