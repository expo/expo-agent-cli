// @ref llp/0004-smart-start-and-project-state.rfc.md §Reported by status
// A per-call timeout cannot bound a fallback chain, so one scope is carried by AsyncLocalStorage,
// and every subprocess spawned under it registers here.

import { AsyncLocalStorage } from 'async_hooks';
import type { ChildProcess } from 'child_process';

import { killProcessTree } from './processGroup';

interface SubprocessScope {
  signal: AbortSignal;
  children: Set<ChildProcess>;
  /** Only the scope of a deadline has one. */
  extend?: (ms: number) => void;
}

const scopes = new AsyncLocalStorage<SubprocessScope>();

/**
 * Run `work` until `signal` aborts. Then every subprocess still running under it is killed, no
 * further one may start, and the returned promise rejects with the reason of the signal.
 */
export async function withSubprocessScopeAsync<T>(
  signal: AbortSignal,
  work: () => Promise<T>,
  extend?: SubprocessScope['extend']
): Promise<T> {
  const scope: SubprocessScope = { signal, children: new Set(), extend };
  let end = () => {};
  const ended = new Promise<never>((_, reject) => {
    end = () => {
      for (const child of scope.children) {
        killProcessTree(child, 'SIGKILL');
      }
      reject(signal.reason);
    };
  });
  signal.addEventListener('abort', end);
  try {
    return await Promise.race([scopes.run(scope, work), ended]);
  } finally {
    signal.removeEventListener('abort', end);
  }
}

/** {@link withSubprocessScopeAsync} that ends after `timeoutMs`, with `message`. */
export async function withSubprocessDeadlineAsync<T>(
  timeoutMs: number,
  message: string,
  work: () => Promise<T>
): Promise<T> {
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const extend = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => deadline.abort(new Error(message)), ms);
    timer.unref?.();
  };
  extend(timeoutMs);
  try {
    return await withSubprocessScopeAsync(deadline.signal, work, extend);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Give the enclosing deadline `ms` more from now. For a step whose cost the caller could not
 * know when it sized the budget — launching an app on a phone and waiting for its answer. A no-op
 * outside a deadline, or once it has expired.
 */
export function extendSubprocessDeadline(ms: number): void {
  const scope = scopes.getStore();
  if (!scope?.signal.aborted) scope?.extend?.(ms);
}

/** Called before a spawn: a scope that ended must not start its fallback. Throws when it has. */
export function assertSubprocessDeadline(): void {
  scopes.getStore()?.signal.throwIfAborted();
}

/** Called after a spawn, so the enclosing scope can stop the child when it ends. */
export function trackSubprocessDeadline(child: ChildProcess): void {
  const scope = scopes.getStore();
  if (!scope) {
    return;
  }
  scope.children.add(child);
  const remove = () => scope.children.delete(child);
  child.once('close', remove);
  child.once('error', remove);
}
