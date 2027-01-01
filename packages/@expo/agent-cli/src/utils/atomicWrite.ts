import { randomBytes } from 'node:crypto';
import fs from 'node:fs';

/** How long Windows can refuse a call before the directory counts as not writable. */
const WINDOWS_RETRY_MS = 1000;

/**
 * Windows answers EPERM to a create or a delete of a file that another run is deleting, and to a
 * rename onto a file that another run has open. A directory that is not writable answers the same,
 * so the retry has a limit.
 */
export async function retryWindowsEpermAsync<T>(call: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + WINDOWS_RETRY_MS;
  for (;;) {
    try {
      return await call();
    } catch (error: any) {
      if (process.platform !== 'win32' || error.code !== 'EPERM' || Date.now() >= deadline) {
        throw error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function temporaryPath(file: string): string {
  return `${file}.${process.pid}-${randomBytes(8).toString('hex')}.tmp`;
}

/** Replace a file atomically. The caller must create its parent directory. */
export async function writeFileAtomicAsync(file: string, contents: string): Promise<void> {
  const temp = temporaryPath(file);
  try {
    await fs.promises.writeFile(temp, contents);
    await retryWindowsEpermAsync(() => fs.promises.rename(temp, file));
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
