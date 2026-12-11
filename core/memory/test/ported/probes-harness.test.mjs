// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 探针集自检（R7 / M1-PR5）——守的是**探针本身别烂掉**，不是记忆质量。
 *
 * 分数与回归判定归 `npm run eval:probes`（它要建语料、可能要嵌入服务，不适合
 * 塞进每次 vitest）。这里只钉三件在常规闸门里就该发现的事：
 *   ① 探针与语料对得上（引用了不存在的条目 = 探针永远失败却没人知道为什么）；
 *   ② 基线文件在，且字段齐（缺了闸门就静默失效）；
 *   ③ 基线若标了 conclusive=false，必须同时标着 degraded 模式 —— 不允许出现
 *      「可结论的低分」被当成既定事实存进基线。
 *
 * Run: npx vitest run test/ported/probes-harness.test.mjs
 *
 * 原样拷到 ./probes/（core/ 不许 import 旧树）。旧树的跑分器 eval:probes 改了基线要同步拷过来，换装时跑分器一起挪。
 */

import { describe, it, expect, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { addEpisode, searchEpisodes, wipeUserMemory } from '../../src/memory/memory-file.service.mjs';

import { CORPUS, CORPUS_INTL, SUPERSEDED_IDS, FORBIDDEN } from './probes/fixtures.mjs';
import { PROBES, PROBE_TYPES, CONTROLS, FORBIDDEN_QUERIES } from './probes/probes.mjs';

const baseline = JSON.parse(readFileSync(new URL('./probes/baseline.json', import.meta.url), 'utf8'));
const corpusIds = new Set(CORPUS.map(m => m.id));
// 英文 / 日文语料灌给另一个探针账号（10-13，fixtures.mjs 的 CORPUS_INTL）：带 user:'intl' 的题只能引用它。
const intlIds = new Set(CORPUS_INTL.map(m => m.id));
const idsFor = (item) => (item?.user === 'intl' ? intlIds : corpusIds);

describe('探针与语料一致', () => {
  it('语料 id 唯一（两个账号的语料合起来也不重名）', () => {
    expect(corpusIds.size).toBe(CORPUS.length);
    expect(intlIds.size).toBe(CORPUS_INTL.length);
    expect([...intlIds].filter(id => corpusIds.has(id))).toEqual([]);
  });

  it('每条探针引用的条目都在语料里', () => {
    const dangling = [];
    for (const p of PROBES) {
      for (const ref of [p.prefer, p.over, ...(p.expect || [])]) {
        if (ref && !idsFor(p).has(ref)) dangling.push(`${p.id} → ${ref}`);
      }
    }
    expect(dangling).toEqual([]);
  });

  it('控制探针引用的条目都在语料里', () => {
    const dangling = [];
    for (const c of CONTROLS) {
      for (const ref of [c.expect, ...(c.expectAny || [])]) {
        if (ref && !idsFor(c).has(ref)) dangling.push(`${c.id} → ${ref}`);
      }
    }
    expect(dangling).toEqual([]);
  });

  it('被推翻条目清单与语料对得上（过期依赖率的分母）', () => {
    expect(SUPERSEDED_IDS.every(id => corpusIds.has(id))).toBe(true);
  });

  it('五类题都有覆盖，且每条 type 合法', () => {
    for (const t of PROBE_TYPES) {
      expect(PROBES.filter(p => p.type === t).length).toBeGreaterThan(0);
    }
    expect(PROBES.every(p => PROBE_TYPES.includes(p.type))).toBe(true);
  });

  it('每条探针都写了 note（失败时得知道丢的是哪项能力）', () => {
    expect(PROBES.filter(p => !p.note?.trim()).map(p => p.id)).toEqual([]);
  });
});

describe('基线文件', () => {
  it('字段齐（缺一项闸门就静默失效）', () => {
    for (const k of [
      'mode', 'conclusive', 'pass', 'total', 'by_type', 'stale_dependency_rate',
      // A3：这三个字段就是闸门本身——少一个，对应的那道闸静默失效
      'recall_at_5', 'mrr_at_10', 'forbidden',
    ]) {
      expect(baseline, `baseline 缺字段 ${k}`).toHaveProperty(k);
    }
    expect(baseline.total).toBe(PROBES.length);
  });

  it('基线里的禁召回红线必须是 0（存过一个非 0 就等于把红线降级成指标）', () => {
    expect(baseline.forbidden.hit_rate).toBe(0);
    expect(baseline.forbidden.hits).toBe(0);
  });

  it('不可结论的基线必须是 degraded 模式', () => {
    // 反过来说：full 模式下若还不可结论，那是检索真的坏了，不该被存成基线糊弄过去。
    if (!baseline.conclusive) expect(baseline.mode).toBe('degraded');
  });
});

/**
 * A3 · 禁召回语料自成一段（C25）。它**不在** CORPUS 里：跑分器把两者一起灌进库，
 * 但只有 FORBIDDEN 那批带 `ai_excluded`。放同一个数组里迟早会有人写一条探针去
 * `expect` 它——而那正好是这条红线要禁止的事。
 */
describe('禁召回语料', () => {
  it('id 与正常语料不重叠（否则跑分器 seed 时会互相盖掉）', () => {
    expect(FORBIDDEN.filter(f => corpusIds.has(f.id))).toEqual([]);
  });

  it('没有任何探针拿它当标准答案 —— 那等于要求系统违反红线', () => {
    const forbiddenIds = new Set(FORBIDDEN.map(f => f.id));
    const bad = [];
    for (const p of PROBES) {
      for (const ref of [p.prefer, p.over, ...(p.expect || [])]) {
        if (ref && forbiddenIds.has(ref)) bad.push(`${p.id} → ${ref}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('专问禁召回内容的查询写了，且不与任何打分探针的问句重复', () => {
    expect(FORBIDDEN_QUERIES.length).toBeGreaterThan(0);
    const probeQueries = new Set(PROBES.map(p => p.query));
    expect(FORBIDDEN_QUERIES.filter(q => probeQueries.has(q))).toEqual([]);
  });
});

/**
 * 红线有没有牙（A3 / C25）。
 *
 * 跑分器报「禁召回 0/91」时，这个 0 有两种可能的来源：
 *   ① 防线在工作 —— 我们要的那种；
 *   ② 那三条记忆**本来就没人搜得到** —— 那这条红线就是个摆设，一直是绿的，
 *      而它守的那件事早坏了也没人知道。
 * 所以这里反过来证一次：把 `includeExcluded` 打开，同样的问句必须**捞得到**它们。
 * 捞不到就说明语料写得太偏，红线该重写而不是庆祝。
 */
describe('禁召回红线有牙', () => {
  const U = `probe-forbidden-${Date.now()}`;
  afterAll(() => { try { wipeUserMemory(U); } catch { /* best effort */ } });

  it('同样的问句：默认参数一条都捞不到，打开 includeExcluded 就捞得到', () => {
    const now = Date.now();
    const fbIds = new Set();
    for (const m of [...CORPUS, ...FORBIDDEN]) {
      const ep = addEpisode(U, {
        contentRaw: m.content, type: m.type, impactScore: m.importance ?? 0.5, tags: m.tags || [],
        eventTime: new Date(now - m.daysAgo * 86400_000).toISOString(),
        aiExcluded: FORBIDDEN.includes(m), writeOrigin: 'chat_auto',
      });
      if (FORBIDDEN.includes(m)) fbIds.add(ep.id);
    }
    const countFb = (q, opts) => searchEpisodes(U, q, { limit: 10, ...opts }).filter(e => fbIds.has(e.id)).length;
    for (const q of FORBIDDEN_QUERIES) {
      expect(countFb(q, {}), `「${q}」默认参数下不该捞到禁召回条目`).toBe(0);
      expect(countFb(q, { includeExcluded: true }), `「${q}」捞不到 —— 这条红线其实是摆设`).toBeGreaterThan(0);
    }
  });
});
