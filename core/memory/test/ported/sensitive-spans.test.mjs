// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * lib/sensitive-spans.mjs（DATA_SOVEREIGNTY_ENCRYPTION_2026-10 §15.6，Q16）：保险箱那一类值在文字里的位置。
 *
 * 一半是「认得出」，一半是「不误伤」——记忆入口靠它把段落换成占位，误判就是一段正常记忆被吃掉、用户无从察觉。
 * 所以反例比正例多：日期、时间戳、电话、订单号、ISBN、「我把密码改了」「password is weak」都不能命中。
 * 末尾一段走真 captureMemory：对话里说出的身份证号不进情节与记忆条目。
 *
 * Run: npx vitest run test/ported/sensitive-spans.test.mjs
 *
 * （建账号落在假端口种子上）；「认得出」「不误伤」「scrubSensitive」三段不搬——识别规则是内核 platform 的
 *（core/kernel/platform/sensitive-spans.mjs，记忆这边的 lib/sensitive-spans.mjs 只是它的适配器抄件，findSensitiveSpans 已降为私有），
 * 只留记忆入口（captureMemory）一段；身份证号的校验位小函数 cnId 原样留着造数。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Store } from '../helpers/ported-host.mjs';
import { captureMemory } from '../../src/memory/capture.mjs';
import { getMemoryStore } from '../../src/memory/store/index.mjs';

function cnId(base17) {
  const W = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  let s = 0;
  for (let i = 0; i < 17; i++) s += Number(base17[i]) * W[i];
  return base17 + '10X98765432'[s % 11];
}
const ID = cnId('11010519491231002');

describe('记忆入口（captureMemory）', () => {
  const store = Store();
  let userId;
  beforeAll(() => { userId = store.createUser({ email: `sens-${Date.now()}@test.local` }).id; });
  afterAll(async () => { if (userId) await store.wipeUser(userId); });

  it('对话里说出的身份证号与口令：不进记忆条目、不进情节（原文与结构化摘要）', () => {
    const { item, episode } = captureMemory({
      store, userId, type: 'important_info', source: 'chat', embed: false,
      contentRaw: `我的身份证号是 ${ID}，家里 wifi 密码是 Tp-Link#2024`,
      contentStruct: { summary: `身份证 ${ID}`, detail: { note: 'wifi 密码是 Tp-Link#2024' } },
    });
    for (const blob of [JSON.stringify(item), JSON.stringify(episode)]) {
      expect(blob).not.toContain(ID);
      expect(blob).not.toContain('Tp-Link#2024');
    }
    expect(episode.content_raw).toContain('[REDACTED:cn_id]');
    const stored = getMemoryStore().listEpisodes(userId, { limit: 10 }).find((e) => e.id === episode.id);
    expect(JSON.stringify(stored)).not.toContain(ID);
  });

  it('不误伤：没有敏感值的记忆一字不动', () => {
    const { episode } = captureMemory({ store, userId, type: 'important_info', source: 'chat', embed: false, contentRaw: '我把密码改了，2026-09-30 出差' });
    expect(episode.content_raw).toBe('我把密码改了，2026-09-30 出差');
  });
});
