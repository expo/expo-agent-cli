// @ref llp/0012-build-explain.rfc.md §What ships
// The spawn that writes the log is the e2e test's; a terminal run cannot be driven there.

import fs from 'fs';
import { vol } from 'memfs';

import { buildLogPath, prepareBuildLog } from '../logFile';

const projectRoot = '/project';

afterEach(() => vol.reset());

describe(prepareBuildLog, () => {
  it.each([
    ['inherit', undefined, false],
    ['tee', buildLogPath(projectRoot, 'ios'), true],
  ] as const)('with %s output, answers %p and keeps the older log: %p', (output, answer, kept) => {
    vol.fromJSON({ [buildLogPath(projectRoot, 'ios')]: 'an older build\n' });

    expect(prepareBuildLog(projectRoot, 'ios', output)).toBe(answer);
    expect(fs.existsSync(buildLogPath(projectRoot, 'ios'))).toBe(kept);
  });
  it('lets a terminal build proceed when its old log cannot be removed', () => {
    fs.mkdirSync(buildLogPath(projectRoot, 'ios'), { recursive: true });

    expect(prepareBuildLog(projectRoot, 'ios', 'inherit')).toBeUndefined();
  });
});
