/**
 * The generated docker-compose.yml's security topology (S3).
 *
 * Every pin here is a red-first control: each was verified to go red when the
 * emission it guards is removed. The subjects, in the order the plan names
 * them: the Qdrant API-key interpolation (the compose file carries the
 * `${QDRANT_API_KEY:?}` reference, NEVER the value), the two-network topology
 * (qdrant on its own network, the app on both, ollama on the default), the
 * deterministic `NEURALIS_MACHINE_SHARED_NETWORK` pin, the dashboard switch,
 * and the byte-stable qdrant-data volume declaration (B5 — any drift in those
 * bytes makes `docker compose up` prompt to RECREATE the volume, which hangs
 * a non-interactive rebuild and can wipe every embedding on a reflexive "y").
 */

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { pathToFileURL } from 'node:url';

import { INSTALL_RECORD_FILE_VERSION, originOfSource, pluginCacheLeaf, serializeInstallRecordFile, type InstallRecord } from '@neuralis/package-system/contracts';
import {
  BURN_RUN_LINES, NO_BUILD_INPUTS, NO_BURN, PRE_RECORD_MANIFEST, buildComposeContent, burnContextFiles, burnSummary, burnsAnything, ollamaServiceLines, operatorDependencies, planBurn, SECCOMP_PROFILE_FILE,
  planOperatorImage, RECORD_CHANGED, replaceRecordIfUnchanged, resolveBuildInputs, takeOverOperatorLines, type BuildInputs, type BurnPlan, type ComposeEmitInput,
} from '../setup/compose.mts';
import { qdrantImageRef } from '../setup/qdrantVersion.mts';

const STAMP = { date: '2026-08-23', version: '0.1.0' };

function baseInput(overrides: Partial<ComposeEmitInput> = {}): ComposeEmitInput {
  return {
    composeProject: 'neuralis',
    uid: 1000,
    gid: 1000,
    dockerGid: 990,
    appPort: 3100,
    mcpPort: 3101,
    sandboxPort: 3102,
    brainInfraMode: 'local',
    qdrantMode: 'docker',
    qdrantUrl: 'http://localhost:6333',
    qdrantPort: 6333,
    qdrantImage: qdrantImageRef('1.13.6'),
    qdrantDashboard: true,
    codexLoopbackPublish: false,
    composeOllama: true,
    tunnel: false,
    neuralisHome: '/home/op/.neuralis',
    machine: {
      image: 'neuralisapp/webtop-ubuntu-xfce:dev',
      screen: '1920x1080',
      sidecarPort: 9400,
      cdpPort: 9222,
      seccompUnconfined: false,
      dockerSocket: '/var/run/docker.sock',
    },
    monorepo: true,
    imageTag: null,
    build: NO_BUILD_INPUTS,
    operatorImage: null,
    ...overrides,
  };
}

describe('the app service seccomp profile — Docker default + ONE argument-filtered namespace rule', () => {
  it('every install channel names the profile beside the file; never an unconfined form', () => {
    for (const monorepo of [true, false]) {
      const content = buildComposeContent(baseInput({ monorepo, imageTag: '0.2.1' }), STAMP);
      const app = content.slice(content.indexOf('  neuralis:'), content.indexOf('    ports:'));
      expect(app).toContain(`    security_opt:\n      - seccomp=./${SECCOMP_PROFILE_FILE}\n`);
      expect(content).not.toMatch(/(seccomp|apparmor)[=:]unconfined/);
    }
  });

  it('the shipped profile is the pinned moby default plus exactly the three filtered rules; Landlock and the base set stay', () => {
    const profile = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'docker', SECCOMP_PROFILE_FILE), 'utf8')) as {
      defaultAction: string; syscalls: Array<{ names: string[]; action: string; args?: Array<{ index: number; value: number; op: string }>; comment?: string }>;
    };
    expect(profile.defaultAction).toBe('SCMP_ACT_ERRNO');
    const ours = profile.syscalls.filter((r) => r.comment?.startsWith('Neuralis:'));
    expect(ours.map((r) => [r.names, r.args])).toEqual([
      [['unshare'], [{ index: 0, value: 0x10020000, op: 'SCMP_CMP_EQ' }]],
      [['mount'], [{ index: 3, value: 0x1000, op: 'SCMP_CMP_EQ' }]],
      [['mount'], [{ index: 3, value: 0x44000, op: 'SCMP_CMP_EQ' }]],
    ]);
    expect(ours[0]!.comment).toContain('a0fa70805f742f7da15b367770d802ea2a86c68b');
    // No other rule names unshare/mount without an argument filter.
    const bare = profile.syscalls.filter((r) => !r.comment?.startsWith('Neuralis:') && r.action === 'SCMP_ACT_ALLOW' && !r.args?.length
      && r.names.some((n) => n === 'unshare' || n === 'mount' || n === 'setns' || n === 'umount2'));
    expect(bare.filter((r) => !JSON.stringify(r).includes('CAP_SYS_ADMIN'))).toEqual([]);
    const allowed = new Set(profile.syscalls.filter((r) => r.action === 'SCMP_ACT_ALLOW').flatMap((r) => r.names));
    for (const name of ['landlock_create_ruleset', 'landlock_add_rule', 'landlock_restrict_self', 'seccomp', 'read', 'execve']) expect(allowed.has(name)).toBe(true);
  });
});

describe('custom published MCP port', () => {
  it('maps the chosen host port to the fixed companion listener in every install channel', () => {
    for (const monorepo of [true, false]) {
      const content = buildComposeContent(baseInput({ mcpPort: 43393, monorepo, imageTag: '0.2.1' }), STAMP);
      expect(content).toContain('      - "43393:3101"\n');
      expect(content).toContain('      - MCP_HTTP_PORT=3101\n');
      expect(content).not.toContain('      - MCP_HTTP_PORT=43393\n');
    }
  });
});

describe('the app origin has ONE source: the .env', () => {
  it('the compose environment carries no NEXTAUTH_URL that would override the env_file copy', () => {
    for (const monorepo of [true, false]) {
      const content = buildComposeContent(baseInput({ monorepo, imageTag: '0.2.1' }), STAMP);
      expect(content).toContain('    env_file:\n      - path: .env\n');
      expect(content).not.toMatch(/NEXTAUTH_URL|APP_URL|MCP_BASE_URL/);
    }
  });
});

/** The service block for `name:` — from its header to the next top-level-ish key. */
function serviceBlock(content: string, name: string): string {
  const start = content.indexOf(`\n  ${name}:\n`);
  expect(start, `service ${name} present`).toBeGreaterThan(-1);
  const rest = content.slice(start + 1);
  const next = rest.slice(rest.indexOf('\n')).search(/\n {2}[a-z][\w-]*:\n|\n[a-z]/);
  return next === -1 ? rest : rest.slice(0, next + rest.indexOf('\n'));
}

describe('the Qdrant host port (NEURALIS_QDRANT_PORT)', () => {
  it('publishes the chosen loopback port onto the fixed container port; the app still reaches it inside', () => {
    const content = buildComposeContent(baseInput({ qdrantPort: 6334 }), STAMP);
    expect(serviceBlock(content, 'qdrant')).toContain('      - "127.0.0.1:6334:6333"\n');
    expect(content).not.toContain('127.0.0.1:6333:6333');
    expect(content).toContain('      - QDRANT_URL=http://qdrant:6333\n');
    expect(serviceBlock(content, 'qdrant')).toContain("/dev/tcp/localhost/6333'");
    expect(buildComposeContent(baseInput(), STAMP)).toContain('      - "127.0.0.1:6333:6333"\n');
  });
});

describe('Qdrant API key — interpolation, never a value', () => {
  it('hands the key to the qdrant service via ${QDRANT_API_KEY:?} (docker mode)', () => {
    const content = buildComposeContent(baseInput(), STAMP);
    // eslint-disable-next-line no-template-curly-in-string
    expect(content).toContain('- QDRANT__SERVICE__API_KEY=${QDRANT_API_KEY:?');
  });

  it('the compose file never carries a literal key value', () => {
    const content = buildComposeContent(baseInput(), STAMP);
    // Every QDRANT__SERVICE__API_KEY occurrence must be the interpolation form.
    for (const line of content.split('\n').filter((l) => l.includes('QDRANT__SERVICE__API_KEY'))) {
      // eslint-disable-next-line no-template-curly-in-string
      expect(line).toContain('=${QDRANT_API_KEY:?');
    }
  });

  it('the qdrant service has telemetry OFF (on-prem, no phone-home)', () => {
    const block = serviceBlock(buildComposeContent(baseInput(), STAMP), 'qdrant');
    expect(block).toContain('      - QDRANT__TELEMETRY_DISABLED=true\n');
  });

  it('non-docker modes emit no qdrant service and no server-side key line', () => {
    const content = buildComposeContent(baseInput({ qdrantMode: 'external' }), STAMP);
    expect(content).not.toContain('QDRANT__SERVICE__API_KEY');
  });
});

describe('the session secret — a file in the bound home, never compose', () => {
  it('no mode interpolates or carries it, so removing the .env line never stops a compose command; the app still reads the whole .env', () => {
    for (const qdrantMode of ['docker', 'binary', 'external', 'skip'] as const) {
      const content = buildComposeContent(baseInput({ qdrantMode }), STAMP);
      expect(content, qdrantMode).not.toContain('NEXTAUTH_SECRET');
      // `env_file: .env` stays: an image-only folder's one-shot `upgrade` reads the old line through it
      // (`session-secret-v1`) in the window before a writer drops it.
      expect(serviceBlock(content, 'neuralis'), qdrantMode).toContain('    env_file:\n      - path: .env\n');
    }
  });
});

describe('network topology — qdrant isolated, app dual-homed, ollama on default', () => {
  it('declares both networks top-level in docker mode', () => {
    const content = buildComposeContent(baseInput(), STAMP);
    expect(content).toMatch(/\nnetworks:\n(?:.*\n)*? {2}default:\n {4}driver: bridge\n/);
    expect(content).toMatch(/\nnetworks:\n(?:.*\n)*? {2}qdrant:\n {4}driver: bridge\n/);
  });

  it('the qdrant service sits ONLY on the qdrant network', () => {
    const block = serviceBlock(buildComposeContent(baseInput(), STAMP), 'qdrant');
    expect(block).toMatch(/ {4}networks:\n {6}- qdrant\n/);
    expect(block).not.toMatch(/ {6}- default\n/);
  });

  it('the app service spans default AND qdrant', () => {
    const block = serviceBlock(buildComposeContent(baseInput(), STAMP), 'neuralis');
    expect(block).toMatch(/ {4}networks:\n {6}- default\n {6}- qdrant\n/);
  });

  it('the ollama service carries NO networks key (falls to the default network)', () => {
    const block = serviceBlock(buildComposeContent(baseInput(), STAMP), 'ollama');
    expect(block).not.toContain('networks:');
  });

  it('ollama (no login of its own) publishes on LOOPBACK only — in the stack and in the desktop companion lines', () => {
    const block = serviceBlock(buildComposeContent(baseInput(), STAMP), 'ollama');
    const companion = ollamaServiceLines(11500).join('\n');
    for (const text of [block, companion]) {
      const published = [...text.matchAll(/- "([^"]*):11434"/g)].map((m) => m[1]!);
      expect(published.length).toBe(1);
      // Every published mapping is bound to 127.0.0.1 — never a bare port or 0.0.0.0.
      expect(published.every((p) => p.startsWith('127.0.0.1:'))).toBe(true);
      expect(text).not.toMatch(/- "(?:0\.0\.0\.0:)?\d+:11434"/);
    }
    expect(companion).toContain('      - "127.0.0.1:11500:11434"');
  });

  it('no networks block outside docker mode (single implicit default)', () => {
    const content = buildComposeContent(baseInput({ qdrantMode: 'external' }), STAMP);
    expect(content).not.toMatch(/\nnetworks:\n/);
  });
});

describe('the deterministic webtop/sidecar network pin', () => {
  it('emits NEURALIS_MACHINE_SHARED_NETWORK=<project>_default into the app env', () => {
    const content = buildComposeContent(baseInput({ composeProject: 'neuralis-lab' }), STAMP);
    expect(content).toContain('- NEURALIS_MACHINE_SHARED_NETWORK=neuralis-lab_default');
  });
});

describe('the dashboard switch (QDRANT_DASHBOARD)', () => {
  it('off ⇒ the qdrant service gets ENABLE_STATIC_CONTENT=false', () => {
    const content = buildComposeContent(baseInput({ qdrantDashboard: false }), STAMP);
    expect(content).toContain('- QDRANT__SERVICE__ENABLE_STATIC_CONTENT=false');
  });

  it('on ⇒ the line is NOT emitted (upstream default keeps the dashboard)', () => {
    const content = buildComposeContent(baseInput({ qdrantDashboard: true }), STAMP);
    expect(content).not.toContain('QDRANT__SERVICE__ENABLE_STATIC_CONTENT');
  });
});

describe('B5 — the qdrant-data volume declaration is byte-stable', () => {
  it('emits exactly the historical bytes', () => {
    const content = buildComposeContent(baseInput(), STAMP);
    // Any change to these bytes makes `docker compose up` interactively offer
    // to RECREATE the existing volume (data loss). Byte-for-byte, on purpose.
    expect(content).toContain('\nvolumes:\n  qdrant-data:\n    driver: local\n');
    expect(content).not.toMatch(/qdrant-data:\n {4}(?!driver: local)/);
    expect(content.match(/^ {2}qdrant-data:$/m)?.length).toBe(1);
  });

  it('the volume keeps no custom labels (label drift = recreate prompt)', () => {
    const content = buildComposeContent(baseInput(), STAMP);
    const volumesAt = content.lastIndexOf('\nvolumes:\n');
    expect(content.slice(volumesAt)).not.toContain('labels');
  });
});

describe('the Qdrant image is the RECORDED version, digest-pinned', () => {
  it('renders exactly the image it is handed — never a newer code constant', () => {
    const block = serviceBlock(buildComposeContent(baseInput(), STAMP), 'qdrant');
    expect(block).toContain(
      '    image: qdrant/qdrant:v1.13.6@sha256:bd67306b6cc77c98122cada2321eb60b20d00b19d26cb61c86681e7bd5951498\n',
    );
    const upgraded = serviceBlock(buildComposeContent(baseInput({ qdrantImage: qdrantImageRef('1.19.1') }), STAMP), 'qdrant');
    expect(upgraded).toContain('    image: qdrant/qdrant:v1.19.1@sha256:12364fe851b9f17356fc88189fc06d1b521262e04659ec7345975b00c9246a10\n');
  });

  it('docker mode without a resolved image is refused, never defaulted', () => {
    expect(() => buildComposeContent(baseInput({ qdrantImage: null }), STAMP)).toThrow(/recorded Qdrant image/);
    expect(() => buildComposeContent(baseInput({ qdrantMode: 'external', qdrantImage: null }), STAMP)).not.toThrow();
  });

  it('snapshots live on their own named volume, so one survives a recreate', () => {
    const content = buildComposeContent(baseInput(), STAMP);
    expect(serviceBlock(content, 'qdrant')).toContain('      - qdrant-snapshots:/qdrant/snapshots\n');
    expect(content).toContain('\n  qdrant-snapshots:\n    driver: local\n');
  });
});

describe('the app healthcheck', () => {
  it('probes /api/health with wget — one small fork per probe, no node process', () => {
    const block = serviceBlock(buildComposeContent(baseInput(), STAMP), 'neuralis');
    expect(block).toContain('      test: ["CMD-SHELL", "wget -q -O /dev/null http://127.0.0.1:3100/api/health || exit 1"]\n');
    expect(block).not.toContain('node -e');
  });
});

describe('the image channel pins ONE exact release — never a moving tag', () => {
  it('emits neuralisapp/neuralis:<the recorded tag>, and the word `latest` appears nowhere', () => {
    const content = buildComposeContent(baseInput({ monorepo: false, imageTag: '0.1.0' }), STAMP);
    expect(serviceBlock(content, 'neuralis')).toContain('    image: neuralisapp/neuralis:0.1.0\n');
    expect(content).not.toMatch(/latest/);
  });

  it('renders exactly the tag it is handed — an older install keeps its own release', () => {
    const content = buildComposeContent(baseInput({ monorepo: false, imageTag: '0.0.9' }), STAMP);
    expect(content).toContain('    image: neuralisapp/neuralis:0.0.9\n');
    expect(content).not.toContain('neuralisapp/neuralis:0.1.0');
  });

  it('the image channel without a recorded tag is refused, never defaulted', () => {
    expect(() => buildComposeContent(baseInput({ monorepo: false, imageTag: null }), STAMP)).toThrow(/NEURALIS_IMAGE_TAG/);
  });

  it('the monorepo channel builds and names no image of its own', () => {
    const content = buildComposeContent(baseInput({ monorepo: true, imageTag: null }), STAMP);
    expect(content).not.toContain('neuralisapp/neuralis:');
    expect(serviceBlock(content, 'neuralis')).toContain('    build:\n');
  });
});

describe('the Codex loopback callback port (operator opt-in)', () => {
  it('by default publishes NOTHING on 1455 and tells the listener so — Docker would hold the host port while the stack runs', () => {
    const content = buildComposeContent(baseInput(), STAMP);
    expect(content).not.toMatch(/1455/);
    expect(content).toContain('      - NEURALIS_CODEX_LOOPBACK=off\n');
  });

  it('opted in, it publishes 1455 on the HOST LOOPBACK only — never a LAN or all-interfaces bind', () => {
    const content = buildComposeContent(baseInput({ codexLoopbackPublish: true }), STAMP);
    expect(content).toContain('      - "127.0.0.1:1455:1455"\n');
    expect(content).not.toMatch(/^\s*- "1455:1455"/m);
    expect(content).not.toMatch(/0\.0\.0\.0:1455/);
    expect(content.match(/1455:1455/g)?.length).toBe(1);
  });

  it('opted in, the environment block carries the explicit `on` next to NEURALIS_DOCKER=true — it overrides the env_file copy', () => {
    const content = buildComposeContent(baseInput({ codexLoopbackPublish: true }), STAMP);
    expect(content).toContain('      - NEURALIS_DOCKER=true\n      - NEURALIS_CODEX_LOOPBACK=on\n');
  });
});

/** An install record under `<home>/app/config/packages.lock.json`, and each row's store folder (`scripted`: its lock marks an install script). */
function homeWithRecord(rows: InstallRecord[], trees: { scripted?: string[]; absent?: string[] } = {}): string {
  const home = mkdtempSync(join(tmpdir(), 'neuralis-burn-'));
  const written = serializeInstallRecordFile({ version: INSTALL_RECORD_FILE_VERSION, packages: rows }, new Set());
  if (!written.ok || written.text === undefined) throw new Error(`fixture record: ${JSON.stringify(written)}`);
  mkdirSync(join(home, 'app', 'config'), { recursive: true });
  writeFileSync(join(home, 'app', 'config', 'packages.lock.json'), written.text);
  for (const row of rows) {
    if (row.kind !== 'code' || !row.dir || trees.absent?.includes(row.name)) continue;
    const tree = join(home, 'packages', 'cache', ...row.dir.split('/'));
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(tree, 'package.json'), JSON.stringify({ name: row.name, version: '1.0.0' }));
    if (trees.scripted?.includes(row.name)) {
      mkdirSync(join(tree, 'node_modules', 'native'), { recursive: true });
      writeFileSync(join(tree, 'node_modules', 'native', 'package.json'), JSON.stringify({ name: 'native', scripts: { install: 'node-gyp rebuild' } }));
    }
  }
  return home;
}

const HASH = 'a'.repeat(64);
const SRI = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
const at = { approvedAt: '2026-11-24T00:00:00.000Z', approvedBy: 'owner' };
const code = (name: string, state: InstallRecord['state'], source: InstallRecord['source'], extra: Partial<InstallRecord> = {}): InstallRecord => {
  const origin = (originOfSource(source) as { origin: string }).origin;
  const stored = state === 'installed' || state === 'linked' || state === 'image-stale';
  return {
    name, kind: 'code', scope: { level: 'platform' }, source, origin,
    ...(state === 'image-pending' ? {} : { contentHash: HASH, ...(source.source === 'path' ? {} : { pin: { integrity: SRI, version: '1.0.0' } }) }),
    ...(stored ? { dir: pluginCacheLeaf(origin, name, '1.0.0') } : {}),
    state, ...at, ...extra,
  };
};

/** One row per state, every source the burn reads, and a declarative package. */
const EVERY_STATE: InstallRecord[] = [
  code('@acme/installed', 'installed', { source: 'npm', package: '@acme/installed', version: '^1.0.0' }),
  code('@acme/native', 'installed', { source: 'upload', filename: 'acme-native-1.0.0.tgz' }),
  code('@acme/image', 'image', { source: 'npm', package: '@acme/image' }),
  code('@acme/stale', 'image-stale', { source: 'upload', filename: 'acme-stale-1.0.0.tgz' }, { approvedBy: 'operator' }),
  code('@acme/github', 'installed', { source: 'github', repo: 'acme/github' }, { pin: { commit: 'c'.repeat(40) } }),
  code('@acme/pending', 'image-pending', { source: 'npm', package: '@acme/pending', version: '2.1.0' }, { pin: { version: '2.1.0' } }),
  code('@acme/linked', 'linked', { source: 'path', path: '/w/linked' }),
  code('@acme/kit', 'linked', { source: 'uri', uri: 'repo://packages/kit' }),
  code('@acme/removed', 'image-removed', { source: 'npm', package: '@acme/removed' }),
  code('@acme/refused', 'refused', { source: 'npm', package: '@acme/refused' }, { reason: 'its manifest is invalid' }),
  { name: '@acme/rules', kind: 'declarative', scope: { level: 'project', projectId: 'p1' }, source: { source: 'upload', filename: 'acme-rules-1.0.0.tgz' }, origin: 'local', dir: 'local/@acme/rules/1.0.0', pin: { integrity: SRI }, contentHash: HASH, state: 'installed', ...at },
];

describe('the burn: only what cannot run from its store folder — enterprise, private-registry, install-script', () => {
  it('burns the image rows (a registry pin, or the stored tree) and the install-script tree; every other code row runs from packages/cache; names the rest with why', () => {
    const home = homeWithRecord(EVERY_STATE, { scripted: ['@acme/native'] });
    try {
      const { plan, problems } = planBurn(home);
      expect(problems).toEqual([]);
      expect(plan.dependencies).toEqual({ '@acme/image': '1.0.0', '@acme/pending': '2.1.0' });
      // image-pending pins no bytes: the build resolves them, and the rebuild records what it got.
      expect(Object.keys(plan.pins).sort()).toEqual(['@acme/image']);
      expect(plan.trees).toEqual({ '@acme/native': 'local/@acme/native/1.0.0', '@acme/stale': 'local/@acme/stale/1.0.0' });
      expect(plan.hashes).toEqual({ '@acme/native': HASH, '@acme/stale': HASH });
      expect(plan.counts).toEqual({ enterprise: 1, privateRegistry: 2, installScript: 1 });
      expect(plan.fromCache).toBe(4);
      expect(plan.skipped).toEqual([{ name: '@acme/refused', reason: 'refused: its manifest is invalid' }, { name: '@acme/removed', reason: 'removed — this rebuild leaves it out of the image' }]);
      expect(plan.declarative).toBe(1);
      expect(plan.treesDir).toBe(join(home, 'packages', 'cache'));
      expect(burnSummary(plan)).toBe('burn: 1 enterprise package (neuralis/package.json), 2 private-registry, 1 install-script · 4 packages run from packages/cache (not burned)');
      expect(Object.keys(burnContextFiles(plan))).toEqual(['burn.json']);
      expect(JSON.parse(burnContextFiles(plan)['burn.json']!)).not.toHaveProperty('tarballsDir');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('no record, or a record whose code rows all run from their store folder: nothing to burn', () => {
    const empty = mkdtempSync(join(tmpdir(), 'neuralis-burn-'));
    const fromCache = homeWithRecord(EVERY_STATE.filter((r) => r.kind === 'declarative' || r.state === 'linked' || r.state === 'installed'));
    try {
      expect(burnsAnything(planBurn(empty).plan)).toBe(false);
      expect(planBurn(empty).problems).toEqual([]);
      expect(burnsAnything(planBurn(fromCache).plan)).toBe(false);
      expect(planBurn(fromCache).plan.treesDir).toBeNull();
    } finally {
      rmSync(empty, { recursive: true, force: true });
      rmSync(fromCache, { recursive: true, force: true });
    }
  });

  it('a code row for one project, one user or with a `for` never burns — an image is every project\'s; the same row platform-wide is the paired control', () => {
    const scripted = (name: string, extra: Partial<InstallRecord>): InstallRecord => code(name, 'installed', { source: 'upload', filename: `${name.split('/')[1]}-1.0.0.tgz` }, extra);
    const rows = [
      scripted('@acme/project', { scope: { level: 'project', projectId: 'p1' } }),
      scripted('@acme/user', { scope: { level: 'user', projectId: 'p1', userId: 'u1' } }),
      scripted('@acme/for', { for: { projects: ['p1'] } } as Partial<InstallRecord>),
      scripted('@acme/platform', {}),
    ];
    const home = homeWithRecord(rows, { scripted: rows.map((r) => r.name) });
    try {
      const { plan, problems } = planBurn(home);
      expect(problems).toEqual([]);
      expect(Object.keys(plan.trees)).toEqual(['@acme/platform']);
      expect(plan.skipped.map((s) => s.name).sort()).toEqual(['@acme/for', '@acme/project', '@acme/user']);
      expect(plan.skipped[0]!.reason).toMatch(/not for the whole platform/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('an image row with neither a registry pin nor its stored tree is a problem that stops the build, named with the command that repairs it', () => {
    const home = homeWithRecord([EVERY_STATE[3]!], { absent: ['@acme/stale'] });
    try {
      expect(planBurn(home).problems.join('\n')).toMatch(/@acme\/stale: image-stale, but neither a registry pin nor its stored tree .*neuralis package update @acme\/stale/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('the compose build inputs — the burn, the build-state folder and the .npmrc secret', () => {
  const burn = { ...NO_BURN, dependencies: { '@acme/x': '1.0.0' } };

  it('nothing to burn and no secret: no additional_contexts, no secrets — the build block is unchanged', () => {
    const content = buildComposeContent(baseInput(), STAMP);
    expect(content).not.toContain('additional_contexts:');
    expect(content).not.toMatch(/^\s*secrets:/m);
    expect(content).not.toContain('target: burned');
  });

  it('the monorepo build with a burn targets the `burned` stage and hands in burn, trees and buildlock, each path JSON-quoted', () => {
    const build: BuildInputs = { burn: { ...burn, trees: { '@acme/y': 'local/@acme/y/1.0.0' }, hashes: { '@acme/y': HASH }, treesDir: '/home/op/.neuralis/packages/cache', contextDir: '/home/op/.neuralis/build/burn' }, buildLockDir: '/home/op/.neuralis/build', npmrcFile: null };
    const block = serviceBlock(buildComposeContent(baseInput({ build }), STAMP), 'neuralis');
    expect(block).toContain('      target: burned\n');
    expect(block).toContain('        burn: "/home/op/.neuralis/build/burn" # burn.json\n');
    expect(block).toContain('        trees: "/home/op/.neuralis/packages/cache" # the stored trees the burn installs\n');
    expect(block).toContain('        buildlock: "/home/op/.neuralis/build" # the private-scope record\n');
  });

  it('the .npmrc is a build SECRET by path — named in build.secrets and the top-level secrets block, never inlined', () => {
    const content = buildComposeContent(baseInput({ build: { ...NO_BUILD_INPUTS, npmrcFile: '/home/op/.npmrc-build' } }), STAMP);
    expect(content).toContain('      secrets:\n        - npmrc\n');
    expect(serviceBlock(content, 'neuralis')).toMatch(/ {6}extra_hosts:\n {8}- "host\.docker\.internal:host-gateway"\n/);
    expect(content).toContain('\nsecrets:\n  npmrc:\n    file: "/home/op/.npmrc-build"\n');
    expect(content).not.toMatch(/_authToken/);
  });

  it('an image channel with no derived image never builds: no build block, so no contexts and no secret even when inputs exist', () => {
    const content = buildComposeContent(
      baseInput({ monorepo: false, imageTag: '0.1.0', build: { burn, buildLockDir: '/x', npmrcFile: '/y' } }),
      STAMP,
    );
    expect(content).not.toContain('additional_contexts:');
    expect(content).not.toMatch(/^secrets:/m);
  });
});

describe('the generated compose holds no host secret and no device-plane bind', () => {
  it('the server reaches the app as a paired device over the device link: no broker runtime bind, no secret file env, no plan names', () => {
    const content = buildComposeContent(baseInput(), STAMP);
    expect(content).not.toMatch(/host-broker|NEURALIS_HOST_BROKER|\/run\/neuralis/);
    expect(content).not.toMatch(/nightjar/);
    // Positive control: the same text does carry the binds it is meant to.
    expect(content).toContain(':/.neuralis/checkpoints');
    expect(content).toContain(':/.neuralis/packages\n');
    expect(content).toContain(':/.neuralis/tmp\n');
  });
});

describe('the npm install folder runs ONE derived image when the install record pins a package to burn', () => {
  const withBurn = (dependencies: Record<string, string>, over: Partial<BurnPlan> = {}): BuildInputs => ({ ...NO_BUILD_INPUTS, burn: { ...NO_BURN, dependencies, ...over } });
  const plan = (build: BuildInputs, over: Partial<Parameters<typeof planOperatorImage>[0]> = {}) =>
    planOperatorImage({
      contextDir: '/home/op/install/operator-image',
      composeProject: 'neuralis',
      imageTag: '0.2.0',
      build,
      readBuildHelper: () => '// the build helper\n',
      ...over,
    });

  it('the operator lines are every line of the folder manifest but `neuralis`; the host package itself has none', () => {
    const folder = (deps: Record<string, string>) => ({ private: true, dependencies: { neuralis: '0.2.0', ...deps } });
    expect(operatorDependencies(folder({ '@acme/x': '1.0.0', b: 'file:/w/b' }))).toEqual({ '@acme/x': '1.0.0', b: 'file:/w/b' });
    expect(operatorDependencies(folder({}))).toEqual({});
    expect(operatorDependencies({ name: 'neuralis', dependencies: { neuralis: '0.2.0', '@acme/x': '1.0.0' } })).toBeNull();
  });

  it('nothing to burn ⇒ no derived image, the helper is never read, and compose keeps the release image line', () => {
    let read = 0;
    expect(plan(NO_BUILD_INPUTS, { readBuildHelper: () => { read += 1; return ''; } })).toBeNull();
    expect(read).toBe(0);
    const block = serviceBlock(buildComposeContent(baseInput({ monorepo: false, imageTag: '0.2.0', operatorImage: null }), STAMP), 'neuralis');
    expect(block).toContain('    image: neuralisapp/neuralis:0.2.0\n');
    expect(block).not.toContain('    build:\n');
  });

  it('the Dockerfile is the release image plus the ONE shared burn layer, the store root and the record as named-context stages', () => {
    const image = plan({ burn: { ...NO_BURN, dependencies: { '@acme/x': '1.0.0' }, pins: { '@acme/x': SRI }, trees: { '@acme/y': 'local/@acme/y/1.0.0' }, hashes: { '@acme/y': HASH }, treesDir: '/t' }, buildLockDir: '/home/op/.neuralis/build', npmrcFile: '/home/op/.npmrc' })!;
    const dockerfile = image.files.Dockerfile!;
    expect(dockerfile).toMatch(/^# syntax=docker\/dockerfile:1\n/);
    expect(dockerfile).toContain('FROM neuralisapp/neuralis:0.2.0 AS release\nFROM scratch AS trees\nFROM scratch AS buildlock\nFROM scratch AS burn\nCOPY burn.json /\nFROM scratch AS burnhelper\nCOPY build-workspace.mjs /\nFROM release\nUSER root\n');
    // The final stage takes its inputs only as bind mounts of those stages: no COPY lands a layer.
    const final = dockerfile.slice(dockerfile.indexOf('FROM release\n'));
    expect(final.split('\n').filter((line) => /^(COPY|ADD)\b/.test(line))).toEqual([]);
    expect(final).toBe(`FROM release\nUSER root\n${BURN_RUN_LINES.join('\n')}\nUSER nextjs\n`);
    expect(JSON.parse(image.files['burn.json']!)).toEqual({ dependencies: { '@acme/x': '1.0.0' }, pins: { '@acme/x': SRI }, trees: { '@acme/y': 'local/@acme/y/1.0.0' }, hashes: { '@acme/y': HASH }, skipped: [] });
    expect(image.files['package-lock.json']).toBeUndefined();
    expect(image.files['build-workspace.mjs']).toBe('// the build helper\n');
  });

  it('the image name carries the release tag and a hash of the context: stable for one set, new for a new set or release', () => {
    const a = plan(withBurn({ '@acme/x': '1.0.0' }))!;
    expect(a.name).toMatch(/^neuralis-neuralis:0\.2\.0-[0-9a-f]{12}$/);
    expect(plan(withBurn({ '@acme/x': '1.0.0' }))!.name).toBe(a.name);
    expect(plan(withBurn({ '@acme/x': '1.0.1' }))!.name).not.toBe(a.name);
    expect(plan(withBurn({ '@acme/x': '1.0.0' }), { imageTag: '0.2.1' })!.name).toMatch(/^neuralis-neuralis:0\.2\.1-/);
  });

  it('compose builds it from the generated context with the same named contexts and secret, and runs it by that name — no `target`', () => {
    const build: BuildInputs = { burn: { ...NO_BURN, trees: { '@acme/y': 'local/@acme/y/1.0.0' }, hashes: { '@acme/y': HASH }, treesDir: '/w/t' }, buildLockDir: null, npmrcFile: '/home/op/.npmrc' };
    const operatorImage = plan(build)!;
    const content = buildComposeContent(baseInput({ monorepo: false, imageTag: '0.2.0', build, operatorImage }), STAMP);
    const block = serviceBlock(content, 'neuralis');
    expect(block).toContain('    build:\n      context: "/home/op/install/operator-image"\n');
    expect(block).toContain('        trees: "/w/t" # the stored trees the burn installs\n');
    expect(block).not.toContain('target:');
    expect(block).toContain('      secrets:\n        - npmrc\n');
    expect(block).toContain(`    image: ${operatorImage.name}\n`);
    expect(block).not.toContain('neuralisapp/neuralis:0.2.0');
  });
});

describe('resolveBuildInputs — derived from the record and this machine, checked before anything is written', () => {
  function sandbox(deps: Record<string, string>, files: Record<string, string> = {}): { root: string; host: string } {
    const root = mkdtempSync(join(tmpdir(), 'neuralis-build-inputs-'));
    const host = join(root, 'repo', 'neuralis');
    mkdirSync(host, { recursive: true });
    writeFileSync(join(host, 'package.json'), JSON.stringify({ name: 'neuralis', dependencies: deps }));
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    return { root, host };
  }

  it('the monorepo refuses a local line of the host manifest by name, with the install command; the npm folder reads no host manifest line', () => {
    const { root, host } = sandbox({ '@acme/a': 'file:/w/acme-a', react: '19.3.0' });
    try {
      const args = { hostDir: host, neuralisHome: join(root, 'home'), npmrcPath: undefined };
      expect(() => resolveBuildInputs({ ...args, monorepo: true })).toThrow(/@acme\/a \(file:\/w\/acme-a\) is a local package line in package\.json .*neuralis package install \/w\/acme-a/);
      expect(resolveBuildInputs({ ...args, monorepo: false }).burn).toEqual(NO_BURN);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the burn files go to <home>/build/burn on the monorepo channel only, and only when something burns', () => {
    const home = homeWithRecord(EVERY_STATE);
    const { root, host } = sandbox({ react: '19.3.0' });
    try {
      const args = { hostDir: host, neuralisHome: home, npmrcPath: undefined };
      expect(resolveBuildInputs({ ...args, monorepo: true }).burn.contextDir).toBe(join(home, 'build', 'burn'));
      expect(resolveBuildInputs({ ...args, monorepo: false }).burn.contextDir).toBeNull();
      expect(resolveBuildInputs({ ...args, neuralisHome: join(root, 'empty'), monorepo: true }).burn.contextDir).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses an .npmrc with a default registry= line (pnpm would fetch itself from it) and a missing one', () => {
    const { root, host } = sandbox({}, { 'npmrc-bad': 'registry=http://127.0.0.1:4873/\n', 'npmrc-ok': '@acme:registry=http://127.0.0.1:4873/\n//127.0.0.1:4873/:_authToken=t\n' });
    try {
      const base = { hostDir: host, neuralisHome: join(root, 'home'), monorepo: true };
      expect(() => resolveBuildInputs({ ...base, npmrcPath: join(root, 'npmrc-bad') })).toThrow(/default `registry=` line/);
      expect(() => resolveBuildInputs({ ...base, npmrcPath: join(root, 'missing') })).toThrow(/no such file/);
      expect(resolveBuildInputs({ ...base, npmrcPath: join(root, 'npmrc-ok') }).npmrcFile).toBe(join(root, 'npmrc-ok'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('records every private scope the .npmrc routes before the build in app/config, and hands the build its copy while the record holds one', () => {
    const { root, host } = sandbox({}, { npmrc: '@acme:registry=http://127.0.0.1:4873/\n//127.0.0.1:4873/:_authToken=t\n' });
    try {
      const base = { hostDir: host, neuralisHome: join(root, 'home'), monorepo: true };
      const record = join(root, 'home', 'app', 'config', 'private-scopes.json');
      const copy = join(root, 'home', 'build', 'private-scopes.json');
      expect(resolveBuildInputs({ ...base, npmrcPath: undefined }).buildLockDir).toBeNull();
      expect(resolveBuildInputs({ ...base, npmrcPath: join(root, 'npmrc') }).buildLockDir).toBe(join(root, 'home', 'build'));
      expect(JSON.parse(readFileSync(record, 'utf8')).scopes['@acme'].origins).toEqual(['http://127.0.0.1:4873']);
      expect(readFileSync(copy, 'utf8')).toBe(readFileSync(record, 'utf8'));
      // The .npmrc unset since: the scope stays recorded and the folder still rides.
      expect(resolveBuildInputs({ ...base, npmrcPath: undefined }).buildLockDir).toBe(join(root, 'home', 'build'));
      writeFileSync(record, '{"scopes": 1}');
      expect(() => resolveBuildInputs({ ...base, npmrcPath: undefined })).toThrow(/private-scope record: .*private-scopes\.json cannot be read/);
      // A record left in build/ alone (an install the move has not reached) refuses, naming the upgrade.
      rmSync(record);
      expect(() => resolveBuildInputs({ ...base, npmrcPath: undefined })).toThrow(/still at .*build\/private-scopes\.json only — `.*upgrade --apply` moves it/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('replaceRecordIfUnchanged — a script never writes over the running host\'s record write', () => {
  it('writes when the record is still the text it read (or still absent); leaves a changed record and no temp file behind', () => {
    const dir = mkdtempSync(join(tmpdir(), 'neuralis-record-guard-'));
    const path = join(dir, 'config', 'packages.lock.json');
    try {
      expect(replaceRecordIfUnchanged(path, null, '{"v":1}\n')).toBe(true);
      expect(readFileSync(path, 'utf8')).toBe('{"v":1}\n');
      expect(replaceRecordIfUnchanged(path, '{"v":1}\n', '{"v":2}\n')).toBe(true);
      writeFileSync(path, '{"host":true}\n');
      expect(replaceRecordIfUnchanged(path, '{"v":2}\n', '{"v":3}\n')).toBe(false);
      expect(readFileSync(path, 'utf8')).toBe('{"host":true}\n');
      // A record that appeared since the read (null) is a change too.
      expect(replaceRecordIfUnchanged(path, null, '{"v":4}\n')).toBe(false);
      expect(readdirSync(join(dir, 'config'))).toEqual(['packages.lock.json']);
      expect(RECORD_CHANGED).toMatch(/run the command again$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the take-over: an npm install folder\'s operator lines move into the install record', () => {
  /** A packed package as npm writes it: `package/package.json` inside a gzip tar. */
  function pack(dir: string, name: string, version: string): string {
    const src = mkdtempSync(join(tmpdir(), 'neuralis-pack-'));
    mkdirSync(join(src, 'package'));
    writeFileSync(join(src, 'package', 'package.json'), JSON.stringify({ name, version }));
    writeFileSync(join(src, 'package', 'index.js'), 'export {};\n');
    const out = join(dir, `${name.replace(/[@/]/g, '_')}.tgz`);
    const r = spawnSync('tar', ['czf', out, '-C', src, 'package']);
    rmSync(src, { recursive: true, force: true });
    if (r.status !== 0) throw new Error(`tar: ${r.stderr}`);
    return out;
  }

  function folder(lines: (dir: string) => Record<string, string>): { dir: string; home: string; text: string } {
    const dir = mkdtempSync(join(tmpdir(), 'neuralis-take-over-'));
    const deps = { neuralis: '0.4.2', ...lines(dir) };
    const text = `${JSON.stringify({ private: true, dependencies: deps }, null, 2)}\n`;
    writeFileSync(join(dir, 'package.json'), text);
    return { dir, home: join(dir, 'home'), text };
  }

  it('registry → image-pending (origin operator), tgz → unpacked into its store folder and image-stale, folder → stays with its instruction; the copy first, the record before the line', () => {
    const f = folder((dir) => ({ '@acme/reg': '1.2.3', '@acme/range': '^2.0.0', '@acme/tgz': `file:${pack(dir, '@acme/tgz', '3.0.0')}`, '@acme/dir': 'file:/w/acme-dir' }));
    try {
      const result = takeOverOperatorLines({ installDir: f.dir, neuralisHome: f.home, now: new Date('2026-11-24T00:00:00Z') });
      expect(result.taken.map((t) => [t.name, t.state])).toEqual([['@acme/range', 'image-pending'], ['@acme/reg', 'image-pending'], ['@acme/tgz', 'image-stale']]);
      expect(result.kept).toEqual([{ name: '@acme/dir', line: 'file:/w/acme-dir', why: expect.stringContaining('neuralis package install /w/acme-dir') }]);
      // The way back: the manifest as it was, byte for byte.
      expect(result.backup).toBe(join(f.dir, PRE_RECORD_MANIFEST));
      expect(readFileSync(result.backup!, 'utf8')).toBe(f.text);
      const left = JSON.parse(readFileSync(join(f.dir, 'package.json'), 'utf8'));
      expect(left.dependencies).toEqual({ neuralis: '0.4.2', '@acme/dir': 'file:/w/acme-dir' });
      const record = JSON.parse(readFileSync(join(f.home, 'app', 'config', 'packages.lock.json'), 'utf8')) as { packages: InstallRecord[] };
      const byName = new Map(record.packages.map((r) => [r.name, r]));
      expect(byName.get('@acme/reg')).toMatchObject({ state: 'image-pending', origin: 'npm', approvedBy: 'operator', pin: { version: '1.2.3' }, source: { source: 'npm', version: '1.2.3' } });
      expect(byName.get('@acme/range')!.pin).toBeUndefined();
      const tgz = byName.get('@acme/tgz')!;
      expect(tgz).toMatchObject({ state: 'image-stale', source: { source: 'upload', filename: 'acme-tgz-3.0.0.tgz' }, pin: { version: '3.0.0' }, dir: 'local/@acme/tgz/3.0.0' });
      expect(tgz.pin!.integrity).toMatch(/^sha512-/);
      expect(existsSync(join(f.home, 'packages', 'cache', 'local', '@acme', 'tgz', '3.0.0', 'package.json'))).toBe(true);
      expect(existsSync(join(f.home, 'packages', 'tarballs'))).toBe(false);
      // Taken over is burnable: the next rebuild installs all three — the registry lines by version, the tgz from its stored tree.
      const { plan, problems } = planBurn(f.home);
      expect(problems).toEqual([]);
      expect(Object.keys(plan.dependencies).sort()).toEqual(['@acme/range', '@acme/reg']);
      expect(plan.trees).toEqual({ '@acme/tgz': 'local/@acme/tgz/3.0.0' });
      expect(plan.counts.enterprise).toBe(3);
      expect(plan.dependencies['@acme/range']).toBe('^2.0.0');
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('a second run changes nothing; a name the record already holds only loses its line', () => {
    const f = folder(() => ({ '@acme/reg': '1.2.3' }));
    try {
      takeOverOperatorLines({ installDir: f.dir, neuralisHome: f.home });
      const record = readFileSync(join(f.home, 'app', 'config', 'packages.lock.json'), 'utf8');
      const manifest = readFileSync(join(f.dir, 'package.json'), 'utf8');
      expect(takeOverOperatorLines({ installDir: f.dir, neuralisHome: f.home })).toEqual({ taken: [], kept: [], backup: null });
      expect(readFileSync(join(f.home, 'app', 'config', 'packages.lock.json'), 'utf8')).toBe(record);
      expect(readFileSync(join(f.dir, 'package.json'), 'utf8')).toBe(manifest);
      // The line typed back by hand: the held row stays as it is, the line goes again.
      writeFileSync(join(f.dir, 'package.json'), f.text);
      expect(takeOverOperatorLines({ installDir: f.dir, neuralisHome: f.home }).taken).toEqual([{ name: '@acme/reg', line: '1.2.3', state: 'image-pending' }]);
      expect(readFileSync(join(f.home, 'app', 'config', 'packages.lock.json'), 'utf8')).toBe(record);
      expect(JSON.parse(readFileSync(join(f.dir, 'package.json'), 'utf8')).dependencies).toEqual({ neuralis: '0.4.2' });
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it('control: a folder with no operator line is left alone — no copy, no record', () => {
    const f = folder(() => ({}));
    try {
      expect(takeOverOperatorLines({ installDir: f.dir, neuralisHome: f.home })).toEqual({ taken: [], kept: [], backup: null });
      expect(existsSync(join(f.dir, PRE_RECORD_MANIFEST))).toBe(false);
      expect(existsSync(join(f.home, 'app'))).toBe(false);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});

describe('setup --compose-only in an npm install folder writes the derived image and its context (the wiring)', () => {
  const realHost = join(dirname(new URL(import.meta.url).pathname), '..', '..');

  /** Three ports nothing holds now — the regeneration's port check must find them free on any machine. */
  async function freePortLines(): Promise<string> {
    const servers = await Promise.all([0, 1, 2].map(() => new Promise<ReturnType<typeof createServer>>((ready) => { const s = createServer(); s.listen(0, '0.0.0.0', () => ready(s)); })));
    const [app, mcp, sandbox] = servers.map((s) => (s.address() as AddressInfo).port);
    await Promise.all(servers.map((s) => new Promise((closed) => s.close(closed))));
    return `NEURALIS_APP_PORT=${app}\nMCP_HTTP_PORT=${mcp}\nNEURALIS_MCP_SANDBOX_PORT=${sandbox}\n`;
  }

  async function installFolder(deps: Record<string, string>): Promise<{ folder: string; home: string; bin: string }> {
    const root = mkdtempSync(join(tmpdir(), 'neuralis-derived-'));
    const host = join(root, 'host');
    mkdirSync(host, { recursive: true });
    cpSync(join(realHost, 'scripts'), join(host, 'scripts'), { recursive: true });
    cpSync(join(realHost, 'docker'), join(host, 'docker'), { recursive: true });
    symlinkSync(join(realHost, 'node_modules'), join(host, 'node_modules'), 'dir');
    symlinkSync(join(realHost, 'src'), join(host, 'src'), 'dir');
    // The host package ships its tsconfig: the offline upgrade modules the take-over consults resolve `@/` through it.
    cpSync(join(realHost, 'tsconfig.json'), join(host, 'tsconfig.json'));
    writeFileSync(join(host, 'package.json'), JSON.stringify({ name: 'neuralis', version: '0.2.0', bin: { neuralis: 'bin/neuralis.mjs' } }));
    // Inside the host copy only so `--import tsx` resolves; the walk-up stops at the folder's own manifest.
    const folder = join(host, 'install');
    mkdirSync(folder);
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ private: true, dependencies: { neuralis: '0.2.0', ...deps } }, null, 2));
    writeFileSync(join(folder, '.env'), `NEURALIS_IMAGE_TAG=0.2.0\nQDRANT_MODE=skip\nBRAIN_INFRA_MODE=inmemory\nNEURALIS_COMPOSE_PROJECT=neuralis\nNEXTAUTH_SECRET=x\n${await freePortLines()}`);
    // A CLI with its Compose plugin and no daemon: the environment probe must not reach this
    // machine's daemon, and an offline regeneration needs only the CLI and the plugin.
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\necho \'[{"Name":"compose"}]|\'\necho \'Cannot connect to the Docker daemon\' >&2\nexit 1\n', { mode: 0o755 });
    return { folder, home: join(root, 'home'), bin };
  }

  function composeOnly(dirs: { folder: string; home: string; bin: string }) {
    return spawnSync(process.execPath, ['--import', 'tsx', join(dirs.folder, '..', 'scripts', 'cli', 'registry.mts'), 'setup', '--compose-only'], {
      cwd: dirs.folder,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${dirs.bin}:${process.env.PATH ?? ''}`, NEURALIS_HOME: dirs.home, QDRANT_URL: 'http://127.0.0.1:9', OLLAMA_URL: 'http://127.0.0.1:9' },
    });
  }

  it('an operator line ⇒ taken into the record first, then burned: a build block over the generated context, the derived name, its context files', async () => {
    const dirs = await installFolder({ '@acme/x': '1.0.0' });
    const res = composeOnly(dirs);
    expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
    expect(res.stdout).toContain('@acme/x');
    expect(JSON.parse(readFileSync(join(dirs.folder, 'package.json'), 'utf8')).dependencies).toEqual({ neuralis: '0.2.0' });
    expect(existsSync(join(dirs.folder, PRE_RECORD_MANIFEST))).toBe(true);
    const block = serviceBlock(readFileSync(join(dirs.folder, 'docker-compose.yml'), 'utf8'), 'neuralis');
    expect(block).toContain(`    build:\n      context: ${JSON.stringify(join(dirs.folder, 'operator-image'))}\n`);
    expect(block).toMatch(/^ {4}image: neuralis-neuralis:0\.2\.0-[0-9a-f]{12}$/m);
    expect(readdirSync(join(dirs.folder, 'operator-image')).sort()).toEqual(['Dockerfile', 'build-workspace.mjs', 'burn.json']);
    expect(JSON.parse(readFileSync(join(dirs.folder, 'operator-image', 'burn.json'), 'utf8')).dependencies).toEqual({ '@acme/x': '1.0.0' });
    expect(readFileSync(join(dirs.folder, 'operator-image', 'build-workspace.mjs'), 'utf8')).toBe(readFileSync(join(realHost, 'scripts', 'build', 'build-workspace.mjs'), 'utf8'));
  }, 30_000); // a child setup run: a cold tsx transform of setup + the upgrade modules, ~2 s alone, not a performance bound

  it('control: no operator line and no record ⇒ no context folder and the release image line, unchanged', async () => {
    const dirs = await installFolder({});
    const res = composeOnly(dirs);
    expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
    const block = serviceBlock(readFileSync(join(dirs.folder, 'docker-compose.yml'), 'utf8'), 'neuralis');
    expect(block).toContain('    image: neuralisapp/neuralis:0.2.0\n');
    expect(block).not.toContain('    build:\n');
    expect(existsSync(join(dirs.folder, 'operator-image'))).toBe(false);
  }, 30_000);
});

describe('setup --compose-only in an image-only folder (inside its one-shot container) regenerates without a package.json', () => {
  const realHost = join(dirname(new URL(import.meta.url).pathname), '..', '..');
  // The one-shot binds the folder; a tmpfs mount point stands in for that bind (setup refuses an unbound folder).
  const BOUND_ROOT = '/dev/shm';
  const bindable = existsSync(BOUND_ROOT) && readFileSync('/proc/self/mountinfo', 'utf8').split('\n').some((l) => l.split(' ')[4] === BOUND_ROOT);

  it.skipIf(!bindable)('writes the compose file on the folder\'s own tag, records the install, and reads no package.json anywhere in the folder', async () => {
    const root = mkdtempSync(join(tmpdir(), 'neuralis-image-regen-'));
    const host = join(root, 'host');
    mkdirSync(host, { recursive: true });
    cpSync(join(realHost, 'scripts'), join(host, 'scripts'), { recursive: true });
    cpSync(join(realHost, 'docker'), join(host, 'docker'), { recursive: true });
    symlinkSync(join(realHost, 'node_modules'), join(host, 'node_modules'), 'dir');
    symlinkSync(join(realHost, 'src'), join(host, 'src'), 'dir');
    writeFileSync(join(host, 'package.json'), JSON.stringify({ name: 'neuralis', version: '0.3.3', bin: { neuralis: 'bin/neuralis.mjs' } }));
    const folder = mkdtempSync(join(BOUND_ROOT, 'neuralis-image-folder-'));
    const home = join(root, 'home');
    mkdirSync(home);
    try {
      writeFileSync(join(folder, 'docker-compose.yml'), '# GENERATED by neuralis setup (2026-10-19, neuralis 0.3.2) — do not hand-edit.\nname: neuralis\n');
      writeFileSync(join(folder, '.env'), 'NEURALIS_IMAGE_TAG=0.3.3\nQDRANT_MODE=skip\nBRAIN_INFRA_MODE=inmemory\nNEURALIS_COMPOSE_PROJECT=neuralis\nNEXTAUTH_SECRET=x\n');
      const bin = join(root, 'bin');
      mkdirSync(bin);
      // A daemon that answers with the Compose plugin; nothing is published, every probe container exits 0.
      writeFileSync(join(bin, 'docker'), '#!/bin/sh\ncase "$1" in info) echo \'[{"Name":"compose"}]|27.0.0\' ;; inspect) echo sha256:probe ;; compose) case "$*" in *" ls "*) echo "[]" ;; esac ;; esac\nexit 0\n', { mode: 0o755 });
      const res = spawnSync(process.execPath, ['--import', pathToFileURL(join(realHost, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href, join(host, 'scripts', 'cli', 'registry.mts'), 'setup', '--compose-only'], {
        cwd: folder,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, NEURALIS_DOCKER: 'true', NEURALIS_HOME: home, NEURALIS_HOST_HOME: home, QDRANT_URL: 'http://127.0.0.1:9', OLLAMA_URL: 'http://127.0.0.1:9' },
      });
      expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
      expect(serviceBlock(readFileSync(join(folder, 'docker-compose.yml'), 'utf8'), 'neuralis')).toContain('    image: neuralisapp/neuralis:0.3.3\n');
      expect(existsSync(join(folder, 'package.json'))).toBe(false);
      expect(JSON.parse(readFileSync(join(home, 'app', 'config', 'installs.json'), 'utf8')).installs).toEqual([{ kind: 'image', dir: folder, composeProject: 'neuralis' }]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
