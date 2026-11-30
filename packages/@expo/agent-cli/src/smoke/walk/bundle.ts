import { bundleErrorSentence, noScreenshot } from '../results';
import { FIRST_BUNDLE_TIMEOUT_MS } from '../timeouts';
import type { PhaseWalk, RecordOptions, Step } from './walk';

// @ref ../timeouts §FIRST_BUNDLE_TIMEOUT_MS
function warmingBudget(walk: PhaseWalk): { budgetMs: number; record: RecordOptions } {
  const warming = walk.environment.devServer === 'started';
  const budgetMs = warming ? FIRST_BUNDLE_TIMEOUT_MS : walk.remaining();
  return { budgetMs, record: { budgetMs, bootstrap: warming } };
}

export async function bundlerReadyStep(walk: PhaseWalk): Promise<Step<null>> {
  const { deps, report } = walk;
  const { value: readiness } = await walk.record(
    'bundler-ready',
    async () => {
      const result = await deps.waitForBundlerReady(
        report.devServerUrl,
        warmingBudget(walk).budgetMs
      );
      // Decided, not pending, so it wins over a timeout (llp/0010 §Other gates, in brief).
      if (result.projectRootMatched === false) {
        return {
          status: 'failed' as const,
          reason: `it serves ${result.reportedProjectRoot ?? 'another project'}, not this one`,
          value: result,
        };
      }
      if (result.ready) {
        return { status: 'ok' as const, value: result };
      }
      return {
        status: result.timedOut ? ('inconclusive' as const) : ('failed' as const),
        reason: result.reason ?? 'the bundler did not answer',
        value: result,
      };
    },
    warmingBudget(walk).record
  );
  report.projectRootMatched = readiness.projectRootMatched;

  if (readiness.projectRootMatched === false) {
    walk.skipRest(
      'bundle',
      'the dev server serves another project, so nothing here is about this one'
    );
    return {
      stop: walk.done('failed', {
        screenshot: noScreenshot(
          'the dev server serves another project, so nothing was photographed'
        ),
      }),
    };
  }
  if (!readiness.ready) {
    walk.skipRest(
      'bundle',
      'the bundler never answered, so there was no bundle to read the app through'
    );
    return {
      stop: walk.done(readiness.timedOut ? 'inconclusive' : 'failed', {
        screenshot: noScreenshot('the bundler was not ready, so nothing was photographed'),
      }),
    };
  }
  return { next: null };
}

export async function bundleStep(walk: PhaseWalk): Promise<Step<null>> {
  const { deps, report } = walk;
  const { value: bundle } = await walk.record(
    'bundle',
    async () => {
      const result = await deps.checkEntryBundle(report.devServerUrl, warmingBudget(walk).budgetMs);
      switch (result.outcome) {
        case 'ok':
          return { status: 'ok' as const, value: result };
        case 'broken':
          return { status: 'failed' as const, reason: bundleErrorSentence(result), value: result };
        case 'timeout':
          return {
            status: 'inconclusive' as const,
            reason: result.reason ?? 'the entry bundle check timed out',
            value: result,
          };
        default:
          // llp/0010 §An empty target list is inconclusive
          return {
            status: 'inconclusive' as const,
            reason: result.reason ?? 'the bundler gave no answer about the entry bundle',
            value: result,
          };
      }
    },
    warmingBudget(walk).record
  );
  report.bundle = bundle;

  if (bundle.outcome === 'broken') {
    const reason =
      bundle.error?.source === 'manifest'
        ? 'the native manifest failed'
        : 'the entry bundle does not compile';
    walk.skipRest('app', `${reason}, so smoke skipped the app checks`);
    return {
      stop: walk.done('failed', {
        screenshot: noScreenshot(`${reason}, so nothing was photographed`),
      }),
    };
  }
  if (bundle.outcome === 'timeout') {
    walk.skipRest('app', 'the entry bundle check timed out, so smoke skipped the app checks');
    return {
      stop: walk.done('inconclusive', {
        screenshot: noScreenshot('the entry bundle check timed out, so nothing was photographed'),
      }),
    };
  }
  return { next: null };
}
