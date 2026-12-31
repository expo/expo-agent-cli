// @ref llp/0018-interaction-commands.rfc.md §What `--verify` claims
// What changed between the walk before a tap and the walk after it.
//
// A node with a testID is found again by that testID. A node without one is not: its text is a
// value, and the new value of one text can be the old value of another. Such nodes are compared as
// a sequence, inside the tagged element that contains them.

import { DEFAULT_MAX_VERIFY_CHANGES } from './resolveOptions';
import type { TapVerifyJson, TreeNodeJson } from './types';

type Changes = Pick<TapVerifyJson, 'added' | 'removed' | 'changedText' | 'changedValue'>;

/** Bound the change details in JSON even when a single row contains a long string. */
const MIN_DETAIL_BYTES = 8 * 1024;
/** Room for one change of a usual size, so that a higher change limit does show more changes. */
const BYTES_PER_CHANGE = 512;
/** The largest table that {@link align} fills: 2000 by 2000 nodes, 16 MB. */
const MAX_ALIGN_CELLS = 4_000_000;

interface Entry {
  node: TreeNodeJson;
  /** The screen and the containing element of a node with no testID, or null for a tagged node. */
  place: string | null;
  /** What makes a node of one walk comparable with a node of the other. */
  identity: string;
  /** The same node in the other walk. */
  pair: Entry | null;
}

function entryOf(node: TreeNodeJson): Entry {
  const place = node.testID == null ? JSON.stringify([node.screen, node.within ?? null]) : null;
  const identity =
    place == null
      ? JSON.stringify([node.screen, node.testID])
      : JSON.stringify([place, node.component, node.text]);
  return { node, place, identity, pair: null };
}

function pair(was: Entry, now: Entry): void {
  was.pair = now;
  now.pair = was;
}

function groupBy(entries: Entry[], keyOf: (entry: Entry) => string): Map<string, Entry[]> {
  const groups = new Map<string, Entry[]>();
  for (const entry of entries) {
    const key = keyOf(entry);
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  return groups;
}

/** Pair the first free entry of each key with the first free one of the other walk, and so on. */
function pairByOccurrence(before: Entry[], after: Entry[], keyOf: (entry: Entry) => string): void {
  const free = (entries: Entry[]) =>
    groupBy(
      entries.filter((entry) => !entry.pair),
      keyOf
    );
  const first = free(before);
  for (const [key, entries] of free(after)) {
    const group = first.get(key) ?? [];
    entries.slice(0, group.length).forEach((entry, i) => pair(group[i]!, entry));
  }
}

function isPermutation(before: Entry[], after: Entry[]): boolean {
  if (before.length !== after.length) return false;
  const sorted = (entries: Entry[]) => entries.map((entry) => entry.identity).sort();
  const second = sorted(after);
  return sorted(before).every((identity, i) => identity === second[i]);
}

function isSameOrder(before: Entry[], after: Entry[]): boolean {
  return before.every((entry, i) => entry.identity === after[i]?.identity);
}

/**
 * Pair the entries of two sequences that are in the same order: their longest common subsequence.
 *
 * Of two that are equally long, take the one that keeps more entries at their position. A quantity
 * and a total that both change then keep their labels.
 */
function align(before: Entry[], after: Entry[]): void {
  let start = 0;
  let [n, m] = [before.length, after.length];
  while (start < n && start < m && before[start]!.identity === after[start]!.identity) {
    pair(before[start]!, after[start]!);
    start++;
  }
  while (n > start && m > start && before[n - 1]!.identity === after[m - 1]!.identity) {
    pair(before[--n]!, after[--m]!);
  }
  const [first, second] = [before.slice(start, n), after.slice(start, m)];
  [n, m] = [first.length, second.length];
  if (n * m > MAX_ALIGN_CELLS) {
    // The additions and removals stay correct. Only a text that moved is not reported.
    pairByOccurrence(first, second, (entry) => entry.identity);
    return;
  }

  const width = m + 1;
  const best = new Uint32Array((n + 1) * width);
  const scoreOfPair = (i: number, j: number): number => {
    if (first[i]!.identity !== second[j]!.identity) return 0;
    const isAtItsPosition = i === j || n - i === m - j;
    return best[(i + 1) * width + j + 1]! + 10_000 + (isAtItsPosition ? 1 : 0);
  };
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      best[i * width + j] = Math.max(
        scoreOfPair(i, j),
        best[(i + 1) * width + j]!,
        best[i * width + j + 1]!
      );
    }
  }
  for (let i = 0, j = 0; i < n && j < m;) {
    const score = best[i * width + j]!;
    if (score > 0 && score === scoreOfPair(i, j)) pair(first[i++]!, second[j++]!);
    else if (score === best[(i + 1) * width + j]) i++;
    else j++;
  }
}

/** Pair the nodes of the two walks. Returns whether the same nodes are in another order. */
function pairWalks(before: Entry[], after: Entry[]): boolean {
  const isTagged = (entry: Entry) => entry.place == null;
  pairByOccurrence(before.filter(isTagged), after.filter(isTagged), (entry) =>
    String(entry.node.testID)
  );

  const placesOf = (entries: Entry[]) =>
    groupBy(
      entries.filter((entry) => !isTagged(entry)),
      (entry) => entry.place!
    );
  const secondPlaces = placesOf(after);
  /** The places whose nodes are the same, so that their order can be compared. */
  const comparable = new Set<string>();
  for (const [place, first] of placesOf(before)) {
    const second = secondPlaces.get(place) ?? [];
    if (!isPermutation(first, second)) {
      align(first, second);
      continue;
    }
    comparable.add(place);
    if (!isSameOrder(first, second)) {
      // A switch moves with its row, so the same value comes first.
      pairByOccurrence(first, second, (entry) =>
        JSON.stringify([entry.identity, entry.node.value])
      );
    }
    pairByOccurrence(first, second, (entry) => entry.identity);
  }

  // A repeated testID whose count changed does not show which of its nodes stayed.
  const countsOf = (entries: Entry[]) => groupBy(entries.filter(isTagged), (e) => e.identity);
  const [firstCounts, secondCounts] = [countsOf(before), countsOf(after)];
  const isComparable = ({ place, identity }: Entry) =>
    place == null
      ? firstCounts.get(identity)?.length === secondCounts.get(identity)?.length
      : comparable.has(place);
  return !isSameOrder(before.filter(isComparable), after.filter(isComparable));
}

function changesOf(before: Entry[], after: Entry[]): Changes {
  const changes: Changes = { added: [], removed: [], changedText: [], changedValue: [] };
  const seen = new Map<string, number>();
  for (const { node, place, pair: was } of after) {
    const name = node.testID ?? `@${node.component}`;
    const kind = JSON.stringify([place, name]);
    const ordinal = seen.get(kind) ?? 0;
    seen.set(kind, ordinal + 1);
    if (!was) {
      changes.added.push(node);
      continue;
    }
    const key = ordinal === 0 ? name : `${name}#${ordinal}`;
    if (was.node.text !== node.text) {
      changes.changedText.push({ key, before: was.node.text, after: node.text });
    }
    if (was.node.value !== node.value) {
      changes.changedValue.push({
        key,
        within: node.within ?? null,
        before: was.node.value,
        after: node.value,
      });
    }
  }
  changes.removed = before.filter((entry) => !entry.pair).map((entry) => entry.node);
  return changes;
}

function countOf({ added, removed, changedText, changedValue }: Changes): number {
  return added.length + removed.length + changedText.length + changedValue.length;
}

/** Select the changes to show. */
function limitChanges(all: Changes, total: number, maxChanges: number): Changes {
  const shown: Changes = { added: [], removed: [], changedText: [], changedValue: [] };
  let shownCount = 0;
  let bytesLeft = Math.max(MIN_DETAIL_BYTES, maxChanges * BYTES_PER_CHANGE);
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
    show(all.changedValue[i], shown.changedValue);
    show(all.changedText[i], shown.changedText);
    show(all.added[i], shown.added);
    show(all.removed[i], shown.removed);
  }
  return shown;
}

/** Compare the full walks, then select which changes to show. */
export function diffSnapshots(
  before: TreeNodeJson[],
  after: TreeNodeJson[],
  waitedMs: number,
  maxChanges = DEFAULT_MAX_VERIFY_CHANGES
): TapVerifyJson {
  const [first, second] = [before.map(entryOf), after.map(entryOf)];
  const reordered = pairWalks(first, second);
  const all = changesOf(first, second);
  const total = countOf(all);
  const shown = limitChanges(all, total, maxChanges);
  return {
    waitedMs,
    changed: total > 0 || reordered,
    reordered,
    omittedChanges: total - countOf(shown),
    ...shown,
  };
}
