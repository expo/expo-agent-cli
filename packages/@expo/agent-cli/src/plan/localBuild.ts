// @ref llp/0004-smart-start-and-project-state.rfc.md §Decision table
// The steps that put the local toolchain to work: prebuild, and the forms of `expo run:<platform>`.

import type { PlanStep } from '../project/types';
import { localRequirement, LOCAL_WHERE } from '../toolchain/runsOn';
import type { NativePlatform } from './types';

/**
 * Prebuild, which runs locally and is labelled so.
 *
 * It generates source rather than a binary, and it is still a `local` step: on iOS it ends in a
 * `pod install` that wants Xcode's command line tools, and it is the first half of a build that
 * only ever happens on this machine. A caller who cannot build here needs to know that at this
 * step, not at the next one.
 */
export function prebuildStep(platform: NativePlatform): PlanStep {
  return localStep(
    'prebuild',
    ['expo', 'prebuild', '--platform', platform],
    'a-minute',
    `Generates the ${platform} native project from the app config and the installed packages. Runs ${LOCAL_WHERE}, as the first half of a local build.`
  );
}

/**
 * Build and install a development build. The dev server is the step after this one.
 *
 * `run:<platform> --no-bundler` exits after the install, so the build is recorded before the dev
 * server starts, and the dev server's open moves the app to it.
 */
export function buildStep(platform: NativePlatform, reason: string): PlanStep {
  return localStep(
    'run',
    ['expo', `run:${platform}`, '--no-bundler'],
    'many-minutes',
    `${builds(platform)} and installs it. --no-bundler because the next step is the dev server. ${reason}`
  );
}

/**
 * Build, install and serve in one step: the build of an app without `expo-dev-client`.
 *
 * That app cannot be moved to another dev server after launch: the Expo CLI compiles the bundler
 * port into it, and with `--no-bundler` that port is 8081, whatever serves there. So this step
 * serves on the port `dev` gives it, and the build is recorded when it ends (llp/0004 Risk 9).
 */
export function buildAndServeStep(platform: NativePlatform, reason: string): PlanStep {
  return localStep(
    'run',
    ['expo', `run:${platform}`],
    'many-minutes',
    `${builds(platform)}, installs it, and starts the dev server. ${reason}`
  );
}

/**
 * Put an existing development build on the device, without building and without a bundler.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §A current build is not an installed app
 *
 * `expo run:<platform> --no-bundler`, which is the same command `smoke` installs a development
 * build with (`src/device/installDevBuild.ts`) — the Expo CLI already owns "compile what is
 * missing, reusing the toolchain's cache, then install and launch", and llp/0001 constraint 4 says
 * to invoke that rather than reimplement it. `--no-bundler`: the dev server is the step after this
 * one, and a second Metro would be a second answer to which bundle the app is running.
 *
 * **`a-minute`, and the reason says why it might not be.** This step is only ever planned when the
 * fingerprint matches the recorded build, so the compiler has nothing to do and Xcode or Gradle
 * answers out of its cache. That cache is not the fingerprint's to promise: it lives outside the
 * project, and a machine that cleaned it — or never had it, because the recorded build was made on
 * another one — compiles from scratch here. Naming the cheap case and stating what makes it cheap
 * is honest in a way that either time class alone is not.
 */
export function installStep(platform: NativePlatform): PlanStep {
  return localStep(
    'install',
    // `dev` pins this step to the bound device with `--device` before the plan is emitted
    // (`src/dev/forwardedArgs.ts` §withDevice): the plan approved is the plan run.
    ['expo', `run:${platform}`, '--no-bundler'],
    'a-minute',
    `Installs the existing ${platform} development build on the device and launches it. The project fingerprint matches the recorded build, so there is nothing to compile and this reuses what ${platform === 'ios' ? 'Xcode' : 'Gradle'} already built — a machine whose build cache is cold compiles first, which takes minutes. --no-bundler because the next step is the dev server.`
  );
}

function builds(platform: NativePlatform): string {
  return `Builds the ${platform} app ${LOCAL_WHERE} (a local build, which needs ${localRequirement(platform)})`;
}

function localStep(
  id: string,
  argv: string[],
  timeClass: PlanStep['timeClass'],
  reason: string
): PlanStep {
  return { id, argv, timeClass, reason, runsOn: 'local' };
}
