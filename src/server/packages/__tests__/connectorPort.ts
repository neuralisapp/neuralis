/**
 * Test fixture (not a suite): an in-memory connector source for the host's
 * package-folder tests, shared so the scanner rows and the real-loader chain
 * read one port.
 */
import type { ConnectorListItem } from '@neuralis/package-system/contracts';

/** An in-memory connector source (`box://`): `list` + `rawRead`, no `walk`; a stopped runtime lists `[]`; a missing folder is a 500 with a raw path. */
export function connectorPort(files: Record<string, string>) {
  const calls: string[] = [];
  const state = { running: true, failing: false };
  const dirs = new Set<string>(['']);
  for (const f of Object.keys(files)) for (let i = f.lastIndexOf('/'); i > 0; i = f.lastIndexOf('/', i - 1)) dirs.add(f.slice(0, i));
  const rel = (uri: string): string => uri.slice('box://'.length);
  const port = {
    kind: 'webtop', source: 'box', calls, state,
    capabilities: () => new Set(['list', 'read', 'rawRead']),
    isRuntimeActive: () => state.running,
    list: async (uri: string): Promise<ConnectorListItem[]> => {
      const dir = rel(uri);
      calls.push(`list ${dir}`);
      if (!state.running) return [];
      if (state.failing || !dirs.has(dir)) throw new Error(`sidecar 500: ENOENT /config/${dir}`);
      const names = new Map<string, boolean>();
      for (const p of [...Object.keys(files), ...dirs]) {
        if (p === '' || !(dir === '' || p.startsWith(`${dir}/`))) continue;
        const name = (dir === '' ? p : p.slice(dir.length + 1)).split('/')[0]!;
        names.set(name, dirs.has(dir === '' ? name : `${dir}/${name}`));
      }
      return [...names].map(([name, isDirectory]) => ({ uri: `box://${dir === '' ? name : `${dir}/${name}`}`, name, isDirectory }));
    },
    read: async (): Promise<never> => { throw new Error('read is not used'); },
    readRaw: async (uri: string): Promise<{ bytes: Uint8Array; size: number }> => {
      const p = rel(uri);
      calls.push(`readRaw ${p}`);
      if (!state.running || state.failing || !(p in files)) throw new Error(`sidecar 500: /config/${p}`);
      const bytes = new TextEncoder().encode(files[p]);
      return { bytes, size: bytes.length };
    },
  };
  return port;
}

/** The two-file yardstick: one skill and one agent in a virtual desktop's `.claude` folder. */
export const YARDSTICK = {
  'config/.claude/skills/probe/SKILL.md': '---\nname: probe\ndescription: a probe skill\n---\nbody\n',
  'config/.claude/agents/helper.md': '---\nname: helper\ndescription: a helper\n---\nagent\n',
};
