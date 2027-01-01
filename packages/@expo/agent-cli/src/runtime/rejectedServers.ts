// @ref llp/0004-smart-start-and-project-state.rfc.md §Discovery ladder
// What the ladder says about the servers that answered and that it did not accept.

import type { DevServerProbe, ForeignDevServer } from './devServer';

/**
 * The miss that names the rejected servers, or null when there is none.
 *
 * @param rejected port to the project root that its server names, null when it named none.
 */
export function rejectedServersMiss(
  rejected: ReadonlyMap<number, string | null>,
  { projectRoot, statusTimeoutMs }: { projectRoot: string | undefined; statusTimeoutMs: number }
): DevServerProbe | null {
  if (rejected.size === 0) return null;
  const foreignServers: ForeignDevServer[] = [];
  const unprovedPorts: number[] = [];
  for (const [port, root] of [...rejected].sort(([a], [b]) => a - b)) {
    if (root == null) unprovedPorts.push(port);
    else foreignServers.push({ port, projectRoot: root });
  }
  const reasons: string[] = [];
  if (foreignServers.length > 0) {
    const named = foreignServers.map((s) => `${s.port} (${s.projectRoot})`).join(', ');
    reasons.push(
      `a dev server answered on port ${named}, but it serves another project, not ${projectRoot}`
    );
  }
  if (unprovedPorts.length > 0) {
    reasons.push(
      `a dev server answered on port ${unprovedPorts.join(', ')}, but its /status did not answer within ${statusTimeoutMs}ms, so it is not shown to serve ${projectRoot}`
    );
  }
  return {
    reachable: false,
    targets: [],
    reason: reasons.join('; '),
    ...(foreignServers.length > 0 ? { foreignServers } : {}),
    ...(unprovedPorts.length > 0 ? { unprovedPorts } : {}),
  };
}
