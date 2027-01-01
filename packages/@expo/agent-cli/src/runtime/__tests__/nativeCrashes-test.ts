import { describe, expect, it } from 'vitest';

import { parseAndroidCrashes, parseIosCrash } from '../nativeCrashRecords';

const appId = 'dev.expo.example';
const udid = '4492D2FA-8B88-40AF-A02B-EB32C579356E';
const since = Date.parse('2026-12-09T07:10:00Z');

function ips(overrides = {}) {
  return [
    JSON.stringify({ bundleID: appId, bug_type: '309' }),
    JSON.stringify({
      coalitionName: `com.apple.CoreSimulator.SimDevice.${udid}`,
      captureTime: '2026-12-09 08:10:50.8069 +0100',
      exception: { type: 'EXC_CRASH', signal: 'SIGABRT' },
      faultingThread: 0,
      threads: [{ frames: [{ symbol: 'abort' }, { imageIndex: 0, imageOffset: 32 }] }],
      usedImages: [{ name: 'Example' }],
      ...overrides,
    }),
  ].join('\n');
}

describe('native crash evidence', () => {
  it('uses the faulting thread and excludes a different app, simulator, or time', () => {
    expect(parseIosCrash(ips(), { appId, udid, since })).toMatchObject({
      source: 'native-crash',
      message: 'EXC_CRASH (SIGABRT)',
      stack: 'abort\nExample + 0x20 (unresolved)',
    });
    for (const scope of [
      { appId: appId + '.other', udid, since },
      { appId, udid: udid.slice(1), since },
      { appId, udid, since: since + 60_000 },
    ]) {
      expect(parseIosCrash(ips(), scope)).toBeNull();
    }
  });

  // Apple writes a report with the bug type of a crash for a process that it did not end. The first
  // row has the fields of ENG-30331, from an XPC fault in an iOS simulator.
  it.each([
    {
      name: 'a simulated fault',
      report: {
        isSimulated: 1,
        exception: { type: 'EXC_GUARD' },
        termination: { namespace: 'LIBXPC', indicator: 'XPC_EXIT_REASON_FAULT' },
      },
    },
    { name: 'a non-fatal condition', report: { isNonFatal: 1 } },
  ])('does not call $name a crash', ({ report }) => {
    expect(parseIosCrash(ips(report), { appId, udid, since })).toBeNull();
  });

  it('keeps Java and native crash frames for the exact package after the cutoff', () => {
    const log = [
      '--------- beginning of crash',
      '1796800250.000 101 101 E AndroidRuntime: FATAL EXCEPTION: main',
      '1796800250.000 101 101 E AndroidRuntime: Process: dev.expo.example, PID: 101',
      '1796800250.000 101 101 E AndroidRuntime: java.lang.IllegalStateException: startup',
      '1796800250.000 101 101 E AndroidRuntime:     at example.MainActivity.onCreate(MainActivity.java:12)',
      '1796800251.000 102 102 E AndroidRuntime: FATAL EXCEPTION: main',
      '1796800251.000 102 102 E AndroidRuntime: Process: dev.expo.example.other, PID: 102',
      '1796800251.000 102 102 E AndroidRuntime: java.lang.Error: foreign',
      '1796800252.000 300 300 F DEBUG   : Cmdline: dev.expo.example:worker',
      '1796800252.000 300 300 F DEBUG   : pid: 103, tid: 104, name: worker  >>> dev.expo.example:worker <<<',
      '1796800252.000 300 300 F DEBUG   : signal 6 (SIGABRT), code -1 (SI_QUEUE)',
      '1796800252.000 300 300 F DEBUG   :       #00 pc 0000000000032a38  /system/lib64/libc.so (abort+164)',
    ].join('\n');
    expect(parseAndroidCrashes(log, { appId, since })).toEqual([
      expect.objectContaining({
        source: 'native-crash',
        message: 'java.lang.IllegalStateException: startup',
        stack: 'at example.MainActivity.onCreate(MainActivity.java:12)',
      }),
      expect.objectContaining({
        source: 'native-crash',
        message: 'signal 6 (SIGABRT), code -1 (SI_QUEUE)',
        stack: expect.stringContaining('(abort+164)'),
      }),
    ]);
    expect(parseAndroidCrashes(log, { appId, since: since + 60_000 })).toEqual([]);
  });
});
