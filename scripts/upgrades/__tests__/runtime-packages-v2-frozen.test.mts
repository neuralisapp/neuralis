/**
 * The frozen v2 record writer the two older runtime-package steps import: its
 * output is byte-identical to the golden file the v2 host's own serializer
 * wrote for the same rows (`fixtures/runtime-packages-v2.golden.json`).
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InstallRecord } from '@neuralis/package-system/contracts';
import { INSTALL_RECORD_FILE_VERSION, serializeInstallRecordFile } from '../frozen/runtime-packages-v2.mts';

const fixture = (name: string): string => readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf-8');

describe('frozen runtime-packages v2 — what the older steps write', () => {
  it('writes the v2 host\'s exact bytes for the same rows (code rows without a store folder, the shared hash kept)', () => {
    const { input } = JSON.parse(fixture('runtime-packages-v2.input.json')) as { input: { dependenciesHash: string; packages: InstallRecord[] } };
    const out = serializeInstallRecordFile({ version: INSTALL_RECORD_FILE_VERSION, ...input }, new Set());
    expect(out.ok && out.text).toBe(fixture('runtime-packages-v2.golden.json'));
  });

  it('still refuses a row the kernel refuses', () => {
    const { input } = JSON.parse(fixture('runtime-packages-v2.input.json')) as { input: { packages: InstallRecord[] } };
    const out = serializeInstallRecordFile({ version: 2, packages: [{ ...input.packages[0]!, contentHash: 'nope' }] }, new Set());
    expect(out.ok).toBe(false);
  });
});
