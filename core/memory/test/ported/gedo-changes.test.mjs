// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「Gedo 自己动过什么」：账号级变动账本 + 画像的「恢复这一处」。
 *
 * Run: npx vitest run test/ported/gedo-changes.test.mjs
 *
 */
import { describe, it, expect, afterAll } from 'vitest';
import { addEpisode, getProfile, updateProfile, wipeUserMemory } from '../../src/memory/memory-file.service.mjs';
import { Store } from '../helpers/ported-host.mjs';
import { approveCaptureWithEdits } from '../../src/memory/inbox.service.mjs';
import { guardedProfileWrite, restoreProfileField } from '../../src/memory/profile-guard.mjs';
import { gedoChanges, profileDiff } from '../../src/memory/gedo-changes.mjs';

const store = Store();
const U = `gedo-changes-${Date.now()}`;
const user = { id: U };
afterAll(async () => { await store.wipeUser(U); wipeUserMemory(U); });

describe('gedoChanges', () => {
  it('列 Gedo 自己记下的（带按候选撤的撤法），不列你亲手写的', async () => {
    const cap = store.createCapture(U, { kind: 'memory', source: 'import', source_id: 'src_gc', payload: { type: 'important_info', content: 'GC_ 自动收下的一条' }, confidence: 0.92 });
    const patch = await approveCaptureWithEdits(user, cap, {}, { auto: true });
    store.updateCapture(U, cap.id, { ...patch, status: 'saved' });
    addEpisode(U, { type: 'important_info', contentRaw: 'GC_ 我自己写的一条', writeOrigin: 'manual' });

    const { memories } = gedoChanges(U);
    const auto = memories.find((m) => m.excerpt === 'GC_ 自动收下的一条');
    expect(auto).toMatchObject({ op: 'create', actor: 'import', status: 'active', undo: { kind: 'capture', capture_id: cap.id } });
    expect(memories.some((m) => m.excerpt === 'GC_ 我自己写的一条')).toBe(false);
  });

  it('画像被整合改写：列出改了哪一处（去掉 / 加上）；恢复这一处后回到改写前，恢复本身不列成一行', () => {
    updateProfile(U, { core_identity: { north_star: '把家安顿好', values: { top_priorities: ['家人', '身体'] } } });
    guardedProfileWrite(U, { core_identity: { north_star: '把事业做大' } }, { source: 'consolidation' });
    const row = gedoChanges(U).profile.find((r) => r.fields.some((f) => f.field === 'core_identity.north_star'));
    expect(row.source).toBe('consolidation');
    expect(row.fields.find((f) => f.field === 'core_identity.north_star')).toEqual({ field: 'core_identity.north_star', removed: ['把家安顿好'], added: ['把事业做大'] });

    expect(restoreProfileField(U, { at: row.at, field: 'core_identity.north_star' })).toBe(true);
    expect(getProfile(U).core_identity.north_star).toBe('把家安顿好');
    expect(gedoChanges(U).profile.filter((r) => r.source === 'user_restore')).toEqual([]);
    // 不在热层名单 / 快照不存在：拒绝
    expect(restoreProfileField(U, { at: row.at, field: 'core_identity.secret' })).toBe(false);
    expect(restoreProfileField(U, { at: 'nope', field: 'core_identity.north_star' })).toBe(false);
  });

  it('profileDiff 只看热层、按条目比', () => {
    expect(profileDiff({ core_identity: { traits: ['慢热', '细致'] } }, { core_identity: { traits: ['细致', '果断'] } }))
      .toEqual([{ field: 'core_identity.traits', removed: ['慢热'], added: ['果断'] }]);
  });
});
