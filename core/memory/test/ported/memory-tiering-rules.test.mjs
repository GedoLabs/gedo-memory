// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 分级存储的纯判据（memory/tiering.mjs，记忆模块优化方案 2026-10 §4.3）。
 *
 * 钉这些：
 *   ① 显著度单调：重要度 / 置信 / 权威 / 经久 / 特异性 / 被用越高越大；漏给置信按 ≤ .5 算；permanent 不衰减；
 *   ② 层：亲笔 / 确认过的永不 cold；漏置信、低置信、low、显著度低 → cold；身份级 + permanent + 亲笔 → core；
 *   ③ 路由表每行一例：纠正 / 值冲突 → 待确认；高价值显式 ≥ .8 → 直落；高价值没把握 → 待确认；
 *      normal 显式 ≥ .6 → provisional 活跃；其余 → provisional 冷藏；entity_fact / todo 低置信 → 冷藏，正常档照旧；
 *   ④ 开关缺省关；阈值可由 env 调。
 *
 * Run: npx vitest run test/memory-tiering-rules.test.mjs
 */
import { describe, it, expect } from 'vitest';
import {
  salienceOf, tierOf, decideRoute, specificityOf, tieredWriteEnabled, tierThresholds, IMPACT_BY_IMPORTANCE,
} from '../../src/memory/tiering.mjs';

const NOW = new Date('2026-10-21T00:00:00.000Z');
const base = { importance: 'normal', confidence: 0.8, confidence_explicit: true, authority: 'auto_saved', decay_class: 'year', created_at: NOW.toISOString() };

describe('① 显著度', () => {
  it('四档重要度映射并单调', () => {
    expect(IMPACT_BY_IMPORTANCE).toEqual({ core: 0.9, high: 0.75, normal: 0.5, low: 0.3 });
    const s = (importance) => salienceOf({ ...base, importance }, { now: NOW });
    expect(s('core')).toBeGreaterThan(s('high'));
    expect(s('high')).toBeGreaterThan(s('normal'));
    expect(s('normal')).toBeGreaterThan(s('low'));
  });
  it('置信、权威、经久、特异性、被用各自单调；漏置信按 ≤ .5', () => {
    const s = (patch) => salienceOf({ ...base, ...patch }, { now: NOW });
    expect(s({ confidence: 0.9 })).toBeGreaterThan(s({ confidence: 0.6 }));
    expect(s({ confidence: 0.9, confidence_explicit: false })).toBeLessThanOrEqual(s({ confidence: 0.5 }));
    expect(s({ authority: 'user_confirmed' })).toBeGreaterThan(s({ authority: 'auto_saved' }));
    expect(s({ authority: 'auto_saved' })).toBeGreaterThan(s({ authority: 'provisional' }));
    expect(s({ decay_class: 'permanent' })).toBeGreaterThan(s({ decay_class: 'week' }));
    expect(s({ content_struct: { specificity: { has_number: true, has_date: true } } })).toBeGreaterThan(s({}));
    expect(s({ usage_count: 5, cited_count: 2 })).toBeGreaterThan(s({}));
    expect(s({ usage_count: 1000, cited_count: 1000 }) - s({})).toBeLessThanOrEqual(0.15 + 1e-9);
  });
  it('衰减：week 类一个月后明显掉，permanent 不掉', () => {
    const old = new Date(NOW.getTime() - 30 * 24 * 3600 * 1000).toISOString();
    expect(salienceOf({ ...base, decay_class: 'week', created_at: old }, { now: NOW }))
      .toBeLessThan(salienceOf({ ...base, decay_class: 'week' }, { now: NOW }));
    expect(salienceOf({ ...base, decay_class: 'permanent', created_at: old }, { now: NOW }))
      .toBeCloseTo(salienceOf({ ...base, decay_class: 'permanent' }, { now: NOW }), 10);
    expect(salienceOf({ ...base, importance: 'core', confidence: 1, authority: 'user_authored', decay_class: 'permanent' }, { now: NOW })).toBeLessThanOrEqual(1);
  });
  it('特异性正则', () => {
    expect(specificityOf('I paid $40 for bike lights')).toMatchObject({ has_number: true, has_date: false, has_name: false });
    expect(specificityOf('We moved on 2024-03-15', { entityNames: ['Rachel'] })).toMatchObject({ has_number: true, has_date: true, has_name: true });
    expect(specificityOf('I love calm mornings')).toEqual({ has_number: false, has_date: false, has_name: false });
  });
});

describe('② 层', () => {
  const T = tierThresholds({});
  it('亲笔 / 确认过的永不 cold', () => {
    expect(tierOf({ ...base, authority: 'user_authored', confidence: 0.2, confidence_explicit: false, importance: 'low' }, { thresholds: T, now: NOW })).not.toBe('cold');
    expect(tierOf({ ...base, authority: 'user_confirmed', importance: 'low' }, { thresholds: T, now: NOW })).not.toBe('cold');
  });
  it('漏置信 / 低置信 / low / 显著度低 → cold', () => {
    expect(tierOf({ ...base, confidence_explicit: false }, { thresholds: T, now: NOW })).toBe('cold');
    expect(tierOf({ ...base, confidence: 0.5 }, { thresholds: T, now: NOW })).toBe('cold');
    expect(tierOf({ ...base, importance: 'low' }, { thresholds: T, now: NOW })).toBe('cold');
    expect(tierOf({ ...base, salience: 0.1 }, { thresholds: T, now: NOW })).toBe('cold');
  });
  it('身份级 + permanent + 亲笔 / 槽位 / 高重要度显式高置信 → core；否则 active', () => {
    const core = { ...base, importance: 'core', impact_score: 0.9, confidence: 0.9, decay_class: 'permanent' };
    expect(tierOf({ ...core, authority: 'user_authored' }, { thresholds: T, now: NOW })).toBe('core');
    expect(tierOf(core, { thresholds: T, now: NOW, slotHit: true })).toBe('core');
    expect(tierOf(core, { thresholds: T, now: NOW })).toBe('core');
    expect(tierOf({ ...core, layer: 'episodic' }, { thresholds: T, now: NOW, layer: 'episodic' })).toBe('active');
    expect(tierOf({ ...core, decay_class: 'year' }, { thresholds: T, now: NOW })).toBe('active');
    expect(tierOf(base, { thresholds: T, now: NOW })).toBe('active');
  });
});

describe('③ 路由表', () => {
  const mem = (patch) => decideRoute({ kind: 'memory', ...base, ...patch });
  it('memory 每一行', () => {
    expect(mem({ intent: 'correction', importance: 'core', confidence: 0.95 })).toMatchObject({ target: 'pending', inbox: true, reason: 'correction' });
    expect(decideRoute({ kind: 'memory', ...base }, { hasConflict: true })).toMatchObject({ target: 'pending', inbox: true, reason: 'value_conflict' });
    expect(mem({ importance: 'high', confidence: 0.85 })).toMatchObject({ target: 'saved', inbox: false, reason: 'high_value' });
    expect(decideRoute({ kind: 'memory', ...base, confidence: 0.85 }, { slotHit: true })).toMatchObject({ target: 'saved', reason: 'high_value' });
    expect(mem({ importance: 'core', confidence: 0.7 })).toMatchObject({ target: 'pending', inbox: true, reason: 'uncertain_high_value' });
    expect(mem({ importance: 'high', confidence: 0.9, confidence_explicit: false })).toMatchObject({ target: 'pending', inbox: true, reason: 'high_value_no_confidence' });
    expect(mem({ importance: 'normal', confidence: 0.7 })).toMatchObject({ target: 'provisional', tier: 'active', inbox: false, reason: 'normal' });
    expect(mem({ importance: 'normal', confidence: 0.5 })).toMatchObject({ target: 'provisional', tier: 'cold', reason: 'low_confidence' });
    expect(mem({ importance: 'normal', confidence: 0.9, confidence_explicit: false })).toMatchObject({ target: 'provisional', tier: 'cold', reason: 'no_confidence' });
    expect(mem({ importance: 'low', confidence: 0.9 })).toMatchObject({ target: 'provisional', tier: 'cold', reason: 'low_importance' });
  });
  it('entity_fact 与 todo：低置信进冷藏，正常档照旧', () => {
    expect(decideRoute({ kind: 'entity_fact', confidence: 0.4, confidence_explicit: true })).toMatchObject({ target: 'provisional', tier: 'cold', reason: 'low_confidence' });
    expect(decideRoute({ kind: 'entity_fact', confidence: 0.7, confidence_explicit: true })).toMatchObject({ target: 'legacy' });
    expect(decideRoute({ kind: 'todo', confidence: 0.3, confidence_explicit: false })).toMatchObject({ target: 'provisional', tier: 'cold', reason: 'no_confidence' });
    expect(decideRoute({ kind: 'todo', confidence: 0.6, confidence_explicit: true })).toMatchObject({ target: 'legacy', inbox: true });
  });
});

describe('④ 开关与阈值', () => {
  it('缺省关；阈值按 env', () => {
    expect(tieredWriteEnabled({})).toBe(false);
    expect(tieredWriteEnabled({ MEMORY_TIERED_WRITE: 'on' })).toBe(true);
    expect(tierThresholds({})).toEqual({ coreMin: 0.6, coldMax: 0.25, coldPerDay: 40 });
    expect(tierThresholds({ MEMORY_TIER_CORE_MIN: '0.7', MEMORY_COLD_MAX_PER_DAY: '10' })).toMatchObject({ coreMin: 0.7, coldPerDay: 10 });
  });
});
