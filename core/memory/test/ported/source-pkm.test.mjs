// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Source PKM (个人知识管理) state + note tests.
 *
 * Verifies pkm_state / pkm_note whitelist + persistence on source meta.
 * Run: npx vitest run test/ported/source-pkm.test.mjs
 *
 */

import { describe, it, expect, afterAll } from 'vitest';
import { createSource, getSource, setSourcePkm, deleteSource, PKM_STATES } from '../../src/memory/source-store.mjs';

const U = `pkm-test-${Date.now()}`;
let sid;
afterAll(() => { if (sid) deleteSource(U, sid); });

describe('source PKM state + note', () => {
  it('defaults to no pkm fields on create (treated as unread)', () => {
    const meta = createSource(U, { type: 'text', title: 'note', purposes: { extract: false } }, Buffer.from('hello'));
    sid = meta.id;
    expect(meta.pkm_state).toBeUndefined();
  });

  it('sets a whitelisted state and ignores invalid ones', () => {
    const ok = setSourcePkm(U, sid, { state: 'processing' });
    expect(ok.pkm_state).toBe('processing');
    const bad = setSourcePkm(U, sid, { state: 'bogus' });
    expect(bad.pkm_state).toBe('processing'); // unchanged
    expect(PKM_STATES).toContain('distilled');
  });

  it('stores a distilled note and persists across reads', () => {
    setSourcePkm(U, sid, { note: '要点：灰度发布', state: 'distilled' });
    const reread = getSource(U, sid);
    expect(reread.pkm_note).toBe('要点：灰度发布');
    expect(reread.pkm_state).toBe('distilled');
  });
});
