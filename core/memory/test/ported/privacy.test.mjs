// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Privacy / data-control tests (internal-beta scope).
 *
 * Covers the Tier 1 + Tier 2 guarantees:
 *   - The chat system prompt no longer leaks the user's email to the LLM.
 *   - Per-memory `ai_excluded` keeps muted episodes out of AI retrieval while
 *     still visible to their owner; toggling + hard-delete work.
 *   - The "pause long-term memory" switch zeroes out injected memory context.
 *   - Account wipe purges every user-scoped store collection + the on-disk dir.
 *
 * Run: npx vitest run test/ported/privacy.test.mjs
 *
 *（设置落在假端口 identity 上）；Tier 1a（buildSystemPrompt 不带邮箱）不搬——系统提示归 chat；Tier 1b（store.wipeUser 清各集合与
 * 简报 / MCP / 导入任务 / 模拟包）不搬——删号归 account；随之去掉 buildSystemPrompt / fs / dataPath。
 */

import { describe, it, expect, afterAll } from 'vitest';

import { buildMemoryContext, isMemoryPaused } from '../../src/memory/context-builder.mjs';
import {
  addEpisode, listEpisodes, searchEpisodes,
  setEpisodeFlag, deleteEpisode, wipeUserMemory,
} from '../../src/memory/memory-file.service.mjs';
import { Store } from '../helpers/ported-host.mjs';

const store = Store();
const U = `privacy-test-${Date.now()}`;

afterAll(() => {
  store.wipeUser(U);
  wipeUserMemory(U);
});

describe('Tier 2a — per-memory ai_excluded', () => {
  it('excludes flagged episodes from AI retrieval but keeps them owner-visible', () => {
    const open = addEpisode(U, { type: 'important_info', contentRaw: 'OPEN_MEMORY_ alpha', source: 'text' });
    const muted = addEpisode(U, { type: 'important_info', contentRaw: 'MUTED_MEMORY_ beta', source: 'text', aiExcluded: true });

    expect(open.ai_excluded).toBe(false);
    expect(muted.ai_excluded).toBe(true);

    // AI-facing default view filters out the muted row.
    const aiVisible = searchEpisodes(U, '');
    expect(aiVisible.find(e => e.id === open.id)).toBeTruthy();
    expect(aiVisible.find(e => e.id === muted.id)).toBeFalsy();

    // Owner view sees everything.
    const ownerVisible = listEpisodes(U, { includeExcluded: true });
    expect(ownerVisible.find(e => e.id === muted.id)).toBeTruthy();

    // Toggling the open one off removes it from AI view too.
    const patched = setEpisodeFlag(U, open.id, { ai_excluded: true });
    expect(patched.ai_excluded).toBe(true);
    expect(searchEpisodes(U, '').find(e => e.id === open.id)).toBeFalsy();

    // Hard-delete removes it entirely.
    expect(deleteEpisode(U, open.id)).toBe(true);
    expect(listEpisodes(U, { includeExcluded: true }).find(e => e.id === open.id)).toBeFalsy();
  });
});

describe('Tier 2b — pause long-term memory', () => {
  it('returns empty memory context and reports paused when toggled on', async () => {
    addEpisode(U, { type: 'important_info', contentRaw: 'PAUSE_PROBE_ gamma', source: 'text' });

    store.updateSettings(U, { privacy_settings: { pause_memory: true } });
    expect(isMemoryPaused(U)).toBe(true);

    const ctx = await buildMemoryContext(U, { query: 'PAUSE_PROBE_ gamma' });
    expect(ctx.contextText).toBe('');
    expect(ctx.intent.paused).toBe(true);

    // Turning it back off restores normal behavior (non-empty intent object).
    store.updateSettings(U, { privacy_settings: { pause_memory: false } });
    expect(isMemoryPaused(U)).toBe(false);
  });
});
