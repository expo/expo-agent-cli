import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const packageRoot = path.resolve(__dirname, '..');
const bundle = path.join(packageRoot, 'build/cli/index.js');
const SKIPPED_DIRS = new Set(['__tests__', '__mocks__', '__fixtures__']);

function newestSourceMtime(dir: string): number {
  let newest = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) {
        newest = Math.max(newest, newestSourceMtime(full));
      }
    } else if (/\.(ts|tsx|json)$/.test(entry.name)) {
      newest = Math.max(newest, fs.statSync(full).mtimeMs);
    }
  }
  return newest;
}

/** The e2e tests run `build/cli/index.js`, not `src/`. Build it when it is missing or older than `src/`. */
export default function ensureBuild(): void {
  const isStale =
    !fs.existsSync(bundle) ||
    newestSourceMtime(path.join(packageRoot, 'src')) > fs.statSync(bundle).mtimeMs;
  if (!isStale) return;
  console.log(
    'e2e runs the bundle, and it is missing or older than src/. Running "bun run build".'
  );
  const build = spawnSync('bun', ['run', 'build'], { cwd: packageRoot, stdio: 'inherit' });
  if (build.status !== 0) {
    throw new Error('"bun run build" failed, so the e2e run stopped.');
  }
}
