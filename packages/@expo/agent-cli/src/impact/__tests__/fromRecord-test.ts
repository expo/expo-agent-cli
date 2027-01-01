// @ref llp/0011-impact-and-freshness.rfc.md §Two things called impact
//
// The headline `@expo/agent-cli status` prints for free. The tests that matter are the ones about what it
// refuses to say: this answers `null` wherever `@expo/agent-cli impact` answers `needs-native-build`,
// because a gate has to name a class and a report does not.

import type { LastBuildFingerprint } from '../../plan/lastBuild';
import type { FingerprintSource } from '../../project/fingerprint';
import { listChangedFilesAsync } from '../changedFiles';
import { classifyAgainstRecordedBuild, refineWithChangedFilesAsync } from '../fromRecord';

vi.mock('../changedFiles', () => ({ listChangedFilesAsync: vi.fn() }));

/** One autolinked native module, in the shape the sourcer emits. */
function nativeModule(hash: string): FingerprintSource {
  return {
    type: 'dir',
    filePath: 'node_modules/react-native-mmkv',
    reasons: ['rncoreAutolinkingIos'],
    hash,
  };
}

/** A file outside the native surface as far as the fingerprint is concerned. */
function appConfig(hash: string): FingerprintSource {
  return { type: 'file', filePath: 'app.json', reasons: ['expoConfig'], hash };
}

function recorded(hash: string, sources: FingerprintSource[] | null): LastBuildFingerprint {
  return { hash, sources };
}

describe(classifyAgainstRecordedBuild, () => {
  // @ref ../fromRecord §MEMO — `status` asks this twice per platform, about the same two lists,
  // and the diff underneath walks every fingerprint source. The identity of the answer is the
  // observable half of "it was not computed again".
  it(`should answer a repeat of the same question without diffing again`, () => {
    const record = recorded('base', [appConfig('a')]);
    const head = { hash: 'head', sources: [appConfig('a'), nativeModule('b')] };

    const first = classifyAgainstRecordedBuild('ios', record, head);

    expect(classifyAgainstRecordedBuild('ios', record, head)).toBe(first);
    // Per platform, because the answer is: the same record and the same working tree still say
    // different things about ios and android.
    expect(classifyAgainstRecordedBuild('android', record, head)).not.toBe(first);
    // And per input, so a second record with the same hashes never reads the first's answer.
    expect(classifyAgainstRecordedBuild('ios', recorded('base', [appConfig('a')]), head)).not.toBe(
      first
    );
  });

  it(`should classify an added autolinked module as needing a native build`, () => {
    const impact = classifyAgainstRecordedBuild('ios', recorded('base', [appConfig('a')]), {
      hash: 'head',
      sources: [appConfig('a'), nativeModule('b')],
    });

    expect(impact).toMatchObject({
      class: 'needs-native-build',
      fingerprintChanged: true,
      changedCount: 1,
    });
    expect(impact.reason).toContain('autolinked native modules changed');
    expect(impact.changedSources).toEqual([
      expect.objectContaining({
        op: 'added',
        path: 'node_modules/react-native-mmkv',
        kind: 'native-module',
      }),
    ]);
  });

  // @ref ../classify §sourceNeedsPrebuild. Both halves of the module split, next to each other,
  // because the pair is the finding: the operation is what tells an added dependency apart from an
  // SDK upgrade, and only one of the two changes what prebuild would write.
  it(`should need no prebuild for a module that was added or removed`, () => {
    const before = [appConfig('a'), nativeModule('b')];

    const added = classifyAgainstRecordedBuild('ios', recorded('base', [appConfig('a')]), {
      hash: 'head',
      sources: before,
    });
    const removed = classifyAgainstRecordedBuild('ios', recorded('base', before), {
      hash: 'head',
      sources: [appConfig('a')],
    });

    // Still a build — the binary does not contain the module either way — and not a prebuild.
    expect(added).toMatchObject({ class: 'needs-native-build', needsPrebuild: false });
    expect(removed).toMatchObject({ class: 'needs-native-build', needsPrebuild: false });
  });

  // @ref ../classify §TEMPLATE_PACKAGES — the one dependency that is an exception to the rule
  // above [asked — Kudo, 2026-09-07]. Prebuild generates the native project from the template the
  // installed `expo` selects, so this package's own movement changes the output and not only the
  // inputs. `expo-observe` is the near miss that must not read as it.
  it(`should need a prebuild when the expo package itself moved`, () => {
    const withoutExpo = [appConfig('a')];
    const expoModule: FingerprintSource = {
      type: 'dir',
      filePath: 'node_modules/expo',
      reasons: ['expoAutolinkingIos'],
      hash: 'e1',
    };

    const added = classifyAgainstRecordedBuild('ios', recorded('base', withoutExpo), {
      hash: 'head',
      sources: [...withoutExpo, expoModule],
    });

    expect(added).toMatchObject({ needsPrebuild: true });
    // The same operation, one directory along, is the case the split exists for.
    expect(
      classifyAgainstRecordedBuild('ios', recorded('base', withoutExpo), {
        hash: 'head',
        sources: [...withoutExpo, { ...expoModule, filePath: 'node_modules/expo-observe' }],
      })
    ).toMatchObject({ needsPrebuild: false });
  });

  it(`should recognise the expo package in every shape the fingerprint labels it with`, () => {
    const before = [appConfig('a')];
    const labels = [
      { filePath: 'node_modules/expo' },
      // `path.relative` on Windows, which is where the sourcer builds this path.
      { filePath: 'node_modules\\expo' },
      // A nested install, which is still this project's `expo`.
      { filePath: 'apps/mobile/node_modules/expo' },
      // The pinned-package shape, which the sourcer emits as `contents` with the reason as its
      // id [observed — `@expo/fingerprint` `sourcer/Packages.ts`]. Its label is that id.
      { type: 'contents', id: 'package:expo' },
    ];

    for (const label of labels) {
      const impact = classifyAgainstRecordedBuild('ios', recorded('base', before), {
        hash: 'head',
        sources: [
          ...before,
          {
            type: 'dir',
            reasons: ['expoAutolinkingIos'],
            hash: 'e1',
            ...label,
          } as FingerprintSource,
        ],
      });
      expect(impact.needsPrebuild, JSON.stringify(label)).toBe(true);
    }
  });

  it(`should need a prebuild when a module's own contents changed`, () => {
    const impact = classifyAgainstRecordedBuild(
      'ios',
      recorded('base', [appConfig('a'), nativeModule('b')]),
      { hash: 'head', sources: [appConfig('a'), nativeModule('b2')] }
    );

    expect(impact).toMatchObject({ class: 'needs-native-build', needsPrebuild: true });
  });

  // An empty diff is decided, not a fallback: the sources were compared one by one.
  it(`should classify an unmoved native surface as js-only`, () => {
    const sources = [appConfig('a'), nativeModule('b')];

    const impact = classifyAgainstRecordedBuild('ios', recorded('same', sources), {
      hash: 'same',
      sources,
    });

    expect(impact).toMatchObject({
      class: 'js-only',
      fingerprintChanged: false,
      changedCount: 0,
      changedSources: [],
    });
    expect(impact.reason).toContain('unchanged');
  });

  it(`should take the strongest class when several kinds moved at once`, () => {
    const impact = classifyAgainstRecordedBuild('ios', recorded('base', [appConfig('a')]), {
      hash: 'head',
      sources: [appConfig('changed'), nativeModule('b')],
    });

    expect(impact.class).toBe('needs-native-build');
    expect(impact.changedCount).toBe(2);
  });

  // The hash moved in each case, because it is over both platforms.
  describe.each([
    ['ios', 'android'],
    ['android', 'ios'],
  ] as const)('the sources of %s', (platform, other) => {
    const linked = (name: 'ios' | 'android', hash: string): FingerprintSource => ({
      type: 'dir',
      filePath: `modules/greeter/${name}`,
      reasons: [name === 'ios' ? 'expoAutolinkingIos' : 'expoAutolinkingAndroid'],
      hash,
    });
    const bare = (name: string, hash: string | null): FingerprintSource => ({
      type: 'dir',
      filePath: name,
      reasons: ['bareNativeDir'],
      hash,
    });
    // Each icon of the real fingerprint has this one key, so a diff by identity sees the first.
    const icon = (filePath: string, hash: string): FingerprintSource => ({
      type: 'file',
      filePath,
      overrideHashKey: 'expoConfigExternalFile:contentsOnly',
      reasons: ['expoConfigExternalFile'],
      hash,
    });
    const both = {
      ...nativeModule('b'),
      reasons: ['expoAutolinkingIos', 'expoAutolinkingAndroid'],
    };
    const base = [
      appConfig('a'),
      icon('a.png', 'a'),
      icon('b.png', 'a'),
      linked(platform, 'a'),
      linked(other, 'a'),
    ];
    const edit = (...edited: FingerprintSource[]) => [
      ...base.filter(({ filePath }) => !edited.some((one) => one.filePath === filePath)),
      ...edited,
    ];

    it.each([
      ['a module of the other platform', edit(linked(other, 'b')), false],
      ['the native directory of the other platform', edit(bare(other, 'b')), false],
      ['a module of this platform', edit(linked(platform, 'b')), true],
      ['the native directory of this platform', edit(bare(platform, 'b')), true],
      ['a module of both platforms', edit(both), true],
      ['the app config', edit(appConfig('b'), linked(other, 'b')), true],
      ['the second icon', edit(icon('b.png', 'b'), linked(other, 'b')), true],
      ['no source', base, true],
    ])('answers for an edit of %s', (_name, sources, fingerprintChanged) => {
      expect(
        classifyAgainstRecordedBuild(platform, recorded('base', base), { hash: 'head', sources })
      ).toMatchObject({ fingerprintChanged });
    });

    it('should not count a generated directory, which has no hash', () => {
      const sources = edit(bare(platform, null), linked(other, 'b'));
      expect(
        classifyAgainstRecordedBuild(platform, recorded('base', base), { hash: 'head', sources })
      ).toMatchObject({ fingerprintChanged: false, class: 'js-only', needsPrebuild: false });
    });
  });

  describe('what it refuses to classify', () => {
    it(`should answer null when the working tree could not be fingerprinted`, () => {
      const impact = classifyAgainstRecordedBuild('ios', recorded('base', [appConfig('a')]), {
        hash: null,
        sources: null,
      });

      expect(impact).toMatchObject({ class: null, fingerprintChanged: null, changedCount: null });
      expect(impact.reason).toContain('could not be fingerprinted');
    });

    // The case `@expo/agent-cli impact` calls `needs-native-build`. Nothing was compared, so nothing was
    // established, and the freshness line beside this already says "no recorded build".
    it(`should answer null when nothing is recorded for the platform`, () => {
      const impact = classifyAgainstRecordedBuild('ios', null, {
        hash: 'head',
        sources: [appConfig('a')],
      });

      expect(impact.class).toBeNull();
      expect(impact.fingerprintChanged).toBeNull();
      expect(impact.reason).toContain('no build is recorded for ios');
    });

    // A v1 record is a bare hash. It can still answer *whether* the surface moved.
    it(`should still answer whether the surface moved for a record with no sources`, () => {
      const impact = classifyAgainstRecordedBuild('ios', recorded('base', null), {
        hash: 'head',
        sources: [appConfig('a')],
      });

      expect(impact).toMatchObject({ class: null, fingerprintChanged: true, changedCount: null });
      expect(impact.reason).toContain('stored only a hash');
    });

    it(`should report an unmoved surface as unchanged even with no sources to diff`, () => {
      const impact = classifyAgainstRecordedBuild('ios', recorded('same', null), {
        hash: 'same',
        sources: null,
      });

      expect(impact).toMatchObject({ class: null, fingerprintChanged: false });
    });

    it(`should answer null when the fingerprint CLI returned a hash with no sources`, () => {
      const impact = classifyAgainstRecordedBuild('ios', recorded('base', [appConfig('a')]), {
        hash: 'head',
        sources: null,
      });

      expect(impact).toMatchObject({ class: null, fingerprintChanged: true });
      expect(impact.reason).toContain('no sources');
    });
  });

  // Without the file-level refinement the three-class vocabulary is really a two-class one: the
  // fingerprint cannot see a `metro.config.js` edit, so this stays `js-only` until the refinement
  // in `refineWithChangedFilesAsync` corrects it.
  it(`should leave the js-only-versus-dev-client question to the file-level view`, () => {
    const sources = [appConfig('a')];

    expect(
      classifyAgainstRecordedBuild('ios', recorded('same', sources), { hash: 'same', sources })
        .class
    ).toBe('js-only');
  });

  // No subprocess, no promise: the whole reason this exists rather than reusing `impact`'s path.
  it(`should be synchronous, so a status line costs nothing to produce`, () => {
    const result = classifyAgainstRecordedBuild('ios', recorded('base', [appConfig('a')]), {
      hash: 'head',
      sources: [appConfig('b')],
    });

    expect(result).not.toHaveProperty('then');
  });
});

// @ref llp/0004-smart-start-and-project-state.rfc.md §Status
// The one part of the free tier that costs a subprocess, and the reason it is worth it: without
// this a `metro.config.js` edit reads `js-only` and the reader reloads forever.
describe(refineWithChangedFilesAsync, () => {
  const projectRoot = '/project';

  beforeEach(() => {
    vi.mocked(listChangedFilesAsync).mockReset();
  });

  it(`should call a config the dev server read once at start-up dev-client-compatible`, async () => {
    vi.mocked(listChangedFilesAsync).mockResolvedValue({
      files: ['metro.config.js', 'app/index.tsx'],
      gap: null,
      detail: null,
    });

    const refinement = await refineWithChangedFilesAsync(projectRoot);

    expect(refinement).toMatchObject({
      class: 'dev-client-compatible',
      counts: { total: 2 },
    });
    expect(refinement!.reason).toContain('metro.config.js');
    expect(refinement!.reason).toContain('Metro has to be restarted');
  });

  it(`should keep js-only when every changed file is inside the bundle`, async () => {
    vi.mocked(listChangedFilesAsync).mockResolvedValue({
      files: ['app/index.tsx'],
      gap: null,
      detail: null,
    });

    await expect(refineWithChangedFilesAsync(projectRoot)).resolves.toMatchObject({
      class: 'js-only',
    });
  });

  // A project outside git is an ordinary case — a fresh `create-expo-app` is not a repository —
  // so the caller keeps the fingerprint's own answer rather than losing the report.
  it(`should answer null for a project git cannot speak for`, async () => {
    vi.mocked(listChangedFilesAsync).mockResolvedValue({
      files: null,
      gap: 'not-a-work-tree',
      detail: 'not inside a work tree',
    });

    await expect(refineWithChangedFilesAsync(projectRoot)).resolves.toBeNull();
  });

  it(`should answer null rather than throwing when git blows up`, async () => {
    vi.mocked(listChangedFilesAsync).mockRejectedValue(new Error('git exploded'));

    await expect(refineWithChangedFilesAsync(projectRoot)).resolves.toBeNull();
  });

  it(`should give up on its deadline rather than holding the report`, async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listChangedFilesAsync).mockReturnValue(new Promise(() => {}));

      const pending = refineWithChangedFilesAsync(projectRoot, { timeoutMs: 3000 });
      await vi.advanceTimersByTimeAsync(3000);

      await expect(pending).resolves.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
