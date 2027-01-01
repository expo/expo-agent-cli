// @ref llp/0011-impact-and-freshness.rfc.md §The classifier reads `reasons`
// The pure core of `@expo/agent-cli impact`: a fingerprint diff in, a class out. No I/O, no subprocess,
// no network — which is what makes the vocabulary testable exhaustively and what keeps the answer
// the same whether it came from the local CLI or from EAS.

import {
  diffItemMovesHash,
  diffItemSource,
  type FingerprintDiffItem,
  type FingerprintSource,
} from '../project/fingerprint';
import type { NativePlatform } from '../plan/types';
import type { ChangedSource, ChangeKind, ImpactClass } from './types';
import { IMPACT_CLASS_ORDER, isStrongerClass } from './types';

/**
 * The `reasons` vocabulary of `@expo/fingerprint`, and what each one costs.
 *
 * Read out of the sourcer, not out of the documentation [observed — `@expo/fingerprint` 0.20.9,
 * `src/sourcer/{Expo,Bare,PatchPackage,Packages}.ts`, 2026-08-24]. Three values that a design
 * document listed as reasons are not: `expoAutolinkingConfig:ios|android` is a source `id`,
 * `rncoreAutolinkingConfig*` is a `contentsId`, and `expoConfigExternalFile:contentsOnly` is an
 * `overrideHashKey`. The sources carrying them have ordinary autolinking reasons, which is why the
 * real diff of an added native module classifies correctly without any of the three.
 *
 * Everything in this table is `needs-native-build`, and that is not a table that lost its nuance:
 * a fingerprint source *is* the native surface, so a source that moved means the binary differs.
 * What varies is the {@link ChangeKind}, which is what decides the follow-up command — a prebuild
 * and a build for an autolinked module, only a new cloud build for an `eas.json` edit.
 */
export const REASON_KINDS: { [reason: string]: ChangeKind } = {
  // A native module entered, left, or changed inside the autolinked surface.
  expoAutolinkingIos: 'native-module',
  expoAutolinkingAndroid: 'native-module',
  rncoreAutolinking: 'native-module',
  rncoreAutolinkingIos: 'native-module',
  rncoreAutolinkingAndroid: 'native-module',
  // A checked-in native project, or the ignore file that decides what of it is hashed.
  bareNativeDir: 'native-project',
  bareGitIgnore: 'native-project',
  // Something that writes native code at prebuild time.
  expoConfigPlugins: 'config-plugin',
  expoCNGPatches: 'config-plugin',
  patchPackage: 'config-plugin',
  // The app config itself, or a file it points at (an icon, a `google-services.json`).
  expoConfig: 'app-config',
  expoConfigExternalFile: 'app-config',
  // How the cloud build is configured: `eas.json` and `.easignore`.
  easBuild: 'build-config',
  // `package.json` `scripts`, which EAS Build runs around the build.
  'packageJson:scripts': 'build-scripts',
};

/**
 * The prefix families, for reasons that carry a value.
 *
 * `package:<name>` is one source per pinned package [observed — `sourcer/Packages.ts`;
 * `package:react-native` is in every real fingerprint], and a `packageJson:scripts` reason is
 * spelled with a colon too. Matching on the prefix is what keeps a new member of either family
 * from falling through to `unknown`.
 */
const REASON_PREFIX_KINDS: { prefix: string; kind: ChangeKind }[] = [
  { prefix: 'package:', kind: 'native-module' },
  { prefix: 'packageJson:', kind: 'build-scripts' },
  { prefix: 'expoAutolinking', kind: 'native-module' },
  { prefix: 'rncoreAutolinking', kind: 'native-module' },
  { prefix: 'expoConfig', kind: 'app-config' },
];

/** The reasons of a source that one platform alone is built from. `bareNativeDir` has it in the path. */
const REASON_PLATFORMS: { [reason: string]: NativePlatform } = {
  expoAutolinkingIos: 'ios',
  expoAutolinkingAndroid: 'android',
  rncoreAutolinkingIos: 'ios',
  rncoreAutolinkingAndroid: 'android',
};

/**
 * The sources that the app of `platform` is built from: the ones that `fingerprint:generate
 * --platform` lists. A source with one reason that names no platform is in both.
 */
export function sourcesOfPlatform(
  sources: FingerprintSource[],
  platform: NativePlatform
): FingerprintSource[] {
  const other = platform === 'ios' ? 'android' : 'ios';
  return sources.filter(
    ({ reasons, filePath }) =>
      !reasons?.length ||
      reasons.some(
        (reason) => (reason === 'bareNativeDir' ? filePath : REASON_PLATFORMS[reason]) !== other
      )
  );
}

/**
 * Whether a change of this kind means the native project has to be **generated** again.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Decision table
 *
 * The second question hiding inside `needs-native-build`. Every kind below moved the fingerprint,
 * so every one of them needs the app compiled again — but only some of them change what `prebuild`
 * would *write*, and a prebuild that regenerates an identical native project is a minute spent to
 * produce the file that was already there.
 *
 * The split is the one {@link describeKind} already states in prose, read off the same table rather
 * than invented beside it: a config plugin "writes different native code", an app config change
 * "reaches the native project", and an `eas.json` edit "moves the fingerprint without changing
 * generated native code, so a cloud build is enough and prebuild is not needed".
 *
 * `native-project` is false for a reason that is not thrift: those are the checked-in `ios/` and
 * `android/` directories, and prebuild would *overwrite* the thing that changed. The bare rows of
 * the decision table have never prebuilt, and this keeps that true when the answer comes from here.
 *
 * `unknown` is true, on the same conservative reading that makes its class `needs-native-build`:
 * a source this CLI cannot name might well be one prebuild owns, and an unnecessary prebuild costs
 * a minute where a skipped one costs a build that does not contain the change.
 *
 * **`native-module` is the one row with a second question behind it**, and
 * {@link sourceNeedsPrebuild} is where that question is asked. The value here is the conservative
 * half of its answer, so a caller that reads the kind alone still over-plans rather than under.
 */
export const KIND_NEEDS_PREBUILD: Record<ChangeKind, boolean> = {
  'native-module': true,
  'native-project': false,
  'config-plugin': true,
  'app-config': true,
  'build-config': false,
  'build-scripts': false,
  unknown: true,
};

/**
 * Whether one changed source means the native project has to be **generated** again.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §Decision table
 *
 * The kind decides it, with one exception, and the exception is the ordinary case: **an autolinked
 * module that entered or left `node_modules` does not change what prebuild would write.** What
 * prebuild writes is a function of three things — the template, the app config, and the config
 * plugins the app config applies — and a new dependency is none of them. A package that does need
 * generated code ships a config plugin and is named in the app config to apply it, and both of
 * those move sources of their own (`config-plugin`, `app-config`), which are `true` in the table
 * above. So the module rows can be honest without anything else having to be conservative.
 *
 * The linking still happens; it happens **later, and dynamically**, which is the other half of why
 * skipping the prebuild is safe. On iOS `expo run:ios` runs `pod install` when the dependency list
 * has moved [reference — `@expo/cli` 57.0.22, `src/run/ios/runIosAsync` → `maybePromptToSyncPods`
 * → `hasPackageJsonDependencyListChanged`; `install` defaults to true and only `--no-install`
 * clears it]. On Android the generated `settings.gradle` calls `expoAutolinking.useExpoModules()`
 * and `autolinkLibrariesFromCommand(...)`, both of which resolve at Gradle **configure** time
 * [reference — `expo-template-bare-minimum`, `android/settings.gradle`]. Neither reads a file
 * prebuild would have rewritten. And a project whose `ios/` is simply not there — a fresh clone,
 * since prebuild's output is gitignored — is prebuilt by `expo run:*` itself, so this decision
 * cannot leave a run with no native project to build.
 *
 * **`changed` is the shape this does not skip**, and that is the SDK upgrade. Bumping Expo moves
 * every autolinked module's contents at once *and* the prebuild template travels with the SDK, so
 * the generated project really is different and regenerating it is the point. Telling the two apart
 * by the operation is what makes the cheap answer available without giving up the expensive one.
 */
export function sourceNeedsPrebuild(source: ChangedSource): boolean {
  if (source.kind === 'native-module' && source.op !== 'changed') {
    return namesTemplatePackage(source);
  }
  return KIND_NEEDS_PREBUILD[source.kind];
}

/**
 * The packages whose version chooses what `prebuild` writes.
 *
 * @ref llp/0004-smart-start-and-project-state.rfc.md §A stale build is two questions
 *
 * One entry, and it is the SDK [asked — Kudo, 2026-09-07]. `expo prebuild` generates the native
 * project from `expo-template-bare-minimum` at the version the installed `expo` selects, so the
 * `expo` package is the one dependency whose own movement changes the output rather than only the
 * inputs — the exception to everything {@link sourceNeedsPrebuild} says about a dependency.
 *
 * `react-native` is deliberately **not** here. Its version is pinned by the template rather than
 * the other way round, so a bump of it alone does not change what prebuild writes, and a bump that
 * comes with an SDK upgrade is already covered by the `expo` row beside it.
 *
 * This is belt and braces rather than a hole being closed: an SDK upgrade moves this package's
 * *contents*, which is a `changed` operation and needs no exception, and a hash that moved with no
 * source to explain it is undecided, which prebuilds too. What the rule buys is that the guarantee
 * stops depending on how the fingerprint happens to represent the upgrade.
 */
const TEMPLATE_PACKAGES = ['expo'];

/**
 * Whether a changed source is one of {@link TEMPLATE_PACKAGES}.
 *
 * Three shapes, because {@link sourceLabel} produces three and the fingerprint uses all of them: a
 * module directory (`node_modules/expo`, and `node_modules\expo` on Windows, where the sourcer
 * builds it with `path.relative`), a pinned-package id (`package:expo`), and a bare package name
 * with an optional version. Matching on whole path segments rather than on a prefix is what keeps
 * `node_modules/expo-observe` — the very package this split was asked for — from reading as the SDK.
 */
function namesTemplatePackage({ path }: ChangedSource): boolean {
  if (path == null) {
    return false;
  }
  const segments = path.split(/[\\/]/);
  const afterModules = segments.lastIndexOf('node_modules');
  const name =
    afterModules >= 0
      ? segments.slice(afterModules + 1).join('/')
      : path.startsWith('package:')
        ? path.slice('package:'.length)
        : (path.split('@')[0] ?? path);
  return TEMPLATE_PACKAGES.includes(name);
}

/** What every {@link ChangeKind} costs. */
export const KIND_CLASSES: Record<ChangeKind, ImpactClass> = {
  'native-module': 'needs-native-build',
  'native-project': 'needs-native-build',
  'config-plugin': 'needs-native-build',
  'app-config': 'needs-native-build',
  'build-config': 'needs-native-build',
  'build-scripts': 'needs-native-build',
  // A source this CLI has never heard of still moved the hash, and the hash is the native surface.
  // Reporting it as free would be the one answer a caller cannot recover from; `unknown` is the
  // honest name for it and the class is the conservative one.
  unknown: 'needs-native-build',
};

/**
 * What one `reasons` list means.
 *
 * The strongest reason wins, and where two are equally strong the first exact match does, so a
 * source carrying both `expoAutolinkingIos` and `rncoreAutolinkingIos` (real: a module both
 * autolinkers see) reports one kind rather than two.
 */
export function classifyReasons(reasons: string[]): ChangeKind {
  for (const reason of reasons) {
    const kind = REASON_KINDS[reason];
    if (kind) {
      return kind;
    }
  }
  for (const reason of reasons) {
    const match = REASON_PREFIX_KINDS.find((entry) => reason.startsWith(entry.prefix));
    if (match) {
      return match.kind;
    }
  }
  return 'unknown';
}

/** The identifier of a source, whichever of the four shapes it is. */
export function sourceLabel(source: FingerprintSource): string | null {
  if (typeof source.filePath === 'string' && source.filePath) {
    return source.filePath;
  }
  if (typeof source.id === 'string' && source.id) {
    return source.id;
  }
  if (typeof source.name === 'string' && source.name) {
    return source.version ? `${source.name}@${source.version}` : source.name;
  }
  return null;
}

/** What one diff item is, in this command's terms. */
export function classifyDiffItem(item: FingerprintDiffItem): ChangedSource {
  const source = diffItemSource(item);
  const reasons = Array.isArray(source.reasons) ? source.reasons.filter(isNonEmptyString) : [];
  const kind = classifyReasons(reasons);
  return {
    op: item.op,
    type: typeof source.type === 'string' ? source.type : null,
    path: sourceLabel(source),
    reasons,
    kind,
    class: KIND_CLASSES[kind],
  };
}

/**
 * The order that a report names the changes in. A new module also moves the app config and files such
 * as `.gitignore`, so the module comes first.
 */
const CAUSE_ORDER: ChangeKind[] = [
  'native-module',
  'config-plugin',
  'app-config',
  'native-project',
  'unknown',
  'build-config',
  'build-scripts',
];

/** The result of classifying a whole diff. */
export interface DiffClassification {
  /** The strongest class any item contributed, or `js-only` for an empty diff. */
  class: ImpactClass;
  changedSources: ChangedSource[];
  /** One sentence per distinct kind found, in {@link CAUSE_ORDER}. */
  reasons: string[];
}

/**
 * Classify a whole fingerprint diff.
 *
 * **The strongest class wins.** A diff holding one autolinked module and forty config-file edits
 * needs a native build, and reporting the majority answer would report the cheap one.
 *
 * An empty diff is `js-only` here, and that is not the final answer: the fingerprint did not move,
 * so whatever changed is outside the native surface, and {@link classifyChangedFiles} is what
 * splits "Fast Refresh picks it up" from "restart Metro".
 */
export function classifyFingerprintDiff(items: FingerprintDiffItem[]): DiffClassification {
  const changedSources = items
    .filter(diffItemMovesHash)
    .map(classifyDiffItem)
    .sort((a, b) => CAUSE_ORDER.indexOf(a.kind) - CAUSE_ORDER.indexOf(b.kind));

  let impactClass: ImpactClass = IMPACT_CLASS_ORDER[0]!;
  for (const source of changedSources) {
    if (isStrongerClass(source.class, impactClass)) {
      impactClass = source.class;
    }
  }

  return { class: impactClass, changedSources, reasons: describeChanges(changedSources) };
}

/** One sentence per kind, in the order of `sources`, naming what carried it. */
function describeChanges(sources: ChangedSource[]): string[] {
  const byKind = new Map<ChangeKind, ChangedSource[]>();
  for (const source of sources) {
    const existing = byKind.get(source.kind);
    if (existing) {
      existing.push(source);
    } else {
      byKind.set(source.kind, [source]);
    }
  }

  return [...byKind].map(([kind, entries]) => describeKind(kind, entries));
}

/** How many names to list before a sentence stops being readable. */
const MAX_NAMED = 3;

function describeKind(kind: ChangeKind, sources: ChangedSource[]): string {
  const names = sources.map((source) => source.path).filter(isNonEmptyString);
  const named = names.slice(0, MAX_NAMED).join(', ');
  const rest = names.length > MAX_NAMED ? ` and ${names.length - MAX_NAMED} more` : '';
  const list = named ? ` (${named}${rest})` : '';
  const count = sources.length === 1 ? 'one source' : `${sources.length} sources`;

  switch (kind) {
    case 'native-module':
      return `the autolinked native modules changed${list}, so the app binary no longer contains what the JavaScript expects`;
    case 'native-project':
      return `the checked-in native project changed${list}, so it has to be compiled again`;
    case 'config-plugin':
      return `a config plugin or native patch changed${list}, so prebuild writes different native code`;
    case 'app-config':
      return `the app config changed${list} in a way that reaches the native project`;
    case 'build-config':
      return `the build configuration changed${list}; this moves the fingerprint without changing generated native code, so a cloud build is enough and prebuild is not needed`;
    case 'build-scripts':
      return `the package.json scripts changed${list}, which EAS Build runs around the build; no native code changed`;
    case 'unknown':
      return `${count} of the native fingerprint changed that this CLI has no name for${list}; treated as needing a build, which is the conservative reading`;
  }
}

/**
 * Files that are outside the Metro graph, so a change to them needs Metro restarted.
 *
 * These are the ones a running dev server read *once*, at start-up: its own configuration, the
 * transform's, and the environment. Fast Refresh cannot pick up a change to how the bundle is
 * built, because the bundle is what Fast Refresh works through.
 */
const DEV_CLIENT_COMPATIBLE_PATTERNS: RegExp[] = [
  /(^|\/)metro\.config\.(js|cjs|mjs|ts)$/,
  /(^|\/)babel\.config\.(js|cjs|mjs|ts)$/,
  /(^|\/)\.babelrc(\.[a-z]+)?$/,
  /(^|\/)\.env(\..+)?$/,
  /(^|\/)tsconfig(\..+)?\.json$/,
  /(^|\/)package\.json$/,
  /(^|\/)package-lock\.json$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)bun\.lock(b)?$/,
];

/** Files that are the app config, counted separately in the report. */
const CONFIG_PATTERNS: RegExp[] = [
  /(^|\/)app\.config\.(js|cjs|mjs|ts)$/,
  /(^|\/)app\.json$/,
  /(^|\/)eas\.json$/,
  /(^|\/)\.easignore$/,
];

/** Files inside a native project directory. */
const NATIVE_PATTERNS: RegExp[] = [/^(ios|android)\//, /(^|\/)(ios|android)\//];

/** The file-level answer for a change the fingerprint did not see. */
export interface FileClassification {
  class: ImpactClass;
  counts: { total: number; native: number; js: number; config: number };
  reasons: string[];
}

/**
 * Classify a list of changed paths, for the case where the fingerprint did not move.
 *
 * The fingerprint has already said the native surface is unchanged, so nothing here can reach
 * `needs-native-build` — a file under `ios/` that the fingerprint did not react to is one the
 * preset ignores, and saying otherwise would contradict the stronger evidence. The split this
 * makes is the one the fingerprint cannot: a file the running dev server read *once* means Metro
 * has to be restarted, and everything else is picked up by Fast Refresh.
 */
export function classifyChangedFiles(paths: string[]): FileClassification {
  const normalized = paths.map((value) => value.replace(/\\/g, '/')).filter(isNonEmptyString);
  const restarts = normalized.filter((file) =>
    DEV_CLIENT_COMPATIBLE_PATTERNS.some((pattern) => pattern.test(file))
  );
  const config = normalized.filter((file) => CONFIG_PATTERNS.some((pattern) => pattern.test(file)));
  const native = normalized.filter((file) => NATIVE_PATTERNS.some((pattern) => pattern.test(file)));

  const impactClass: ImpactClass = restarts.length ? 'dev-client-compatible' : 'js-only';
  const reasons: string[] = [];
  if (restarts.length) {
    const named = restarts.slice(0, MAX_NAMED).join(', ');
    const rest = restarts.length > MAX_NAMED ? ` and ${restarts.length - MAX_NAMED} more` : '';
    reasons.push(
      `${named}${rest} is read once when the dev server starts, so Metro has to be restarted for the change to take effect; the installed app itself is still the right one`
    );
  } else if (normalized.length) {
    reasons.push(
      `the native fingerprint is unchanged and every changed file is inside the JavaScript bundle, so Fast Refresh picks this up with nothing restarted`
    );
  }

  return {
    class: impactClass,
    counts: {
      total: normalized.length,
      native: native.length,
      config: config.length,
      // Everything that is not a native file and not a config file. The three do not partition —
      // a `package.json` is counted as JavaScript and as a restart trigger — so `js` is defined by
      // subtraction rather than by a pattern nobody could keep complete.
      js: normalized.filter(
        (file) =>
          !NATIVE_PATTERNS.some((pattern) => pattern.test(file)) &&
          !CONFIG_PATTERNS.some((pattern) => pattern.test(file))
      ).length,
    },
    reasons,
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
