// @ref llp/0008-guardrails.rfc.md §Untrusted-content marking
// @ref llp/0018-interaction-commands.rfc.md
// Rendering for the interaction commands, and the diff `--verify` reports.
//
// Everything these commands print about the app came *from* the app: a component name is whatever
// the developer called their component, a testID is a string in their JSX, and the text of a node is
// whatever is on the screen — which may be a message an attacker typed into it. All of it is fenced
// in untrusted markers, so an agent reading the terminal can tell app data from command output.
//
// The failure explanations are the other half. Every refusal here is an outcome of the app rather
// than a mistake of the caller, so each one says what, why, and the command that recovers it
// (llp/0006 §Errors are prompts) — the recovery is a paste, never a re-read.

import { PROGRAM_PREFIX } from '../../programName';
import { smokeCommand, statedSmokePlatform } from '../../smoke/suggest';
import type { BundleCheckJson } from '../bundleCheck';
import { describeManifestFailure } from '../manifestFailure';
import { wrapUntrustedAppOutput } from '../untrusted';
import { DEFAULT_MAX_VERIFY_CHANGES } from './resolveOptions';
import { easTouchRoute, touchRoute, type TouchTarget } from './touchRoute';
import type {
  RuntimeTapJson,
  RuntimeTreeJson,
  RuntimeTypeJson,
  TapVerifyJson,
  TreeMatchJson,
  TreeNodeJson,
} from './types';

/** Fields of a tree report that hold app-originated content. */
export const UNTRUSTED_TREE_FIELDS = ['nodes', 'matches', 'focusedScreen', 'screensSeen'];

/** Fields of a tap or type report that hold app-originated content. */
export const UNTRUSTED_CALL_FIELDS = [
  'component',
  'handlerOn',
  'disabledComponent',
  'candidates',
  'focusedScreen',
  'screensSeen',
  'threw',
  'verify',
];

/** A testID that a shell passes through as one word, so it needs no quoting on a command line. */
const PLAIN_TESTID = /^[\w.:@/-]+$/;

/**
 * A testID as it goes onto a suggested command line.
 *
 * Quoted only when it has to be. These commands print their suggestions *inside* a sentence that is
 * itself quoted, so an unconditional `JSON.stringify` produced
 * `run "npx @expo/agent-cli runtime:tree --testID "note-list"" for …` [observed — live, 2026-08-26], which
 * is three levels of quote for a string that needed none.
 */
function quoted(testID: string): string {
  return PLAIN_TESTID.test(testID) ? testID : JSON.stringify(testID);
}

/** One sentence naming what the walk was scoped to, which is never left implicit. */
function scopeLine(report: {
  allScreens: boolean;
  focusedScreen: string | null;
  screensSeen: string[];
}): string {
  if (report.allScreens) {
    return `Scope: every screen that is mounted (--all-screens), which is ${
      report.screensSeen.length || 'an unknown number of'
    } screen(s). An app keeps the screens you are not looking at mounted, so this includes elements the user cannot see.`;
  }
  if (report.focusedScreen == null) {
    return `Scope: the whole tree, because which screen is focused could not be determined — this reads a React Navigation internal, and the app either does not use one or does not expose it. Elements below may be on screens the user is not looking at.`;
  }
  return `Scope: the focused screen. Pass --all-screens for the whole tree.`;
}

/**
 * One element as a line of the human report.
 *
 * Everything `--testID` mode says about a match is on this line too, because the default listing is
 * what every follow-up sends an agent to and it used to say less: no `disabled`, no fiber count, and
 * one row per fiber [friction run 7, F69].
 */
function nodeLine(node: TreeNodeJson): string {
  const parts = [node.component];
  if (node.testID != null) {
    parts.push(`testID=${node.testID}`);
  }
  if (node.handlers.length) {
    parts.push(node.handlers.join(','));
  }
  if (node.disabled) {
    parts.push(`disabled=${node.disabledOn}`);
  }
  // Only when it stands for more than itself: "3 fibers" is what tells one element over three
  // fibers from three elements that each need an --index.
  if (node.groupSize > 1) {
    parts.push(`${node.groupSize} fibers`);
  }
  if (node.accessibilityRole != null) {
    parts.push(`role=${node.accessibilityRole}`);
  }
  if (node.accessibilityLabel != null) {
    parts.push(`label=${node.accessibilityLabel}`);
  }
  if (node.text != null) {
    parts.push(`text=${JSON.stringify(node.text)}`);
  }
  if (node.value != null) {
    parts.push(`value=${node.value}`);
  }
  // Its own key, never `text`: a placeholder is what an empty input shows (F70).
  if (node.placeholder != null) {
    parts.push(`placeholder=${JSON.stringify(node.placeholder)}`);
  }
  if (node.within != null) {
    parts.push(`in=${node.within}`);
  }
  if (node.screen != null) {
    parts.push(`screen=${node.screen}`);
  }
  return `  ${parts.join('  ')}`;
}

/** One matched element as a line, which is what a tap on it would do without doing it. */
function matchLine(match: TreeMatchJson): string {
  const handler =
    match.handler == null
      ? 'no handler — a tap would find nothing to call'
      : `${match.handler} on ${match.handlerOn}${
          match.handlerOutsideMatch ? ' (an ANCESTOR of this element, not the element itself)' : ''
        }`;
  const disabled = match.disabled
    ? `, disabled (${match.disabledOn}) — a tap would be refused`
    : '';
  return `  [${match.index}] ${match.component}, ${match.groupSize} fiber(s)${
    match.screen == null ? '' : `, screen ${match.screen}`
  }: ${handler}${disabled}`;
}

/** The human report of `@expo/agent-cli runtime:tree`. */
export function formatTree(report: RuntimeTreeJson): string {
  const header: string[] = [];
  if (report.testID == null) {
    // "element(s)", because that is what a row is: the fiber count is the other number on the
    // line, and printing rows as "nodes" was half of why the old listing read as a fiber dump.
    header.push(
      `Walked ${report.fibersWalked} fibers of the app (dev server ${report.devServerUrl}) and kept ${report.nodeCount} element(s), ${report.projection} projection.`
    );
  } else {
    header.push(
      `${report.matched} element(s) carry the testID (dev server ${report.devServerUrl}).`
    );
  }
  header.push(scopeLine(report));
  if (report.truncated) {
    // The pre-truncation total, and then what came back — in that order, and each named for what it
    // is. `kept 42` above `the first 4` was one run described twice (F74).
    header.push(
      `Truncated: the projection produced ${report.nodesBeforeTruncation} element(s) and the first ${report.nodeCount} are below, because --max-nodes is ${report.maxNodes}. Raise it, or narrow with --testID.`
    );
  }
  if (report.projection === 'interactive' && report.testID == null) {
    header.push(
      `Only elements with a handler or a testID are listed. Pass --all for labels, roles and text as well.`
    );
  }

  const body: string[] = [];
  if (report.matches.length) {
    body.push(`Elements carrying ${report.testID}:`, ...report.matches.map(matchLine), '');
  }
  if (report.nodes.length) {
    body.push(...report.nodes.map(nodeLine));
  } else if (report.testID == null) {
    body.push(
      `  (nothing) — no element on this screen carries a handler or a testID. An app with no testIDs cannot be driven by testID; add them, or read the whole projection with --all.`
    );
  } else {
    body.push(`  (nothing)`);
  }

  return [...header, wrapUntrustedAppOutput(body.join('\n'))].join('\n');
}

/** The line that says what an interaction found, for both tap and type. */
function foundLine(report: RuntimeTapJson | RuntimeTypeJson): string {
  const where = report.screen == null ? '' : ` on screen ${report.screen}`;
  const outside = report.handlerOutsideMatch
    ? ` — which is an ANCESTOR of the matched element, not the element itself, so this is the handler a real touch would reach rather than the one you named`
    : '';
  return `Matched ${report.component}${where}, ${report.groupSize} fiber(s), and called ${report.handler} on ${report.handlerOn}${outside}.`;
}

/** The caveats every interaction carries, printed where the caller is, not in a footnote. */
const CALL_CAVEAT =
  'This called the prop, not the screen: there was no touch, no press timing and no gesture recognition, and the handler was given a synthetic event whose coordinates are zero.';

const TOGGLE_CAVEAT =
  'This called the prop, not the screen: the switch was not touched, and it shows the new state only if the app passes it back as value.';

/** The human report of `@expo/agent-cli runtime:tap`. */
export function formatTap(report: RuntimeTapJson): string {
  if (!report.called) {
    return [
      `Nothing was tapped (dev server ${report.devServerUrl}).`,
      scopeLine(report),
      wrapUntrustedAppOutput(candidateBlock(report)),
    ].join('\n');
  }

  const toggled = report.toggledTo != null;
  const did = toggled
    ? `Toggled ${report.testID}: called onValueChange(${report.toggledTo})`
    : `Tapped ${report.testID}`;
  const lines = [
    report.threw
      ? `${did}, and the app's own handler threw (dev server ${report.devServerUrl}).`
      : `${did} (dev server ${report.devServerUrl}).`,
  ];
  if (report.forced && report.disabled) {
    lines.push(
      `Forced: the app reports this element disabled (${report.disabledOn} on ${report.disabledComponent}), so a user could not have pressed it.`
    );
  }
  lines.push(toggled ? TOGGLE_CAVEAT : CALL_CAVEAT);

  const body = [foundLine(report)];
  if (report.threw) {
    body.push('', report.threw.text, ...(report.threw.stack ? [report.threw.stack] : []));
  }
  if (report.verify) {
    body.push('', ...verifyLines(report.verify));
  }

  return [...lines, wrapUntrustedAppOutput(body.join('\n'))].join('\n');
}

/** The human report of `@expo/agent-cli runtime:type`. */
export function formatType(report: RuntimeTypeJson): string {
  if (!report.called) {
    return [
      `Nothing was typed (dev server ${report.devServerUrl}).`,
      scopeLine(report),
      wrapUntrustedAppOutput(candidateBlock(report)),
    ].join('\n');
  }

  const lines = [
    report.threw
      ? `Typed ${JSON.stringify(report.text)} into ${report.testID}, and the app's own handler threw (dev server ${report.devServerUrl}).`
      : `Typed ${JSON.stringify(report.text)} into ${report.testID} (dev server ${report.devServerUrl}).`,
  ];
  if (report.submitted) {
    lines.push(
      `Submitted: onSubmitEditing was called on ${report.submitHandlerOn} after the text.`
    );
  } else if (report.reason === 'no-submit-handler') {
    lines.push(
      `Not submitted: --submit was passed and no fiber of this element carries onSubmitEditing. The text is in.`
    );
  }
  lines.push(
    `${CALL_CAVEAT} The input was never focused, and no keystroke was delivered — the app's onChangeText ran with this string.`
  );

  const body = [foundLine(report)];
  if (report.threw) {
    body.push('', report.threw.text, ...(report.threw.stack ? [report.threw.stack] : []));
  }
  return [...lines, wrapUntrustedAppOutput(body.join('\n'))].join('\n');
}

/** What the app carries under this testID, for a run that acted on none of it. */
function candidateBlock(report: RuntimeTapJson | RuntimeTypeJson): string {
  if (!report.candidates.length) {
    return `  (no element carries ${report.testID})`;
  }
  return [
    `Elements carrying ${report.testID}:`,
    ...report.candidates.map(
      (candidate) =>
        `  [${candidate.index}] ${candidate.component}${
          candidate.screen == null ? '' : `, screen ${candidate.screen}`
        }`
    ),
  ].join('\n');
}

/** What `--verify` saw, as lines of the report. */
function verifyLines(verify: TapVerifyJson): string[] {
  if (!verify.changed) {
    return [
      `Verified after ${verify.waitedMs}ms: no element, text, switch value or row order changed. The handler ran; whatever it did is not in this comparison — it may have been a change to another prop, such as disabled, a network call, a navigation this walk cannot see, or nothing at all.`,
    ];
  }
  const lines = [`Verified after ${verify.waitedMs}ms, and the screen changed:`];
  for (const node of verify.added) {
    lines.push(`  + ${nodeLine(node).trim()}`);
  }
  for (const node of verify.removed) {
    lines.push(`  - ${nodeLine(node).trim()}`);
  }
  for (const change of verify.changedText) {
    lines.push(
      `  ~ ${change.key}: ${JSON.stringify(change.before)} -> ${JSON.stringify(change.after)}`
    );
  }
  for (const change of verify.changedValue) {
    const where = change.within == null ? '' : `  in=${change.within}`;
    lines.push(`  ~ ${change.key}${where}: value ${change.before} -> ${change.after}`);
  }
  if (verify.reordered) {
    lines.push(`  Row order changed.`);
  }
  if (verify.omittedChanges > 0) {
    lines.push(
      `  ${verify.omittedChanges} more change(s) omitted from the report; --max-nodes sets the limit.`
    );
  }
  return lines;
}

/** What to print on stderr, and what to run next, for an outcome that failed. */
export interface InteractFailure {
  message: string;
  suggestedCommand: string;
}

/** The line that offers the whole tree to a run scoped to one screen. */
function allScreensClause(report: RuntimeTapJson | RuntimeTypeJson): string {
  if (report.allScreens) {
    return ` The whole tree was searched, so this testID is not mounted anywhere.`;
  }
  if (report.focusedScreen == null) {
    return ` The whole tree was searched — focus could not be determined — so this testID is not mounted anywhere.`;
  }
  return ` Only the focused screen (${report.focusedScreen}) was searched: an app keeps its other screens mounted, and --all-screens searches those too.`;
}

/** What, why and how for a `runtime:tap` that called nothing, or whose handler threw. */
export function explainTapFailure(report: RuntimeTapJson, touch: TouchTarget): InteractFailure {
  if (report.reason === 'no-handler') {
    return explainNoTapHandler(report, touch);
  }
  return explainFailure(
    report,
    'runtime:tap',
    `${PROGRAM_PREFIX} runtime:tap ${quoted(report.testID)}`
  );
}

/** What, why and how for a `runtime:type` that called nothing, or whose handler threw. */
export function explainTypeFailure(report: RuntimeTypeJson): InteractFailure {
  if (report.reason === 'no-handler') {
    return explainNoTypeHandler(report);
  }
  if (report.reason === 'no-submit-handler') {
    return {
      message: [
        `--submit found no onSubmitEditing to call on ${report.testID}, so nothing was submitted (dev server ${report.devServerUrl}).`,
        `Why: the text did go in — onChangeText ran on ${report.handlerOn} — and no fiber of this element carries onSubmitEditing, so there is no submit for this command to make.`,
        `How: if the app submits from a button, tap that instead. Run "${PROGRAM_PREFIX} runtime:tree --testID ${quoted(report.testID)}" for what this element does carry.`,
      ].join('\n'),
      suggestedCommand: `${PROGRAM_PREFIX} runtime:tree --testID ${quoted(report.testID)}`,
    };
  }
  return explainFailure(
    report,
    'runtime:type',
    `${PROGRAM_PREFIX} runtime:type ${JSON.stringify(report.text)} --testID ${quoted(report.testID)}`
  );
}

/**
 * What the app disabled, in the app's own terms.
 *
 * `editable` is the one prop whose *false* is what disables the control, and naming it the way the
 * others are named — "the app sets editable on its TextInput" — read as the opposite of what
 * happened [friction run 7, F77].
 */
function disabledPhrase(report: RuntimeTapJson | RuntimeTypeJson): string {
  const on = report.disabledOn ?? 'a disabling prop';
  const component = report.disabledComponent ?? 'its component';
  return on === 'editable' ? `editable is false on its ${component}` : `${on} on its ${component}`;
}

/** The shared explanation, which differs between the two commands only in what it names. */
function explainFailure(
  report: RuntimeTapJson | RuntimeTypeJson,
  command: string,
  rerun: string
): InteractFailure {
  const tree = `${PROGRAM_PREFIX} runtime:tree --testID ${quoted(report.testID)}`;
  const verb = command === 'runtime:tap' ? 'tapped' : 'typed into';
  /**
   * "nothing was tapped" / "nothing was typed", with the object when there is one.
   *
   * `so nothing was typed into (dev server …)` was a sentence with a hole where its object should
   * be [friction run 7, F77]. A run that matched no element has no object to name, so it says
   * "nothing was typed" instead of naming one that is not there.
   */
  const nothing = (withObject: boolean): string =>
    command === 'runtime:tap'
      ? 'nothing was tapped'
      : withObject
        ? `nothing was typed into ${report.testID}`
        : 'nothing was typed';

  switch (report.reason) {
    case 'no-match':
      return {
        message: [
          `No element carrying the testID ${report.testID} was found, so ${nothing(false)} (dev server ${report.devServerUrl}).`,
          `Why: this walks the app's own component tree and matches on the testID prop as written in the JSX, so an element with no testID cannot be addressed at all.${allScreensClause(report)}`,
          `How: run "${PROGRAM_PREFIX} runtime:tree" for the testIDs this screen is carrying${report.allScreens ? '' : `, or "${PROGRAM_PREFIX} runtime:tree --all-screens" for every mounted screen`}. If the element has no testID, add one.`,
        ].join('\n'),
        suggestedCommand: `${PROGRAM_PREFIX} runtime:tree`,
      };
    case 'ambiguous':
      return {
        message: [
          `${report.matched} different elements carry the testID ${report.testID}, so ${nothing(false)} (dev server ${report.devServerUrl}).`,
          `Why: these are ${report.matched} separate elements, not one element spread over several fibers — a list row rendered many times is the usual reason — and acting on the first would be a guess about which one you meant.`,
          `How: pass --index to pick one, from 0 to ${report.matched - 1}. Run "${tree}" to see what each of them is.`,
        ].join('\n'),
        suggestedCommand: `${rerun} --index 0`,
      };
    case 'index-out-of-range':
      return {
        message: [
          `--index named an element that is not there: ${report.matched} element(s) carry the testID ${report.testID}, so ${nothing(false)} (dev server ${report.devServerUrl}).`,
          `Why: the index is zero-based and counts elements, not fibers, so the valid values are 0 to ${report.matched - 1}.`,
          `How: pass --index in that range, or leave it out${report.matched === 1 ? ', since there is only one element to act on' : ''}. Run "${tree}" to see them.`,
        ].join('\n'),
        suggestedCommand: tree,
      };
    case 'disabled':
      return {
        message: [
          `The element carrying ${report.testID} is disabled, so ${nothing(true)} (dev server ${report.devServerUrl}).`,
          `Why: the app says ${disabledPhrase(report)}. React Native disables the interaction at the responder level, which this never goes through — so calling the handler would run code a user cannot reach, and report a pass for something that cannot happen.`,
          `How: make the element usable and run this again, or pass --force to call the handler anyway. A --force run says in its report that the element was disabled.`,
        ].join('\n'),
        suggestedCommand: `${rerun} --force`,
      };
    default:
      break;
  }

  if (report.threw) {
    return {
      message: [
        `The app's own handler threw when ${report.testID} was ${verb} (dev server ${report.devServerUrl}).`,
        `Why: the call was made — ${report.handler} ran on ${report.handlerOn} — and the app's code raised. The exception is in the report above, fenced as app output.`,
        `How: fix the handler, then "${PROGRAM_PREFIX} runtime:reload" so the app runs the fixed code, and run this again. "${PROGRAM_PREFIX} runtime:errors" collects anything else the app reports.`,
      ].join('\n'),
      suggestedCommand: `${PROGRAM_PREFIX} runtime:reload`,
    };
  }

  return {
    message: `${capitalize(nothing(true))} (dev server ${report.devServerUrl}).`,
    suggestedCommand: tree,
  };
}

/** The matched elements of a refusal, each with its index. */
function candidateList(candidates: RuntimeTapJson['candidates']): string {
  return candidates
    .map(
      (candidate) =>
        `[${candidate.index}] ${candidate.component}${candidate.screen == null ? '' : ` on ${candidate.screen}`}`
    )
    .join(', ');
}

/**
 * A tap on an element with no `onPress` and no switch: a real touch is the route that works.
 *
 * @ref llp/0018-interaction-commands.rfc.md §A tap on a switch toggles it. Not `runtime:tree`:
 * the agent has usually read the tree already, and that line sent it back in a loop (N2-38).
 */
function explainNoTapHandler(report: RuntimeTapJson, touch: TouchTarget): InteractFailure {
  // With an --index, only that element is known to have no handler.
  const refused =
    report.index == null
      ? report.candidates
      : report.candidates.filter((candidate) => candidate.index === report.index);
  const several = refused.length > 1;
  const { open, press } = touchRoute(touch);
  const eas = easTouchRoute(touch.appId);
  const elsewhere =
    touch.device == null
      ? ` With several devices booted, add --udid <udid> or --serial <serial>. On an EAS session, run "${eas.open}" and "${eas.press}".`
      : '';
  return {
    message: [
      several
        ? `None of the ${report.matched} elements carrying ${report.testID} has onPress or a switch, so nothing was tapped (dev server ${report.devServerUrl}).`
        : `The element carrying ${report.testID} has no onPress and no switch, so nothing was tapped (dev server ${report.devServerUrl}).`,
      `Why: this command calls onPress, or onValueChange(!value) where value is a boolean. No fiber of ${several ? 'these elements' : 'this element'} has either, and no ancestor has onPress: ${candidateList(refused)}.`,
      `How: touch it through the device. Run "${open}", which prints the screen with @eN refs, then "${press}" with the ref of ${report.testID}.${elsewhere}`,
    ].join('\n'),
    suggestedCommand: open,
  };
}

/** Typing into an element with no `onChangeText`. */
function explainNoTypeHandler(report: RuntimeTypeJson): InteractFailure {
  const tree = `${PROGRAM_PREFIX} runtime:tree --testID ${quoted(report.testID)}`;
  // @ref llp/0018 §Eight shipped decisions — friction run 7, F80. With several candidates and
  // none of them carrying the prop, the answer used to be "pass --index": advice for choosing
  // between two elements this command cannot drive either of. Both facts, in the order that
  // decides what to do next.
  const several = report.matched > 1;
  return {
    message: [
      several
        ? `None of the ${report.matched} elements carrying ${report.testID} has onChangeText, so nothing was typed into ${report.testID} (dev server ${report.devServerUrl}).`
        : `The element carrying ${report.testID} has no onChangeText, so nothing was typed into ${report.testID} (dev server ${report.devServerUrl}).`,
      several
        ? `Why: ${report.matched} separate elements carry this testID and no fiber of any of them carries onChangeText, nor does any of their ancestors — so --index would only choose between elements this command cannot drive. ${candidateList(report.candidates)}.`
        : `Why: no fiber of this element carries onChangeText, and neither does any of its ancestors — ${report.component ?? 'the element'} is not something this command can drive.`,
      `How: run "${tree}" for what ${several ? 'each of them does' : 'this element does'} carry, or "${PROGRAM_PREFIX} runtime:tree" for the elements on this screen that have a handler.`,
    ].join('\n'),
    suggestedCommand: tree,
  };
}

/** A clause reused as a sentence. */
function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * The refusal for a project whose entry bundle does not compile, before the app was asked anything.
 *
 * @ref llp/0018-interaction-commands.rfc.md §Shape of the code — friction run 7, F62.
 *
 * The same words `runtime:reload` refuses with, because it is the same fact about the same bundle:
 * these three commands read and drive the bundle the app is *running*, and a bundle that no longer
 * compiles is one the app cannot have reloaded onto — so the projection describes the code from
 * before the edit, and a `--verify` diff of it reported a change as "verified" for a file that does
 * not build.
 *
 * @param what what did not happen, e.g. `nothing was tapped`.
 * @param rerun this command as the caller ran it, for the sentence that says to run it again.
 */
export function explainBundleRefusal(
  bundle: BundleCheckJson,
  { what, rerun }: { what: string; rerun: string }
): { message: string; suggestedCommand: string | null } {
  if (bundle.ok !== false) {
    // The interact commands read a native app, so the bundle's platform is `ios` or `android` on
    // every path that reaches here. When it somehow is not, name both flags in the prose and let
    // `rerun` — which is runnable as printed — be the machine-readable suggestion.
    const smokePlatform = statedSmokePlatform(bundle.platform);
    const smoke = smokePlatform ? smokeCommand(smokePlatform) : `${PROGRAM_PREFIX} smoke --ios`;
    return {
      message: [
        `The entry bundle check could not confirm the current build, so ${what}.`,
        `Why: ${bundle.reason ?? 'the bundler gave no answer about the entry bundle'}. It is unknown whether the app is running the code on disk.`,
        `How: run "${smoke}"${smokePlatform ? '' : '" or "--android"'} to wait for the bundle and the app together, then run "${rerun}" again. Pass --no-bundle-check to read the app without asking about the bundle first.`,
      ].join('\n'),
      suggestedCommand: smokePlatform ? smoke : rerun,
    };
  }

  const error = bundle.error;
  if (error?.source === 'manifest') {
    return {
      message: `The native manifest failed, so ${what}.\n${describeManifestFailure(error)}\nThen repeat your original command.`,
      suggestedCommand: null,
    };
  }
  const where = [error?.filename, error?.lineNumber, error?.column]
    .filter((part) => part != null)
    .join(':');
  return {
    message: [
      `This project's entry bundle does not compile, so ${what}.`,
      `Why: the bundler stopped${where ? ` at ${where}` : ''} — ${error?.message ?? 'it reported an error'}. The app on the device is still running the bundle from before that edit, so what this command would have read is the old code, and a pass for it would be a pass for code that no longer exists.`,
      `How: fix ${where || 'the file the bundler named'}, then "${PROGRAM_PREFIX} runtime:reload" so the app runs the fixed code, and run "${rerun}" again. Pass --no-bundle-check to act on the app as it is, which is only useful when you mean to drive a bundle you know is stale.`,
      ...(error?.snippet ? [error.snippet] : []),
    ].join('\n'),
    suggestedCommand: `${PROGRAM_PREFIX} runtime:reload`,
  };
}

/** Bound the change details in JSON even when a single row contains a long string. */
const MIN_VERIFY_DETAIL_BYTES = 8 * 1024;
/** Room for one change of a usual size, so that a higher change limit does show more changes. */
const VERIFY_BYTES_PER_CHANGE = 512;

/**
 * What makes a node of one walk the same node in the other.
 *
 * Untagged text can move as rows mount and unmount, so its content identifies it, not its position.
 * The element that contains it is a part of the identity: a "✓" that moves to another option is a
 * change of both options, not a row that moved.
 */
function identityOf(node: TreeNodeJson): string {
  return node.testID == null
    ? JSON.stringify(['untagged', node.component, node.screen, node.within, node.text])
    : JSON.stringify(['testID', node.testID]);
}

/** Whether an identity has the same number of nodes in both walks. */
function sameCountIn(first: string[], second: string[]): (id: string) => boolean {
  const count = (ids: string[]) => {
    const counts = new Map<string, number>();
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    return counts;
  };
  const [firstCounts, secondCounts] = [count(first), count(second)];
  return (id) => firstCounts.get(id) === secondCounts.get(id);
}

/**
 * Whether the nodes that both walks have are in a different order.
 *
 * Only an identity with the same count in both walks is compared. A filter that removes the first
 * of two rows with the same text leaves no way to tell which of the two stayed, and pairing them by
 * occurrence would report a move that did not happen.
 */
function isReordered(before: TreeNodeJson[], after: TreeNodeJson[]): boolean {
  const identities = (nodes: TreeNodeJson[]) =>
    nodes.map((node) => JSON.stringify([node.screen, identityOf(node)]));
  const [first, second] = [identities(before), identities(after)];
  const isComparable = sameCountIn(first, second);
  const secondOrder = second.filter(isComparable);
  return first.filter(isComparable).some((id, i) => id !== secondOrder[i]);
}

/** Compare the full walks, then select which changes to show. */
export function diffSnapshots(
  before: TreeNodeJson[],
  after: TreeNodeJson[],
  waitedMs: number,
  maxChanges = DEFAULT_MAX_VERIFY_CHANGES
): TapVerifyJson {
  const hasSameCount = sameCountIn(before.map(identityOf), after.map(identityOf));
  const keyed = (nodes: TreeNodeJson[]) => {
    const seen = new Map<string, number>();
    const out = new Map<string, { node: TreeNodeJson; label: string }>();
    for (const node of nodes) {
      const identity = identityOf(node);
      // An unequal count hides which untagged switch left, so its value tells the switches apart.
      const base =
        node.testID != null || hasSameCount(identity)
          ? identity
          : JSON.stringify([identity, node.value]);
      const ordinal = seen.get(base) ?? 0;
      seen.set(base, ordinal + 1);
      const label = node.testID ?? `@${node.component}`;
      out.set(JSON.stringify([base, ordinal]), {
        node,
        label: ordinal === 0 ? label : `${label}#${ordinal}`,
      });
    }
    return out;
  };

  const first = keyed(before);
  const second = keyed(after);
  const added: TreeNodeJson[] = [];
  const removed: TreeNodeJson[] = [];
  const changedText: TapVerifyJson['changedText'] = [];
  const changedValue: TapVerifyJson['changedValue'] = [];

  for (const [key, { node, label }] of second) {
    const was = first.get(key)?.node;
    if (!was) {
      added.push(node);
    } else {
      if (was.text !== node.text) {
        changedText.push({ key: label, before: was.text, after: node.text });
      }
      if (was.value !== node.value) {
        changedValue.push({
          key: label,
          within: node.within ?? null,
          before: was.value,
          after: node.value,
        });
      }
    }
  }
  for (const [key, { node }] of first) {
    if (!second.has(key)) {
      removed.push(node);
    }
  }

  const reordered = isReordered(before, after);
  const total = added.length + removed.length + changedText.length + changedValue.length;
  const shown: Pick<TapVerifyJson, 'added' | 'removed' | 'changedText' | 'changedValue'> = {
    added: [],
    removed: [],
    changedText: [],
    changedValue: [],
  };
  let shownCount = 0;
  let bytesLeft = Math.max(MIN_VERIFY_DETAIL_BYTES, maxChanges * VERIFY_BYTES_PER_CHANGE);
  const show = <T>(change: T | undefined, list: T[]) => {
    if (change === undefined || shownCount >= maxChanges) return;
    // The report nests each entry six spaces in, followed by a comma and newline.
    const encoded = JSON.stringify(change, null, 2);
    const bytes = Buffer.byteLength(encoded) + 6 * encoded.split('\n').length + 2;
    if (bytes > bytesLeft) return;
    list.push(change);
    shownCount++;
    bytesLeft -= bytes;
  };
  // One of each kind in turn, so that a bulk change of one kind does not hide the others.
  for (let i = 0; i < total && shownCount < maxChanges; i++) {
    show(changedValue[i], shown.changedValue);
    show(changedText[i], shown.changedText);
    show(added[i], shown.added);
    show(removed[i], shown.removed);
  }

  return {
    waitedMs,
    changed: total > 0 || reordered,
    reordered,
    omittedChanges: total - shownCount,
    ...shown,
  };
}
