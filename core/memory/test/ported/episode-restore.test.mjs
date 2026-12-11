// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 从历史里把改掉的旧版恢复成当前版。
 *
 * Run: npx vitest run test/ported/episode-restore.test.mjs
 *
 */
import { describe, it, expect, afterAll } from 'vitest';
import { addEpisode, listEpisodes, setEpisodeFlag, wipeUserMemory } from '../../src/memory/memory-file.service.mjs';
import { applySupersede, restoreVersion } from '../../src/memory/supersede.mjs';
import { listChanges } from '../../src/memory/change-log.mjs';
import { episodeHistory } from '../../src/memory/episode-history.mjs';

const U = `restore-${Date.now()}`;
afterAll(() => wipeUserMemory(U));

describe('restoreVersion', () => {
  it('旧版回到 active、当前版退成被它取代；检索层随之换人；流水有 restore；链不成环', () => {
    const v1 = addEpisode(U, { type: 'important_info', contentRaw: '住在杭州', writeOrigin: 'manual' });
    const v2 = addEpisode(U, { type: 'important_info', contentRaw: '搬到了新加坡', writeOrigin: 'inbox_confirm' });
    applySupersede(U, { newEpisodeId: v2.id, targetIds: [v1.id] });
    expect(listEpisodes(U, { limit: 50 }).map((e) => e.id)).toEqual([v2.id]);

    const r = restoreVersion(U, { episodeId: v1.id });
    expect(r).toEqual({ ok: true, restored: v1.id, demoted: v2.id });
    const active = listEpisodes(U, { limit: 50 }).map((e) => e.id);
    expect(active).toEqual([v1.id]);
    const all = new Map(listEpisodes(U, { limit: 50, includeSuperseded: true }).map((e) => [e.id, e]));
    expect(all.get(v1.id)).toMatchObject({ status: 'active', superseded_by: null });
    expect(all.get(v2.id)).toMatchObject({ status: 'superseded', superseded_by: v1.id });
    expect(all.get(v1.id).supersedes || []).not.toContain(v2.id);
    expect(listChanges(U, { episodeIds: [v1.id] }).some((e) => e.op === 'restore' && e.actor === 'user')).toBe(true);
    // 经历时间线仍能沿链收齐两个版本
    const h = episodeHistory(U, v1.id);
    expect(h.versions.map((v) => v.id).sort()).toEqual([v1.id, v2.id].sort());
  });

  it('不是旧版 / 找不到 / 当前版已不在：拒绝且什么都不改', () => {
    const a = addEpisode(U, { type: 'important_info', contentRaw: '当前版本', writeOrigin: 'manual' });
    expect(restoreVersion(U, { episodeId: a.id })).toEqual({ ok: false, error: 'not_superseded' });
    expect(restoreVersion(U, { episodeId: 'nope' })).toEqual({ ok: false, error: 'not_found' });
    const orphan = addEpisode(U, { type: 'important_info', contentRaw: '孤儿旧版', writeOrigin: 'manual' });
    setEpisodeFlag(U, orphan.id, { status: 'superseded', superseded_by: 'deleted-head' });
    expect(restoreVersion(U, { episodeId: orphan.id })).toEqual({ ok: false, error: 'no_current' });
    expect(listEpisodes(U, { limit: 50, includeSuperseded: true }).find((e) => e.id === orphan.id).status).toBe('superseded');
  });
});
