// @ref llp/0030-local-docs.rfc.md §Decisions — change detection by sha256, and the base URL.
import crypto from 'crypto';
import fs from 'fs';

import { CommandError } from '../utils/errors';
import {
  parseBundle,
  parseDocsIndex,
  versionNames,
  withSharedPageNote,
  type BundleName,
  type DocsIndex,
  type VersionBundleName,
} from './bundle';
import {
  acquireDocsLockAsync,
  installBundleAsync,
  linkLatestAsync,
  MANIFEST_FILE,
  pruneVersionsAsync,
  readManifestAsync,
  removeLeftoversAsync,
  versionDir,
  writeManifestAsync,
  type DocsLockOptions,
  type DocsManifest,
} from './cache';
import { selectSdkVersion, type SdkSelection } from './version';

export const DEFAULT_DOCS_BUNDLE_URL = 'https://docs.expo.dev/static/agents';

export function docsBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return (env.AGENT_CLI_DOCS_URL || DEFAULT_DOCS_BUNDLE_URL).replace(/\/+$/, '');
}

export interface BundleSyncReport {
  name: BundleName;
  status: 'downloaded' | 'unchanged';
  pages: number;
  sha256: string;
}

export interface DocsSyncResult {
  dir: string;
  sdkDir: string;
  selection: SdkSelection;
  latest: VersionBundleName;
  baseUrl: string;
  bundles: BundleSyncReport[];
}

export interface DocsSyncOptions {
  dir: string;
  baseUrl: string;
  sdkFlag: string | undefined;
  projectSdkVersion: string | null;
  force?: boolean;
  fetch?: typeof fetch;
  progress?: (line: string) => void;
  lock?: DocsLockOptions;
}

function fetchFailed(url: string, reason: string): CommandError {
  return new CommandError(
    'DOCS_FETCH_FAILED',
    `Could not download ${url}: ${reason}. Check the network connection. AGENT_CLI_DOCS_URL overrides where the docs come from.`
  );
}

// Node's fetch honours `cache`, but `@types/node` 22 leaves it out of `RequestInit`.
type FetchInit = RequestInit & { cache?: 'no-store' };

async function fetchBytesAsync(
  url: string,
  fetchImpl: typeof fetch,
  init?: FetchInit,
  notFound?: () => CommandError
): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetchImpl(url, init as RequestInit);
  } catch (error: any) {
    throw fetchFailed(url, error.cause?.message ?? error.message);
  }
  if (response.status === 404 && notFound) {
    throw notFound();
  }
  if (!response.ok) {
    throw fetchFailed(url, `HTTP ${response.status}`);
  }
  // The body arrives after the headers, so a connection that drops mid-download fails here.
  try {
    return new Uint8Array(await response.arrayBuffer());
  } catch (error: any) {
    throw fetchFailed(url, error.cause?.message ?? error.message);
  }
}

export async function fetchDocsIndexAsync(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch
): Promise<DocsIndex> {
  const url = `${baseUrl}/index.json`;
  const bytes = await fetchBytesAsync(
    url,
    fetchImpl,
    { cache: 'no-store' },
    () =>
      new CommandError(
        'DOCS_UNAVAILABLE',
        `${baseUrl} publishes no docs bundles yet (${url} is HTTP 404). Set AGENT_CLI_DOCS_URL to a host that serves them.`
      )
  );
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new CommandError('DOCS_INDEX_INVALID', `The docs index at ${url} is not JSON.`);
  }
  return parseDocsIndex(json);
}

function sha256(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/**
 * A sync replaces top-level entries, so it only writes into an empty directory or its own cache.
 * Its own cache is one whose `manifest.json` parses as a docs manifest: any file of that name is not
 * enough, because a web app has one too.
 */
async function assertDocsDirAsync(dir: string): Promise<void> {
  const entries = await fs.promises.readdir(dir).catch(() => [] as string[]);
  if (entries.some((name) => !name.startsWith('.')) && !(await readManifestAsync(dir))) {
    throw new CommandError(
      'DOCS_CACHE_NOT_EMPTY',
      `${dir} holds other files and no docs ${MANIFEST_FILE}, and a docs sync replaces what is in it. Set AGENT_CLI_DOCS_DIR to an empty or new directory.`
    );
  }
}

/**
 * Sync the shared, selected SDK, and latest SDK bundles by digest.
 *
 * @ref llp/0030-local-docs.rfc.md §Concurrency — the manifest is read after the lock is taken, so a
 * run that waited for another one finds its work done.
 */
export async function syncDocsAsync(options: DocsSyncOptions): Promise<DocsSyncResult> {
  const { dir, baseUrl, force = false, progress = () => {} } = options;
  const fetchImpl = options.fetch ?? fetch;

  const index = await fetchDocsIndexAsync(baseUrl, fetchImpl);
  const selection = selectSdkVersion({
    flag: options.sdkFlag,
    projectSdkVersion: options.projectSdkVersion,
    latest: index.latest,
    available: versionNames(index.bundles),
  });
  const wanted = new Set<BundleName>(['shared', selection.version, index.latest]);

  await assertDocsDirAsync(dir);
  const lock = await acquireDocsLockAsync(dir, {
    onWait: () => progress('Waiting for another docs sync to finish…'),
    ...options.lock,
  });
  try {
    await removeLeftoversAsync(dir);
    const manifest: DocsManifest = {
      bundles: {},
      ...(await readManifestAsync(dir)),
      baseUrl,
      latest: index.latest,
      available: versionNames(index.bundles),
      syncedAt: new Date().toISOString(),
    };
    // Before any page lands, so an interrupted first install still leaves a directory that is ours.
    await writeManifestAsync(dir, manifest);

    const reports: BundleSyncReport[] = [];
    for (const name of wanted) {
      const entry = index.bundles[name]!;
      const local = manifest.bundles[name];
      const current =
        name === 'shared' ? local?.latest === index.latest : fs.existsSync(versionDir(dir, name));
      if (!force && current && local?.sha256 === entry.sha256) {
        reports.push({ name, status: 'unchanged', pages: local.pages, sha256: entry.sha256 });
        continue;
      }

      const url = `${baseUrl}/${entry.file}`;
      progress(`Downloading ${url}`);
      const bytes = await fetchBytesAsync(url, fetchImpl);
      const digest = sha256(bytes);
      if (digest !== entry.sha256) {
        throw new CommandError(
          'DOCS_CHECKSUM_MISMATCH',
          `The ${name} docs bundle from ${url} has sha256 ${digest}, but the docs index says ${entry.sha256}. Nothing was unpacked. The files may be mid-upload: run this again in a minute.`
        );
      }
      const parsed = parseBundle(bytes, name);
      const pages =
        name === 'shared'
          ? parsed.map((page) => ({
              ...page,
              content: withSharedPageNote(page.content, index.latest),
            }))
          : parsed;
      // From the first swap until the last, the files are neither the old bundle nor the new one.
      await installBundleAsync(dir, name, pages, async () => {
        delete manifest.bundles[name];
        await writeManifestAsync(dir, manifest);
      });
      manifest.bundles[name] = {
        sha256: entry.sha256,
        pages: pages.length,
        ...(name === 'shared' && { latest: index.latest }),
      };
      await writeManifestAsync(dir, manifest);
      reports.push({ name, status: 'downloaded', pages: pages.length, sha256: entry.sha256 });
    }

    const now = Date.now();
    for (const name of wanted) {
      const entry = manifest.bundles[name];
      if (name !== 'shared' && entry) {
        entry.usedAt = new Date(now).toISOString();
      }
    }
    const pruned = await pruneVersionsAsync(dir, manifest, [selection.version, index.latest], now);
    if (pruned.length) {
      progress(`Removed the ${pruned.join(', ')} docs: no sync or search used them for 60 days.`);
    }
    await linkLatestAsync(dir, index.latest);

    return {
      dir,
      sdkDir: versionDir(dir, selection.version),
      selection,
      latest: index.latest,
      baseUrl,
      bundles: reports,
    };
  } finally {
    await lock.release();
  }
}
