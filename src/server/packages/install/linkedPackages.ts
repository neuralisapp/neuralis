/**
 * The `--on-server` folder source (`{ source: 'path', path }`): a folder the
 * HOST reads, installed as a COPY — reachable only with
 * `platform.packages` (`folder_needs_platform`). A folder on the asker's own
 * machine never comes here: the CLI packs it there and uploads the tarball (an
 * `upload` row with its `from`). Install and `update` both copy the folder
 * again into a request a person approves. A folder with a `package.json` is
 * packed (`npm pack --ignore-scripts`: its `files`, `.gitignore` and
 * `.npmignore` apply); a code package's row is `linked` — the audit row
 * carries the installed tree's old and new `contentHash`. A plugin or skill
 * folder (no `package.json`) is staged as its copy, judged like a git tree,
 * under its own `.gitignore` and `.npmignore` files. The folder itself is never linked into
 * `node_modules` and the boot never packs or copies it: an edit there reaches
 * the host only through an approved `update`. The list reads the folder's
 * `package.json` once per linked row and says when it differs from the
 * installed copy's.
 *
 * Refused before anything is packed and after it — the kernel's ONE folder
 * verdict (`judgePackageFolder`, `judgePackedFiles`): a folder the host cannot
 * read (in Docker: `neuralis mount add <folder>` first), one inside — or
 * holding — the home, the host's own tree, the app folder or the runtime
 * packages folder, and a `files` entry that leaves the folder. The COPY
 * (`stagePackageFolder`, in the request's staging folder) is what is judged
 * and packed: a link inside the folder is copied in, one leaving it, broken or
 * in a loop is left out and named in the request, and `.git`, `node_modules`,
 * `.env*` and `.npmrc` never reach it.
 *
 * Cost: install/update — the verdict's cost and one copy of the kept bytes,
 * then one `npm pack` child for a folder with a `package.json`; list — one
 * `package.json` read per linked row.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InstallRecord } from '@neuralis/package-system/contracts';
import { judgePackageFolder, judgePackedFiles, PackageFolderRefusal, stagePackageFolder, type FolderLinkReport } from '@neuralis/package-system/paths';
import { FetchRefusal } from './fetchSource';
import type { ArchiveCaps } from './zipReader';

/** A folder refusal in the fetcher's words. */
function fetchRefusalOf(err: unknown): unknown {
  if (!(err instanceof PackageFolderRefusal)) return err;
  if (err.code === 'path_unreadable') return new FetchRefusal(422, err.code, 'The host cannot read that folder. A folder on your own computer installs without --on-server (the CLI packs it there). In Docker, --on-server takes the path inside the container: a folder added with `neuralis mount add` is read under its /mounts/<name> path.');
  return new FetchRefusal(err.code === 'archive_too_large' ? 413 : 422, err.code, err.message);
}

/**
 * Stage a folder source's copy in `dir` (after every refusal above). A folder
 * with a `package.json` is packed at once — the fetcher's `npm pack
 * --ignore-scripts`, which applies its `files`, `.gitignore` and `.npmignore`,
 * then the after-pack check — and answers its tarball. One without (a plugin
 * or skill folder) answers the copy — made under its own ignore files — as
 * the tree the host judges, like a git tree; its `pack` runs only on the code
 * lane, which refuses a tree with no `package.json`.
 */
export async function stageFolder(input: {
  path: string;
  dir: string;
  forbiddenRoots: readonly string[];
  caps: ArchiveCaps;
  pack: (tree: string, dir: string) => Promise<{ tgz: string; files: string[] }>;
}): Promise<{ tgz: string; links: FolderLinkReport } | { tree: string; pack: () => Promise<string>; links: FolderLinkReport }> {
  const copy = join(input.dir, 'folder');
  let links: FolderLinkReport;
  try {
    links = await stagePackageFolder(judgePackageFolder(input.path, input.forbiddenRoots), copy, input.caps);
  } catch (err) {
    throw fetchRefusalOf(err);
  }
  const pack = async (): Promise<string> => {
    try {
      const { tgz, files } = await input.pack(copy, input.dir);
      judgePackedFiles(copy, files, input.caps.maxFiles);
      return tgz;
    } catch (err) {
      throw fetchRefusalOf(err);
    }
  };
  return existsSync(join(copy, 'package.json')) ? { tgz: await pack(), links } : { tree: copy, pack, links };
}

/** The list's word on a linked row: when the folder's `package.json` is not the installed copy's (one read), the update that applies it. */
export function linkedFolderNotice(row: InstallRecord, installedManifestText: string | null): string | undefined {
  if (row.source.source !== 'path') return undefined;
  let folderText: string | null;
  try {
    folderText = readFileSync(join(row.source.path, 'package.json'), 'utf-8');
  } catch {
    folderText = null;
  }
  if (folderText === null) return 'the folder cannot be read here';
  if (installedManifestText !== null && folderText === installedManifestText) return undefined;
  return `the folder changed since it was installed: neuralis package update ${row.name}`;
}
