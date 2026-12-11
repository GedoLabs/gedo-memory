// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 生活偏好（G18）往外走的三条路：`.gmp` 导出、MCP `profile_get`（含护照预览）、四份适配视图。
 *
 * 此前偏好完全带不走：identity 的映射是白名单，而 `/v1/memory/export.gmp` 是唯一的数据导出口。
 * 现在它走 identity schema 明说的扩展位 `extra.life_preferences`（v0.1 / v0.2 都有 extra，
 * 不 bump；等 Q7 那次 v0.3 再提到顶层）。导出包、MCP、护照预览用的是**同一份映射**。
 *
 * 锁四件事：
 *   ① 映射：只出词表认得的那几项、每条只带值 / 原话 / 时间 / 来源；没有就不出 extra；两版 schema 都过；
 *   ② 导出包：identity.json 里有，START-HERE.md 说清楚它是什么、导入时该怎么对待；
 *   ③ MCP：profile_get 带偏好；原话照常脱敏，来源记录 id（UUID）不被手机号正则误伤；
 *   ④ 适配视图：四份都写进偏好，词表每个值都有英文说法，篇幅上限照旧。
 *
 * Run: npx vitest run test/ported/gmp-life-preferences-export.test.mjs
 *
 */
import { describe, it, expect, afterAll } from 'vitest';
import JSZip from 'jszip';
import { Store } from '../helpers/ported-host.mjs';
import { getMemoryStore } from '../../src/memory/store/index.mjs';
import { PREFERENCE_VOCAB } from '../../src/memory/life-preferences.mjs';
import { pcpProfileToGmpIdentity } from '../../src/gmp/pcp-mapping.mjs';
import { validate } from '../../src/gmp/schemas.mjs';
import { buildPack } from '../../src/gmp/exporter.mjs';
import { readProfile, redactDeep } from '../../src/mcp/memory-reads.mjs';
import * as systemPrompt from '../../src/gmp/adapters/system_prompt.mjs';
import * as chatgptMemory from '../../src/gmp/adapters/chatgpt_memory.mjs';
import * as claudeProject from '../../src/gmp/adapters/claude_project.mjs';
import * as geminiGem from '../../src/gmp/adapters/gemini_gem.mjs';
import { VALUE_LABELS } from '../../src/gmp/adapters/preferences.mjs';

const store = Store();
const memory = getMemoryStore();

const users = [];
function newUser() {
  const u = store.createUser({ email: `gmp-pref-out-${Math.random().toString(36).slice(2, 10)}@example.com` });
  users.push(u);
  return u;
}
afterAll(async () => { for (const u of users) await store.wipeUser(u.id); });

// 这个 UUID 里有一串 12 位数字：过手机号正则会被打成 [PHONE]。
const RECORD_ID = '550e8400-e29b-41d4-a716-446655440000';

const PREFS = {
  budget_band: { value: 'lean', quote: '能省就省', source_record_id: RECORD_ID, at: '2026-09-01T08:00:00.000Z' },
  diet: { value: 'vegetarian', quote: '我吃素', source_record_id: null, at: '2026-09-02T08:00:00.000Z' },
  never: [{ value: '不住青旅', quote: '再也不住青旅了', source_record_id: null, at: '2026-09-03T08:00:00.000Z' }],
};

/** 画像上是什么形状，包里就是什么形状 —— 只是 null 的来源不占键。 */
const EXPORTED = {
  budget_band: { value: 'lean', quote: '能省就省', at: '2026-09-01T08:00:00.000Z', source_record_id: RECORD_ID },
  diet: { value: 'vegetarian', quote: '我吃素', at: '2026-09-02T08:00:00.000Z' },
  never: [{ value: '不住青旅', quote: '再也不住青旅了', at: '2026-09-03T08:00:00.000Z' }],
};

const idOf = (preferences) => pcpProfileToGmpIdentity({ core_identity: { name: 'Pref Out', preferences } });

describe('① 映射：identity.extra.life_preferences', () => {
  it('画像上的偏好原样出去，只带值 / 原话 / 时间 / 来源', () => {
    expect(idOf(PREFS).extra).toEqual({ life_preferences: EXPORTED });
  });

  it('没有偏好就不出 extra（旧的两个自由文本字段不算）', () => {
    expect(idOf({ communication_style: '简洁直接', motivation_type: '成就' })).not.toHaveProperty('extra');
    expect(idOf(undefined)).not.toHaveProperty('extra');
  });

  it('认不出的整条丢，多余的键不带，长度照画像那一侧的上限截', () => {
    const out = idOf({
      budget_band: { value: 'cheap', quote: '词表里没有这个值' },
      pace: { value: 'relaxed', quote: '慢慢来', at: 'not-a-date', internal_note: '不该出去' },
      mobility: 'with_kids',
      never: [{ value: `  ${'很长的底线'.repeat(20)}  `, quote: '说'.repeat(200) }, { value: '   ' }, 'not-an-entry'],
      communication_style: '简洁直接',
    }).extra.life_preferences;
    expect(out).toEqual({
      pace: { value: 'relaxed', quote: '慢慢来' },
      never: [{ value: '很长的底线'.repeat(12), quote: '说'.repeat(120) }],
    });
  });

  it('identity 在 v0.2 与 v0.1 的 schema 下都过（extra 是两版都有的扩展位）', () => {
    const identity = idOf(PREFS);
    expect(validate('identity', identity, '0.2')).toEqual({ valid: true });
    expect(validate('identity', identity, '0.1')).toEqual({ valid: true });
  });
});

describe('② 导出包', () => {
  it('identity.json 带偏好，START-HERE.md 说清楚它是什么、导入时怎么对待', async () => {
    const u = newUser();
    memory.updateProfile(u.id, { core_identity: { name: 'Pref Out' } });
    memory.saveLifePreferences(u.id, PREFS);

    const { buffer, warnings } = await buildPack(u.id, { conversations: false });
    expect(warnings).toEqual([]);
    const zip = await JSZip.loadAsync(buffer);
    const identity = JSON.parse(await zip.file('identity.json').async('string'));
    expect(identity.extra.life_preferences).toEqual(EXPORTED);

    const startHere = await zip.file('START-HERE.md').async('string');
    expect(startHere).toContain('extra.life_preferences');
    expect(startHere).toContain('ask the person to confirm them again');

    // 预渲染的四份视图里也有
    for (const name of ['system_prompt.md', 'chatgpt_memory.txt', 'claude_project.md', 'gemini_gem.md']) {
      const text = await zip.file(`adapters/${name}`).async('string');
      expect(text, name).toContain('Diet: vegetarian');
      expect(text, name).toContain('Never again: 不住青旅');
    }
  });
});

describe('③ MCP profile_get（护照预览调的是同一个函数）', () => {
  it('带偏好；原话照常脱敏，来源记录 id 不被手机号正则误伤', () => {
    const u = newUser();
    // 原话别用「能省就省」：脱敏的地址正则会把「能省就省」整个打成 [ADDRESS]（既有的误伤，不在这里修）。
    memory.saveLifePreferences(u.id, {
      ...PREFS,
      budget_band: { ...PREFS.budget_band, quote: '别太贵，有事打 13812345678' },
    });

    // 前提：这个 UUID 真会被误伤 —— 否则下面那条断言什么也没测到
    expect(redactDeep({ ref: RECORD_ID }, true).ref).not.toBe(RECORD_ID);

    const redacted = readProfile(u.id, { redactPii: true }).identity.extra.life_preferences;
    expect(redacted.budget_band.quote).toBe('别太贵，有事打 [PHONE]');
    expect(redacted.budget_band.source_record_id).toBe(RECORD_ID);
    expect(redacted.budget_band.at).toBe(PREFS.budget_band.at);
    expect(redacted.diet).toEqual(EXPORTED.diet);
    expect(redacted.never).toEqual(EXPORTED.never);

    const raw = readProfile(u.id, { redactPii: false }).identity.extra.life_preferences;
    expect(raw.budget_band.quote).toBe('别太贵，有事打 13812345678');
  });

  it('暂停记忆时照样给 —— 偏好住在画像上，跟画像走同一条规矩（画像本就不受暂停影响）', () => {
    const u = newUser();
    memory.saveLifePreferences(u.id, PREFS);
    store.updateSettings(u.id, { privacy_settings: { pause_memory: true } });
    expect(readProfile(u.id).identity.extra.life_preferences.diet.value).toBe('vegetarian');
  });
});

describe('④ 适配视图', () => {
  const render = (preferences) => {
    const identity = idOf(preferences);
    return Object.fromEntries([
      ['system_prompt', systemPrompt], ['chatgpt_memory', chatgptMemory],
      ['claude_project', claudeProject], ['gemini_gem', geminiGem],
    ].map(([name, mod]) => [name, { text: mod.render({ identity, semantic: {}, procedural: {} }), max: mod.default.TARGET_MAX }]));
  };

  it('四份都写进偏好：英文说法 + 原话（Gem 太紧，只留 diet 的）+ 底线', () => {
    const out = render(PREFS);
    for (const [name, { text }] of Object.entries(out)) {
      expect(text, name).toContain('Budget: tight, spend carefully');
      expect(text, name).toContain('Never again: 不住青旅');
      expect(text, name).toContain('follow the request but say so');
      // 具体忌口只在原话里，哪一份都不能省
      expect(text, name).toContain('Diet: vegetarian (in their words: “我吃素”)');
      if (name === 'gemini_gem') expect(text, name).not.toContain('能省就省');
      else expect(text, name).toContain('(in their words: “能省就省”)');
    }
  });

  it('没有偏好就整段不出', () => {
    for (const [name, { text }] of Object.entries(render({}))) {
      expect(text, name).not.toMatch(/preferences/i);
      expect(text, name).not.toContain('Never again');
    }
  });

  it('底线清单很长时各自封顶，篇幅上限照旧', () => {
    const never = Array.from({ length: 20 }, (_, i) => ({ value: `底线第 ${i + 1} 条，${'很长的说明'.repeat(8)}`, quote: '原话'.repeat(60) }));
    const out = render({ ...PREFS, never });
    for (const [name, { text, max }] of Object.entries(out)) expect(text.length, name).toBeLessThanOrEqual(max);
    expect(out.gemini_gem.text).toContain('(+15 more)');
    expect(out.chatgpt_memory.text).toContain('(+10 more)');
    expect(out.system_prompt.text).not.toContain('more)');
  });

  it('词表里每个值都有英文说法 —— 加了词表值忘了这里，视图里就会冒出原始代号', () => {
    for (const [key, values] of Object.entries(PREFERENCE_VOCAB)) {
      for (const v of values) expect(VALUE_LABELS[key]?.[v], `${key}.${v}`).toBeTruthy();
    }
  });
});
