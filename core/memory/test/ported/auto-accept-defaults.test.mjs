// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 归集红线契约测试 — 导入/归集来源的自动入库**永不默认开**。
 *
 * 背景（2026-09-01 核查）：`source-pipeline` 此前用 `auto_accept_imports !== false`
 * 判定，而 `store.getSettings()` 的默认模板里**根本没有 memory_settings** —— 于是每个
 * 从未表态过的用户都落在「默认开」上，高置信导入候选被静默入库。这与
 * 「auto-accept 永不默认开（现网违约先例）」直接冲突。
 * §13#4 拍板口径：**导入/归集域默认关**（显式开启才生效），对话捕捉的亲笔域不受影响。
 *
 * **2026-09-01 合并 dev-v1 后**：该违约已由 dev-v1 在 08-30 独立修复（判定抽为
 * `inbox.service.resolveAutoAcceptEnabled`，语义与本文件原先钉的完全一致），本测试
 * 相应改为直接测那个导出函数——比扫源码文本结实，也不会因为实现换了个写法就误报。
 *
 * 本测试钉死该默认，防止回退。改动判定逻辑时必须同步这里，而不是改断言迁就实现。
 *
 * Run: npx vitest run test/ported/auto-accept-defaults.test.mjs
 *
 * （设置读写落在假端口 identity 上）。没有丢的块。
 */

import { describe, it, expect, afterAll } from 'vitest';

import { Store } from '../helpers/ported-host.mjs';
import { autoAcceptGate, resolveAutoAcceptEnabled } from '../../src/memory/inbox.service.mjs';

const store = Store();
const U = `auto-accept-default-${Date.now()}`;

afterAll(() => { store.wipeUser(U); });

describe('导入自动收下的默认值（归集红线 §0.5 / §13#4）', () => {
  it('全新账号：settings 无 memory_settings 时，导入自动收下必须为关', () => {
    const settings = store.getSettings(U);
    expect(settings.memory_settings).toBeUndefined(); // 默认模板确实不含该键
    expect(resolveAutoAcceptEnabled(settings)).toBe(false);
  });

  it('用户显式开启后才生效', () => {
    store.updateSettings(U, { memory_settings: { auto_accept_imports: true } });
    expect(resolveAutoAcceptEnabled(store.getSettings(U))).toBe(true);
  });

  it('用户显式关闭后为关', () => {
    store.updateSettings(U, { memory_settings: { auto_accept_imports: false } });
    expect(resolveAutoAcceptEnabled(store.getSettings(U))).toBe(false);
  });

  it('空对象 memory_settings（前端首次写入的常见形状）仍为关', () => {
    store.updateSettings(U, { memory_settings: {} });
    expect(resolveAutoAcceptEnabled(store.getSettings(U))).toBe(false);
  });

  it('闸门首关：enabled=false 一律 disabled，不看置信度', () => {
    const v = autoAcceptGate({
      enabled: false, paused: false, confExplicit: true, confidence: 1,
      acceptedCount: 0, quotaGate: false, warnMode: false,
    });
    expect(v).toEqual({ ok: false, reason: 'disabled' });
  });
});

describe('实现与契约同源（防止只改一处）', () => {
  it('导入管线必须走 resolveAutoAcceptEnabled，不得自己就地判定', async () => {
    const src = await import('node:fs/promises')
      .then(fs => fs.readFile(new URL('../../src/services/source-pipeline.service.mjs', import.meta.url), 'utf8'));
    // 判定只能有一处。就地写 `auto_accept_imports !== false` 正是当初的违约形态，
    // 它绕开了这里的全部断言——所以守的是「别再把判定散回管线里」。
    expect(src).toMatch(/resolveAutoAcceptEnabled\(/);
    expect(src).not.toMatch(/auto_accept_imports\s*!==\s*false/);
  });
});
