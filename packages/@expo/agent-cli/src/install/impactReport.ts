// @ref llp/0004-smart-start-and-project-state.rfc.md §Sub-features
import chalk from 'chalk';

import * as Log from '../log';
import { classifyInstallImpactAsync } from '../project/impact';
import { parsePackageName } from '../project/nodeModules';
import type { InstallImpactReport } from '../project/types';
import { event } from './events';

const RELOAD = 'reload the app after Metro sees the installed packages';

/** What the package is, and what the app that runs now needs because of it. */
function describeImpact(report: InstallImpactReport): string {
  const { packageName, impact, action, platforms, nativeModules } = report;
  const [platform] = platforms;
  const app = platforms.length > 1 ? 'app' : `${platform === 'ios' ? 'iOS' : 'Android'} app`;
  if (action === 'restart') {
    return 'Expo SDK: start the app again, because each SDK has its own Expo Go';
  }
  if (impact === 'js-only') {
    return `JavaScript only: ${RELOAD}`;
  }
  if (impact === 'config-plugin') {
    return action === 'native-build'
      ? `config plugin: the ${app} needs a build that applies it`
      : 'config plugin: it does not change the app that runs now';
  }
  if (action === 'reload') {
    return `native module that Expo Go has or does not need: ${RELOAD}`;
  }
  return nativeModules.includes(packageName)
    ? `native module: the ${app} needs a build that has it`
    : `brings native code: the ${app} needs a build that has ${nativeModules.join(', ')}`;
}

/** What the project does not have yet for the package to work. */
function describeGaps({ configPlugin, missingPeers, homepage }: InstallImpactReport): string[] {
  const docs = homepage ? `: ${homepage}` : '.';
  const gaps: string[] = [];
  if (missingPeers.length) {
    gaps.push(
      `It requires packages that are not in package.json: ${missingPeers.map(parsePackageName).join(', ')}.`
    );
  }
  if (configPlugin === 'automatic') {
    gaps.push(
      `Each build applies its config plugin with the default options. To set options, add it to "plugins" in the app config${docs}`
    );
  } else if (configPlugin === 'not-applied') {
    gaps.push(
      `No build applies its config plugin. If the app needs its native changes, add it to "plugins" in the app config${docs}`
    );
  } else if (configPlugin === 'bare-project') {
    gaps.push(
      `No build applies its config plugin, because ios/ and android/ are in the repository. If the app needs its native changes, make them there${docs}`
    );
  } else if (configPlugin === 'unknown') {
    gaps.push(
      `It has a config plugin. The app config could not be evaluated, so nothing shows if a build applies it${docs}`
    );
  }
  return gaps;
}

/**
 * Print what the packages just installed changed, and emit the same answer as an event.
 *
 * Best-effort: an install that succeeded must not fail because its impact could not be
 * classified, so nothing here throws and the exit code is untouched.
 *
 * @param silent The caller owns stdout, e.g. it prints one JSON object (`--json`), so the lines
 * are left out. The event and the returned classifications are unchanged — the report travels in
 * that object instead.
 * @returns the classifications, which the follow-up builder reads (llp/0009), or an empty list
 * when there was nothing to classify or the classification failed.
 */
export async function reportInstallImpactAsync(
  projectRoot: string,
  packageNames: string[],
  { silent }: { silent?: boolean } = {}
): Promise<InstallImpactReport[]> {
  try {
    const reports = await classifyInstallImpactAsync(projectRoot, packageNames);
    if (!reports.length) {
      return [];
    }

    // Agents read the event; the printed lines are for the developer watching the install.
    event('impact', { packages: packageNames, reports });

    if (silent) {
      return reports;
    }

    Log.log(chalk.bold('Install impact:'));
    for (const report of reports) {
      Log.log(`  ${chalk.bold(report.packageName)} — ${describeImpact(report)}`);
      for (const gap of describeGaps(report)) {
        Log.log(`    ${gap}`);
      }
    }
    return reports;
  } catch (error: any) {
    if (!silent) {
      Log.warn(`Skipping the install impact report: ${error.message}`);
    }
    return [];
  }
}
