// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 遗忘表与删除回执。
 *
 * 「以后也别再记这个」此前是个**只进不出**的黑名单：按下去之后用户再也见不到自己
 * 按过什么 —— 既确认不了它真的记住了，也没有反悔的路。一个只进不出的开关，用户
 * 第二次就不敢按了。而删除此前不留任何回执：点完那一行消失，然后没有任何东西能
 * 证明这件事发生过。
 *
 * 这组测试守两件事：
 *   ① 名单能列、能撤，而且**交出去的只有指纹** —— 正文从来没存过，做界面不是把它
 *      存回来的理由；
 *   ② 回执只记事实不记内容。
 *
 * Run: npx vitest run test/ported/forgotten-table.test.mjs
 *
 * ③ 删除回执三条（store.addSecurityEvent / listSecurityEvents 的类型表与 detail 形状）不搬——安全事件流水归内核 identity（账号），
 * 随之去掉只给 ③ 用的 Store import 与 const store。
 */
import { describe, it, expect, afterAll } from 'vitest';
import {
  forget, isForgotten, listForgotten, unforgetByFingerprint, forgottenStats,
} from '../../src/memory/forgotten.mjs';
import { wipeUserMemory } from '../../src/memory/memory-file.service.mjs';
import { episodeFingerprint } from '../../src/memory/types.mjs';

const users = [];
const U = (s) => {
  const id = `b5-${s}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  users.push(id);
  return id;
};
afterAll(() => { for (const u of users) { try { wipeUserMemory(u); } catch { /* best effort */ } } });

const EP = { type: 'important_info', contentRaw: '我在 Northwind 做基础设施' };
const EP2 = { type: 'important_info', contentRaw: '房东姓陈，月租 6800' };

describe('① 名单能列出来', () => {
  it('列出的每一条都只有指纹与元信息 —— 正文一个字都不在里面', () => {
    const u = U('shape');
    forget(u, EP);
    const [row] = listForgotten(u);
    expect(row.fp).toMatch(/^[0-9a-f]{8,}$/i);
    expect(row.fp_short).toBe(row.fp.slice(0, 8));
    expect(row.type).toBe('important_info');
    expect(row.hits).toBe(0);
    expect(row.created_at).toBeTruthy();
    // 这条断言是这个功能的红线：整行序列化之后不该出现正文里的任何一段
    expect(JSON.stringify(row)).not.toContain('Northwind');
    expect(Object.keys(row).sort()).toEqual(
      ['created_at', 'fp', 'fp_short', 'hits', 'last_hit_at', 'type'],
    );
  });

  it('新按的排在前面 —— 用户要找的通常是刚按下的那条', () => {
    const u = U('order');
    forget(u, EP);
    forget(u, EP2);
    const rows = listForgotten(u);
    expect(rows).toHaveLength(2);
    // EP2 后按，所以排第一
    expect(rows[0].fp).toBe(episodeFingerprint(EP2.type, EP2.contentRaw));
    expect(rows[1].fp).toBe(episodeFingerprint(EP.type, EP.contentRaw));
  });

  it('拦截次数如实计数 —— 它是这个功能是否真在工作的唯一证据', () => {
    const u = U('hits');
    forget(u, EP);
    isForgotten(u, EP);
    isForgotten(u, EP);
    expect(listForgotten(u)[0].hits).toBe(2);
    expect(forgottenStats(u)).toMatchObject({ count: 1, hits: 2 });
  });
});

describe('② 能撤销（界面手里只有指纹）', () => {
  it('按指纹撤销，撤完就不再拦', () => {
    const u = U('undo');
    forget(u, EP);
    expect(isForgotten(u, EP)).toBe(true);
    const fp = listForgotten(u)[0].fp;
    expect(unforgetByFingerprint(u, fp)).toBe(true);
    expect(listForgotten(u)).toEqual([]);
    expect(isForgotten(u, EP)).toBe(false);
  });

  it('撤一条不动别条', () => {
    const u = U('undo-one');
    forget(u, EP);
    forget(u, EP2);
    const rows = listForgotten(u);
    unforgetByFingerprint(u, rows[0].fp);
    expect(listForgotten(u).map(r => r.fp)).toEqual([rows[1].fp]);
  });

  it('指纹不存在 / 空串 → false，不报错也不误删', () => {
    const u = U('undo-miss');
    forget(u, EP);
    expect(unforgetByFingerprint(u, 'deadbeef')).toBe(false);
    expect(unforgetByFingerprint(u, '')).toBe(false);
    expect(unforgetByFingerprint(u, null)).toBe(false);
    expect(listForgotten(u)).toHaveLength(1);
  });
});
