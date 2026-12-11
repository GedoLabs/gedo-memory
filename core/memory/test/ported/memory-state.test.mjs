// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * State Engine tests (P2).
 *
 * Verifies the rule-based current-state computation from working memory +
 * recent episodes (isolated to a throwaway memory user — app-store goals/tasks
 * are empty for it, so store.json is untouched). No LLM required.
 *
 * Run: npx vitest run test/ported/memory-state.test.mjs
 *
 *（账号语言写进假端口 identity 的设置行，wipeUser 只拿掉种子里的账号）。
 */

import { describe, it, expect, afterAll } from 'vitest';
import { Store } from '../helpers/ported-host.mjs';
import { computeState, renderStateContext } from '../../src/memory/engines/state-engine.mjs';
import { LABELS, dimLabel, humanizeKey } from '../../src/memory/engines/i18n.mjs';
import { updateWorkingMemory, addEpisode, wipeUserMemory } from '../../src/memory/memory-file.service.mjs';

const U = `state-test-${Date.now()}`;
// 本文件断言的是**中文**标签，所以必须把账号语言显式设成 zh。
// 从前这里什么都不设也能过，是因为 store.getSettings 的读时默认模板写着
// language:'zh' —— 那与 langOf/normalizeLang 早已定案的英文兜底相悖，
// 默认改成 en 之后这些用例才暴露出「测的其实是全局默认」。语言是被测行为的
// 输入，必须由用例自己钉死。
Store().updateSettings(U, { language: 'zh' });
afterAll(() => {
  wipeUserMemory(U);
  Store().wipeUser(U);
});

describe('P2 State Engine', () => {
  it('computes focus + emotion from working memory', () => {
    updateWorkingMemory(U, { current_context: { focus_domain: 'career', emotional_state: 'slightly_stressed' } });
    const s = computeState(U, { force: true });
    expect(s.focus?.domain).toBe('career');
    expect(s.focus?.label).toBe('事业');
    expect(s.emotion).toBe('slightly_stressed');
    expect(s.emotion_label).toBe('略有压力');
  });

  it('infers cognitive_mode = planning from recent decision episodes', () => {
    addEpisode(U, { type: 'decision', contentRaw: '决定每天写日报', source: 'text' });
    addEpisode(U, { type: 'decision', contentRaw: '决定换一个任务管理工具', source: 'text' });
    const s = computeState(U, { force: true });
    expect(s.cognitive_mode).toBe('planning');
    expect(s.cognitive_mode_label).toBe('规划中');
  });

  it('exposes confidence + evidence signals', () => {
    const s = computeState(U, { force: true });
    expect(typeof s.confidence).toBe('number');
    expect(Array.isArray(s.signals)).toBe(true);
    expect(s.signals.length).toBeGreaterThan(0);
    expect(s.momentum).toHaveProperty('trend');
  });

  it('renders a 当前状态 block, and nothing when there is no signal', () => {
    const txt = renderStateContext(computeState(U, { force: true }));
    expect(txt).toContain('## 当前状态');
    expect(txt).toContain('事业');
    // low/zero confidence → never fabricate a state
    expect(renderStateContext({ confidence: 0 })).toBe('');
    expect(renderStateContext(null)).toBe('');
  });

  // 回归（用户 09-12 截图）：画像的「焦点」芯片显成了
  // entrepreneurship_career_transition —— 一串内部码直接搬到用户眼前，
  // 还顺着 state.focus.label 流进了成长轨迹叙事的句子里。
  it('humanizes a free-form focus tag instead of leaking the raw key', () => {
    const U2 = `${U}-freetag`;
    Store().updateSettings(U2, { language: 'zh' });
    addEpisode(U2, { type: 'important_info', contentRaw: '跟律师对 EP 材料', source: 'text', tags: ['entrepreneurship_career_transition'] });
    addEpisode(U2, { type: 'important_info', contentRaw: '新加坡公司开户', source: 'text', tags: ['entrepreneurship_career_transition'] });
    const s = computeState(U2, { force: true });
    expect(s.focus?.domain).toBe('entrepreneurship_career_transition');
    expect(s.focus?.label).not.toContain('_');
    expect(s.focus?.label).toBe('Entrepreneurship career\u2026');
    wipeUserMemory(U2);
    Store().wipeUser(U2);
  });

  // 平局时八维词表里的那个赢：有译文的标签总是更好读，
  // 而且同一批数据不该两次算出不同焦点。
  it('prefers a known dimension tag when tag counts tie', () => {
    const U3 = `${U}-tie`;
    Store().updateSettings(U3, { language: 'zh' });
    addEpisode(U3, { type: 'important_info', contentRaw: 'a', source: 'text', tags: ['side_hustle_experiments', 'career'] });
    addEpisode(U3, { type: 'important_info', contentRaw: 'b', source: 'text', tags: ['side_hustle_experiments', 'career'] });
    const s = computeState(U3, { force: true });
    expect(s.focus?.domain).toBe('career');
    expect(s.focus?.label).toBe('事业');
    wipeUserMemory(U3);
    Store().wipeUser(U3);
  });
});

describe('engine label fallbacks', () => {
  it('translates the eight life-wheel dimensions', () => {
    expect(dimLabel(LABELS.zh, 'career')).toBe('事业');
    expect(dimLabel(LABELS.en, 'self_realization')).toBe('Self-realization');
    expect(dimLabel(LABELS.ja, 'finance')).toBe('お金');
  });

  it('never returns a raw snake_case key for an unknown tag', () => {
    for (const L of [LABELS.zh, LABELS.en, LABELS.ja]) {
      expect(dimLabel(L, 'entrepreneurship_career_transition')).toBe('Entrepreneurship career\u2026');
    }
  });

  it('strips namespace prefixes and keeps non-latin / acronyms intact', () => {
    expect(humanizeKey('tag:deep_work')).toBe('Deep work');
    expect(humanizeKey('EP renewal')).toBe('EP renewal');
    expect(humanizeKey('创业')).toBe('创业');
  });

  it('truncates at a word boundary, not mid-word', () => {
    // 28 字符封顶：芯片是一行里的一格，不是一行。
    const long = humanizeKey('a_very_long_free_form_tag_that_keeps_going');
    expect(long.length).toBeLessThanOrEqual(29); // 28 + 省略号
    expect(long.endsWith('\u2026')).toBe(true);
    expect(long).toBe('A very long free form tag\u2026');
  });

  it('is total: null / empty / punctuation-only keys never throw', () => {
    expect(dimLabel(LABELS.en, null)).toBe('');
    expect(dimLabel(LABELS.en, '')).toBe('');
    expect(dimLabel(LABELS.en, '___')).toBe('');
    expect(dimLabel(undefined, 'career')).toBe('Career');
  });
});
