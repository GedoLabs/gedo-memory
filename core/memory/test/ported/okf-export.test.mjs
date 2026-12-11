// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 逐条 Markdown = OKF v0.2 目录。按规范 §3–§8 逐项断言。
 *
 */
import { describe, it, expect, afterAll } from 'vitest';
import JSZip from 'jszip';
import yaml from 'js-yaml';
import { addEpisode, setEpisodeFlag, updateProfile, wipeUserMemory } from '../../src/memory/memory-file.service.mjs';
import { applySupersede } from '../../src/memory/supersede.mjs';
import { buildOkfBundle, OKF_VERSION } from '../../src/gmp/okf-export.mjs';

const U = `okf-${Date.now()}`;
afterAll(() => wipeUserMemory(U));

const fmOf = (text) => yaml.load(text.split('\n---\n')[0].replace(/^---\n/, ''));

describe('buildOkfBundle', () => {
  it('根 index 带 okf_version；一条记忆一份文件，frontmatter 合规；信任档、状态、出处脚注、扩展键都在', async () => {
    const mine = addEpisode(U, { type: 'important_info', contentRaw: '我对青霉素过敏。', writeOrigin: 'manual', tags: ['健康'], dimensions: ['health'] });
    const auto = addEpisode(U, {
      type: 'key_event', contentRaw: '去年冬天去了冰岛，没看到极光', writeOrigin: 'chat_auto',
      eventTime: { value: '2025-12', precision: 'month' },
      evidence: [{ kind: 'turn', conversation_id: 'conv_1', turn_id: 't1', excerpt: '去年冬天我去了冰岛' }],
    });
    const old = addEpisode(U, { type: 'important_info', contentRaw: '住在杭州', writeOrigin: 'manual' });
    const now = addEpisode(U, { type: 'important_info', contentRaw: '搬到了新加坡', writeOrigin: 'inbox_confirm' });
    applySupersede(U, { newEpisodeId: now.id, targetIds: [old.id] });
    const hidden = addEpisode(U, { type: 'important_info', contentRaw: '不让 AI 提起的一条', writeOrigin: 'manual' });
    setEpisodeFlag(U, hidden.id, { ai_excluded: true });
    updateProfile(U, { core_identity: { name: '林舟', north_star: '把家安顿好' } });

    const { buffer, filename, stats } = await buildOkfBundle(U, { now: new Date('2026-10-12T19:00:00Z'), tz: 'Asia/Singapore' });
    expect(filename).toBe('gedo-memory-okf-20261013.zip');   // 新加坡已是 13 号
    expect(stats).toMatchObject({ memories: 4, deprecated: 1, draft: 0, excluded_left_out: 1 });
    const zip = await JSZip.loadAsync(buffer);
    const files = Object.keys(zip.files).filter((f) => !zip.files[f].dir);

    const index = await zip.file('gedo-memory-okf/index.md').async('string');
    expect(fmOf(index)).toEqual({ okf_version: OKF_VERSION });
    expect(index).toContain('1 memories you marked');
    expect(files).toContain('gedo-memory-okf/log.md');
    expect(files).toContain('gedo-memory-okf/profile.md');
    expect(files.some((f) => f.includes(String(hidden.id).slice(0, 8)))).toBe(false);

    const read = async (ep) => zip.file(files.find((f) => f.includes(String(ep.id).slice(0, 8)))).async('string');
    const mineDoc = await read(mine);
    expect(fmOf(mineDoc)).toMatchObject({ type: 'Memory', status: 'stable', generated: { by: 'human:me' }, verified: { by: 'human:me' }, memory_type: 'important_info', authority: 'user_authored', tags: ['健康', 'health'] });

    const autoDoc = await read(auto);
    const autoFm = fmOf(autoDoc);
    expect(autoFm.verified).toBeUndefined();               // 自动收下的：没有人工核验
    expect(autoFm.generated.by).toBe('gedo/chat');
    expect(autoFm.event_time).toEqual({ value: '2025-12', precision: 'month' });
    expect(autoFm.sources).toEqual([{ id: 's1', resource: 'gedo://conversation/conv_1', title: 'Conversation with Gedo' }]);
    expect(autoDoc).toContain('[^s1]');
    expect(autoDoc).toContain('[^s1]: 去年冬天我去了冰岛');

    const oldFm = fmOf(await read(old));
    expect(oldFm.status).toBe('deprecated');
    expect(fmOf(await read(now)).supersedes).toEqual([`/${files.find((f) => f.includes(String(old.id).slice(0, 8))).replace('gedo-memory-okf/', '')}`]);

    const typeIndex = await zip.file('gedo-memory-okf/memories/facts/index.md').async('string');
    expect(typeIndex).toMatch(/^# Facts/);
    expect(typeIndex).toContain('(superseded)');
    expect(await zip.file('gedo-memory-okf/profile.md').async('string')).toContain('**North star**: 把家安顿好');
  });

  it('includeExcluded：带上「不让 AI 提起」的并标 gedo_ai_excluded', async () => {
    const { buffer, stats } = await buildOkfBundle(U, { includeExcluded: true });
    expect(stats.excluded_left_out).toBe(0);
    const zip = await JSZip.loadAsync(buffer);
    const docs = await Promise.all(Object.keys(zip.files).filter((f) => f.endsWith('.md')).map((f) => zip.file(f).async('string')));
    const hiddenDoc = docs.find((d) => d.includes('不让 AI 提起的一条'));
    expect(fmOf(hiddenDoc).gedo_ai_excluded).toBe(true);
  });
});
