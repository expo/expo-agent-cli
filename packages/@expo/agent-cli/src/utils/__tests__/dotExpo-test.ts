import fs from 'fs';
import { vol } from 'memfs';

import { PROGRAM_NAME } from '../../programName';
import { ensureDotExpoProjectDirectoryInitialized } from '../dotExpo';

const README = '/project/.expo/README.md';

/**
 * The entry of the README of 1.0.48 that the current text leaves out. If you change that text,
 * add the SHA-256 of the text before your change to `OUTDATED_READMES`, and use that text as `old`.
 */
const DELETED_ENTRY = `- "agent-cli-fingerprint.json": remembers the native fingerprint of this project per platform, so a command that needs it does not spend a second hashing an unchanged project. Every entry records the size and modification time of the files it was computed against — the lockfiles, the app config, "eas.json", "package.json", the fingerprint's own settings and the assets they point at — and is only believed again while all of them are unchanged, and never for longer than ten minutes. It does not look inside "ios" or "android", so the ten minutes is what covers a native edit; "${PROGRAM_NAME} dev" deletes the whole file after any step that changes the project. A report answered from here says so, with the check it used and the age of the answer. Delete it, or pass "--no-fingerprint-cache", to hash the project again.\n`;

describe(ensureDotExpoProjectDirectoryInitialized, () => {
  it('replaces a README that an older version wrote, and keeps one that a person edited', () => {
    vol.reset();
    vol.fromJSON({ '/project/package.json': '{}' });
    ensureDotExpoProjectDirectoryInitialized('/project');
    const current = fs.readFileSync(README, 'utf8');
    const next = '- "agent-cli-dev-server.sock"';
    const old = current.replace(next, () => DELETED_ENTRY + next);

    fs.writeFileSync(README, old);
    ensureDotExpoProjectDirectoryInitialized('/project');
    expect(fs.readFileSync(README, 'utf8')).toBe(current);

    const edited = `${old}\nA note of a person.\n`;
    fs.writeFileSync(README, edited);
    ensureDotExpoProjectDirectoryInitialized('/project');
    expect(fs.readFileSync(README, 'utf8')).toBe(edited);
  });
});
