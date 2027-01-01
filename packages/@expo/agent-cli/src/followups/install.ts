// @ref llp/0009-smart-followups.rfc.md §Examples per command — `install`.
// A mismatch the command detected is attached as the correction, instead of failing later on a
// device.

import { restartCommand } from '../dev/runPhase';
import { PROGRAM_PREFIX } from '../programName';
import { parsePackageName } from '../project/nodeModules';
import { devCommand, hostPlatform } from '../smoke/suggest';
import type { InstallImpactReport } from '../project/types';
import { shellLine } from '../utils/shellLine';
import { capFollowUps, type FollowUp } from './types';

export interface InstallFollowUpInput {
  /** What the impact classifier said about each package that was installed. */
  reports: InstallImpactReport[];
  /** Packages of this install that ship an agent skill. */
  packagesWithSkills: string[];
  /** This project has a managed Metro server in its serving phase. */
  metroRunning?: boolean;
}

/**
 * What to do after an install: add a missing peer, get a build or reload, and read the skill of what
 * was installed.
 *
 * `dev` is the answer each time the running app cannot load what was installed: a project that
 * targets Expo Go and has no build of its own, a development build made before the module existed,
 * and the Expo Go of another SDK.
 */
export function buildInstallFollowUps({
  reports,
  packagesWithSkills,
  metroRunning,
}: InstallFollowUpInput): FollowUp[] {
  const followups: FollowUp[] = [];
  const rebuild = reports.filter((report) => report.action === 'native-build');
  const needsDev = reports.some(({ action }) => action !== 'reload');

  if (metroRunning && !needsDev) {
    followups.push({
      id: 'dev-stop',
      command: `${PROGRAM_PREFIX} dev:stop`,
      why: 'If this install changed dependencies, restart Metro before checking the app. Stop it, then repeat the original dev or start command.',
    });
  }

  if (!reports.length) {
    return followups;
  }

  const needing = reports.filter((report) => report.missingPeers.length);
  if (needing.length) {
    const peers = new Map(
      needing.flatMap((report) => report.missingPeers.map((spec) => [parsePackageName(spec), spec]))
    );
    const flags = needing.every((report) => report.isDev) ? ['--dev'] : [];
    followups.push({
      id: 'install-peers',
      command: `${PROGRAM_PREFIX} ${shellLine(['install', ...flags, ...peers.values()])}`,
      why: `Required by ${needing.map((report) => report.packageName).join(', ')}, and not in package.json. The app or a tool can fail without it.`,
    });
  }

  if (needsDev) {
    const host = hostPlatform();
    const platforms = rebuild.flatMap((report) => report.platforms);
    // A module can be for one platform only, and a build for the other one does not have it.
    const command = devCommand(platforms.includes(host) ? host : (platforms[0] ?? host));
    followups.push({
      id: 'dev',
      command: metroRunning ? restartCommand(command) : command,
      why: rebuild.length
        ? `The app needs a build with ${rebuild.map((report) => report.packageName).join(', ')}. This finds one or makes it.`
        : 'Each SDK has its own Expo Go. This opens the app in the one for the installed SDK.',
    });
  } else if (!metroRunning && !needing.length) {
    // A missing peer can need a build, and the report of its install says so.
    // The command named here used to be `runtime:errors`, which reloads nothing — so the sentence
    // said "reloading the app is enough" and then handed over a command that only watches one
    // [observed — friction run 3, F31]. `reload` is the step the sentence describes, and its own
    // follow-ups lead to the error window afterwards.
    followups.push({
      id: 'reload-app',
      command: `${PROGRAM_PREFIX} runtime:reload`,
      why: reloadReason(reports),
    });
  }

  if (reports.some((report) => report.packageName === 'expo-sqlite')) {
    followups.push({
      id: 'sqlite-web-metro',
      command: `${PROGRAM_PREFIX} smoke --web`,
      why: 'If this app runs on web, expo-sqlite needs a Metro config for its .wasm file and response headers: https://docs.expo.dev/versions/latest/sdk/sqlite/#web-setup. This checks the result.',
    });
  }

  if (packagesWithSkills.length === 1) {
    followups.push({
      id: 'skills-show',
      command: `${PROGRAM_PREFIX} skills:show ${packagesWithSkills[0]}`,
      why: `${packagesWithSkills[0]} ships an agent skill: read it before writing code against the package.`,
    });
  } else if (packagesWithSkills.length > 1) {
    followups.push({
      id: 'skills-list',
      command: `${PROGRAM_PREFIX} skills:list`,
      why: `${packagesWithSkills.length} of the installed packages ship agent skills: read them before writing code against the packages.`,
    });
  }

  // Last, so the cap decides (llp/0009 §Where the typecheck rung goes). A package that ships a
  // skill has something to read *before* the code against it is written, and this checks code that
  // is not written yet; a package that ships none leaves the third slot to the rung that says
  // whether the code compiles against the types the new package brought with it.
  followups.push({
    id: 'typecheck',
    command: `${PROGRAM_PREFIX} typecheck`,
    why: 'A new package brings its own types with it: this is the gate that sees a call that does not match them, which neither the bundler nor the running app reports.',
  });

  return capFollowUps(followups);
}

/**
 * Why a reload is enough, in the words of what the classifier actually found.
 *
 * There are two reasons and they are not the same claim (F134, live wave 31). `install
 * expo-haptics` used to answer "Only JavaScript changed" beside its own `impact: "native-module"`
 * and `ships an ios/ directory` — a contradiction inside one object, and the wrong half is the
 * sentence: the package ships native code, and what makes the reload enough is that **Expo Go
 * already carries it**. That reason stops holding the moment the project builds a runtime of its
 * own, which is what an agent needs to know and what the shorter sentence hid.
 *
 * A native package reaches this rung only in a project that runs in Expo Go, so Expo Go can be named
 * rather than hedged.
 * A set that mixes both kinds says only what is true of the set.
 */
function reloadReason(reports: InstallImpactReport[]): string {
  const bundled = reports.filter((report) => report.impact === 'native-module');
  if (!bundled.length) {
    return 'This install added no native code, so it needs no new build: reload the app to pick the package up.';
  }
  const names = bundled.map((report) => report.packageName).join(', ');
  const carried = `Expo Go already carries ${names}, so no rebuild is needed for it`;
  return bundled.length === reports.length
    ? `${carried}: reloading the app is enough to pick it up. A project that builds its own runtime would need a new build.`
    : `${carried}, and the rest changed JavaScript only: reloading the app is enough to pick the packages up.`;
}
