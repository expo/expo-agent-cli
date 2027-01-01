// @ref llp/0035-one-device-per-worktree.rfc.md §Session cleanup
import { isLive, probeCloudSessionAsync } from '../device/cloudSimulator';
import { live, readCloudBindings } from '../deviceBinding/cloud';
import { releaseCloudSessionsAsync } from '../deviceBinding/cloudRelease';
import { deviceUnavailableError, isRegistryUnwritable } from '../deviceBinding/errors';
import { deviceReport } from '../deviceBinding/records';
import type { ReleasedDevice } from '../deviceBinding';
import { firstLine } from '../utils/text';
import { debugEvent } from './events';

export async function stopCloudSessionsAsync(projectRoot: string) {
  const { bindings, unreadable } = readCloudBindings(projectRoot);
  const probe = await probeCloudSessionAsync({
    projectRoot,
    boundIds: live(bindings, new Date()).map(({ device }) => device.id),
  });
  const primary = isLive(probe) ? probe.session : null;
  // EAS gave no answer, so the session that the dotenv names can still be up.
  const unverified =
    probe.state === 'unknown' && !bindings.some(({ device }) => device.id === probe.sessionId)
      ? probe.sessionId
      : null;
  const primaryId = primary?.id ?? unverified;
  const ids = new Set([
    ...(primaryId ? [primaryId] : []),
    ...bindings.map(({ device }) => device.id),
  ]);
  let session = {
    id: primaryId,
    stopped: false,
    reason:
      probe.state === 'unknown' || probe.state === 'unavailable'
        ? probe.reason
        : !primary && unreadable[0]
          ? unreadable[0].fault.why
          : null,
    platform: primary?.platform ?? null,
  };
  let deviceError: string | null = null;
  const devices: ReleasedDevice[] = [];
  const { releases, lockError } = await releaseCloudSessionsAsync(
    projectRoot,
    [...ids],
    'dev:stop --eas'
  );
  const unwritable = isRegistryUnwritable(lockError);
  // A lock that was not taken removed nothing: a stop that worked leaves its record.
  const recordStays = unwritable
    ? `stopped, but its record stays: ${firstLine(lockError.message)}`
    : lockError?.message;
  for (const { id, ok, reason } of releases) {
    const binding = bindings.find(({ device }) => device.id === id);
    const platform = binding?.device.platform ?? (id === primary?.id ? primary.platform : null);
    debugEvent('stop_session', { sessionId: id, ok, platform });
    if (!ok) deviceError ??= reason ?? `Could not stop EAS session ${id}`;
    if (id === primaryId) session = { id, stopped: ok, reason, platform };
    const kept = ok && recordStays;
    if (binding && (kept || id !== primaryId))
      devices.push({
        ...deviceReport(binding),
        released: kept ? null : ok,
        shutDown: ok,
        reason: kept || reason,
      });
  }
  if (unreadable[0]) deviceError ??= deviceUnavailableError('unreadable', unreadable[0]).message;
  // A stopped session does not bill, so a record that no command can remove here is not a failure.
  if (lockError && !unwritable) deviceError ??= lockError.message;
  return { session, devices, deviceError };
}
