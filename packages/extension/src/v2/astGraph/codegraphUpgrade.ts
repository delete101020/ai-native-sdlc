/**
 * What has to happen around a CODEGRAPH_VERSION bump, kept free of `vscode` so
 * it can be unit-tested: spotting an index an older engine built, and removing
 * bundles no MCP config points at any more (~250 MB each).
 */

import * as fs from 'fs';
import * as path from 'path';

/**
 * True when `codegraph status --json` says the index was written by an older
 * extraction engine. `sync` only re-reads changed files, so such an index needs
 * a full `index` to pick up the new engine's output.
 *
 * Deliberately not `reindexRecommended`: that flag also covers framework
 * changes, and nothing guarantees a rebuild clears it, so acting on it could
 * rebuild on every activation. These two numbers are equal after any rebuild.
 */
export function isIndexOutdated(status: unknown): boolean {
  const index = (status as { index?: Record<string, unknown> | null } | null)?.index;
  const built = index?.builtWithExtractionVersion;
  const current = index?.currentExtractionVersion;
  return typeof built === 'number' && typeof current === 'number' && built < current;
}

/** True when an MCP config's raw text (JSON or TOML) mentions this bundle. */
export function referencesBundle(configText: string, version: string): boolean {
  // Escaped, plain and forward-slash paths all reduce to the same form.
  return configText.replace(/\\+/g, '/').includes(`/codegraph/${version}/`);
}

/**
 * Remove cached bundles other than `keep` that none of `configFiles` mentions.
 * Projects not opened since the bump still name the old bundle, so it stays
 * until the last of them has been re-registered. Returns the versions removed.
 */
export async function pruneOldBundles(root: string, keep: string, configFiles: string[]): Promise<string[]> {
  const entries = await fs.promises.readdir(root, { withFileTypes: true });
  // Leftovers of a removal that was cut short.
  await Promise.all(entries
    .filter((e) => e.isDirectory() && e.name.startsWith('.old-'))
    .map((e) => fs.promises.rm(path.join(root, e.name), { recursive: true, force: true }).catch(() => {})));

  const old = entries
    .filter((e) => e.isDirectory() && /^\d+\.\d+\.\d+/.test(e.name) && e.name !== keep)
    .map((e) => e.name);
  if (!old.length) return [];

  // A missing config names nothing; one we cannot read might, so let it throw.
  const configs = await Promise.all(configFiles.map((f) => fs.promises.readFile(f, 'utf8').catch((err) => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  })));

  const removed: string[] = [];
  for (const version of old) {
    if (configs.some((text) => referencesBundle(text, version))) continue;
    const dir = path.join(root, version);
    // Rename first: on Windows it fails as a whole while a server still runs
    // from the bundle, where a plain delete would leave it half gone.
    const trash = path.join(root, `.old-${version}-${process.pid}`);
    try {
      await fs.promises.rename(dir, trash);
    } catch {
      continue;
    }
    await fs.promises.rm(trash, { recursive: true, force: true }).catch(() => {});
    removed.push(version);
  }
  return removed;
}
