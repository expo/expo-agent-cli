// @ref llp/0009-smart-followups.rfc.md §Examples per command — `install`.
// A mismatch the command detected is attached as the correction, instead of failing later on a
// device.

import { restartCommand } from '../dev/runPhase';
import { PROGRAM_PREFIX } from '../programName';
import { devCommand, hostPlatform } from '../smoke/suggest';
import type { InstallImpactReport } from '../project/types';
import { capFollowUps, type FollowUp } from './types';

/** Actions of the impact classifier that mean the installed app cannot load the new code. */
const REBUILD_ACTIONS: InstallImpactReport['action'][] = ['prebuild-and-build', 'native-sync'];

export interface InstallFollowUpInput {
  /** What the impact classifier said about each package that was installed. */
  reports: InstallImpactReport[];
  /** Packages of this install that ship an agent skill. */
  packagesWithSkills: string[];
  /** This project has a managed Metro server in its serving phase. */
  metroRunning?: boolean;
}

/**
 * What to do after an install: rebuild or reload, and read the skill of what was installed.
 *
 * The rebuild warning covers both ways the running app can be unable to load a native module: a
 * project targeting Expo Go, which has no build of its own, and a development build made before
 * the module existed. Either way the answer is the same command.
 */
export function buildInstallFollowUps({
  reports,
  packagesWithSkills,
  metroRunning,
}: InstallFollowUpInput): FollowUp[] {
  const followups: FollowUp[] = [];
  const rebuild = reports.filter((report) => REBUILD_ACTIONS.includes(report.action));

  if (metroRunning && !rebuild.length) {
    followups.push({
      id: 'dev-stop',
      command: `${PROGRAM_PREFIX} dev:stop`,
      why: 'If this install changed dependencies, restart Metro before checking the app. Stop it, then repeat the original dev or start command.',
    });
  }

  if (!reports.length) {
    return followups;
  }

  if (rebuild.length) {
    const command = devCommand(hostPlatform());
    followups.push({
      id: 'dev',
      command: metroRunning ? restartCommand(command) : command,
      why: rebuildReason(rebuild),
    });
  } else if (!metroRunning) {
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
      why: 'For web, add wasm to Metro resolver.assetExts and serve COEP and COOP headers for SharedArrayBuffer. Restart Metro after changing its config. See https://docs.expo.dev/versions/latest/sdk/sqlite/#web-setup.',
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
 * A native package can only reach this rung by being bundled into the runtime the project targets
 * (`resolveAction`: `expoGoBundled && targetsExpoGo`), so Expo Go can be named rather than hedged.
 * A set that mixes both kinds says only what is true of the set.
 */
function reloadReason(reports: InstallImpactReport[]): string {
  const bundled = reports.filter((report) => report.impact !== 'js-only');
  if (!bundled.length) {
    return 'Only JavaScript changed, so reloading the app is enough to pick the package up — no rebuild.';
  }
  const names = bundled.map((report) => report.packageName).join(', ');
  const carried = `Expo Go already carries ${names}, so no rebuild is needed for it`;
  return bundled.length === reports.length
    ? `${carried}: reloading the app is enough to pick it up. A project that builds its own runtime would need a new build.`
    : `${carried}, and the rest changed JavaScript only: reloading the app is enough to pick the packages up.`;
}

/**
 * Why a build is owed, in the words of what each package's own report found. A native module adds
 * code the running app lacks; a config plugin adds none of its own and changes the native project
 * at prebuild. A bare project (`native-sync`) keeps its native directories, and `dev` does not
 * prebuild them, so its plugin clause says the change waits for prebuild.
 */
function rebuildReason(rebuild: InstallImpactReport[]): string {
  const namesOf = (impact: InstallImpactReport['impact']) =>
    rebuild.filter((report) => report.impact === impact).map((report) => report.packageName);
  const native = namesOf('native-module');
  const plugins = namesOf('config-plugin');
  const bare = rebuild.every((report) => report.action === 'native-sync');

  const clauses: string[] = [];
  if (native.length) {
    const ships = native.length === 1 ? 'ships' : 'ship';
    clauses.push(
      `${native.join(', ')} ${ships} native code that the app running now does not have`
    );
  }
  if (plugins.length) {
    const ships = plugins.length === 1 ? 'ships a config plugin' : 'ship config plugins';
    const changes = plugins.length === 1 ? 'changes' : 'change';
    clauses.push(
      bare
        ? `${plugins.join(', ')} ${ships}, which ${changes} the checked-in native project only when prebuild runs`
        : `${plugins.join(', ')} ${ships} that ${changes} the native project at prebuild`
    );
  }
  return `${clauses.join(', and ')}: this plans and makes a new development build.`;
}
