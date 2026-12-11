// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 危机热线（platform/crisis-lines.mjs，11-24 定：按居住国给，缺省用所在地；三个市场之外只给国际名录）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CRISIS_LINES, CRISIS_DIRECTORY_URL, normalizeCountry, crisisLinesFor, renderCrisisBlock } from '../../platform/crisis-lines.mjs';

test('收录的三个市场：号码与急救电话', () => {
  assert.deepEqual(Object.keys(CRISIS_LINES).sort(), ['JP', 'SG', 'US']);
  assert.deepEqual(crisisLinesFor('sg').lines.map((l) => l.phone), ['1767', '1771']);
  assert.equal(crisisLinesFor('SG').emergency, '995');
  assert.deepEqual(crisisLinesFor('US').lines.map((l) => l.phone), ['988']);
  assert.deepEqual(crisisLinesFor(' jp ').lines.map((l) => l.phone), ['0120-783-556', '0570-783-556']);
  for (const c of ['CN', 'GB', null, '', 'XX', 'T1', 'USA']) assert.equal(crisisLinesFor(c), null, String(c));
  assert.equal(normalizeCountry('T1'), null);
});

test('上下文块：收录的国家只列本国号码；三种语言', () => {
  const zh = renderCrisisBlock('SG', 'zh');
  assert.match(zh, /用户在新加坡/);
  assert.match(zh, /1767/);
  assert.match(zh, /先打 995/);
  assert.doesNotMatch(zh, /988|400-161-9995/);
  const en = renderCrisisBlock('US', 'en');
  assert.match(en, /for the United States/);
  assert.match(en, /988 Suicide & Crisis Lifeline: 988/);
  assert.match(en, /call 911 first/);
  const ja = renderCrisisBlock('JP', 'ja-JP');
  assert.match(ja, /0120-783-556/);
  assert.match(ja, /まず 119/);
});

test('没收录或不知道在哪：只给国际名录，明说不要编号码', () => {
  for (const [c, lang, re] of [['CN', 'zh', /不要编号码/], [null, 'en', /Never make up a phone number/], ['FR', 'ja', /電話番号を作らない/]]) {
    const text = renderCrisisBlock(c, lang);
    assert.match(text, re);
    assert.ok(text.includes(CRISIS_DIRECTORY_URL));
    assert.doesNotMatch(text, /\d{3,}-\d{3}/);
  }
});
