// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 隐去的那一截写成话（12-25，1.0 界面第 4 批）：
 *   ① 每个读口子（用例在 ./hidden-words-cases.mjs，两棵树跑同一份）；
 *   ② 那张表自己（只有一份：src/memory/hidden-words.mjs）。
 */
import { describe, it, expect, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';

// 这份不测向量：钉成没配置，别去连本机的 Ollama
process.env.EMBEDDING_PROVIDER = 'openai-compatible';
delete process.env.EMBEDDING_API_KEY;

const { Store, ported } = await import('./helpers/ported-host.mjs');
const { hiddenWordsCases } = await import('./hidden-words-cases.mjs');
const { hiddenInWords } = await import('../src/memory/hidden-words.mjs');
const { redact } = await import('../src/persona/redactor.mjs');
const Mem = await import('../src/memory/memory-file.service.mjs');
const Reads = await import('../src/mcp/memory-reads.mjs');

const store = Store();
const users = [];
afterAll(() => { for (const id of users) Mem.wipeUserMemory(id); });

hiddenWordsCases({
  store, Mem, Reads,
  user: (settings) => {
    const { id } = store.createUser({ email: `hw_${randomUUID().slice(0, 8)}@t.io`, password_hash: 'x', display_name: 'T' });
    store.updateSettings(id, settings);
    users.push(id);
    return id;
  },
  todo: (userId, title, day) => ported.seed.addTask(userId, { id: randomUUID(), title, status: 'todo', scheduled_date: day }),
});

const KINDS = ['ADDRESS', 'EMAIL', 'PHONE', 'ID', 'PASSPORT', 'CARD', 'BANK_ACCOUNT', 'IP', 'URL_WITH_SECRET'];

describe('那张表', () => {
  it('脱敏器会留下的每一种记号，三种语言都有话说', () => {
    const real = ['在北京市朝阳区见', 'a@b.com', '13812345678', 'E12345678', '4111 1111 1111 1111', '10.0.0.1', 'https://x.io/?token=abc'].flatMap((s) => redact(s).replacements.map((r) => r.mask));
    for (const mask of [...real, ...KINDS.map((k) => `[${k}]`)]) {
      for (const lang of ['zh', 'en', 'ja']) {
        const words = hiddenInWords(mask, lang);
        expect(words, `${mask} ${lang}`).toMatch(lang === 'en' ? /^\([A-Za-z ]+ hidden\)$/ : /^（.+）$/);
        expect(words).not.toMatch(/undefined|[[\]!！您]/);
      }
    }
  });

  it('挨着的几个同样的只说一遍，不跨行；全角括号两边不留空格，英文的照旧', () => {
    expect(hiddenInWords('搬到 [ADDRESS][ADDRESS] [ADDRESS] 了', 'zh')).toBe('搬到（地址已隐去）了');
    expect(hiddenInWords('电话 [PHONE]，邮箱 [EMAIL]', 'zh')).toBe('电话（号码已隐去），邮箱（邮箱已隐去）');
    expect(hiddenInWords('[ADDRESS]\n[ADDRESS]', 'zh')).toBe('（地址已隐去）\n（地址已隐去）');
    expect(hiddenInWords('Call [PHONE] or [PHONE] today', 'en')).toBe('Call (number hidden) or (number hidden) today');
    expect(hiddenInWords('[ADDRESS]に引っ越した', 'ja')).toBe('（住所は伏せています）に引っ越した');
  });

  it('你自己写的方括号不动：这一句里没隐去过东西，就一个字不改', () => {
    expect(Reads.redactDeep('表头写 [ID] 和 [CARD]', true, 'zh')).toBe('表头写 [ID] 和 [CARD]');
  });
});
