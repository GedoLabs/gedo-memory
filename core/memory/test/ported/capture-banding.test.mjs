// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 待确认分级（T2）+ auto-accept 默认关的红线守卫。
 *
 * 背景：归集方案把「auto-accept 永不默认开」写了三处（§0.5 / §4.2 / §6 风险表），
 * 代码里却长期是 `!== false`（默认开）——产品层审计标的「8 处确认承诺被违约」。
 * 它能静默违约几个月，正因为**没有任何测试守着那个默认值**。本文件先补这道守卫。
 *
 * 第二件事是分级：置信分一直算好并落库，只是没分组。分档判据必须与 autoAcceptGate
 * 严格同源，否则会出现「标着建议采纳、但自动收下不认」的错位。
 *
 * Run: npx vitest run test/ported/capture-banding.test.mjs
 *
 * （候选落在内核 store 切片上）。没有丢的块。
 */

import { describe, it, expect } from 'vitest';
import {
  bandOf, CAPTURE_BANDS, resolveAutoAcceptEnabled,
  autoAcceptGate, AUTO_ACCEPT_MIN_CONFIDENCE,
} from '../../src/memory/inbox.service.mjs';
import { Store } from '../helpers/ported-host.mjs';

describe('auto-accept 默认关（红线）', () => {
  it('设置缺失时为关 —— 这是被违约的那个默认值', () => {
    expect(resolveAutoAcceptEnabled(undefined)).toBe(false);
    expect(resolveAutoAcceptEnabled({})).toBe(false);
    expect(resolveAutoAcceptEnabled({ memory_settings: {} })).toBe(false);
  });

  it('只有显式 true 才开；null/false/字符串 都是关', () => {
    expect(resolveAutoAcceptEnabled({ memory_settings: { auto_accept_imports: true } })).toBe(true);
    for (const v of [false, null, undefined, 'true', 1, 0]) {
      expect(resolveAutoAcceptEnabled({ memory_settings: { auto_accept_imports: v } })).toBe(false);
    }
  });
});

describe('bandOf 分档', () => {
  it('显式高置信 → suggested（可一键全收）', () => {
    expect(bandOf({ confidence: 0.9, confidence_explicit: true })).toBe('suggested');
    expect(bandOf({ confidence: AUTO_ACCEPT_MIN_CONFIDENCE, confidence_explicit: true })).toBe('suggested');
  });

  it('显式但低于阈值 → review', () => {
    expect(bandOf({ confidence: 0.79, confidence_explicit: true })).toBe('review');
    expect(bandOf({ confidence: 0.6, confidence_explicit: true })).toBe('review');
  });

  it('**兜底的 0.8 不得进 suggested** —— 模型漏填时管线补的值不代表它的判断', () => {
    expect(bandOf({ confidence: 0.8, confidence_explicit: false })).toBe('review');
  });

  it('历史候选（无 confidence_explicit 字段）一律 review —— 宁可多看一眼', () => {
    expect(bandOf({ confidence: 0.95 })).toBe('review');
    expect(bandOf({})).toBe('review');
    expect(bandOf(null)).toBe('review');
  });

  it('从别人写的内容里提出来的（source_trust: external）一律 review —— 置信再高也不进一键全收的那一档', () => {
    expect(bandOf({ confidence: 1, confidence_explicit: true, source_trust: 'external' })).toBe('review');
    expect(bandOf({ confidence: 0.9, confidence_explicit: true, source_trust: 'external' })).toBe('review');
    // 只认这一个词：别的值（含历史候选没有这个字段）照旧按置信分
    expect(bandOf({ confidence: 0.9, confidence_explicit: true, source_trust: null })).toBe('suggested');
    expect(bandOf({ confidence: 0.9, confidence_explicit: true, source_trust: 'own' })).toBe('suggested');
  });

  it('只返回登记过的档', () => {
    for (const c of [{ confidence: 0.9, confidence_explicit: true }, {}, null]) {
      expect(CAPTURE_BANDS).toContain(bandOf(c));
    }
  });
});

describe('分档与 autoAcceptGate 同源（不许错位）', () => {
  const gate = (capture) => autoAcceptGate({
    enabled: true, paused: false,
    confExplicit: capture.confidence_explicit === true,
    confidence: capture.confidence,
    acceptedCount: 0, quotaGate: null, warnMode: false,
  });

  it('凡 suggested 者，自动收下闸必放行', () => {
    for (const c of [
      { confidence: 0.8, confidence_explicit: true },
      { confidence: 0.95, confidence_explicit: true },
    ]) {
      expect(bandOf(c)).toBe('suggested');
      expect(gate(c).ok).toBe(true);
    }
  });

  it('凡闸不放行者，必不在 suggested 档', () => {
    for (const c of [
      { confidence: 0.8, confidence_explicit: false }, // confidence_missing
      { confidence: 0.7, confidence_explicit: true },  // low_confidence
      { confidence: 0.95 },                            // 历史候选
    ]) {
      expect(gate(c).ok).toBe(false);
      expect(bandOf(c)).toBe('review');
    }
  });
});


describe('confidence_explicit 落库（白名单静默丢的守卫）', () => {
  const store = Store();
  const uid = `u_band_${Date.now()}`;

  it('createCapture 必须持久化 confidence_explicit —— 它是白名单解构，漏登记会静默丢', () => {
    const c = store.createCapture(uid, {
      kind: 'memory',
      confidence: 0.92,
      confidence_explicit: true,
      payload: { type: 'important_info', content: `显式高置信 ${Date.now()}` },
    });
    expect(c.confidence_explicit).toBe(true);

    // 读回来也必须在——写进内存对象不等于落了盘
    const back = store.listCaptures(uid, { limit: 100 }).find((x) => x.id === c.id);
    expect(back?.confidence_explicit).toBe(true);
    expect(bandOf(back)).toBe('suggested');
  });

  it('不传时缺省 false，且落到 review 档', () => {
    const c = store.createCapture(uid, {
      kind: 'memory',
      confidence: 0.9,
      payload: { type: 'important_info', content: `未标注来路 ${Date.now()}` },
    });
    expect(c.confidence_explicit).toBe(false);
    expect(bandOf(c)).toBe('review');
  });
});

describe('线上契约：buildInboxSnapshot 必须吐 confidence_band', () => {
  it('前端按此字段分组；漏掉它=「建议采纳」组恒为空且无人报错', async () => {
    const { buildInboxSnapshot } = await import('../../src/memory/inbox.service.mjs');
    const store2 = Store();
    const uid = `u_snap_${Date.now()}`;
    // 两条内容必须**语义上就不像**：createCapture 内建 isNearDuplicate(0.66) 去重，
    // 只差一两个字的字符串会被判近重复、第二条被吃掉，snapshot 里只剩一条。
    store2.createCapture(uid, {
      kind: 'memory', confidence: 0.93, confidence_explicit: true,
      payload: { type: 'important_info', content: `我在新加坡注册了公司 ${uid}` },
    });
    store2.createCapture(uid, {
      kind: 'memory', confidence: 0.65, confidence_explicit: true,
      payload: { type: 'important_info', content: `周末大概会去爬山吧 ${uid}` },
    });

    const snap = buildInboxSnapshot({ id: uid });
    const bands = snap.items.map((i) => i.confidence_band);
    expect(bands).toContain('suggested');
    expect(bands).toContain('review');
    // 字段必须叫 confidence_band —— `band` 在 codrive 侧是授权档位，同名不同义
    expect(snap.items.every((i) => typeof i.confidence_band === 'string')).toBe(true);
    expect(snap.items.some((i) => 'band' in i)).toBe(false);
  });
});
