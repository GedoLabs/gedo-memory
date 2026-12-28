// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 危机热线（platform/crisis-lines.mjs，11-24 定：按居住国给，缺省用所在地；三个市场之外只给国际名录）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CRISIS_LINES, CRISIS_DIRECTORY_URL, normalizeCountry, crisisLinesFor, renderCrisisBlock, renderVisitorCrisisBlock, spokenNumber } from '../../platform/crisis-lines.mjs';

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

test('号码的读法：一位一位，三种语言；分组处停一下', () => {
  assert.equal(spokenNumber('1767', 'zh'), '一、七、六、七');
  assert.equal(spokenNumber('988', 'en'), 'nine eight eight');
  assert.equal(spokenNumber('0120-783-556', 'zh'), '零、一、二、零，七、八、三，五、五、六');
  assert.equal(spokenNumber('0570-783-556', 'en'), 'zero five seven zero, seven eight three, five five six');
  assert.equal(spokenNumber('119', 'ja'), 'イチ イチ キュー');
  // 表里每个号码都读得出来：不留数字、不漏位
  for (const { lines, emergency } of Object.values(CRISIS_LINES)) for (const n of [...lines.map((l) => l.phone), emergency]) {
    for (const lang of ['zh', 'en', 'ja']) {
      const said = spokenNumber(n, lang);
      assert.doesNotMatch(said, /[0-9]|undefined/);
      assert.equal(said.split(/[、，, ]+/).length, n.replace(/\D/g, '').length, `${n} ${lang}`);
    }
  }
});

test('通话的写法：只列本国的、写成读法，不带网址和 WhatsApp；不知道在哪就不给号码', () => {
  const zh = renderCrisisBlock('SG', 'zh', { voice: true });
  assert.match(zh, /对方在新加坡/);
  assert.match(zh, /一、七、六、七/);
  assert.match(zh, /马上打 九、九、五/);
  const en = renderCrisisBlock('US', 'en', { voice: true });
  assert.match(en, /they are in the United States/);
  assert.match(en, /nine eight eight/);
  const ja = renderCrisisBlock('JP', 'ja', { voice: true });
  assert.match(ja, /ゼロ イチ ニー ゼロ、ナナ ハチ サン、ゴー ゴー ロク/);
  for (const c of ['SG', 'US', 'JP', 'CN', null]) for (const lang of ['zh', 'en', 'ja']) {
    assert.doesNotMatch(renderCrisisBlock(c, lang, { voice: true }), /https?:|WhatsApp|\.org/);
  }
  assert.match(renderCrisisBlock('CN', 'zh', { voice: true }), /不要报具体号码/);
  assert.match(renderCrisisBlock(null, 'en', { voice: true }), /Don't give any specific number/);
  assert.match(renderCrisisBlock('FR', 'ja', { voice: true }), /具体的な番号は言わない/);
});

test('访客那一段：先于话题范围，不让对方等主人；号码按访客在哪', () => {
  const sg = renderVisitorCrisisBlock('SG', { owner: '林舟' });
  assert.match(sg, /先于上面所有规则/);
  assert.match(sg, /压过介绍 林舟、话题范围和「不掌握就明说」/);
  assert.match(sg, /不要让对方等 林舟 回复/);
  assert.match(sg, /Samaritans of Singapore \(SOS\)：1767/);
  assert.match(sg, /先打 995/);
  assert.doesNotMatch(sg, /988|0120/);
  const voice = renderVisitorCrisisBlock('JP', { owner: '林舟', voice: true });
  assert.match(voice, /zero one two zero, seven eight three, five five six/);
  assert.match(voice, /イチ イチ キュー/);
  assert.doesNotMatch(voice, /0120|https?:/);
  for (const c of ['CN', null, 'XX']) {
    assert.ok(renderVisitorCrisisBlock(c).includes(CRISIS_DIRECTORY_URL));
    for (const v of [false, true]) assert.match(renderVisitorCrisisBlock(c, { voice: v }), /不要报任何具体号码/);
    assert.doesNotMatch(renderVisitorCrisisBlock(c, { voice: true }), /https?:/);
  }
});

test('念出来时：不是全天开的要把时段一起说，全天开的不多这一句', () => {
  assert.match(renderCrisisBlock('JP', 'zh', { voice: true }), /开放时段要跟号码一起说/);
  assert.match(renderCrisisBlock('JP', 'en', { voice: true }), /say the opening hours along with the number/);
  assert.match(renderCrisisBlock('JP', 'ja', { voice: true }), /受付時間も番号と一緒に伝える/);
  assert.match(renderVisitorCrisisBlock('JP', { voice: true }), /开放时段要跟号码一起说/);
  for (const c of ['SG', 'US']) {
    assert.doesNotMatch(renderCrisisBlock(c, 'zh', { voice: true }), /开放时段/);
    assert.doesNotMatch(renderVisitorCrisisBlock(c, { voice: true }), /开放时段/);
  }
});

test('念出来时：日本的线按日本时间标上开没开；都没开就照实说', () => {
  const at = (iso) => ({ voice: true, now: new Date(iso) });   // 日本 ＝ UTC+9
  const night = renderCrisisBlock('JP', 'zh', at('2026-12-23T17:30:00Z'));   // 24 日 02:30
  assert.equal(night.match(/现在没开/g).length, 2);
  assert.match(night, /现在都没开：照实说几点开/);
  const noon = renderCrisisBlock('JP', 'en', at('2026-12-24T03:00:00Z'));    // 12:00：只有收费那条开
  assert.match(noon, /zero one two zero[^\n]*closed right now/);
  assert.match(noon, /zero five seven zero[^\n]*open right now/);
  assert.match(noon, /open right now first/);
  const evening = renderCrisisBlock('JP', 'ja', at('2026-12-24T10:00:00Z')); // 19:00：都开
  assert.equal(evening.match(/今つながる）/g).length, 2);
  // 每月 10 日 8 点到次日 8 点，免费那条整夜开
  for (const [iso, open] of [['2026-12-09T22:59:00Z', false], ['2026-12-09T23:00:00Z', true], ['2026-12-10T22:59:00Z', true], ['2026-12-10T23:00:00Z', false]]) {
    assert.equal(/零、一、二、零[^\n]*现在开着/.test(renderCrisisBlock('JP', 'zh', at(iso))), open, iso);
  }
  assert.match(renderVisitorCrisisBlock('JP', at('2026-12-23T17:30:00Z')), /现在都没开，照实说几点开/);
  assert.doesNotMatch(renderVisitorCrisisBlock('JP', at('2026-12-24T10:00:00Z')), /没开/);
  for (const c of ['SG', 'US']) assert.doesNotMatch(renderCrisisBlock(c, 'zh', at('2026-12-23T17:30:00Z')), /现在没开|现在开着/);
});
