// @ref llp/0010-agent-conventions.rfc.md §The fourth: `typecheck`
// The declarations that the Expo CLI generates for typed routes: `expo-env.d.ts` and
// `.expo/types/router.d.ts`. Git ignores both, so a fresh worktree has neither, and a route added
// while no dev server runs is not in them.

import fs from 'fs';
import path from 'path';

import type { IntrospectedConfig } from '../config/effective';
import { outputTail, parseIntrospectedConfig } from '../config/introspectAsync';
import {
  declaresExpoSync,
  dependenciesNotInstalledError,
  missingDependenciesSync,
} from '../project/expoApp';
import { ensureDotExpoProjectDirectoryInitialized } from '../utils/dotExpo';
import { CommandError } from '../utils/errors';
import { spawnExpoAsync } from '../utils/expoCli';
import type { SubprocessResult } from '../utils/subprocess';
import { assertNotInterrupted } from './interrupted';

const ROUTE_TYPES = path.join('.expo', 'types', 'router.d.ts');
const EXPO_ENV = 'expo-env.d.ts';

/**
 * Bring the declarations that the compiler reads up to date, with no write to another file.
 *
 * @returns why they could not be generated, or null.
 */
export async function generateTypesAsync(tsConfigPath: string): Promise<string | null> {
  for (const appRoot of findAppsWithRouteTypesSync(tsConfigPath)) {
    const failure = await generateAppTypesAsync(appRoot);
    if (failure != null) {
      return failure;
    }
  }
  return null;
}

/**
 * The apps whose route types `tsconfig.json` names: the project itself, or the apps that the
 * `tsconfig.json` of a workspace root covers.
 */
function findAppsWithRouteTypesSync(tsConfigPath: string): string[] {
  const entries = fs.readFileSync(tsConfigPath, 'utf8').matchAll(/"([^"*]*)\.expo\/types[/"]/g);
  const folders = [...entries].map(([, folder]) =>
    path.resolve(path.dirname(tsConfigPath), folder!)
  );
  return [...new Set(folders)].filter(declaresExpoSync);
}

async function generateAppTypesAsync(projectRoot: string): Promise<string | null> {
  // With no `expo` to run, the package runner would download one of another version.
  const missing = missingDependenciesSync(projectRoot);
  if (missing.includes('expo')) {
    throw dependenciesNotInstalledError(missing, 'nothing was type-checked');
  }

  const configRun = await runExpoAsync(projectRoot, ['config', '--json']);
  const config = parseIntrospectedConfig(configRun.stdout);
  if (configRun.exitCode !== 0 || !config) {
    // A config plugin whose package is missing is the usual cause.
    if (missing.length) {
      throw dependenciesNotInstalledError(missing, 'nothing was type-checked');
    }
    return failureOf(configRun);
  }

  try {
    if (!config.experiments?.typedRoutes) {
      // The compiler would read the types of the routes that the app had before.
      fs.rmSync(path.join(projectRoot, ROUTE_TYPES), { force: true });
      return null;
    }
    return await generateInScratchProjectAsync(projectRoot, config);
  } catch (error) {
    if (error instanceof CommandError) {
      throw error;
    }
    // The file system refused, for example in a read-only checkout.
    return (error as Error).message;
  }
}

/**
 * `expo customize tsconfig.json` is the documented way to generate the types without a dev server
 * [docs.expo.dev/router/reference/typed-routes, §Type generation]. It also edits `tsconfig.json`
 * and `.gitignore`, so it runs in a scratch project.
 *
 * @returns what the Expo CLI said when it wrote no types, or null.
 */
async function generateInScratchProjectAsync(
  projectRoot: string,
  config: IntrospectedConfig
): Promise<string | null> {
  const scratchRoot = fs.mkdtempSync(
    path.join(ensureDotExpoProjectDirectoryInitialized(projectRoot), 'typecheck-')
  );
  try {
    fillScratchProject(scratchRoot, projectRoot, config);
    const generated = await runExpoAsync(scratchRoot, ['customize', 'tsconfig.json']);
    // The file and not the exit code: the Expo CLI can exit with 0 after an error.
    if (!fs.existsSync(path.join(scratchRoot, ROUTE_TYPES))) {
      return failureOf(generated);
    }
    fs.mkdirSync(path.join(projectRoot, path.dirname(ROUTE_TYPES)), { recursive: true });
    fs.renameSync(path.join(scratchRoot, ROUTE_TYPES), path.join(projectRoot, ROUTE_TYPES));
    // Its content is always the same, and a project can have its own copy in git.
    if (!fs.existsSync(path.join(projectRoot, EXPO_ENV))) {
      fs.renameSync(path.join(scratchRoot, EXPO_ENV), path.join(projectRoot, EXPO_ENV));
    }
    return null;
  } finally {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  }
}

/**
 * Make a folder in `.expo` the same project for the type generation: the evaluated app config, and
 * links to the folders, because the Expo CLI reads the names of the route files. It finds the
 * installed packages in the folders above.
 */
function fillScratchProject(
  scratchRoot: string,
  projectRoot: string,
  config: IntrospectedConfig
): void {
  const { sdkVersion, experiments, extra } = config;
  const router = { ...extra?.router };
  if (router.root) {
    // An absolute root is not in the scratch project.
    router.root = path.relative(projectRoot, path.resolve(projectRoot, router.root));
  }
  const files = {
    'package.json': {},
    'tsconfig.json': {},
    // No plugins: the config has their result, and they can read files that are not linked.
    'app.json': { expo: { sdkVersion, experiments, extra: { router } } },
  };
  for (const [name, contents] of Object.entries(files)) {
    fs.writeFileSync(path.join(scratchRoot, name), JSON.stringify(contents));
  }
  for (const name of fs.readdirSync(projectRoot)) {
    const target = path.join(projectRoot, name);
    if (
      !name.startsWith('.') &&
      name !== 'node_modules' &&
      fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()
    ) {
      // Windows needs no extra permission for a junction. Other platforms ignore the type.
      fs.symlinkSync(target, path.join(scratchRoot, name), 'junction');
    }
  }
}

async function runExpoAsync(cwd: string, args: string[]): Promise<SubprocessResult> {
  const { result } = await spawnExpoAsync(cwd, args, {
    // An app config can read `CI`, and the types must be the ones that a dev server writes.
    ci: false,
    // Without this, `customize` also installs a missing `typescript` or `@types/react`.
    env: { EXPO_NO_TYPESCRIPT_SETUP: '1' },
  });
  assertNotInterrupted(result);
  return result;
}

function failureOf({ spawnError, stdout, stderr, exitCode }: SubprocessResult): string {
  return spawnError?.message ?? (outputTail(`${stdout}${stderr}`) || `it exited with ${exitCode}`);
}
