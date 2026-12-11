// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * platform/sensitive-args.mjs：工具入参层的敏感值擦除（1.0 收口 E2，12-06）。
 * 三个存东西的工具（create_task / record_upsert / capture_memory）各一组：入参里带护照号 / 身份证号样式的串 → 擦过的那份里没有。
 * 一半是「擦得掉」（语境在用户那句话里、在键名里、在相邻字段里），一半是「不误伤」（日期、金额、订单号、没有语境的同形串）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrubSensitiveArgs } from '../../platform/sensitive-args.mjs';
import * as platform from '../../platform/index.mjs';

function cnId(base17) {
  const W = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  let s = 0;
  for (let i = 0; i < 17; i += 1) s += Number(base17[i]) * W[i];
  return base17 + '10X98765432'[s % 11];
}
const ID = cnId('11010519491231002');
const PASSPORT = 'E12345678';
const SAID = `我的护照明年 5 月 20 号到期，护照号是 ${PASSPORT}，帮我记一下到时候提醒我`;
const has = (v, needle) => JSON.stringify(v).includes(needle);

test('门面上有它（运行时经 host.kernel.platform.scrubSensitiveArgs 取）', () => {
  assert.equal(platform.scrubSensitiveArgs, scrubSensitiveArgs);
});

test('create_task：标题 / 备注里的护照号、身份证号换成占位，日期等别的字段不动', () => {
  const args = { title: `护照（${PASSPORT}）换发`, due_date: '2027-05-20', notes: `身份证 ${ID} 也带上`, priority: 'high' };
  const r = scrubSensitiveArgs(args, { context: SAID });
  assert.equal(r.changed, true);
  assert.deepEqual(r.hits.sort(), ['cn_id', 'passport']);
  assert.deepEqual(r.args, { title: '护照（证件号已隐去）换发', due_date: '2027-05-20', notes: '身份证 （证件号已隐去） 也带上', priority: 'high' });
  assert.equal(args.title, `护照（${PASSPORT}）换发`, '不改调用方的那份');
});

test('create_task：字符串里自己没有语境（只抄了号码）——语境在用户那句话里，照样擦', () => {
  const r = scrubSensitiveArgs({ title: '证件到期提醒', notes: `号码 ${PASSPORT}` }, { context: SAID });
  assert.equal(has(r.args, PASSPORT), false);
  assert.equal(r.args.notes, '号码 （证件号已隐去）');
});

test('record_upsert：号码单独在一个字段里，语境在键名 / 相邻字段（整份入参的 JSON）', () => {
  const byKey = scrubSensitiveArgs({ items: [{ kind: 'policy', title: '证件', fields: { passport_no: PASSPORT, expiry: '2027-05-20' } }] });
  assert.equal(has(byKey.args, PASSPORT), false);
  assert.equal(byKey.args.items[0].fields.passport_no, '（证件号已隐去）');
  assert.equal(byKey.args.items[0].fields.expiry, '2027-05-20');

  const bySibling = scrubSensitiveArgs({ items: [{ kind: 'policy', title: '护照', fields: { number: PASSPORT, expiry: '2027-05-20' } }] });
  assert.equal(has(bySibling.args, PASSPORT), false);

  const id = scrubSensitiveArgs({ items: [{ kind: 'policy', title: '身份证', fields: { number: ID, note: `号 ${ID.toLowerCase()}` } }] });
  assert.equal(has(id.args, ID), false);
  assert.equal(has(id.args, ID.toLowerCase()), false);
  assert.deepEqual(id.hits, ['cn_id']);
});

test('capture_memory：正文里的护照号 / 身份证号不进记忆，提醒日照留', () => {
  const r = scrubSensitiveArgs({ content: `用户护照 ${PASSPORT} 2027-05-20 到期，身份证号 ${ID}`, reminder_date: '2027-02-20', tags: ['证件'] }, { context: SAID });
  assert.equal(has(r.args, PASSPORT), false);
  assert.equal(has(r.args, ID), false);
  assert.equal(r.args.content, '用户护照 （证件号已隐去） 2027-05-20 到期，身份证号 （证件号已隐去）');
  assert.equal(r.args.reminder_date, '2027-02-20');
  assert.deepEqual(r.args.tags, ['证件']);
});

test('卡号 / 口令：换一种分隔写法抄出来也认；口令大小写有别', () => {
  const card = scrubSensitiveArgs({ title: '还款 4111-1111-1111-1111', notes: '尾号 1111' }, { context: '信用卡 4111 1111 1111 1111 下周还款，记个待办' });
  assert.equal(card.args.title, '还款 （卡号已隐去）');
  assert.equal(card.args.notes, '尾号 1111');
  const pwd = scrubSensitiveArgs({ content: '路由器口令 Tp-Link#2024；另一个 tp-link#2024' }, { context: 'wifi 密码是 Tp-Link#2024' });
  assert.equal(pwd.args.content, '路由器口令 （密码已隐去）；另一个 tp-link#2024');
});

test('不误伤：没有敏感值就原样交回同一个对象', () => {
  for (const args of [
    { title: '续签护照', due_date: '2027-05-20', remind_at: '2027-02-20T09:00' },
    { items: [{ kind: 'bill', title: '房租', fields: { amount: 4500, next_due: '2026-12-15', order: '4111111111111111' } }] },
    { content: '用户的航班 MU5123 12 月 9 日出发', reminder_date: '2026-12-08' },
    { title: '给 E12345678 号工单回电话' },
    {},
  ]) {
    const r = scrubSensitiveArgs(args, { context: '帮我记一下' });
    assert.equal(r.changed, false, JSON.stringify(args));
    assert.equal(r.args, args);
  }
  // 值的两侧是字母数字时不切（更长的串的一段）
  const r = scrubSensitiveArgs({ title: `单号 X${PASSPORT}9` }, { context: SAID });
  assert.equal(r.changed, false);
});

test('不是对象 / 空值：原样', () => {
  assert.deepEqual(scrubSensitiveArgs(null), { args: null, changed: false, hits: [] });
  assert.deepEqual(scrubSensitiveArgs('护照号 E12345678'), { args: '护照号 E12345678', changed: false, hits: [] });
});

test('占位按用户的语言写（12-06）：中 / 英 / 日；值本来就在括号里不套两层', () => {
  const said = { zh: '护照号是 E12345678', en: 'my passport number is E12345678', ja: 'パスポート番号は E12345678 です' };
  assert.equal(scrubSensitiveArgs({ title: '护照（E12345678）换发' }, { context: said.zh }).args.title, '护照（证件号已隐去）换发');
  assert.equal(scrubSensitiveArgs({ title: 'Renew passport E12345678' }, { context: said.en }).args.title, 'Renew passport (ID number hidden)');
  assert.equal(scrubSensitiveArgs({ title: 'Renew passport (E12345678)' }, { context: said.en }).args.title, 'Renew passport (ID number hidden)');
  assert.equal(scrubSensitiveArgs({ title: 'パスポート E12345678 更新' }, { context: said.ja }).args.title, 'パスポート （身分証番号は非表示） 更新');
  // 显式给 lang 时以它为准；没有用户的话就看入参自己
  assert.equal(scrubSensitiveArgs({ title: 'passport no. E12345678' }, { context: said.en, lang: 'zh' }).args.title, 'passport no. （证件号已隐去）');
  assert.equal(scrubSensitiveArgs({ title: 'passport no. E12345678' }).args.title, 'passport no. (ID number hidden)');
});
