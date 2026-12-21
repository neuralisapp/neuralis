/**
 * The install fetcher against LOCAL fixtures only (never the network, never the
 * live data folder): a git repository served by `git http-backend` on
 * 127.0.0.1, archives handed in through the fetch seam, folders in mkdtemp.
 * The production outbound floor is called for real where it refuses without a
 * network step (a private literal address). Packing runs the real npm of this
 * Node (`npm pack --ignore-scripts` of a local folder is offline).
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createSourceFetcher, extractTarGz, FetchRefusal, gitChildEnv, gitFailure, gitInstallConfig, refuseUnbuilt, type FetchedSource, type ResolvedAddress, type SourceFetcherDeps } from '../fetchSource';
import { stageFolder } from '../linkedPackages';
import { bundledNpmCli, createNpmRunner, tarballEntries } from '../npm';
import { readZip } from '../zipReader';

const dirs: string[] = [];
const temp = (prefix: string): string => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const npmCli = bundledNpmCli();
const CAPS = { maxBytes: 20 * 1024 * 1024, maxFiles: 5_000 };
/** A private file outside every package (a stand-in for `~/.ssh`): its content must appear in no staged tree. */
const SECRET_DIR = mkdtempSync(join(tmpdir(), 'nrs-ssh-'));
afterAll(() => rmSync(SECRET_DIR, { recursive: true, force: true }));
const SECRET = join(SECRET_DIR, 'id_ed25519');
writeFileSync(SECRET, 'PRIVATE-KEY-MARKER');
const noSecretIn = (root: string): void => {
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else expect(readFileSync(path, 'utf8'), path).not.toContain('PRIVATE-KEY-MARKER');
    }
  };
  expect(root).not.toBe('');
  walk(root);
};

const fetcher = (over: Partial<SourceFetcherDeps> = {}): ReturnType<typeof createSourceFetcher> => createSourceFetcher({
  npm: npmCli ? createNpmRunner(npmCli) : null,
  registryUrl: () => 'https://registry.example.test/',
  timeoutMs: () => 60_000,
  caps: () => CAPS,
  forbiddenRoots: () => [],
  log: () => {},
  ...over,
});

/** A fetch's tarball: packed already, or packed now (a git or archive tree is packed once judged a code package). */
const tarballOf = async (got: FetchedSource): Promise<string> => ('tgz' in got ? got.tgz : got.pack());
const refusal = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'resolved';
  } catch (err) {
    return err instanceof FetchRefusal ? `${err.status}:${err.code}` : `threw:${String(err)}`;
  }
};

/** A built package folder: `files` relative path → text. */
function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}
const manifest = (name: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ name, version: '1.0.0', main: 'dist/index.js', neuralis: { id: name }, ...extra });
const built = (name: string, n = 0): Record<string, string> => ({
  'package.json': manifest(name),
  'dist/index.js': 'export const x = 1;\n',
  ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`dist/lib/f${i}.js`, `export const v${i} = ${'1'.repeat(200)};\n`])),
});

// ---------------------------------------------------------------------------
// A git fixture: bare repositories behind `git http-backend` on 127.0.0.1
// ---------------------------------------------------------------------------

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, args: string[]): string => {
  const run = spawnSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout.trim();
};

let server: Server;
let port = 0;
let gitRoot = '';
const commits: Record<string, string> = {};

/** One bare repository `<name>.git` from a working tree; returns the commit. */
function repository(name: string, files: Record<string, string>, extra?: (work: string) => void): string {
  const work = join(gitRoot, `${name}-work`);
  mkdirSync(work, { recursive: true });
  git(work, ['init', '-q', '-b', 'main']);
  writeTree(work, files);
  extra?.(work);
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'one']);
  git(work, ['tag', 'v1']);
  git(gitRoot, ['clone', '-q', '--bare', work, `${name}.git`]);
  return git(work, ['rev-parse', 'HEAD']);
}

beforeAll(async () => {
  gitRoot = mkdtempSync(join(tmpdir(), 'nrs-gitfix-'));
  commits.pkg = repository('pkg', { ...built('@acme/gitpkg', 48), 'packages/inner/package.json': manifest('@acme/inner'), 'packages/inner/dist/index.js': 'export {};\n' }, (work) => {
    // A submodule whose URL is no https one: the fetch never follows it.
    writeFileSync(join(work, '.gitmodules'), '[submodule "vendor"]\n\tpath = vendor\n\turl = git://evil.test/sub.git\n');
    git(work, ['update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},vendor`]);
  });
  commits.link = repository('link', built('@acme/link'), (work) => {
    symlinkSync(SECRET, join(work, 'dist', 'leak.js'));
    symlinkSync('index.js', join(work, 'dist', 'alias.js'));
    symlinkSync('gone.js', join(work, 'dist', 'broken.js'));
  });
  commits.unbuilt = repository('unbuilt', { 'package.json': manifest('@acme/unbuilt'), 'tsconfig.json': '{}', 'src/index.ts': 'export {};\n' });
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname.startsWith('/redir/')) {
      res.writeHead(302, { location: `http://127.0.0.1:${port}${url.pathname.slice('/redir'.length)}${url.search}` });
      res.end();
      return;
    }
    const child: ChildProcess = spawn('git', ['http-backend'], {
      env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '', GIT_CONFIG_NOSYSTEM: '1', GIT_PROJECT_ROOT: gitRoot, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method ?? 'GET', CONTENT_TYPE: req.headers['content-type'] ?? '' },
    });
    // git answers some requests without reading the whole body: a broken pipe is no fixture failure.
    child.stdin!.on('error', () => undefined);
    req.pipe(child.stdin!);
    let head = Buffer.alloc(0);
    let sent = false;
    child.stdout!.on('data', (chunk: Buffer) => {
      if (sent) { res.write(chunk); return; }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      sent = true;
      let status = 200;
      for (const line of head.subarray(0, end).toString().split('\r\n')) {
        const [key, ...value] = line.split(':');
        if (key!.toLowerCase() === 'status') status = parseInt(value.join(':'), 10);
        else res.setHeader(key!, value.join(':').trim());
      }
      res.writeHead(status);
      res.write(head.subarray(end + 4));
    });
    child.stdout!.on('end', () => res.end());
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  port = (server.address() as { port: number }).port;
});
afterAll(async () => {
  await new Promise((done) => server.close(done));
  rmSync(gitRoot, { recursive: true, force: true });
});

/** The fixture's address as the floor would resolve it (the seam). */
const local = (address = '127.0.0.1'): ((url: string) => Promise<ResolvedAddress>) => async (url) => {
  const u = new URL(url);
  return { hostname: u.hostname, port: Number(u.port), address, family: 4 };
};
const gitFetcher = (over: Partial<SourceFetcherDeps> = {}): ReturnType<typeof createSourceFetcher> => fetcher({ resolveTarget: local(), gitScheme: 'http', ...over });
const at = (path: string): string => `https://127.0.0.1:${port}/${path}`;
const packedNames = async (tgz: string): Promise<string[]> => (tarballEntries(tgz) ?? []).filter((name) => !name.endsWith('/')).sort();

describe.skipIf(!npmCli)('git — one pinned commit, https only, no redirect, the address pinned', () => {
  it('a ref resolves to its commit; the tree is written from the blobs and packed; a submodule is never fetched', async () => {
    const dir = temp('nrs-stage-');
    // The staging folder's peak size while the fetch runs (the git store, the tree and the tarball at once).
    const bytesUnder = (root: string): number => readdirSync(root, { withFileTypes: true, recursive: true }).reduce((n, e) => (e.isFile() ? n + statSync(join(e.parentPath, e.name)).size : n), 0);
    let peak = 0;
    const sampler = setInterval(() => { try { peak = Math.max(peak, bytesUnder(dir)); } catch { /* a folder removed mid-walk */ } }, 2);
    const started = performance.now();
    const got = await gitFetcher()({ source: 'url', url: at('pkg.git'), ref: 'v1' }, dir).finally(() => clearInterval(sampler));
    const wallMs = Math.round(performance.now() - started);
    peak = Math.max(peak, bytesUnder(dir));
    expect(got.pin).toEqual({ commit: commits.pkg });
    const names = await packedNames(await tarballOf(got));
    expect(names).toContain('package/dist/index.js');
    expect(names.filter((n) => n.startsWith('package/dist/lib/'))).toHaveLength(48);
    expect(names.some((n) => n.includes('vendor'))).toBe(false);
    // The staging keeps the tree it packed and the tarball; the git folder is gone.
    expect(existsSync(join(dir, 'git'))).toBe(false);
    console.info(`[cost] git install of ${names.length} files: ${wallMs} ms, staging peak ${peak} B (sampled every 2 ms), after ${bytesUnder(dir)} B, tarball ${statSync(await tarballOf(got)).size} B`);
  }, 60_000);

  it('a pinned sha is fetched exactly; git-subdir keeps its folder only', async () => {
    const got = await gitFetcher()({ source: 'git-subdir', url: at('pkg.git'), path: 'packages/inner', sha: commits.pkg }, temp('nrs-stage-'));
    expect(got.pin).toEqual({ commit: commits.pkg });
    expect(await packedNames(await tarballOf(got))).toEqual(['package/dist/index.js', 'package/package.json']);
  }, 60_000);

  it('the pin is the resolved address: the same fetch to another address does not reach the fixture (paired)', async () => {
    expect(await refusal(gitFetcher({ resolveTarget: local('127.0.0.2') })({ source: 'url', url: at('pkg.git') }, temp('nrs-stage-')))).toBe('502:git_failed');
    expect(await refusal(gitFetcher()({ source: 'url', url: at('pkg.git') }, temp('nrs-stage-')))).toBe('resolved');
  }, 60_000);

  it('a redirect is refused by name, never followed', async () => {
    expect(await refusal(gitFetcher()({ source: 'url', url: at('redir/pkg.git') }, temp('nrs-stage-')))).toBe('422:git_redirect');
  }, 60_000);

  it('the production floor refuses an internal address before git runs', async () => {
    const marker = join(temp('nrs-git-bin-'), 'ran');
    const bin = join(temp('nrs-git-bin-'), 'git');
    writeFileSync(bin, `#!/bin/sh\ntouch ${marker}\nexec git "$@"\n`);
    chmodSync(bin, 0o755);
    for (const url of ['https://127.0.0.1/x.git', 'https://169.254.169.254/x.git', 'https://[::1]/x.git']) {
      expect(await refusal(fetcher({ gitBinary: () => bin })({ source: 'url', url }, temp('nrs-stage-'))), url).toBe('422:address_refused');
    }
    expect(existsSync(marker)).toBe(false);
  });

  it('a symlink in the tree is resolved inside it (core.symlinks stays off); an unbuilt source and a tree over the caps are refused', async () => {
    const linked = await gitFetcher()({ source: 'url', url: at('link.git') }, temp('nrs-stage-'));
    expect(linked.links).toEqual({ linksCopied: ['dist/alias.js'], linksLeftOut: [{ path: 'dist/broken.js', reason: 'broken' }, { path: 'dist/leak.js', reason: 'outside' }] });
    noSecretIn('tree' in linked ? linked.tree : '');
    expect(readFileSync(join('tree' in linked ? linked.tree : '', 'dist', 'alias.js'), 'utf8')).toBe(readFileSync(join('tree' in linked ? linked.tree : '', 'dist', 'index.js'), 'utf8'));
    expect(gitInstallConfig({ hostname: 'h', port: 443, address: '1.2.3.4', family: 4 })).toContain('core.symlinks=false');
    expect(await refusal(gitFetcher()({ source: 'url', url: at('unbuilt.git') }, temp('nrs-stage-')).then(tarballOf))).toBe('422:unbuilt_source');
    expect(await refusal(gitFetcher({ caps: () => ({ maxBytes: CAPS.maxBytes, maxFiles: 10 }) })({ source: 'url', url: at('pkg.git') }, temp('nrs-stage-')))).toBe('413:archive_too_large');
    expect(await refusal(gitFetcher({ caps: () => ({ maxBytes: 4_000, maxFiles: CAPS.maxFiles }) })({ source: 'url', url: at('pkg.git') }, temp('nrs-stage-')))).toBe('413:archive_too_large');
  }, 60_000);

  it('a repository that is not there and a branch it does not have are each named in one sentence, no host path in it', async () => {
    const said = async (p: Promise<unknown>): Promise<string> => p.then(() => 'resolved', (err: unknown) => (err instanceof FetchRefusal ? `${err.code}: ${err.message}` : String(err)));
    expect(await said(gitFetcher()({ source: 'url', url: at('absent.git') }, temp('nrs-stage-')))).toBe(`repository_not_found: ${at('absent.git')} is no repository this host can read: it does not exist, or it is private.`);
    const branch = await said(gitFetcher()({ source: 'url', url: at('pkg.git'), ref: 'no-such-branch' }, temp('nrs-stage-')));
    // The ref is looked up (`ls-remote`) before any fetch: that refusal names the ref only.
    expect(branch).toBe('ref_not_found: The repository has no ref no-such-branch.');
    expect(gitFailure('fatal: unable to access: Could not resolve host: x', 'https://x/r.git', undefined).message).toBe('The git host of https://x/r.git could not be reached from this host.');
    expect(gitFailure('something else', 'https://x/r.git', 'v1')).toMatchObject({ status: 502, code: 'git_failed', message: "git could not fetch https://x/r.git at v1 (the host log has git's own words)." });
  }, 60_000);

  it('a fetched commit other than the pinned one is refused (git answering another FETCH_HEAD)', async () => {
    const bin = join(temp('nrs-git-bin-'), 'git');
    writeFileSync(bin, `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "--verify" ]; then echo ${'f'.repeat(40)}; exit 0; fi; done\nexec git "$@"\n`);
    chmodSync(bin, 0o755);
    expect(await refusal(gitFetcher({ gitBinary: () => bin })({ source: 'url', url: at('pkg.git'), sha: commits.pkg }, temp('nrs-stage-')))).toBe('409:commit_mismatch');
  }, 60_000);

  it('the production path: every git call carries the three transport settings and no credential helper', async () => {
    const log = join(temp('nrs-git-bin-'), 'argv');
    const bin = join(temp('nrs-git-bin-'), 'git');
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" >> ${log}\nenv >> ${log}.env\nexit 1\n`);
    chmodSync(bin, 0o755);
    // Production scheme (no `gitScheme`), a public address from the floor's seam.
    const prod = fetcher({ gitBinary: () => bin, resolveTarget: async () => ({ hostname: 'github.com', port: 443, address: '93.184.216.34', family: 4 }) });
    expect(await refusal(prod({ source: 'github', repo: 'acme/x' }, temp('nrs-stage-')))).toBe('502:git_failed');
    const argv = readFileSync(log, 'utf8').split('\n');
    for (const setting of ['protocol.allow=never', 'protocol.https.allow=always', 'http.followRedirects=false', 'http.curloptResolve=github.com:443:93.184.216.34', 'credential.helper=', 'core.symlinks=false']) {
      expect(argv, setting).toContain(setting);
    }
    expect(argv).not.toContain('protocol.http.allow=always');
    const env = readFileSync(`${log}.env`, 'utf8');
    expect(env).toContain('GIT_CONFIG_NOSYSTEM=1');
    expect(env).not.toMatch(/^(GIT_ASKPASS|SSH_AUTH_SOCK|NPM_TOKEN|GITHUB_TOKEN)=/m);
  });

  it('a host without git answers 503 git_unavailable in one sentence, before any address is looked up; a git gone mid-fetch says the same (paired: a present git fetches)', async () => {
    const said = async (p: Promise<unknown>): Promise<string> => p.then(() => 'resolved', (err: unknown) => (err instanceof FetchRefusal ? `${err.status} ${err.code}: ${err.message}` : String(err)));
    const sentence = '503 git_unavailable: This host has no git, so it cannot fetch a package from a git address. Install Git, then try again.';
    let looked = 0;
    const none = fetcher({ gitBinary: () => null, resolveTarget: async () => { looked += 1; return { hostname: 'github.com', port: 443, address: '93.184.216.34', family: 4 }; } });
    expect(await said(none({ source: 'github', repo: 'acme/x' }, temp('nrs-stage-')))).toBe(sentence);
    expect(looked).toBe(0);
    expect(await said(gitFetcher({ gitBinary: () => join(temp('nrs-git-bin-'), 'gone') })({ source: 'url', url: at('pkg.git') }, temp('nrs-stage-')))).toBe(sentence);
    expect('tree' in await gitFetcher()({ source: 'url', url: at('pkg.git') }, temp('nrs-stage-'))).toBe(true);
  }, 60_000);

  it('gitChildEnv drops an inherited credential helper, askpass and tokens; gitInstallConfig brackets an IPv6 pin', () => {
    const env = gitChildEnv('/tmp/h', { PATH: '/usr/bin', GIT_ASKPASS: '/x', GIT_CONFIG_GLOBAL: '/home/u/.gitconfig', GIT_CONFIG_PARAMETERS: "'credential.helper'='store'", GITHUB_TOKEN: 't', NPM_TOKEN: 'n' }, 'linux');
    for (const key of ['GIT_ASKPASS', 'GIT_CONFIG_PARAMETERS', 'GITHUB_TOKEN', 'NPM_TOKEN']) expect(env[key], key).toBeUndefined();
    expect(env.GIT_CONFIG_GLOBAL).not.toBe('/home/u/.gitconfig');
    expect(env.HOME).toBe('/tmp/h');
    expect(gitInstallConfig({ hostname: 'h.test', port: 443, address: '2001:db8::1', family: 6 })).toContain('http.curloptResolve=h.test:443:[2001:db8::1]');
  });
});

// ---------------------------------------------------------------------------
// Archives
// ---------------------------------------------------------------------------

/** A .tgz through the system tar, from a folder `top/…`. */
function tgzOf(files: Record<string, string>, extra?: (root: string) => void, top = 'pkg-1.0.0'): Buffer {
  const dir = temp('nrs-arch-src-');
  writeTree(join(dir, top), files);
  extra?.(join(dir, top));
  const out = join(dir, 'a.tgz');
  expect(spawnSync('tar', ['-czf', out, '-C', dir, top]).status).toBe(0);
  return readFileSync(out);
}

/** A zip through Python's zipfile: entries `[name, text, unixMode?]`; `flagBits` is OR-ed into every central directory entry afterwards. */
function zipOf(entries: Array<[string, string, number?]>, flagBits = 0): Buffer {
  const out = join(temp('nrs-zip-'), 'a.zip');
  const script = [
    'import json, sys, zipfile',
    'entries = json.loads(sys.argv[2])',
    'with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:',
    '    for name, text, mode in entries:',
    '        info = zipfile.ZipInfo(name)',
    '        info.create_system = 3',
    '        info.external_attr = (mode or 0o100644) << 16',
    '        z.writestr(info, text)',
  ].join('\n');
  const run = spawnSync('python3', ['-I', '-c', script, out, JSON.stringify(entries.map(([n, t, m]) => [n, t, m ?? null]))], { encoding: 'utf8' });
  expect(run.status, run.stderr).toBe(0);
  const zip = readFileSync(out);
  for (let at = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); at >= 0; at = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), at + 4)) {
    zip.writeUInt16LE(zip.readUInt16LE(at + 8) | flagBits, at + 8);
  }
  return zip;
}

/** One tar member with a hand-written header (a type or a name system tar would not write). */
function rawTar(name: string, type: string, body = ''): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 'utf8');
  header.write('0000644\0', 100);
  header.write(`${Buffer.byteLength(body).toString(8).padStart(11, '0')}\0`, 124);
  header.write(type, 156);
  header.write('ustar\0', 257);
  header.write('        ', 148);
  let sum = 0;
  for (const b of header) sum += b;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const data = Buffer.alloc(Math.ceil(Buffer.byteLength(body) / 512) * 512);
  data.write(body);
  return gzipSync(Buffer.concat([header, data, Buffer.alloc(1024)]));
}

const sha256 = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');
const archive = (bytes: Buffer, url = 'https://example.test/a.tgz'): ReturnType<typeof createSourceFetcher> =>
  fetcher({ fetchBytes: async () => ({ bytes, finalUrl: url }) });

describe.skipIf(!npmCli)('archive — the sha256, the readers, every refusal by name', () => {
  it('a release .tgz and a .zip install as published; the sha256 is pinned and checked', async () => {
    const tgz = tgzOf(built('@acme/arch'));
    const got = await archive(tgz)({ source: 'archive', url: 'https://example.test/a.tgz', sha256: sha256(tgz) }, temp('nrs-stage-'));
    expect(got.pin).toEqual({ sha256: sha256(tgz) });
    expect(await packedNames(await tarballOf(got))).toEqual(['package/dist/index.js', 'package/package.json']);
    expect(await refusal(archive(tgz)({ source: 'archive', url: 'https://example.test/a.tgz', sha256: '0'.repeat(64) }, temp('nrs-stage-')))).toBe('409:sha256_mismatch');
    const zip = zipOf([['pkg/package.json', manifest('@acme/zip')], ['pkg/dist/index.js', 'export {};\n', 0o100755]]);
    const z = await archive(zip, 'https://example.test/a.zip')({ source: 'archive', url: 'https://example.test/a.zip' }, temp('nrs-stage-'));
    expect(await packedNames(await tarballOf(z))).toEqual(['package/dist/index.js', 'package/package.json']);
    // `tar czf a.tgz .` names every entry `./…` and the root `.`: that prefix is the archive's own folder.
    const flat = temp('nrs-arch-dot-');
    writeTree(flat, built('@acme/dot'));
    const dotted = join(temp('nrs-arch-out-'), 'a.tgz');
    expect(spawnSync('tar', ['-czf', dotted, '-C', flat, '.']).status).toBe(0);
    const d = await archive(readFileSync(dotted))({ source: 'archive', url: 'https://example.test/a.tgz' }, temp('nrs-stage-'));
    expect(await packedNames(await tarballOf(d))).toEqual(['package/dist/index.js', 'package/package.json']);
  }, 60_000);

  it('a .tgz and a .zip link: inside the tree copied in, leaving it (relative or absolute), broken or in a loop left out by name — the outside content nowhere', async () => {
    const tgz = tgzOf(built('@acme/l'), (root) => {
      symlinkSync(SECRET, join(root, 'dist', 'leak.js'));
      symlinkSync(join('..', '..', '..', 'secret'), join(root, 'dist', 'up.js'));
      symlinkSync('index.js', join(root, 'dist', 'alias.js'));
      symlinkSync('..', join(root, 'dist', 'self'));
      symlinkSync('dist', join(root, 'lib'));
      symlinkSync('nope', join(root, 'gone'));
      writeFileSync(join(root, 'hard-src.txt'), 'shared');
      expect(spawnSync('ln', [join(root, 'hard-src.txt'), join(root, 'hard.txt')]).status).toBe(0);
    });
    const got = await archive(tgz)({ source: 'archive', url: 'https://example.test/a.tgz' }, temp('nrs-stage-'));
    const tree = 'tree' in got ? got.tree : '';
    // `lib` is the folder `dist`: its own links land a second time, under `lib/`, by the same rule.
    expect(got.links?.linksLeftOut).toEqual([
      { path: 'dist/leak.js', reason: 'outside' }, { path: 'dist/self', reason: 'loop' }, { path: 'dist/up.js', reason: 'outside' }, { path: 'gone', reason: 'broken' },
      { path: 'lib/leak.js', reason: 'outside' }, { path: 'lib/self', reason: 'loop' }, { path: 'lib/up.js', reason: 'outside' },
    ]);
    expect(got.links?.linksCopied).toEqual(expect.arrayContaining(['dist/alias.js', 'lib', 'lib/alias.js']));
    expect(readFileSync(join(tree, 'lib', 'index.js'), 'utf8')).toBe(readFileSync(join(tree, 'dist', 'index.js'), 'utf8'));
    noSecretIn(tree);
    expect(await packedNames(await tarballOf(got))).toEqual(expect.arrayContaining(['package/dist/alias.js', 'package/lib/index.js']));
    const zip = zipOf([['pkg/package.json', manifest('@acme/z')], ['pkg/dist/index.js', 'export {};\n'], ['pkg/dist/leak.js', SECRET, 0o120777], ['pkg/dist/alias.js', 'index.js', 0o120777]]);
    const z = await archive(zip, 'https://example.test/a.zip')({ source: 'archive', url: 'https://example.test/a.zip' }, temp('nrs-stage-'));
    expect(z.links).toEqual({ linksCopied: ['dist/alias.js'], linksLeftOut: [{ path: 'dist/leak.js', reason: 'outside' }] });
    noSecretIn('tree' in z ? z.tree : '');
    // 100 links to one 10 MB folder count every copy against the size cap (20 MB here): refused at the second copy.
    const fan = tgzOf({ ...built('@acme/fan'), 'big/blob.bin': 'x'.repeat(10 * 1024 * 1024) }, (root) => { for (let i = 0; i < 100; i++) symlinkSync('big', join(root, `l${i}`)); });
    expect(await refusal(archive(fan)({ source: 'archive', url: 'https://example.test/a.tgz' }, temp('nrs-stage-')))).toBe('413:archive_too_large');
  }, 60_000);

  it('path escape, a device, oversize and an unbuilt tree are refused before a byte is written outside', async () => {
    const dir = temp('nrs-stage-');
    const zipAt = 'https://example.test/a.zip';
    const cases: Array<[Buffer, string, string]> = [
      [rawTar('../evil.js', '0', 'x'), 'https://example.test/a.tgz', '422:archive_path_escape'],
      [rawTar('/abs.js', '0', 'x'), 'https://example.test/a.tgz', '422:archive_path_escape'],
      [rawTar('./../evil.js', '0', 'x'), 'https://example.test/a.tgz', '422:archive_path_escape'],
      [rawTar('pkg/./evil.js', '0', 'x'), 'https://example.test/a.tgz', '422:archive_path_escape'],
      [rawTar('./', '0', 'x'), 'https://example.test/a.tgz', '422:archive_path_escape'],
      [rawTar('pkg/dev', '3'), 'https://example.test/a.tgz', '422:archive_link'],
      [zipOf([['../evil.js', 'x']]), zipAt, '422:archive_path_escape'],
      [zipOf([['pkg/package.json', manifest('@acme/z')]], 0x1), zipAt, '422:archive_unsupported'],
      [tgzOf({ 'package.json': manifest('@acme/u'), 'tsconfig.json': '{}' }), 'https://example.test/a.tgz', '422:unbuilt_source'],
      [Buffer.from('not an archive'), 'https://example.test/a.tgz', '422:archive_unreadable'],
    ];
    for (const [bytes, url, expected] of cases) {
      expect(await refusal(archive(bytes, url)({ source: 'archive', url }, dir).then(tarballOf)), `${url} ${expected}`).toBe(expected);
      rmSync(join(dir, 'tree'), { recursive: true, force: true });
    }
    expect(existsSync(join(dir, '..', 'evil.js'))).toBe(false);
    const small = fetcher({ caps: () => ({ maxBytes: 100, maxFiles: CAPS.maxFiles }), fetchBytes: async () => ({ bytes: tgzOf(built('@acme/big', 5)), finalUrl: 'https://example.test/a.tgz' }) });
    expect(await refusal(small({ source: 'archive', url: 'https://example.test/a.tgz' }, temp('nrs-stage-')))).toBe('413:archive_too_large');
    const few = fetcher({ caps: () => ({ maxBytes: CAPS.maxBytes, maxFiles: 3 }), fetchBytes: async () => ({ bytes: zipOf(Array.from({ length: 5 }, (_, i): [string, string] => [`p/f${i}`, 'x'])), finalUrl: 'https://example.test/a.zip' }) });
    expect(await refusal(few({ source: 'archive', url: 'https://example.test/a.zip' }, temp('nrs-stage-')))).toBe('413:archive_too_large');
  }, 60_000);

  it('the production fetch refuses an internal address; a hop the floor refuses is named as our policy', async () => {
    for (const url of ['https://127.0.0.1/a.tgz', 'https://10.0.0.1/a.tgz', 'http://example.test/a.tgz']) {
      expect(await refusal(fetcher()({ source: 'archive', url }, temp('nrs-stage-'))), url).toBe('422:address_refused');
    }
    // What `safeFetchBytes` throws on a redirect hop into private space (its own suite drives the hops).
    const hop = fetcher({ fetchBytes: async () => { throw new Error('OUTBOUND_PRIVATE_ADDRESS'); } });
    expect(await refusal(hop({ source: 'archive', url: 'https://example.test/a.tgz' }, temp('nrs-stage-')))).toBe('422:address_refused');
    const big = fetcher({ fetchBytes: async () => { throw new Error('RESPONSE_TOO_LARGE'); } });
    expect(await refusal(big({ source: 'archive', url: 'https://example.test/a.tgz' }, temp('nrs-stage-')))).toBe('413:archive_too_large');
  });

  it('a .tgz unpacks streamed: one large entry lands whole while the loop keeps turning, the shared top folder is dropped, a refusal leaves nothing', async () => {
    const big = 16 * 1024 * 1024;
    const src = temp('nrs-arch-big-');
    writeTree(join(src, 'pkg-1.0.0'), { 'skills/s/SKILL.md': '---\nname: s\n---\n' });
    writeFileSync(join(src, 'pkg-1.0.0', 'zeros.bin'), Buffer.alloc(big));
    const tgz = join(src, 'a.tgz');
    expect(spawnSync('tar', ['-czf', tgz, '-C', src, 'pkg-1.0.0']).status).toBe(0);
    const dest = join(temp('nrs-arch-dest-'), 'tree');
    let ticks = 0;
    const ticker = setInterval(() => { ticks++; }, 1);
    await extractTarGz(tgz, dest, CAPS);
    clearInterval(ticker);
    expect(ticks).toBeGreaterThan(1);
    expect(statSync(join(dest, 'zeros.bin')).size).toBe(big);
    expect(readdirSync(dest).sort()).toEqual(['skills', 'zeros.bin']);
    // The byte cap is judged from the entry's header, before its bytes are written; the half-written tree is removed.
    const capped = join(temp('nrs-arch-dest-'), 'tree');
    await expect(extractTarGz(tgz, capped, { maxBytes: big - 1, maxFiles: CAPS.maxFiles })).rejects.toMatchObject({ code: 'archive_too_large' });
    expect(existsSync(capped)).toBe(false);
  }, 60_000);

  it('a .tgz of metadata entries only is bounded by what it inflates to, and a path that is a file and a folder is refused by name', async () => {
    const header = (name: string, type: string, size: number): Buffer => {
      const h = Buffer.alloc(512);
      h.write(name, 0, 'utf8');
      h.write('0000644\0', 100, 'ascii');
      h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
      h.write(type, 156, 'ascii');
      h.write('ustar\0', 257, 'ascii');
      return h;
    };
    // 40 pax-global entries of 512 KiB each: no file, no counted byte — 20 MiB inflated from a few KB.
    const meta = Buffer.concat(Array.from({ length: 40 }, () => Buffer.concat([header('g', 'g', 512 * 1024), Buffer.alloc(512 * 1024)])));
    const bomb = gzipSync(Buffer.concat([meta, Buffer.alloc(1024)]));
    expect(bomb.length).toBeLessThan(64 * 1024);
    const dest = join(temp('nrs-arch-dest-'), 'tree');
    await expect(extractTarGz(bomb, dest, { maxBytes: 1024 * 1024, maxFiles: 10 })).rejects.toMatchObject({ code: 'archive_too_large' });
    expect(existsSync(dest)).toBe(false);
    // Control: the same entries pass under caps that admit them.
    await extractTarGz(bomb, dest, { maxBytes: 64 * 1024 * 1024, maxFiles: 10 });

    const clash = gzipSync(Buffer.concat([header('p/a', '0', 1), Buffer.from('x'), Buffer.alloc(511), header('p/a/b', '0', 1), Buffer.from('y'), Buffer.alloc(511), Buffer.alloc(1024)]));
    const clashed = join(temp('nrs-arch-dest-'), 'tree');
    await expect(extractTarGz(clash, clashed, CAPS)).rejects.toMatchObject({ code: 'archive_unreadable' });
    expect(existsSync(clashed)).toBe(false);
  });

  it('the unpack gives the event loop a turn between entries (a pending callback runs before the tree resolves)', async () => {
    const zip = zipOf([['p/a', 'x'.repeat(1000)], ['p/b', 'y'], ['p/c', 'z']]);
    let turned = false;
    setImmediate(() => { turned = true; });
    const entries = await readZip(zip, CAPS);
    expect(turned).toBe(true);
    expect(entries.map((e) => e.path)).toEqual(['p/a', 'p/b', 'p/c']);
  });

  it('the zip reader refuses zip64 and stays inside its caps before inflating', async () => {
    const zip = zipOf([['p/a', 'x'.repeat(1000)]]);
    await expect(readZip(zip, { maxBytes: 10, maxFiles: 10 })).rejects.toThrow(/more than/);
    const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    const zip64 = Buffer.from(zip);
    zip64.writeUInt32LE(0xffffffff, eocd + 16);
    await expect(readZip(zip64, CAPS)).rejects.toThrow(/zip64/);
  });

  it('refuseUnbuilt: a main the tree lacks is unbuilt; a package without a neuralis block is judged later', () => {
    const tree = temp('nrs-tree-');
    writeTree(tree, { 'package.json': manifest('@acme/m') });
    expect(() => refuseUnbuilt(tree)).toThrow(/Unbuilt source/);
    writeTree(tree, { 'package.json': JSON.stringify({ name: 'plain', main: 'nope.js' }) });
    expect(() => refuseUnbuilt(tree)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Folders
// ---------------------------------------------------------------------------

describe.skipIf(!npmCli)('path — a packed copy of a folder outside the host', () => {
  const src = (): string => {
    const folder = temp('nrs-folder-');
    writeTree(folder, built('@acme/folder'));
    return folder;
  };

  it('packs the folder; the folder is left as it was', async () => {
    const folder = src();
    const before = readFileSync(join(folder, 'package.json'), 'utf8');
    const got = await fetcher()({ source: 'path', path: folder }, temp('nrs-stage-'));
    expect(await packedNames(await tarballOf(got))).toEqual(['package/dist/index.js', 'package/package.json']);
    expect(readFileSync(join(folder, 'package.json'), 'utf8')).toBe(before);
    expect(existsSync(join(folder, 'node_modules'))).toBe(false);
  }, 60_000);

  // The fixture the review measured: two files the folder's .gitignore keeps out, and a control beside each that is installed.
  const ignored = {
    '.gitignore': 'skills/deploy/assets/token.txt\n.claude/settings.local.json\n',
    'skills/deploy/SKILL.md': '---\nname: deploy\ndescription: Deploy\n---\nx\n',
    'skills/deploy/assets/token.txt': 'secret',
    'skills/deploy/assets/kept.txt': 'kept',
    '.claude/settings.local.json': '{"token":"secret"}',
    '.claude/settings.json': '{}',
  };

  it('a plugin folder without package.json is staged as a tree, as a git tree is, under its ignore files; only its pack (the code lane) asks for package.json', async () => {
    const plugin = temp('nrs-plugin-');
    writeTree(plugin, { ...ignored, '.claude-plugin/plugin.json': JSON.stringify({ name: 'notes' }), '.env': 'TOKEN=1', 'skills/deploy/assets/.gitignore': '*.log\n!keep.log\n', 'skills/deploy/assets/run.log': 'x', 'skills/deploy/assets/keep.log': 'x' });
    const got = await fetcher()({ source: 'path', path: plugin }, temp('nrs-stage-'));
    if (!('tree' in got)) throw new Error('a folder without package.json is staged as a tree');
    const has = (rel: string): boolean => existsSync(join(got.tree, ...rel.split('/')));
    expect(['skills/deploy/assets/token.txt', '.claude/settings.local.json', '.env', 'skills/deploy/assets/run.log'].filter(has)).toEqual([]);
    expect(['skills/deploy/SKILL.md', 'skills/deploy/assets/kept.txt', '.claude/settings.json', 'skills/deploy/assets/keep.log'].filter(has)).toHaveLength(4);
    expect(await refusal(got.pack())).toBe('422:not_a_package');
  });

  it('a folder with package.json is packed by npm, as at HEAD: its .gitignore keeps the same two files out, the controls go in', async () => {
    const folder = temp('nrs-pkg-ignore-');
    writeTree(folder, { ...ignored, 'package.json': JSON.stringify({ name: 'deploy-skills', version: '1.0.0' }) });
    const got = await fetcher()({ source: 'path', path: folder }, temp('nrs-stage-'));
    expect('tgz' in got).toBe(true);
    const names = await packedNames(await tarballOf(got));
    expect(names.filter((n) => n.endsWith('token.txt') || n.endsWith('settings.local.json'))).toEqual([]);
    expect(names).toEqual(expect.arrayContaining(['package/skills/deploy/assets/kept.txt', 'package/.claude/settings.json']));
  }, 60_000);

  it('refuses an unreadable folder, one inside or holding a forbidden root, a files entry that leaves it, a linked file and a folder over the caps', async () => {
    const folder = src();
    const stage = (): string => temp('nrs-stage-');
    expect(await refusal(fetcher()({ source: 'path', path: join(folder, 'absent') }, stage()))).toBe('422:path_unreadable');
    // The answer says which path form the host reads, not only that a mount is missing.
    await expect(fetcher()({ source: 'path', path: join(folder, 'absent') }, stage())).rejects.toMatchObject({ message: expect.stringContaining('In Docker, --on-server takes the path inside the container: a folder added with `neuralis mount add` is read under its /mounts/<name> path.') });
    expect(await refusal(fetcher({ forbiddenRoots: () => [folder] })({ source: 'path', path: join(folder, 'dist') }, stage()))).toBe('422:path_refused');
    expect(await refusal(fetcher({ forbiddenRoots: () => [join(folder, 'dist')] })({ source: 'path', path: folder }, stage()))).toBe('422:path_refused');
    const escaping = src();
    writeFileSync(join(escaping, 'package.json'), manifest('@acme/folder', { files: ['dist', '../secret'] }));
    expect(await refusal(fetcher()({ source: 'path', path: escaping }, stage()))).toBe('422:path_escape');
    // npm packs a COPY: a link inside the folder is copied in, one leaving it is left out by name; `.env*` never travels.
    const linked = src();
    const outside = temp('nrs-outside-');
    writeTree(outside, { 'x.js': 'secret' });
    symlinkSync(SECRET, join(linked, 'dist', 'leak.js'));
    symlinkSync(outside, join(linked, 'dist', 'vendor'));
    symlinkSync('index.js', join(linked, 'dist', 'alias.js'));
    writeTree(linked, { '.env': 'TOKEN=1', 'dist/.env.local': 'TOKEN=2' });
    writeFileSync(join(linked, 'package.json'), manifest('@acme/folder', { files: ['dist'] }));
    const got = await fetcher()({ source: 'path', path: linked }, stage());
    expect(got.links).toEqual({ linksCopied: ['dist/alias.js'], linksLeftOut: [{ path: 'dist/leak.js', reason: 'outside' }, { path: 'dist/vendor', reason: 'outside' }] });
    expect(await packedNames(await tarballOf(got))).toEqual(['package/dist/alias.js', 'package/dist/index.js', 'package/package.json']);
    // And should a packer list a path through a link of the copy, the folder is refused (the after-pack check stays).
    const lists = async (tgz: string, files: string[]) => ({ tgz, files });
    expect(await refusal(stageFolder({ path: linked, dir: stage(), forbiddenRoots: [], caps: CAPS, pack: async (t, d) => { symlinkSync(SECRET, join(t, 'dist', 'planted.js')); return lists(join(d, 'x.tgz'), ['dist/planted.js']); } }))).toBe('422:path_link');
    expect(await refusal(stageFolder({ path: linked, dir: stage(), forbiddenRoots: [], caps: CAPS, pack: async (_t, d) => lists(join(d, 'x.tgz'), ['dist/index.js']) }))).toBe('resolved');
    expect(await refusal(fetcher({ caps: () => ({ maxBytes: CAPS.maxBytes, maxFiles: 1 }) })({ source: 'path', path: folder }, stage()))).toBe('413:archive_too_large');
  }, 60_000);
});
