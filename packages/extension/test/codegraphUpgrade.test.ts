import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isIndexOutdated, pruneOldBundles, referencesBundle } from '../src/v2/astGraph/codegraphUpgrade';

describe('isIndexOutdated', () => {
  const status = (built: unknown, current: unknown, extra = {}) => ({
    index: { builtWithExtractionVersion: built, currentExtractionVersion: current, ...extra },
  });

  it('flags an index built by an older extraction engine', () => {
    // What 1.6.7 reports for an index 1.6.0 built.
    expect(isIndexOutdated(status(25, 30))).toBe(true);
  });

  it('is false once the index is rebuilt, whatever reindexRecommended says', () => {
    expect(isIndexOutdated(status(30, 30, { reindexRecommended: true }))).toBe(false);
  });

  it('is false when the versions are missing', () => {
    expect(isIndexOutdated({ initialized: false })).toBe(false);
    expect(isIndexOutdated({ index: null })).toBe(false);
    expect(isIndexOutdated(status(null, 30))).toBe(false);
    expect(isIndexOutdated(null)).toBe(false);
  });
});

describe('referencesBundle', () => {
  it('finds the bundle in escaped and plain paths', () => {
    expect(referencesBundle(JSON.stringify({ command: 'C:\\s\\codegraph\\1.6.0\\node.exe' }), '1.6.0')).toBe(true);
    expect(referencesBundle('command = "/s/codegraph/1.6.0/bin/codegraph"', '1.6.0')).toBe(true);
  });

  it('does not match a version that only starts the same', () => {
    expect(referencesBundle('/s/codegraph/1.6.01/bin/codegraph', '1.6.0')).toBe(false);
  });
});

describe('pruneOldBundles', () => {
  let tmp: string;
  let root: string;
  let config: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-prune-'));
    root = path.join(tmp, 'codegraph');
    config = path.join(tmp, 'claude.json');
    for (const v of ['1.5.0', '1.6.0', '1.6.7', '.dl-abc', '.old-1.4.0-1']) {
      fs.mkdirSync(path.join(root, v), { recursive: true });
      fs.writeFileSync(path.join(root, v, 'node.exe'), 'x');
    }
  });

  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('removes only old bundles no config names', async () => {
    fs.writeFileSync(config, JSON.stringify({ command: path.join(root, '1.6.0', 'node.exe') }));
    expect(await pruneOldBundles(root, '1.6.7', [config, path.join(tmp, 'missing.toml')])).toEqual(['1.5.0']);
    expect(fs.readdirSync(root).sort()).toEqual(['.dl-abc', '1.6.0', '1.6.7']);
  });

  it('keeps every bundle when a config cannot be read', async () => {
    fs.mkdirSync(config); // reading a directory fails with EISDIR, not ENOENT
    await expect(pruneOldBundles(root, '1.6.7', [config])).rejects.toThrow();
    expect(fs.existsSync(path.join(root, '1.5.0', 'node.exe'))).toBe(true);
  });
});
