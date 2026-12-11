// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * TSS 的语义项必须真的参与排序（信任面 V0；缺陷记录见 MEMORY_ARCHITECTURE §8.1）。
 *
 * 聊天热路径此前从不给 `rankByTSS` 传 `similarities`，于是 `α · sem_sim` 对每条
 * 候选都算 0——向量召回的分数在 RRF 之后就被丢掉了，排序实际只由时间衰减 +
 * 重要度 + 访问频次决定。这类缺陷不会报错，只会让检索**悄悄变差**，所以它需要
 * 一条守卫而不只是一次修复。
 *
 * 两层断言：
 *   ① 行为：同龄同权重的两条，语义分高的排前面（证明 α 是活的）；
 *   ② 源码：热路径的每个排序调用都带 `similarities`（证明没人把它改回去）。
 *
 * Run: npx vitest run test/ported/tss-semantic-term.test.mjs
 *
 */
import { describe, it, expect } from 'vitest';
import { rankByTSS, computeTSS } from '../../src/memory/tss.mjs';

const now = new Date('2026-09-07T00:00:00Z');
const ep = (id, over = {}) => ({
  id,
  content_raw: `内容 ${id}`,
  created_at: '2026-09-01T00:00:00Z',   // 同龄：把时间项从对比里排除
  impact_score: 0.5,
  usage_count: 0,
  ...over,
});

describe('语义项参与排序', () => {
  it('其余条件相同时，语义分高的排前面', () => {
    const episodes = [ep('low'), ep('high')];
    const ranked = rankByTSS(episodes, {
      similarities: [0.10, 0.95],
      intentType: 'default',
      limit: 2,
    });
    expect(ranked[0].id).toBe('high');
    expect(ranked[0].tss_components.semantic).toBeGreaterThan(ranked[1].tss_components.semantic);
  });

  it('不传 similarities 时两条完全同分——这正是修复前的样子', () => {
    const ranked = rankByTSS([ep('a'), ep('b')], { intentType: 'default', limit: 2 });
    expect(ranked[0].tss).toBe(ranked[1].tss);
    expect(ranked[0].tss_components.semantic).toBe(0);
  });

  it('语义项按 intent 权重缩放，且被钳在 [0,1]', () => {
    const hi = computeTSS(ep('x'), { semanticSimilarity: 1.5, now });   // 越界值
    const lo = computeTSS(ep('x'), { semanticSimilarity: -1, now });
    expect(hi.components.semantic).toBeGreaterThan(0);
    expect(lo.components.semantic).toBe(0);
  });
});

describe('热路径不会把 similarities 丢回去（源码级断言）', () => {
  it('context-builder 的每个排序调用都带 similarities', async () => {
    const fs = await import('node:fs/promises');
    const src = await fs.readFile(
      new URL('../../src/memory/context-builder.mjs', import.meta.url), 'utf8');

    // 排序入口只有两个：rankByTSS 与 coneSearch。两者的调用块里都必须出现
    // similarities，否则语义项在那条分支上又变回 0。
    for (const fn of ['rankByTSS(', 'coneSearch(']) {
      const at = src.indexOf(fn, src.indexOf('Step 5'));
      expect(at, `${fn} 应在 L4 召回段内被调用`).toBeGreaterThan(0);
      const block = src.slice(at, at + 400);
      expect(block, `${fn} 没有传 similarities —— TSS 的语义项会重新恒为 0`)
        .toContain('similarities');
    }

    // 分数的来源：vector_score 由 searchEpisodesByVector 挂在候选上，RRF 的
    // 展开把它带过融合。这一行没了，similarities 就全是 0。
    expect(src, 'similarities 必须取自 vector_score').toContain('vector_score');
  });
});
