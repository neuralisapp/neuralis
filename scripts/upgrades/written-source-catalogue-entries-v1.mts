/**
 * Offline upgrade `source-catalogue-entries-v1` (`neuralis/project` v8 → v9):
 * a detected source root that holds a catalogue (`.claude-plugin/marketplace.json`
 * and its kin) now loads one package per entry inside it, in place of the
 * whole folder. Every stored setting of the folder's old id — an agent's
 * `packages` / `loading` rows, a conversation's, a workflow entry's, a run
 * descriptor's — is copied onto each entry id (agent-core's
 * `fanOutPackageKeys`), the old key goes, and every project record is stamped
 * v9. The inventory is the host's own root-only scanner over each detected
 * root this machine can read; a root on a paired device, or one this disk
 * cannot reach, is named in the report and keeps its old keys (those rows
 * stop matching). A second run finds nothing to copy.
 *
 * The data zone is not copied: a zone's folder is named by the instance's
 * location and scope (`sanitizePackageId`), which an entry id shares with its
 * folder. The file name sorts after `written-role-project-packages-v1.mts`,
 * the step before it in the `neuralis/project` chain.
 */

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { durableReplaceFile, type OfflineUpgradeContext, type OfflineUpgradeModule, type OfflineUpgradePlan } from '@neuralis/package-system/data';
import { detectDocker, discoverOsMounts, resolveProjectRoot } from '@neuralis/package-system/paths';
import { isPackageFolderPath } from '@neuralis/package-system/contracts';
import { AppSourceConfigStore, deriveHostRootFromOsMounts, detectLocalSourcePackageRoots } from '@neuralis/brain-core';
import { applyPackageKeyFanOut, inspectPackageKeyFanOut, type PackageKeyFanOutRewrite } from '@neuralis/agent-core/upgrade';
import { getScannerForDir } from '../../src/server/packages/ProjectPackageScanner';
import { packageFolderInstance, toResolvedRecord } from '../../src/server/packages/packageRecords';
import { selectFlaggedPackageRoots, withoutCoveredDetectedRoots } from '../../src/server/packages/projectPackages';
import { HOST_DATA_FORMATS, PROJECT_UPGRADE_STEPS } from '../../src/server/store/dataFormats';
import { overrideMountEnv } from './package-identity-v2.mts';

const STEP = PROJECT_UPGRADE_STEPS.sourceEntries;

type Json = Record<string, unknown>;
/** A package root of a project as the host flags it (`selectFlaggedPackageRoots`); `reader`: on a paired device. */
export type CatalogueRoot = Pick<ReturnType<typeof selectFlaggedPackageRoots>[number], 'dir' | 'uriRoot' | 'ownerScope' | 'plane' | 'detected' | 'reader'>;
/** The project's detected package roots, every source and root counted (a switched-off one still owns its stored settings). */
type ListRoots = (ctx: OfflineUpgradeContext, projectId: string) => Promise<CatalogueRoot[]>;

/**
 * Every detected root of every stored source, `on` and `off`: what the running
 * host's detector derives from a folder on this machine (`detectLocalSourcePackageRoots`),
 * plus every root the owner decided on (`packageRoots`). A source this process
 * cannot open (a paired device, a connector) is named by its stored roots, or by
 * its own root when it has none — never read.
 */
const storeRoots = (overrideFile: string): ListRoots => async (ctx, projectId) => {
  const listed = await new AppSourceConfigStore(ctx.appRoot).listPackageSourceRoots(projectId, resolveProjectRoot(ctx.projectsRoot, projectId), detectDocker());
  const roots: CatalogueRoot[] = [];
  for (const source of listed) {
    const here = source.containerRoot ? hostDirectory(source.containerRoot, overrideFile) : null;
    const derived = here ? (await detectLocalSourcePackageRoots(here, source.config)).rows.map((row) => row.path) : [];
    const stored = Object.keys(source.config.packageRoots ?? {});
    const paths = [...new Set([...derived, ...stored])].filter(isPackageFolderPath);
    // A source the host detects roots in (a folder kind with detection on) is named when unreadable here; a `brain://` or other connector store is not one.
    if (paths.length === 0 && source.plane === 'device' && source.config.packageDetection !== false) paths.push('');
    // Its package folders load whole (`all`): a detected root inside one is that folder's package, never split (`withoutCoveredDetectedRoots`).
    if (here) for (const folder of source.packageFolders.filter(isPackageFolderPath)) roots.push({ dir: join(here, ...folder.split('/').filter(Boolean)), uriRoot: folder ? `${source.uriRoot}${folder}` : source.uriRoot, ownerScope: source.scope, plane: source.plane });
    for (const path of paths) {
      roots.push({
        dir: here ? join(here, ...path.split('/').filter(Boolean)) : '',
        uriRoot: path ? `${source.uriRoot}${path}` : source.uriRoot,
        ownerScope: source.scope, plane: source.plane, detected: true,
      });
    }
  }
  return roots;
};
type Census = { projects: { file: string; next: Json }[]; fanOut: Map<string, string[]>; rewrites: PackageKeyFanOutRewrite[]; unreadable: string[]; notRead: string[] };

/** The host folder of a detected root on THIS machine: the container path, else its mount pair; null when neither exists. */
function hostDirectory(containerRoot: string, overrideFile: string): string | null {
  if (existsSync(containerRoot)) return containerRoot;
  const hostRoot = deriveHostRootFromOsMounts(containerRoot, discoverOsMounts(overrideMountEnv(overrideFile)));
  return hostRoot && existsSync(hostRoot) ? hostRoot : null;
}

async function census(ctx: OfflineUpgradeContext, overrideFile: string, listRoots: ListRoots): Promise<Census> {
  const dir = join(ctx.appRoot, 'projects');
  let names: string[] = [];
  try {
    names = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && e.name.endsWith('.json')).map((e) => e.name).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const projects: Census['projects'] = [];
  const projectIds: string[] = [];
  for (const name of names) {
    const path = join(dir, name);
    const record = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (typeof record !== 'object' || record === null || Array.isArray(record)) throw new Error(`${relative(ctx.home, path)} is not a project record`);
    const json = record as Json;
    projectIds.push(typeof json.id === 'string' ? json.id : name.slice(0, -'.json'.length));
    // An unseeded record (no roles yet) is born current on its first read, as the role steps leave it.
    const unseeded = json.roleGrantVersion === undefined && (typeof json.roles !== 'object' || json.roles === null || Object.keys(json.roles).length === 0);
    if (!unseeded && typeof json.formatVersion === 'number' && json.formatVersion < STEP.to) projects.push({ file: relative(ctx.home, path), next: { ...json, formatVersion: STEP.to } });
  }
  const logger = { info: (): void => {}, warn: (): void => {} };
  const fanOut = new Map<string, string[]>();
  const notRead: string[] = [];
  for (const projectId of projectIds) {
    // Every record the project's roots resolve to, as the host's sync sees them; each entry keyed by its root's folder id.
    const records: ReturnType<typeof toResolvedRecord>[] = [];
    const folderOf = new Map<string, string>();
    for (const root of await listRoots(ctx, projectId)) {
      const here = root.reader || !root.dir ? null : hostDirectory(root.dir, overrideFile);
      if (!here) { notRead.push(`${projectId} · ${root.uriRoot}${root.plane === 'device' ? ' (on a paired device)' : root.plane === 'connector' ? ' (read through its connector)' : ''}`); continue; }
      const scanner = getScannerForDir(here, logger, undefined, undefined, root.detected === true);
      await scanner.scan();
      const origin = { directory: scanner.packagesDir, uriRoot: root.uriRoot, plane: root.plane };
      const folderId = root.detected ? packageFolderInstance({ slug: '', packageRoot: scanner.packagesDir }, projectId, root.ownerScope, origin).packageId : '';
      for (const record of scanner.listPackages()) {
        let resolved: ReturnType<typeof toResolvedRecord>;
        try { resolved = toResolvedRecord(record, projectId, root.ownerScope, origin); } catch { continue; } // refused by id: the host skips it too
        records.push(resolved);
        if (root.detected && record.entry !== undefined) folderOf.set(resolved.packageId, folderId);
      }
    }
    // Only the entries the host loads split their folder: one a package folder already loads whole stays that folder's.
    for (const record of withoutCoveredDetectedRoots(records)) {
      const folderId = folderOf.get(record.packageId);
      if (folderId !== undefined) fanOut.set(folderId, [...(fanOut.get(folderId) ?? []), record.packageId].sort());
    }
  }
  const { rewrites, unreadable } = await inspectPackageKeyFanOut({ home: ctx.home, projectsRoot: ctx.projectsRoot }, projectIds, fanOut);
  return { projects, fanOut, rewrites, unreadable, notRead };
}

function asPlan(c: Census): OfflineUpgradePlan {
  return {
    files: [...c.projects.map((p) => p.file), ...c.rewrites.map((r) => r.path)],
    summary: [
      `projects: ${c.projects.length} raised to v${STEP.to}; catalogue roots: ${c.fanOut.size} (${[...c.fanOut.values()].reduce((n, ids) => n + ids.length, 0)} entries); records: ${c.rewrites.length} with a folder's settings copied onto its entries`,
      ...[...c.fanOut].map(([folder, ids]) => `  ${folder} → ${ids.length} entries`),
      ...(c.notRead.length > 0 ? ['Not read on this machine (their stored settings keep the folder id):', ...c.notRead.map((line) => `  ${line}`)] : []),
    ],
    ...(c.unreadable.length > 0 ? { blockers: { lines: c.unreadable.map((path) => `${path} · unreadable JSON`), remedy: 'repair or move the named file out of the data root (the checkpoint keeps it), then run this again' } } : {}),
  };
}

/** The module over one compose override; a test hands its own root listing. */
export function createSourceCatalogueEntriesUpgrade(overrideFile: string, listRoots: ListRoots = storeRoots(overrideFile)): OfflineUpgradeModule {
  return {
    id: STEP.id,
    kinds: [{ kind: HOST_DATA_FORMATS.project.kind, to: STEP.to }],
    dryRun: async (ctx) => asPlan(await census(ctx, overrideFile, listRoots)),
    async apply(ctx) {
      const c = await census(ctx, overrideFile, listRoots);
      if (c.unreadable.length > 0) throw new Error(`${STEP.id}: ${c.unreadable.length} unreadable record(s): ${c.unreadable.join(', ')}`);
      await applyPackageKeyFanOut(ctx.home, c.rewrites);
      for (const project of c.projects) await durableReplaceFile(join(ctx.home, project.file), JSON.stringify(project.next, null, 2));
      for (const line of c.notRead) ctx.log(`${STEP.id}: not read on this machine — ${line}`);
      ctx.log(`${STEP.id}: ${c.projects.length} project(s) raised, ${c.rewrites.length} record(s) copied onto ${c.fanOut.size} catalogue root(s)' entries`);
    },
  };
}

export default createSourceCatalogueEntriesUpgrade(join(import.meta.dirname, '..', '..', 'docker-compose.override.yml')) satisfies OfflineUpgradeModule;
