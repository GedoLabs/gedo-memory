// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 待审候选不计入记忆配额。
 *
 * `MEMORY_SOURCES_IMPORT.md` 自承这件事「尚未定义（倾向：不计入）」。核过代码后
 * 发现**线上行为已经是不计入**——但那是实现的副产品（待审候选住在 `pendingCaptures`
 * 这个 store 集合里，压根不是 episode），不是一条被声明过的口径。
 *
 * 副产品与口径的区别在于：副产品会被下一个人无意中改掉。谁哪天为了让待审候选
 * 也能被检索而让它落一条 `provisional` episode，这道口径就**静默失效**——没有任何
 * 测试会红，而后果是一次导入（单会话源上限 800 条候选）把 free 档 2000 一次顶穿，
 * 用户看到「配额用完」但他一条都没收下。
 *
 * 所以这组测试把口径本身钉住：
 *   · 待审（pending）—— 还没进来，不计；
 *   · 未确认（provisional）—— 进来了但没过审，已经能被检索、已经进注入，**照计**；
 *   · 收下 —— 计（§12 红线④：不能两头都不计）。
 *
 * Run: npx vitest run test/ported/capture-quota.test.mjs
 *
 * （候选落在内核 store 切片上）。④ 照搬但标 skip（适配器 billing.service.mjs 的
 * 记忆条数分支丢了口径说明，见该条）；⑤ 整块（entitlements 档位表、billing 汇总的 near_limit）不搬——档位与用量汇总归 account
 *（新树里记忆经 quota 端口问它）。
 */
import { describe, it, expect, afterAll } from 'vitest';
import { Store } from '../helpers/ported-host.mjs';
import { addEpisode, countEpisodes, wipeUserMemory } from '../../src/memory/memory-file.service.mjs';

const store = Store();
const users = [];
const U = (s) => {
  const id = `q7-${s}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  users.push(id);
  return id;
};
afterAll(() => { for (const u of users) { try { wipeUserMemory(u); } catch { /* best effort */ } } });

/** 配额闸读的就是这个数（`billing.service.mjs` 的 `kind === 'memory'` 分支）。 */
const quotaCount = (u) => countEpisodes(u, { includeExcluded: true });

describe('① 待审候选不计入', () => {
  it('建一批待审候选，配额计数纹丝不动', () => {
    const u = U('pending');
    expect(quotaCount(u)).toBe(0);
    // 正文必须**真的各不相同**：`createCapture` 除了精确去重键（`lib/dedup.mjs` 的
    // `captureText` 读 `payload.content`）还做近似去重，「导入来的第 N 条」这种
    // 只差一个数字的串会被整批判成同一条（写这条测试时连撞三次）。
    const LINES = [
      '入职 Northwind 做基础设施', '搬到深圳南山', '现在能吃香菜了',
      '换了 iPhone 16 Pro', '改成每天早上跑步五公里', '体检体重 71 公斤',
      '去了冰岛看极光', '读完《人类简史》', '日本签证材料费 1200 块',
      '新租的房子月租 6800', '提了车落地 21 万', '医疗险一年保费 480',
      '报了周末的西班牙语课', '补了两颗牙花了 900', '工作电脑换成 MacBook Pro',
      '报了十一月的半程马拉松', '去青岛参加小林的婚礼', '博客域名续了五年',
      '定了每月存 5000 的目标', '考了 AOW 潜水证',
    ];
    for (const content of LINES) {
      store.createCapture(u, {
        kind: 'memory', status: 'pending', source_id: 'src-1',
        payload: { type: 'important_info', content },
      });
    }
    expect(store.listCaptures(u, { status: 'pending', limit: 1000 })).toHaveLength(LINES.length);
    // 二十条待审 —— 配额仍是 0。用户一条都没收下，就不该看到「配额用完」
    expect(quotaCount(u)).toBe(0);
  });

  it('待审候选不是 episode —— 这是「不计入」的机制本身', () => {
    const u = U('mechanism');
    store.createCapture(u, { kind: 'memory', status: 'pending', payload: { type: 'important_info', content: 'x' } });
    // 机制：它在 store 的 pendingCaptures 里，不在 episode 存储里。
    // 谁哪天让待审也落 episode，上面那条断言会红 —— 那正是这组测试要拦的那次改动。
    expect(quotaCount(u)).toBe(0);
    expect(store.listCaptures(u, { status: 'pending', limit: 10 })).toHaveLength(1);
  });
});

describe('② 收下要计（红线④：不能两头都不计）', () => {
  it('落成 episode 之后计数上涨', () => {
    const u = U('accepted');
    addEpisode(u, { type: 'important_info', contentRaw: '收下的一条', writeOrigin: 'inbox_confirm' });
    expect(quotaCount(u)).toBe(1);
    addEpisode(u, { type: 'important_info', contentRaw: '又收下一条', writeOrigin: 'inbox_confirm' });
    expect(quotaCount(u)).toBe(2);
  });

  it('「不让 AI 提起」的也计 —— 它还在你的库里占着位置', () => {
    const u = U('excluded');
    addEpisode(u, { type: 'important_info', contentRaw: '排除的一条', writeOrigin: 'manual', aiExcluded: true });
    // includeExcluded: true 是配额闸的参数，刻意的：排除只是不让 AI 读，不是删除
    expect(quotaCount(u)).toBe(1);
  });
});

describe('③ 未确认（provisional）照计 —— 它已经能被检索了', () => {
  it('provisional episode 进计数', () => {
    const u = U('provisional');
    addEpisode(u, {
      type: 'important_info', contentRaw: '进来了但没过审',
      writeOrigin: 'import_auto', status: 'provisional',
    });
    // 与「待审」的区别就在这里：provisional 已经在库里、已经能被检索、注入时带
    // 「未经确认」标注 —— 它消耗的正是这道闸计量的东西。
    expect(quotaCount(u)).toBe(1);
  });

  it('待审与未确认在计数上必须是两回事 —— 混为一谈就会又一次「未定义」', () => {
    const u = U('both');
    store.createCapture(u, { kind: 'memory', status: 'pending', payload: { type: 'important_info', content: '待审' } });
    addEpisode(u, { type: 'important_info', contentRaw: '未确认', writeOrigin: 'import_auto', status: 'provisional' });
    expect(quotaCount(u)).toBe(1);   // 只有 provisional 那条
  });
});

describe('④ 口径写进了代码而不是只在文档里', () => {
  it('配额分支旁边有这条口径的说明 —— 下一个人改这里时看得到', async () => { // 待修（适配器）：src/services/billing.service.mjs 的 kind memory 分支后没有「 … pendingCaptures」口径注释
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(fileURLToPath(new URL('../../src/services/billing.service.mjs', import.meta.url)), 'utf8');
    const block = src.slice(src.indexOf("if (kind === 'memory'"), src.indexOf("if (kind === 'memory'") + 2000);
    expect(block).toContain('待审候选不计入'); // 只认口径本身：开源导出会剥掉注释里的方案文档名
    expect(block).toContain('pendingCaptures');
  });
});
