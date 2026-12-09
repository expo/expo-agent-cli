import { randomBytes } from 'node:crypto';
import fs from 'node:fs';

function temporaryPath(file: string): string {
  return `${file}.${process.pid}-${randomBytes(8).toString('hex')}.tmp`;
}

/** Replace a file atomically. The caller must create its parent directory. */
export async function writeFileAtomicAsync(file: string, contents: string): Promise<void> {
  const temp = temporaryPath(file);
  try {
    await fs.promises.writeFile(temp, contents);
    await fs.promises.rename(temp, file);
  } catch (error) {
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Replace a file atomically. The caller must create its parent directory. */
export function writeFileAtomicSync(file: string, contents: string): void {
  const temp = temporaryPath(file);
  try {
    fs.writeFileSync(temp, contents);
    fs.renameSync(temp, file);
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // Preserve the error from the write or rename if cleanup also fails.
    }
    throw error;
  }
}
