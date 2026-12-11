// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 认知树叶子的证据匹配（skill-evidence.mjs）——纯函数部分。
 *
 * 10-17 用户截图：「多任务推进」显示「专家 · 掌握度 93%」，证据是挑长期住处、在做 GEDO。
 * 根因是「同维度的能力类碎片」被当成该维度每个技能的证据：同一维度的技能拿到同一批碎片、
 * 同一个掌握度。这里钉住：只是同维度不算证据；标签 / 原文 / 换了说法的同一件事才算。
 *
 * Run: npx vitest run test/ported/skill-evidence.test.mjs
 *
 */

import { describe, it, expect } from 'vitest';
import {
  labelTerms, indexEpisodes, matchSkillEvidence, pickSemanticHits, semanticWeight,
  SEM_FLOOR, SEM_STRONG, WEIGHT_DIRECT, WEIGHT_LEXICAL,
} from '../../src/memory/engines/skill-evidence.mjs';

const ep = (id, content, extra = {}) => ({ id, content_raw: content, type: 'milestone', dimensions: ['career'], ...extra });

describe('labelTerms', () => {
  it('splits CJK labels into dictionary words, dropping single characters', () => {
    expect(labelTerms('多任务推进')).toEqual(['任务', '推进']);
  });
  it('splits Latin labels into stemmed words without stop words', () => {
    expect(labelTerms('Design systems')).toEqual(['~design', '~system']);
    expect(labelTerms('cost of living')).toEqual(['~cost', '~liv']);
  });
});

describe('matchSkillEvidence', () => {
  const indexed = indexEpisodes([
    ep('tag', '今天整理了周报', { tags: ['skill:多任务推进'] }),
    ep('sub', '这周练了多任务推进：三条线一起走'),
    ep('lex', '这周同时推进三个任务，没掉链子'),
    ep('dim', '我在选择长期住处时倾向于先实地看过再决定'),
    ep('en', 'Spent the week tightening our design system tokens'),
  ]);

  it('takes skill: tags and verbatim mentions as direct evidence', () => {
    const got = new Map(matchSkillEvidence('多任务推进', indexed).map((m) => [m.ep.id, m.weight]));
    expect(got.get('tag')).toBe(WEIGHT_DIRECT);
    expect(got.get('sub')).toBe(WEIGHT_DIRECT);
  });

  it('takes a reworded mention (every term present) as lexical evidence', () => {
    const got = new Map(matchSkillEvidence('多任务推进', indexed).map((m) => [m.ep.id, m.weight]));
    expect(got.get('lex')).toBe(WEIGHT_LEXICAL);
    const en = new Map(matchSkillEvidence('Design systems', indexed).map((m) => [m.ep.id, m.weight]));
    expect(en.get('en')).toBe(WEIGHT_LEXICAL);
  });

  it('does not count a same-dimension fragment that never mentions the skill', () => {
    const ids = matchSkillEvidence('多任务推进', indexed).map((m) => m.ep.id);
    expect(ids).not.toContain('dim');
    expect(matchSkillEvidence('预算管理', indexed)).toEqual([]);
  });

  it('adds semantic hits and keeps the strongest tier per fragment', () => {
    const sem = new Map([['dim', 0.62], ['sub', 0.45]]);
    const got = new Map(matchSkillEvidence('多任务推进', indexed, sem).map((m) => [m.ep.id, m.weight]));
    expect(got.get('dim')).toBe(1);             // 0.62 ≥ SEM_FULL → 满权重
    expect(got.get('sub')).toBe(WEIGHT_DIRECT); // 原文命中比语义 0.45 强
  });
});

describe('pickSemanticHits', () => {
  // 一项技能对 20 条碎片的相似度：大多数在 0.2 上下
  const background = Array.from({ length: 18 }, (_, i) => ({ id: `bg${i}`, vector_score: 0.18 + (i % 6) * 0.02 }));

  it('keeps a clear standout and drops the background', () => {
    const hits = pickSemanticHits([...background, { id: 'hit', vector_score: 0.55 }, { id: 'near', vector_score: 0.42 }]);
    expect([...hits.keys()]).toEqual(['hit', 'near']);
  });

  it('rejects the best match of a skill that has no matching memory at all', () => {
    // 技能根本没有对应记忆时，第一名照样有 0.36 上下、z 也不低——绝对分不到 FLOOR 就不收
    const hits = pickSemanticHits([...background, { id: 'top', vector_score: SEM_FLOOR - 0.04 }]);
    expect(hits.size).toBe(0);
  });

  it('needs a high z for a score between FLOOR and STRONG', () => {
    // 跟谁都沾点边的一项技能（0.30–0.48 铺开）：0.44 并不出挑，0.48 也不够 STRONG，都不算
    const spread = Array.from({ length: 20 }, (_, i) => ({ id: `s${i}`, vector_score: 0.3 + (i % 10) * 0.02 }));
    expect(pickSemanticHits([...spread, { id: 'x', vector_score: 0.44 }]).size).toBe(0);
  });

  it('with too few fragments for a stable spread, only STRONG counts', () => {
    const few = [{ id: 'a', vector_score: SEM_STRONG + 0.01 }, { id: 'b', vector_score: 0.45 }, { id: 'c', vector_score: 0.2 }];
    expect([...pickSemanticHits(few).keys()]).toEqual(['a']);
  });

  it('caps the hits per skill', () => {
    const dupes = Array.from({ length: 30 }, (_, i) => ({ id: `d${i}`, vector_score: 0.7 - i * 0.001 }));
    expect(pickSemanticHits([...background, ...dupes]).size).toBe(12);
  });
});

describe('semanticWeight', () => {
  it('is 0.5 at the floor and 1 from 0.6 up', () => {
    expect(semanticWeight(SEM_FLOOR)).toBe(0.5);
    expect(semanticWeight(0.6)).toBe(1);
    expect(semanticWeight(0.9)).toBe(1);
    expect(semanticWeight(0.5)).toBeGreaterThan(0.5);
    expect(semanticWeight(0.5)).toBeLessThan(1);
  });
});
