// @ref llp/0004-smart-start-and-project-state.rfc.md §Status
// The human half of the status contract: one labelled line per section, like `git status` short
// prose. Agents read the `--json` report or the `cli:status` event instead.

import chalk from 'chalk';

import type { ChangedSource, ImpactClass, OtaSafety } from '../impact/types';
import type { PlanBuildLocation } from '../toolchain/types';
import { formatAge } from '../utils/age';
import { renderForInvoker } from '../utils/invoker';
import type {
  AssertStatus,
  AuthStatus,
  BuildsStatus,
  DevServerStatus,
  FreshnessImpact,
  PlatformFreshness,
  ExpoGoStatus,
  FreshnessStatus,
  InstalledStatus,
  LocalDeviceStatus,
  NextActionStatus,
  ProjectStatus,
  SkillsStatus,
  StatusReport,
  StatusSectionName,
} from './types';
import { devicesDisabled } from '../deviceBinding';
import { easCommandPrefix } from '../utils/easCli';
import { NO_APP } from '../plan/noApp';

/** Width of the label column, matching the other commands. */
const LABEL_WIDTH = 12;

/** Separates the facts inside one line. */
const SEPARATOR = ' · ';

/** How much of an error message fits on a status line. The rest is in `--json`. */
const ERROR_MAX_LENGTH = 100;

/** Render the report as one line per section. */
export function formatStatusReport(report: StatusReport): string {
  return [
    row(
      'project',
      report.project,
      (project) => projectLine(project, report.probe),
      report,
      'project'
    ),
    row('expo go', report.expoGo, expoGoLine, report, 'expoGo'),
    row('freshness', report.freshness, freshnessLine, report, 'freshness'),
    // @ref llp/0004-smart-start-and-project-state.rfc.md §Status
    // What has changed since that build, and what it costs. Its own line rather than a clause on
    // `freshness`, for the reason the `build` line is its own: `stale` is a fact and this is what
    // to do about it, and a reader scanning for the second should not have to parse the first.
    // Left out when nothing was classified — the freshness line has already said why.
    ...impactLines(report),
    // @ref llp/0004-smart-start-and-project-state.rfc.md §Reported by status
    // Kept when the check failed, so the failure is printed.
    ...(report.installed || report.errors.installed
      ? [row('installed', report.installed, installedLine, report, 'installed')]
      : []),
    ...installedDetailLines(report),
    ...changeLines(report),
    // What a section could not do, even when it had something else to say.
    ...sectionNoteLines(report),
    // @ref llp/0011-impact-and-freshness.rfc.md §The build-cache lookup
    // Left off only when every platform was stopped before the call; the freshness rows already
    // carry that reason. The key is always in `--json` (llp/0006 §Output contract).
    ...(hasBuildsToReport(report)
      ? [row('eas build', report.builds, buildsLine, report, 'builds')]
      : []),
    row('dev server', report.devServer, devServerLine, report, 'devServer'),
    // Under the dev server it points at, because that is the address it was built from.
    ...(report.devServer ? openUrlLines(report.devServer) : []),
    deviceRow(report),
    ...orphanSessionLines(report),
    // @ref llp/0004-smart-start-and-project-state.rfc.md §Status
    // The one section that can have nothing to say at all. A project whose dependencies ship no
    // skills, read by somebody who has selected no agent, produced `no agent selected · no skills
    // discovered` — a line about two things that are not there, on a report whose other six lines
    // are facts about the project [observed — dogfood, 2026-08-24]. The section stays in `--json`,
    // where a key that is always present is the contract (llp/0006 §Output contract).
    ...(hasSkillsToReport(report)
      ? [row('skills', report.skills, skillsLine, report, 'skills')]
      : []),
    row('auth', report.auth, authLine, report, 'auth'),
    row('next', report.next, nextLine, report, 'next'),
    // @ref llp/0015-backend-selection-and-config.rfc.md §What `status` reports
    // Only when the next plan contains a build, because only then is there a place for it to run.
    // Its own line rather than a clause on `next`: where the build happens decides what the caller
    // needs — a toolchain here, or an account and a queue — and that is not a detail of a command
    // name. On a host that cannot build for the target platform, this is the line that says the
    // next build is a cloud one, before anybody waits many minutes to find out.
    ...(report.next?.buildLocation
      ? [`${chalk.dim('build'.padEnd(LABEL_WIDTH))}${buildLine(report.next.buildLocation)}`]
      : []),
    // @ref llp/0004-smart-start-and-project-state.rfc.md §Status
    // Last, because it is a judgment on everything above it, and only when one was asked for.
    ...(report.assertion ? ['', assertLine(report.assertion)] : []),
  ].join('\n');
}

/** How many changed sources are listed before the rest become a count. */
const MAX_LISTED_SOURCES = 8;

/**
 * The `--assert` verdict, and the reason behind it.
 *
 * Three colors for three outcomes rather than two, because the middle one is a different problem
 * with a different fix: red is "the change costs more than you said", yellow is "nothing was
 * measured, so there was nothing to gate on".
 */
function assertLine(assertion: AssertStatus): string {
  const verdict = assertion.ok
    ? chalk.green(`${assertion.asserted} — the change costs at most that`)
    : assertion.actual == null
      ? chalk.yellow(`${assertion.asserted} — not verified (exit ${assertion.exitCode})`)
      : chalk.red(
          `${assertion.asserted} — the change costs ${assertion.actual} (exit ${assertion.exitCode})`
        );
  return [
    `${chalk.dim('assert'.padEnd(LABEL_WIDTH))}${verdict}`,
    `${' '.repeat(LABEL_WIDTH)}${chalk.dim(assertion.reason)}`,
  ].join('\n');
}

/**
 * The impact headline, one entry per platform that has one.
 *
 * Platforms that agree are printed once. They usually do, and for a reason worth knowing: the
 * probe fingerprints both platforms together (llp/0004 §Status), so `ios` and `android`
 * differ here only when their recorded builds were made at different times. Printing the identical
 * sentence twice would be the report padding itself.
 */
function impactLines(report: StatusReport): string[] {
  const decided = (report.freshness?.platforms ?? []).filter(
    (platform): platform is PlatformFreshness & { impact: FreshnessImpact } =>
      platform.impact?.class != null
  );
  if (!decided.length) {
    return [];
  }

  const grouped = new Map<string, { platforms: string[]; impact: FreshnessImpact }>();
  for (const platform of decided) {
    // A separator that cannot occur in either half, so two entries group together only when
    // they really say the same thing. Written as an escape: a raw control character in
    // source makes git treat the file as binary.
    const key = `${platform.impact.class}\u0000${platform.impact.reason}`;
    // The backend is named only when it is the EAS one: `local` is what every other line of this
    // report is about, and labelling it everywhere would be a word repeated to make one rare case
    // legible (llp/0021 §The rules).
    const label = platform.backend === 'eas' ? `${platform.platform} (eas)` : platform.platform;
    const existing = grouped.get(key);
    if (existing) {
      existing.platforms.push(label);
    } else {
      grouped.set(key, { platforms: [label], impact: platform.impact });
    }
  }

  // Which base the class was measured against, but only when it is not the usual one: "since the
  // last build this CLI made" is what a reader already assumes, and a line that said so on every
  // run would be a word repeated forever to make one rare run legible.
  const against =
    report.freshness?.comparison.kind === 'eas-build'
      ? `${chalk.dim(`vs ${report.freshness.comparison.label}`)}${SEPARATOR}`
      : '';

  return [...grouped.values()].map(({ platforms, impact }) => {
    const value = [
      `${platforms.join(', ')}: ${impactClassText(impact.class!)}`,
      chalk.dim(summarize(impact.reason)),
    ].join(SEPARATOR);
    return `${chalk.dim('impact'.padEnd(LABEL_WIDTH))}${against}${value}`;
  });
}

/** The class, colored by what it costs the reader. */
function impactClassText(impactClass: ImpactClass): string {
  switch (impactClass) {
    case 'js-only':
      return chalk.green('js-only');
    case 'dev-client-compatible':
      return chalk.yellow('dev-client-compatible');
    case 'needs-native-build':
      return chalk.red('needs-native-build');
  }
}

/**
 * The sources that moved, the file-level view, and the OTA verdict, each printed only when its data
 * is present. Platforms with identical source lists are printed once.
 */
function changeLines(report: StatusReport): string[] {
  const lines: string[] = [];
  const indent = ' '.repeat(LABEL_WIDTH);

  const grouped = new Map<string, { platforms: string[]; sources: ChangedSource[] }>();
  for (const platform of report.freshness?.platforms ?? []) {
    const sources = platform.impact?.changedSources;
    if (!sources?.length) {
      continue;
    }
    const key = JSON.stringify(sources.map((source) => [source.op, source.path, source.kind]));
    const label = platform.backend === 'eas' ? `${platform.platform} (eas)` : platform.platform;
    const existing = grouped.get(key);
    if (existing) {
      existing.platforms.push(label);
    } else {
      grouped.set(key, { platforms: [label], sources });
    }
  }
  for (const { platforms, sources } of grouped.values()) {
    lines.push(
      `${chalk.dim('changed'.padEnd(LABEL_WIDTH))}${platforms.join(', ')}: ${sources.length} ${pluralize(sources.length, 'source', 'sources')}`
    );
    for (const source of sources.slice(0, MAX_LISTED_SOURCES)) {
      lines.push(
        `${indent}${chalk.dim(source.op.padEnd(8))}${source.path ?? '(unnamed)'} ${chalk.dim(`[${source.kind}]`)}`
      );
    }
    const hidden = sources.length - MAX_LISTED_SOURCES;
    if (hidden > 0) {
      lines.push(`${indent}${chalk.dim(`… and ${hidden} more, in --json`)}`);
    }
  }

  // The file-level view, which is what decided `js-only` against `dev-client-compatible`. Only
  // read when the fingerprint said the native surface did not move, so its presence is itself the
  // fact that the class came from here rather than from the fingerprint.
  const files = report.freshness?.changedFiles;
  // A tree with nothing changed in it produces a row of zeros, which is the "line about things
  // that are not there" the skills line already learned to leave out.
  if (files && files.total > 0) {
    lines.push(
      `${chalk.dim('files'.padEnd(LABEL_WIDTH))}${files.total} changed${SEPARATOR}${files.js} js${SEPARATOR}${files.config} config${SEPARATOR}${files.native} native`
    );
  }

  const ota = report.freshness?.ota;
  if (ota) {
    lines.push(`${chalk.dim('ota'.padEnd(LABEL_WIDTH))}${otaLine(ota)}`);
    lines.push(`${indent}${chalk.dim(ota.why)}`);
  }
  return lines;
}

/**
 * Whether an update published now reaches the builds people have installed.
 *
 * `unknown` is its own answer here as everywhere else: a `runtimeVersion` policy nothing could
 * resolve has not established that an update is safe, and `false` would be as much of an invention
 * as `true`.
 */
function otaLine(ota: OtaSafety): string {
  const verdict =
    ota.safe == null
      ? chalk.yellow('unknown')
      : ota.safe
        ? chalk.green('safe to publish')
        : chalk.red('not safe to publish');
  const policy = ota.runtimeVersion.policy
    ? `policy ${ota.runtimeVersion.policy}`
    : ota.runtimeVersion.literal
      ? `literal ${ota.runtimeVersion.literal}`
      : 'runtimeVersion unresolved';
  const source = ota.runtimeVersion.source ? chalk.dim(` (${ota.runtimeVersion.source})`) : '';
  return `${verdict}${SEPARATOR}${policy}${source}`;
}

/** Where the next plan's build runs, and the one clause that says what chose that. */
function buildLine(location: PlanBuildLocation): string {
  const where = location.runsOn === 'eas' ? chalk.yellow('eas') : chalk.green('local');
  const because = location.selection
    ? location.selection.doomed
      ? chalk.red(location.selection.because)
      : chalk.dim(location.selection.because)
    : chalk.dim(`needs ${location.requirement}; nothing chose this`);
  return [where, because].join(SEPARATOR);
}

/**
 * Whether the EAS-build line would say anything.
 *
 * When EAS answered for a platform (found or none), EAS was called on this run, or the section
 * could not be read. A run where every platform was gated before the call (not linked, signed out)
 * is silent here: the freshness rows already carry that reason.
 */
function hasBuildsToReport(report: StatusReport): boolean {
  if (report.builds == null) {
    return report.errors.builds != null;
  }
  return report.builds.askedEas || report.builds.platforms.some((p) => p.state !== 'unknown');
}

/**
 * What EAS already has, per platform, and the command that installs it.
 *
 * A `found` is the only state that names a command, and it names it on the line rather than leaving
 * it to a follow-up: this is the line that turns a `stale` two rows above from "rebuild, fifteen
 * minutes" into "download, one minute", and the reader has to be able to act on it where they read
 * it.
 */
function buildsLine(builds: BuildsStatus): string {
  const found = builds.platforms.filter((platform) => platform.state === 'found');
  const facts = builds.platforms.map((platform) => {
    if (platform.state === 'found') {
      // The day, not the instant: which build it is comes from the id below, and a millisecond
      // precision timestamp on a status line is six characters of noise. `--json` keeps it whole.
      const details = [platform.buildProfile, platform.createdAt?.slice(0, 10)]
        .filter(Boolean)
        .join(', ');
      return `${platform.platform}: ${chalk.green('finished build')}${details ? ` (${details})` : ''}`;
    }
    // A `none` needs no gloss: the word is the whole answer, and printing "EAS has no finished
    // build made from this fingerprint" beside it twice says it three times. An `unknown` is the
    // opposite — the reason is the only thing that makes it worth a line.
    if (platform.state === 'none') {
      // A remembered none shows its age: a build may have finished since.
      const remembered =
        platform.source === 'cache' && platform.ageMs != null
          ? ` (as of ${formatAge(platform.ageMs)} ago)`
          : '';
      return `${platform.platform}: ${chalk.dim(`none${remembered}`)}`;
    }
    // A reason too long for this line is printed under it rather than clipped: the actionable half
    // of "the eas at … exited 101 and printed nothing an eas run would print, so it may not be the
    // real CLI — check that file" is the last clause, and that is the clause a width cut removed
    // [observed — live run S9].
    const inline = platform.reason && !isLongReason(platform.reason) ? ` (${platform.reason})` : '';
    return `${platform.platform}: ${chalk.yellow('unknown')}${chalk.dim(inline)}`;
  });

  // One command, for the first platform that has one: a line cannot carry two, and the `--json`
  // report and the follow-ups carry the rest.
  const first = found[0];
  if (first?.buildId) {
    facts.push(chalk.cyan(`${easCommandPrefix()} build:download --build-id ${first.buildId}`));
  }

  const lines = [facts.join(SEPARATOR)];
  for (const platform of builds.platforms) {
    if (platform.state === 'unknown' && platform.reason && isLongReason(platform.reason)) {
      lines.push(
        `${' '.repeat(LABEL_WIDTH)}${chalk.dim(`${platform.platform}: ${platform.reason}`)}`
      );
    }
  }
  return lines.join('\n');
}

/** Whether a reason is too long to ride on the line it belongs to. */
function isLongReason(reason: string): boolean {
  return reason.length > ERROR_MAX_LENGTH || reason.includes('\n');
}

/** Whether the skills line would say anything: an agent is selected, or a skill was found. */
function hasSkillsToReport(report: StatusReport): boolean {
  // A section that could not be read has a reason worth printing, whatever it would have said.
  if (report.skills == null) {
    return true;
  }
  return !!report.skills.agentIds?.length || report.skills.discovered > 0;
}

/** One line: the strongest verdict, then each platform that answered. */
function installedLine(installed: InstalledStatus): string {
  const facts = installed.platforms.map(
    (entry) =>
      `${entry.platform}: ${entry.status}${entry.deviceName ? ` (${entry.deviceName})` : ''}`
  );
  return `${verdictWord(installed.outcome)}${SEPARATOR}${chalk.dim(facts.join(SEPARATOR))}`;
}

function verdictWord(outcome: InstalledStatus['outcome']): string {
  if (outcome === 'up-to-date') {
    return chalk.green('up to date');
  }
  return outcome === 'rebuild-required' ? chalk.red('rebuild required') : chalk.yellow('unknown');
}

/** What to do about it, for the platforms that are not up to date. */
function installedDetailLines(report: StatusReport): string[] {
  const lines: string[] = [];
  for (const entry of report.installed?.platforms ?? []) {
    if (entry.status === 'up-to-date') {
      continue;
    }
    // Split, because a recommendation can be a whole `CommandError` message: those are What/Why/How
    // blocks, and pushing one string with newlines in it renders every line after the first at
    // column zero, outside the report's label column.
    const indent = ' '.repeat(LABEL_WIDTH);
    const [first, ...rest] = `${entry.platform}: ${entry.recommendation}`.split('\n');
    lines.push(`${indent}${chalk.dim(first ?? '')}`);
    lines.push(...rest.map((line) => `${indent}${chalk.dim(line)}`));
    for (const command of entry.commands) {
      lines.push(`${' '.repeat(LABEL_WIDTH)}  ${chalk.cyan(command)}`);
    }
  }
  return lines;
}

/** One labelled line, or the note that explains why the section is missing. */
function row<Section>(
  label: string,
  section: Section | null,
  format: (section: Section) => string,
  report: StatusReport,
  name: StatusSectionName
): string {
  const value = section == null ? unavailableLine(report, name) : format(section);
  return `${chalk.dim(label.padEnd(LABEL_WIDTH))}${value}`;
}

function unavailableLine(report: StatusReport, name: StatusSectionName): string {
  const error = report.errors[name];
  if (error) {
    return chalk.yellow(`unavailable: ${summarize(error)}`);
  }
  const app = report.probe?.app ?? 'ready';
  return chalk.yellow(app === 'ready' ? 'unavailable' : NO_APP[app].noAnswer);
}

/** Sections that print their own line and can still be carrying a failure. */
const SECTIONS_WITH_VALUES: readonly StatusSectionName[] = [
  'project',
  'expoGo',
  'freshness',
  'installed',
  'builds',
  'devServer',
  'device',
  'skills',
  'auth',
  'next',
];

/**
 * What a section could not do, for a section that printed a line anyway.
 *
 * `unavailableLine` only speaks for a section that is **null**, so a failure recorded against a
 * section that still had facts to report reached `--json` and nothing else: `status --build
 * abc123` printed an ordinary report, exit 0, with the id nowhere on it, while the JSON
 * carried the whole reason the comparison never happened [observed — friction run 7, F66].
 *
 * Printed whole, indented, and never summarized: this is the half a reader has to act on, and
 * clipping it at a line width is what left the text report with the useless half of the sentence
 * [live run S9].
 */
function sectionNoteLines(report: StatusReport): string[] {
  const indent = ' '.repeat(LABEL_WIDTH);
  const lines: string[] = [];
  for (const name of SECTIONS_WITH_VALUES) {
    const error = report.errors[name];
    if (!error || report[name] == null) {
      continue;
    }
    const [first, ...rest] = error.split('\n');
    lines.push(`${chalk.dim(`${name} note`.padEnd(LABEL_WIDTH - 1))} ${chalk.yellow(first ?? '')}`);
    lines.push(...rest.map((line) => `${indent}${chalk.yellow(line)}`));
  }
  return lines;
}

function projectLine(project: ProjectStatus, probe: StatusReport['probe']): string {
  const dirs = (['ios', 'android'] as const).filter((platform) => project.nativeDirs[platform]);
  // @ref llp/0004-smart-start-and-project-state.rfc.md §Not an Expo app
  // Second on the line and in yellow, because everything after it — the SDK, the native shape, the
  // dev client — describes a package this CLI has no business acting on, and a reader who misses
  // that reads five facts about the wrong repository.
  const app = probe?.app ?? 'ready';
  return [
    project.name ?? 'unnamed project',
    ...(app === 'ready' ? [] : [chalk.yellow(NO_APP[app].label)]),
    `SDK ${project.sdkVersion ?? chalk.yellow('unknown')}`,
    project.native === 'bare' && dirs.length ? `bare (${dirs.join(', ')})` : 'CNG',
    dependencyFact('dev client', project.usesDevClient),
    dependencyFact('web', project.hasWeb),
  ].join(SEPARATOR);
}

function dependencyFact(name: string, installed: boolean | null): string {
  if (installed == null) {
    return chalk.yellow(`${name} unknown`);
  }
  return installed ? name : `no ${name}`;
}

function expoGoLine(expoGo: ExpoGoStatus): string {
  if (expoGo.compatible) {
    return chalk.green('compatible');
  }
  const reasons = pluralize(expoGo.reasonCount, 'reason', 'reasons');
  const verdict = expoGo.ruledOut ? 'not compatible' : 'may not be compatible';
  return chalk.yellow(`${verdict} (${expoGo.reasonCount} ${reasons})`);
}

/** Width of the platform column of the freshness block. */
const PLATFORM_WIDTH = 9;

/**
 * The freshness of every platform, one line per platform and one entry per backend.
 *
 * @ref llp/0021-honest-reports.rfc.md §The rules
 * Two axes on one line, because the two disagree routinely and the disagreement is the answer: a
 * project whose fingerprint matches a finished EAS build needs no build here, and the one-axis line
 * called it `ios: stale (no recorded build)` [observed — cloud loop, 2026-08-27, K7]. One
 * line per platform rather than four facts on one, because four is past what a reader scans.
 */
function freshnessLine(freshness: FreshnessStatus): string {
  const indent = ' '.repeat(LABEL_WIDTH);
  const platforms = [...new Set(freshness.platforms.map((entry) => entry.platform))];
  // @ref llp/0024-cli-ui.rfc.md §The template
  // A detail every platform shares is a fact about the *run*, not about a platform: "EAS was not
  // asked" was printed on the ios row and again on the android row, which is the
  // same sentence twice on a report whose whole shape is one fact per line. It is said once, under
  // the rows it explains. A detail only one platform has stays on that platform's row, where it is
  // the thing that tells the two apart.
  const shared = sharedDetails(freshness);
  const lines = platforms.map((platform, index) => {
    const axes = freshness.platforms
      .filter((entry) => entry.platform === platform)
      .map((entry) => {
        const state = entry.state === 'fresh' ? chalk.green('fresh') : chalk.yellow(entry.state);
        const detail = entry.detail && !shared.includes(entry.detail) ? ` (${entry.detail})` : '';
        return `${chalk.dim(entry.backend)} ${state}${detail}`;
      });
    return `${index === 0 ? '' : indent}${platform.padEnd(PLATFORM_WIDTH)}${axes.join(SEPARATOR)}`;
  });
  for (const detail of shared) {
    lines.push(`${indent}${chalk.dim(detail)}`);
  }
  // The fingerprint error explains every `unknown` above it, so it belongs under them.
  if (freshness.error) {
    lines.push(`${indent}${chalk.dim(`fingerprint error: ${summarize(freshness.error)}`)}`);
  }
  const provenance = fingerprintProvenance(freshness);
  if (provenance) {
    lines.push(`${indent}${chalk.dim(provenance)}`);
  }
  if (freshness.localBuilds) {
    const { bytes, limitBytes, platforms } = freshness.localBuilds;
    const cases = platforms.map(({ platform, state }) => {
      const detail = {
        stored: 'stored build',
        recorded: 'current build recorded',
        'build-needed': 'build needed',
        unknown: 'unknown',
      }[state];
      return `${platform} ${detail}`;
    });
    lines.push(
      `${indent}Local build store (${bytes} of ${limitBytes} bytes) · ${cases.join(SEPARATOR)}`
    );
  }
  return lines.join('\n');
}

/**
 * The details every platform of the freshness section carries, in the order they first appear.
 *
 * "Every platform", not "more than one": a project with one platform has no repetition to remove,
 * and moving its only detail off the row would leave the row saying less than it did.
 */
function sharedDetails(freshness: FreshnessStatus): string[] {
  const platforms = new Set(freshness.platforms.map((entry) => entry.platform));
  if (platforms.size < 2) {
    return [];
  }
  const seen = new Map<string, Set<string>>();
  for (const entry of freshness.platforms) {
    if (!entry.detail) {
      continue;
    }
    seen.set(entry.detail, (seen.get(entry.detail) ?? new Set()).add(entry.platform));
  }
  return [...seen.entries()]
    .filter(([, on]) => on.size === platforms.size)
    .map(([detail]) => detail);
}

/**
 * The line that says where the hash above came from, or nothing when it was measured here.
 *
 * @ref llp/0023-fingerprint-caching.rfc.md §The report says where the answer came from
 * @ref llp/0021-honest-reports.rfc.md
 * Printed only for a cached answer, and that asymmetry is the point: `computed` is what a reader
 * already assumes a status report did, and `cache` is the claim that needs its evidence attached.
 *
 * Three facts make it checkable rather than a reassurance. **What kind of check** ran — `mtime+size`
 * is a stamp comparison and not a content hash, and a reader who is about to skip a native build is
 * entitled to know which. **How many files** it covered. And **how old** the entry is, because the
 * age is the whole bound on the two things the stamps cannot see: an edit under `ios/`/`android/`,
 * and one that preserved a file's size and timestamp.
 */
function fingerprintProvenance(freshness: FreshnessStatus): string | null {
  const { source, revalidatedAgainst, keyKind, ageMs } = freshness.hashSource;
  if (source !== 'cache') {
    return null;
  }
  const by = keyKind ? `by ${keyKind} of` : 'against';
  const pinned =
    revalidatedAgainst == null
      ? 'the files it was recorded against'
      : `${revalidatedAgainst} ${pluralize(revalidatedAgainst, 'file', 'files')}`;
  const age = ageMs == null ? '' : `, cached ${formatAge(ageMs)} ago`;
  // The same eight characters the freshness details show, so the two read as one hash.
  const hash = freshness.hash ? freshness.hash.slice(0, 8) : 'unknown';
  return `fingerprint: ${hash} (from cache, revalidated ${by} ${pinned}${age}) — pass --no-fingerprint-cache to hash the project again`;
}

/** "1 on a local simulator not bound here (A)", counting apps and naming each simulator once. */
function onSimulators(names: string[], one: string, many: string, suffix = ''): string {
  const distinct = [...new Set(names)];
  return `${names.length} on ${distinct.length === 1 ? one : many}${suffix} (${distinct.join(', ')})`;
}

/** The owner split of the connected apps, when some are not on this worktree's devices. */
function connectedSplit(devServer: DevServerStatus): string {
  const owners = devServer.owners;
  if (!owners) {
    return '';
  }
  const parts: string[] = [];
  if (owners.simulatorApps.length > 0) {
    parts.push(`${owners.simulatorApps.length} on this worktree's simulator`);
  }
  if (owners.sessionApps > 0) {
    parts.push(`${owners.sessionApps} on this worktree's EAS session`);
  }
  if (owners.localApps.length > 0) {
    parts.push(
      onSimulators(owners.localApps, 'a local simulator', 'local simulators', ' not bound here')
    );
  }
  if (owners.otherWorktreeApps.length > 0) {
    parts.push(
      onSimulators(
        owners.otherWorktreeApps,
        "another worktree's simulator",
        "other worktrees' simulators"
      )
    );
  }
  if (owners.otherApps > 0) {
    parts.push(`${owners.otherApps} other`);
  }
  return `: ${parts.join(', ')}`;
}

function devServerLine(devServer: DevServerStatus): string {
  const { run } = devServer;
  if (run) {
    return `${chalk.yellow(run.phase)} · pid ${run.pid}${run.url ? ` (${run.url})` : ''}`;
  }
  if (!devServer.running) {
    const foreign = devServer.foreignServers?.length
      ? `; another project's dev server answered on ${devServer.foreignServers
          .map((server) => `port ${server.port} (${server.projectRoot})`)
          .join(', ')}`
      : '';
    const unproved = devServer.unprovedPorts?.length
      ? `; a server on port ${devServer.unprovedPorts.join(', ')} did not say which project it serves`
      : '';
    return `${chalk.dim('not running')} (${devServer.url}${foreign}${unproved})`;
  }
  const apps = pluralize(devServer.appsConnected, 'app', 'apps');
  const facts = [
    `${chalk.green('running')} on ${devServer.url}`,
    chalk.dim(`via ${devServer.source}`),
    bundlerFact(devServer.ready),
    `${devServer.appsConnected} ${apps} connected${connectedSplit(devServer)}`,
  ];
  // Named, never silently dropped: the count above is smaller than the dev server's own list, and
  // a reader comparing this line with `/json/list` has to be told why (F56).
  if (devServer.appsStale > 0) {
    facts.push(
      chalk.yellow(
        `${devServer.appsStale} stale ${pluralize(devServer.appsStale, 'target', 'targets')} still listed`
      )
    );
  }
  // Only worth a word when it is the bad answer: a dev server that proved it serves this project
  // is what the reader already assumed.
  if (devServer.projectRootMatched === false) {
    facts.push(chalk.yellow('serves another project'));
  }
  const reach = reachFact(devServer);
  if (reach) {
    facts.push(reach);
  }
  if (devServer.ownerEnded) {
    facts.push(chalk.yellow('its CLI process ended, so nothing owns it'));
  }
  return facts.join(SEPARATOR);
}

/**
 * Where a device off this machine reaches the dev server, when that is not the `url` above.
 *
 * A word only when it adds one. `http://127.0.0.1:8081` already says "this machine", and a LAN
 * address already says "this network", so the one case worth a fact is a tunnel — an address the
 * line above does not contain at all. Reporting only the listen address of a tunnelled run is what
 * left a dogfood session pointing a cloud simulator at `127.0.0.1` [observed — 2026-08-24];
 * `hostType` rides along in `--json` for a reader that wants all three.
 */
function reachFact(devServer: DevServerStatus): string | null {
  if (devServer.tunnelUrl) {
    return `${chalk.green('tunnel')} ${devServer.tunnelUrl}`;
  }
  // A tunnel the captured log names and the running dev server did not confirm.
  return devServer.hostType === 'tunnel' ? chalk.yellow('tunnel unknown') : null;
}

/**
 * The URL that opens the app, under the address it was built from.
 *
 * @ref llp/0021-honest-reports.rfc.md §The rules
 * Only for a dev server a device off this machine can reach, which is the case where the address
 * above is not the thing to copy — and the case where the line `expo start` prints for itself is a
 * URL nothing can open [K7(c), K8]. One line per app, because a development build and Expo Go take
 * different URLs and a reader with one installed needs to see which is which.
 */
function openUrlLines(devServer: DevServerStatus): string[] {
  if (!devServer.tunnelUrl || !devServer.openUrls.length) {
    return [];
  }
  const indent = ' '.repeat(LABEL_WIDTH);
  return devServer.openUrls.map(
    (connect) => `${indent}${chalk.dim(`open in ${connect.label}:`)} ${chalk.cyan(connect.url)}`
  );
}

/**
 * What this machine has to open the app on.
 *
 * Its own line because it changes what every other suggestion is worth. `unknown` is never rounded
 * down to "none": a machine whose platform tools could not be run has not been shown to have no
 * device, and the difference is what keeps `navigate` on the ladder where it belongs.
 */
function deviceLine(device: LocalDeviceStatus): string {
  if (device.state === 'present') {
    // Every device, separated (F106). One line rather than one per device: the section is a summary,
    // and a machine with a simulator and an emulator on it has two facts, not two sections.
    const listed =
      device.devices.length > 0
        ? device.devices
        : [
            {
              platform: device.platform ?? 'device',
              deviceId: device.deviceId ?? '',
              name: device.name,
            },
          ];
    return listed
      .map((entry) => {
        const label = entry.name ? `${entry.name} (${entry.deviceId})` : entry.deviceId;
        return [chalk.green(entry.platform ?? 'device'), label ?? ''].filter(Boolean).join(' ');
      })
      .join(SEPARATOR);
  }
  if (device.state === 'absent') {
    return [
      chalk.yellow('none'),
      chalk.dim(device.reason ?? 'no booted simulator and no attached device'),
    ].join(SEPARATOR);
  }
  return [
    chalk.yellow('unknown'),
    chalk.dim(device.reason ?? 'no platform tool could answer'),
  ].join(SEPARATOR);
}

/**
 * The local devices, then this worktree's EAS sessions. The sessions come from the bindings, not
 * from the device probe, so they show whatever the probe found, an unavailable section included.
 */
function deviceRow(report: StatusReport): string {
  const sessions = (report.binding ?? [])
    .filter((entry) => entry.backend === 'cloud')
    .map(
      (entry) =>
        `${chalk.green(`cloud ${entry.platform}`)} ${entry.id}${SEPARATOR}${chalk.dim(`EAS Simulator session, ${entry.state === 'recorded' ? 'recorded, not checked' : entry.state === 'gone' ? 'lease expired' : entry.state}`)}`
    );
  return [row('device', report.device, deviceLine, report, 'device'), ...sessions].join(SEPARATOR);
}

/**
 * The sessions of deleted worktrees, read from their binding files with no session call
 * (llp/0035 §Session cleanup). Commands are rendered for the runner in use, as `next` is.
 */
function orphanSessionLines(report: StatusReport): string[] {
  const sessions = report.orphanSessions ?? [];
  if (!sessions.length) return [];
  const one = sessions.length === 1;
  const listed = sessions.map(({ id, projectRoot }) => `${id} (${projectRoot})`).join(', ');
  const command = [...new Set(sessions.map((session) => renderForInvoker(session.command)))].join(
    ' && '
  );
  // `simulator:stop` leaves the binding file, so the next reap still names the session.
  const record = sessions.some((session) => session.command.includes('simulator:stop'))
    ? ` The record stays until the next dev or dev:stop${devicesDisabled() ? ' without AGENT_CLI_NO_DEVICE, or a dev --eas run' : ''}.`
    : '';
  const text = `${sessions.length} EAS ${one ? 'session of a deleted worktree is' : 'sessions of deleted worktrees are'} recorded, not checked: ${listed}. ${one ? 'It' : 'They'} may still bill. ${command} ${one ? 'stops it' : 'stops them'}.${record}`;
  return [`${chalk.dim('billing'.padEnd(LABEL_WIDTH))}${chalk.yellow(text)}`];
}

/**
 * What the short readiness probe found.
 *
 * `null` is "still bundling", not "not ready": status never waits for a bundle, so a dev server
 * that has not answered yet is unknown here and `npx @expo/agent-cli smoke` is what settles it.
 */
function bundlerFact(ready: boolean | null): string {
  if (ready == null) {
    return chalk.dim('bundler still working');
  }
  return ready ? chalk.green('bundler ready') : chalk.yellow('bundler not ready');
}

function skillsLine(skills: SkillsStatus): string {
  const selected = !!skills.agentIds?.length;
  const agents = selected ? skills.agentIds!.join(', ') : chalk.yellow('no agent selected');
  if (skills.discovered === 0) {
    return [agents, chalk.dim('no skills discovered')].join(SEPARATOR);
  }
  const counts = selected
    ? `${skills.linked}/${skills.discovered} linked`
    : `${skills.discovered} ${pluralize(skills.discovered, 'skill', 'skills')} discovered`;
  return [agents, counts].join(SEPARATOR);
}

/**
 * Who the CLI family acts as, and what said so.
 *
 * "Unknown" is its own answer and is never rounded down to "signed out": the difference decides
 * whether an agent should hand a login to its user or simply start the command.
 */
function authLine(auth: AuthStatus): string {
  if (auth.loggedIn == null) {
    return chalk.yellow('unknown (nothing could answer)');
  }
  if (!auth.loggedIn) {
    return [chalk.yellow('not signed in'), chalk.dim(`per ${auth.source}`)].join(SEPARATOR);
  }
  return [chalk.green(auth.user ?? 'signed in'), chalk.dim(`per ${auth.source}`)].join(SEPARATOR);
}

function nextLine(next: NextActionStatus): string {
  const [first, ...rest] = next.steps;
  // Rewritten for the runner in use as it goes out, the way a follow-up is (`src/utils/invoker.ts`):
  // the report is written `npx @expo/agent-cli …` and a Bun project reads `bunx @expo/agent-cli …`. The `--json`
  // value is the written form, unchanged.
  const command = renderForInvoker(next.command);
  // A next action that is not the plan carries its own reason, and that reason is the whole of
  // what it has to say: there is no step list to print, because it runs one @expo/agent-cli command.
  if (next.why) {
    return `${chalk.bold(command)}${SEPARATOR}${chalk.dim(renderForInvoker(next.why))}`;
  }
  if (first == null) {
    return `${chalk.bold(command)} → ${next.rule}`;
  }
  const more = rest.length
    ? chalk.dim(` (+${rest.length} more ${pluralize(rest.length, 'step', 'steps')})`)
    : '';
  return `${chalk.bold(command)} → ${next.rule}: ${chalk.cyan(first.argv.join(' '))}${more}`;
}

function pluralize(count: number, single: string, plural: string): string {
  return count === 1 ? single : plural;
}

/**
 * Fit an error message on one status line.
 *
 * Errors are written to be read in full elsewhere: they explain what, why and how, over several
 * lines. A status line shows the beginning of the first line, and `--json` (or the command the
 * section points at) carries the rest.
 */
function summarize(message: string): string {
  const line = message.split('\n')[0]!;
  return line.length > ERROR_MAX_LENGTH ? `${line.slice(0, ERROR_MAX_LENGTH).trimEnd()}…` : line;
}
