/**
 * `getNativeFeatures()` is the ONE set a project package's grant is refused on,
 * so it must cover every native package — the host's own builtins AND the
 * packages the operator installed while the host ran (the runtime install
 * record's rows join `BUILTIN_PACKAGE_IDS`, pinned in `builtinSlots.test.ts`)
 * — and each one's `accessFeature` as well as its `providesFeatures`.
 * The builtin slots are faked onto mkdtemp manifests; the refusal over this set
 * is pinned in `packages/__tests__/grantsPatch.test.ts`.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ roots: new Map<string, string>() }));

vi.mock('../builtinSlots', () => ({
  get BUILTIN_PACKAGE_IDS() {
    return new Set(h.roots.keys());
  },
  resolveBuiltinRoot: (id: string) => h.roots.get(id)!,
}));

import { getNativeFeatures } from '../builtinFeatures';

const tmp = mkdtempSync(join(tmpdir(), 'neuralis-native-features-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function manifest(id: string, requires: Record<string, unknown>): void {
  const root = join(tmp, id.replace(/[@/]/g, '_'));
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: id, neuralis: { id, requires } }));
  h.roots.set(id, root);
}

manifest('@neuralis/shipped', { providesFeatures: ['server.unconfined'] });
manifest('@acme/operator-tool', { providesFeatures: [{ id: 'acme.tool' }], accessFeature: 'acme.see' });

describe('getNativeFeatures — the refusal set of a project package grant', () => {
  it('holds a shipped builtin\'s and an operator-installed package\'s provided ids AND access feature', () => {
    expect(new Set(getNativeFeatures())).toEqual(new Set(['server.unconfined', 'acme.tool', 'acme.see']));
  });
});
