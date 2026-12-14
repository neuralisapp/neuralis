/**
 * The chunked upload of a package (`POST …/uploads`, then its pieces, then the
 * ask `{ upload: { id } }`): the bytes land on disk under the app folder's
 * `package-uploads/<id>/`, never in memory whole and never in one request body
 * (each piece stays under the reverse proxy's limit). An upload is bound to the
 * asking user, the session's project and agent and the scope the ask rides; any
 * other caller — and an expired upload — is answered as an unknown id. The
 * pieces arrive in order: a gap, a repeat or a piece of the wrong size is
 * refused by name. The assembled tarball goes through the same staging and the
 * same archive checks as every other source (`fetchSource.ts`), and the folder
 * is removed when the ask takes it.
 *
 * The ceilings (read live, `hostConfigSettings.ts`): the upload's size
 * ("Package Upload Max (MB)"), the piece size, the open uploads per person and
 * on the host, and the expiry. An open upload for a user's or an agent's own
 * scope also counts toward that person's pending ceiling (`pendingScope.ts`).
 *
 * An upload packed on the asker's machine names where it came from (`from`):
 * display text the host validates, stamps with the asker and never opens. Only
 * the asker reads the folder path back (`originView`). The open may name the
 * package (`name`); the ask hands it on as the name of a tree that names none.
 *
 * Cost: open — one folder listing of the open uploads (pruned past their
 * expiry), two small writes; a piece — one meta read, one append of at most
 * the piece size, one meta write; the ask — one read of the assembled file
 * (at most "Package Upload Max (MB)") and one folder removal.
 */

import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateInstallSource } from '@neuralis/package-system/contracts';
import type { InstallSource, PlatformPackageUpload, PlatformPackageUploadOrigin, SessionContext } from '@neuralis/package-system/contracts';

export const UPLOADS_DIR = 'package-uploads';
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MIB = 1024 * 1024;

/** The live ceilings of an upload, in bytes, counts and milliseconds. */
export type UploadLimits = { maxBytes: number; chunkBytes: number; openPerUser: number; openOnHost: number; expiryMs: number };

/** The scope an upload is bound to: its key (`installScopeKey`, `platform` for a code package's) and whether it is a user's or an agent's own. */
export type UploadBinding = { scopeKey: string; own: boolean };

type Meta = PlatformPackageUpload & { userId: string; projectId: string; agentId: string; scopeKey: string; own: boolean; name?: string };

export function createUploadStore(deps: {
  appRoot: string;
  limits: () => UploadLimits;
  now: () => Date;
  newId: () => string;
  refuse: (status: number, code: string, message: string) => Error;
}) {
  const root = join(deps.appRoot, UPLOADS_DIR);
  const metaPath = (id: string): string => join(root, id, 'upload.json');
  const dataPath = (id: string): string => join(root, id, 'package.tgz');
  const unknown = (): Error => deps.refuse(404, 'upload_not_found', 'No such upload (it may have expired) — start the upload again.');
  // Every read-then-write of the store runs on this ONE chain: the pieces of an
  // upload, the opens (count, caps, create) and the counts other checks read.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  };

  const readMeta = async (id: string): Promise<Meta | null> => {
    if (!UPLOAD_ID.test(id)) return null;
    try {
      const meta = JSON.parse(await readFile(metaPath(id), 'utf-8')) as Meta;
      return meta.id === id ? meta : null;
    } catch {
      return null;
    }
  };
  const writeMeta = async (meta: Meta): Promise<void> => {
    await writeFile(`${metaPath(meta.id)}.tmp`, `${JSON.stringify(meta)}\n`, 'utf-8');
    await rename(`${metaPath(meta.id)}.tmp`, metaPath(meta.id));
  };
  /** The live uploads; an expired or unreadable one is removed on the way. */
  const live = async (): Promise<Meta[]> => {
    const out: Meta[] = [];
    const cutoff = deps.now().getTime();
    for (const name of await readdir(root).catch(() => [] as string[])) {
      const meta = await readMeta(name);
      if (meta && Date.parse(meta.expiresAt) > cutoff) out.push(meta);
      else await rm(join(root, name), { recursive: true, force: true });
    }
    return out;
  };
  const boundTo = (meta: Meta | null, caller: SessionContext, binding?: UploadBinding): meta is Meta =>
    meta !== null && Date.parse(meta.expiresAt) > deps.now().getTime() && meta.userId === caller.userId
    && meta.projectId === (caller.projectId ?? '') && meta.agentId === (caller.agentId ?? '')
    && (binding === undefined || meta.scopeKey === binding.scopeKey);
  /** The open uploads one person holds for their own or their agents' scopes. */
  const ownOf = (open: readonly Meta[], userId: string, except?: string): number => open.filter((m) => m.userId === userId && m.own && m.id !== except).length;
  const view = (meta: Meta): PlatformPackageUpload => ({ id: meta.id, size: meta.size, chunkBytes: meta.chunkBytes, chunks: meta.chunks, received: meta.received, expiresAt: meta.expiresAt });

  return {
    /** The open uploads one person holds for their own or their agents' scopes (`except` — the one an ask is finishing). */
    openOwn(userId: string, except?: string): Promise<number> {
      return serial(async () => ownOf(await live(), userId, except));
    },

    /**
     * Open an upload. `admit` — the caller's ask-time checks, given the asker's
     * own open count — runs on the store's chain with the count, the caps and
     * the create, so parallel opens never read the same count. `name`: the
     * package the client names, kept for the ask.
     */
    open(caller: SessionContext, size: number, admit: (ownOpen: number) => Promise<UploadBinding>, name?: string): Promise<PlatformPackageUpload> {
      return serial(async () => {
        const open = await live();
        const binding = await admit(ownOf(open, caller.userId));
        const limits = deps.limits();
        if (!Number.isSafeInteger(size) || size < 1) throw deps.refuse(400, 'bad_upload', 'An upload names its size in bytes (a whole number above 0).');
        if (size > limits.maxBytes) {
          throw deps.refuse(413, 'upload_too_large', `The package is ${(size / MIB).toFixed(1)} MB; an upload carries at most ${Math.round(limits.maxBytes / MIB)} MB here (the "Package Upload Max (MB)" setting).`);
        }
        const mine = open.filter((m) => m.userId === caller.userId).length;
        if (mine >= limits.openPerUser) throw deps.refuse(429, 'uploads_open_full', `${mine} of your uploads are still open (the "Open Package Uploads per User" setting) — finish one, or wait until it expires.`);
        if (open.length >= limits.openOnHost) throw deps.refuse(429, 'uploads_open_full', `${open.length} uploads are open on this host (the "Open Package Uploads" setting) — try again shortly.`);
        const opened = deps.now();
        const meta: Meta = {
          id: deps.newId(), size, chunkBytes: limits.chunkBytes, chunks: Math.ceil(size / limits.chunkBytes), received: 0,
          expiresAt: new Date(opened.getTime() + limits.expiryMs).toISOString(),
          userId: caller.userId, projectId: caller.projectId ?? '', agentId: caller.agentId ?? '', scopeKey: binding.scopeKey, own: binding.own,
          ...(name ? { name } : {}),
        };
        await mkdir(join(root, meta.id), { recursive: true });
        await writeFile(dataPath(meta.id), Buffer.alloc(0));
        await writeMeta(meta);
        return view(meta);
      });
    },

    put(caller: SessionContext, id: string, seq: number, bytes: Uint8Array): Promise<PlatformPackageUpload> {
      return serial(async () => {
        const meta = await readMeta(id);
        if (!boundTo(meta, caller)) throw unknown();
        if (meta.received >= meta.chunks) throw deps.refuse(409, 'upload_complete', `Every piece of this upload has arrived (${meta.chunks}); ask with it now.`);
        if (seq !== meta.received) throw deps.refuse(409, 'chunk_out_of_order', `Piece ${meta.received} is the next one of this upload; piece ${String(seq)} was sent.`);
        const expected = seq === meta.chunks - 1 ? meta.size - seq * meta.chunkBytes : meta.chunkBytes;
        if (bytes.length !== expected) throw deps.refuse(400, 'chunk_size', `Piece ${seq} of this upload is ${expected} bytes; ${bytes.length} were sent.`);
        await appendFile(dataPath(id), bytes);
        const next = { ...meta, received: meta.received + 1 };
        await writeMeta(next);
        return view(next);
      });
    },

    /** The assembled bytes of a finished upload bound to the caller and the ask's scope, with the name its open gave; the upload is gone afterwards. */
    take(caller: SessionContext, id: string, binding: UploadBinding): Promise<{ bytes: Buffer; name?: string }> {
      return serial(async () => {
        const meta = await readMeta(typeof id === 'string' ? id : '');
        if (!boundTo(meta, caller, binding)) throw unknown();
        if (meta.received !== meta.chunks || (await stat(dataPath(id))).size !== meta.size) {
          throw deps.refuse(409, 'upload_incomplete', `${meta.received} of the upload's ${meta.chunks} pieces have arrived — send the rest first.`);
        }
        const bytes = await readFile(dataPath(id));
        await rm(join(root, id), { recursive: true, force: true });
        return { bytes, ...(meta.name ? { name: meta.name } : {}) };
      });
    },
  };
}

export type UploadStore = ReturnType<typeof createUploadStore>;

/** The `upload` source of an ask: the client's `from`, validated, stamped with the asker from the session — a client's own `requestedBy` is refused. */
export function uploadSource(caller: SessionContext, from: PlatformPackageUploadOrigin | undefined, refuse: (status: number, code: string, message: string) => Error, filename: string): InstallSource {
  const parsed = validateInstallSource({ source: 'upload', filename, ...(from === undefined ? {} : { from: { ...from, requestedBy: caller.userId } }) });
  if (!parsed.ok || (from !== undefined && 'requestedBy' in from)) throw refuse(400, 'bad_source', parsed.ok ? 'An upload\'s origin names its device, label and path; the host adds who asked.' : parsed.message);
  return parsed.source;
}

/** A source as `viewer` sees it: the folder path of an upload's origin is the asker's alone. */
export function originView(source: InstallSource, viewer: string): InstallSource {
  if (source.source !== 'upload' || !source.from || source.from.requestedBy === viewer) return source;
  const { path: _path, ...rest } = source.from;
  return { ...source, from: rest };
}
