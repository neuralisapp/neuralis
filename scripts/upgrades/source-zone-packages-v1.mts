/**
 * Offline upgrade `source-zone-packages-v1` (`brain-core/source-config` v8 → v9):
 * the project package folder (`packages`, root `_packages`) is an ordinary
 * package folder — its stored record gains `packageFolders: ['']` (the whole
 * source loads), the row brain-core's declaration writes for a new project.
 * The runtime never unions the declaration into a stored record, so an
 * existing project loads nothing from `_packages/` until this step ran.
 *
 * Every record — every kind — is stamped `formatVersion: 9`; a record a later
 * step already raised passes untouched. A `packages` record whose root is not
 * the declared `_packages` keeps its folders and is listed. `dryRun` writes
 * nothing; `apply` is idempotent.
 *
 * File name: sorts after `source-zone-merge-v1.mts` (`p` > `m`), the step
 * before it in the source-config chain.
 */

import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { durableReplaceFile, type OfflineUpgradeContext, type OfflineUpgradeModule } from '@neuralis/package-system/data';

/** Pinned: the format this step writes, and the declared record it repairs — never the live constants. */
const STEP = { id: 'source-zone-packages-v1', kind: 'brain-core/source-config', to: 9 } as const;
const PACKAGES_SLUG = 'packages';
const PACKAGES_ROOT = '_packages';

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

export type ZonePackagesRow = {
  /** Home-relative path of the record. */
  file: string;
  /** `folder` — the package folder gained `['']`; `listed` — a `packages` record on another root; `stamp` — any other record; `current` — already v9. */
  outcome: 'folder' | 'listed' | 'stamp' | 'current';
  next?: Json;
};

/** The v9 record for one stored v8 config (pure; exported for the unit suite). */
export function zonePackagesRecordOf(record: Json): { next: Json; outcome: ZonePackagesRow['outcome'] } {
  if (typeof record.formatVersion === 'number' && record.formatVersion >= STEP.to) return { next: record, outcome: 'current' };
  if (record.source !== PACKAGES_SLUG) return { next: { ...record, formatVersion: STEP.to }, outcome: 'stamp' };
  const connection = isObject(record.connection) ? record.connection : {};
  const config = isObject(connection.config) ? connection.config : {};
  if (connection.kind !== 'host' || config.root !== PACKAGES_ROOT) return { next: { ...record, formatVersion: STEP.to }, outcome: 'listed' };
  return { next: { ...record, packageFolders: [''], formatVersion: STEP.to }, outcome: 'folder' };
}

/** Every source config of the install, classified. Reads only. */
export async function inspectZonePackages(ctx: Pick<OfflineUpgradeContext, 'appRoot' | 'home'>): Promise<ZonePackagesRow[]> {
  const base = join(ctx.appRoot, 'config', 'sources');
  let projects: string[];
  try {
    projects = (await readdir(base)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const rows: ZonePackagesRow[] = [];
  for (const projectId of projects) {
    const dir = join(base, projectId);
    if (!(await stat(dir)).isDirectory()) continue;
    for (const name of (await readdir(dir)).filter((entry) => entry.endsWith('.json')).sort()) {
      const path = join(dir, name);
      const record = JSON.parse(await readFile(path, 'utf8')) as unknown;
      if (!isObject(record)) throw new Error(`${relative(ctx.home, path)} is not a source config`);
      const { next, outcome } = zonePackagesRecordOf(record);
      const row: ZonePackagesRow = { file: relative(ctx.home, path), outcome };
      rows.push(JSON.stringify(next) === JSON.stringify(record) ? row : { ...row, next });
    }
  }
  return rows;
}

export default {
  id: STEP.id,
  kinds: [{ kind: STEP.kind, to: STEP.to }],
  async dryRun(ctx) {
    const rows = await inspectZonePackages(ctx);
    const count = (outcome: ZonePackagesRow['outcome']): number => rows.filter((row) => row.outcome === outcome).length;
    const writes = rows.filter((row) => row.next).length;
    return {
      files: writes > 0 ? ['app/config/sources'] : [],
      summary: [
        `source configs: ${rows.length} read, ${writes} to rewrite (every record stamped v${STEP.to})`,
        `project package folders: ${count('folder')} load the whole of _packages/; ${count('listed')} on another root listed untouched; already v${STEP.to} ${count('current')}`,
        ...rows.filter((row) => row.outcome === 'listed').map((row) => `  listed: ${row.file}`),
      ],
    };
  },
  async apply(ctx) {
    let written = 0;
    for (const row of await inspectZonePackages(ctx)) {
      if (!row.next) continue;
      await durableReplaceFile(join(ctx.home, row.file), JSON.stringify(row.next, null, 2));
      written += 1;
    }
    ctx.log(`${STEP.id}: ${written} source config(s) written`);
  },
} satisfies OfflineUpgradeModule;
