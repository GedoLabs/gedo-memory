// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 意图门控：认不出一句话 ≠ 这句话不需要记忆。
 *
 * 由来是 A0 把探针集换成真管线之后量到的一件事：**24 条探针里 12 条根本没有去检索**。
 * 「我现在在哪家公司」「我的工作」「我住在哪」在词表里一个词都不命中 → 落 `casual`
 * → 而 casual 的门控把 L2/L3/L4 全关掉。旧 harness 绕过门控直连检索零件，所以这件事
 * 一直看不见；它也解释了为什么单修关键词路救不回这 12 条——门不开，检索再准也没用。
 *
 * 改法是把 `casual` 的两种用法拆开：
 *   · casual —— **正命中**的闲聊（你好 / 哈哈 / 谢谢），继续零召回；
 *   · lookup —— 什么都没匹配上的兜底，给最低限度的情节召回。
 * 另加一条「第一人称 + 疑问词」的加分，把「在问自己的事」抬进 task_check。
 *
 * Run: npx vitest run test/ported/intent-gate.test.mjs
 *
 */
import { describe, it, expect } from 'vitest';
import { classifyIntent } from '../../src/memory/intent-classifier.mjs';

const intentOf = (q) => classifyIntent(q).intent;
const retrieves = (q) => classifyIntent(q).retrievalConfig.use_l4_vector === true;

describe('① 真闲聊仍然不翻记忆', () => {
  it('正命中 casual 词表的短语保持 casual 且零情节召回', () => {
    for (const q of ['你好', '嗨', '哈哈', '谢谢', '好的', 'hello', 'hey']) {
      expect(intentOf(q), q).toBe('casual');
      expect(retrieves(q), q).toBe(false);
    }
  });

  it('空输入仍按 casual 处理 —— 没有东西可查', () => {
    expect(intentOf('')).toBe('casual');
    expect(intentOf(null)).toBe('casual');
  });
});

describe('② 认不出的一律进 lookup，拿最低限度的召回', () => {
  it('单词查询不再零召回（控制探针「冰岛」「香菜」就是栽在这里）', () => {
    for (const q of ['Northwind', '冰岛', '香菜']) {
      expect(intentOf(q), q).toBe('lookup');
      expect(retrieves(q), q).toBe(true);
    }
  });

  it('lookup 只开情节层，不顺手把 L2/L3 与锥形检索一起打开', () => {
    const rc = classifyIntent('Northwind').retrievalConfig;
    expect(rc.use_l4_vector).toBe(true);
    expect(rc.use_l2).toBe(false);
    expect(rc.use_l3).toBe(false);
    expect(rc.cone_search).toBe(false);
  });
});

describe('③ 第一人称 + 疑问词 = 在问自己的事', () => {
  it('这一类必须翻记忆（此前它们全落 casual，一条都读不到）', () => {
    for (const q of ['我现在在哪家公司', '我住在哪', '我在冰岛做了什么', '我的手机型号是什么']) {
      expect(retrieves(q), q).toBe(true);
    }
  });

  it('只有疑问词、没有第一人称的不吃这条加分（「今天天气怎么样」不该去翻你的记忆）', () => {
    // 不断言具体 intent —— 词表将来可能让它命中别的档；这里只钉住「这条加分不是无条件给的」
    const withSelf = classifyIntent('我怎么样');
    const withoutSelf = classifyIntent('天气怎么样');
    expect(withSelf.retrievalConfig.use_l4_vector).toBe(true);
    expect(withoutSelf.intent).not.toBe('task_check');
  });
});

describe('④ 既有意图不受影响', () => {
  it('计划 / 复盘 / 情绪三档的判定与门控维持原样', () => {
    expect(intentOf('我想制定一个学习计划')).toBe('goal_planning');
    expect(intentOf('最近这段时间的变化，回顾一下')).toBe('reflection');
    expect(intentOf('今天好累啊')).toBe('emotional');
    // emotional 刻意不开情节召回（MEMORY_ARCHITECTURE §4.2 的既有决策），本版不动它
    expect(retrieves('今天好累啊')).toBe(false);
  });
});

// ── A1：关键词召回的分词（EVEROS B9）────────────────────────────────────────
// 改造前是整句子串匹配：一句「我上周跑步的成绩怎么样」不可能是任何碎片的子串，
// 所以自然语言问句几乎零命中（MEMORY_ARCHITECTURE §8.2 立碑）。中文无词边界，
// 引入分词器是一笔新依赖，故用无依赖的字符二元组。
describe('⑤ 检索分词', () => {
  it('ASCII 按词切，CJK 按二元组切', async () => {
    const { tokenizeForSearch } = await import('../../src/memory/memory-file.service.mjs');
    const t = tokenizeForSearch('入职 Northwind 做基础设施');
    expect(t.has('northwind')).toBe(true);
    expect(t.has('入职')).toBe(true);
    expect(t.has('基础')).toBe(true);
    expect(t.has('设施')).toBe(true);
  });

  it('只由停用字组成的二元组不进索引 —— 「我在」匹配上了也说明不了什么', async () => {
    const { tokenizeForSearch } = await import('../../src/memory/memory-file.service.mjs');
    const t = tokenizeForSearch('我在的了');
    expect(t.has('我在')).toBe(false);
    expect(t.has('的了')).toBe(false);
  });

  /**
   * A3 的探针集扩到 44 条之后当场撞出来的：弃答探针「我的房贷利率」把
   * 「新租**的房**子签了两年…」捞了出来 —— 二元组 `的房` 横跨词边界，它谁都能碰上。
   * 结构助词（的 / 地 / 得）本身不成词，含它的二元组一律是这种边界噪音。
   * 修完 abstention 回到 7/7，而 Recall@5 与 MRR@10 一分没掉：纯去噪，没换掉真命中。
   */
  it('含结构助词的二元组一律不进索引 —— 「的房」这种跨词边界的碎片谁都能碰上', async () => {
    const { tokenizeForSearch } = await import('../../src/memory/memory-file.service.mjs');
    const t = tokenizeForSearch('我的房贷利率');
    expect(t.has('的房')).toBe(false);
    expect(t.has('房贷')).toBe(true);   // 真正的词还在
    expect(t.has('利率')).toBe(true);
    const t2 = tokenizeForSearch('跑得快、慢慢地走');
    expect(t2.has('得快')).toBe(false);
    expect(t2.has('地走')).toBe(false);
  });

  it('单字 ASCII 不进索引（噪音），双字进', async () => {
    const { tokenizeForSearch } = await import('../../src/memory/memory-file.service.mjs');
    const t = tokenizeForSearch('a bc 16');
    expect(t.has('a')).toBe(false);
    expect(t.has('bc')).toBe(true);
    expect(t.has('16')).toBe(true);
  });
});

// ⟨10-13⟩：拉丁字母关键词此前按子串匹配，'hi' 认进了 this / thinking / which、
// 'hey' 认进了 they —— 英文句子成片判成 casual，整轮零召回。探针语料只有中文，所以一直没被量出来。
describe('④ 英文按整词认，不再被子串误判成闲聊', () => {
  it('含 hi / hey 字母串的正常句子不是闲聊，照常翻记忆', () => {
    for (const q of [
      'I am thinking about switching jobs',
      'They said my visa is approved',
      'Remind me about this thing with Tom',
      'I had chicken for lunch',
      'Which shipping option did I pick?',
    ]) {
      expect(intentOf(q), q).not.toBe('casual');
      expect(retrieves(q), q).toBe(true);
    }
  });

  it('真打招呼仍是闲聊（带标点、带后半句也认）', () => {
    for (const q of ['hi', 'Hi!', 'hey there', 'Hello!', 'thanks', 'thank you so much', 'good morning']) {
      expect(intentOf(q), q).toBe('casual');
    }
  });

  it('常见英文词尾照认：planning / changed / finished', () => {
    expect(intentOf('I am planning a trip')).toBe('goal_planning');
    expect(intentOf('a lot has changed recently')).toBe('reflection');
    expect(intentOf('finished the report')).toBe('task_check');
  });

  it('第一人称不再靠尾随空格凑：「hi there」里的 i 不算「我」', async () => {
    const { hasKeyword } = await import('../../src/memory/intent-classifier.mjs');
    expect(hasKeyword('hi there', 'i')).toBe(false);
    expect(hasKeyword("i'm here", 'i')).toBe(true);
    expect(hasKeyword('this is mine', 'my')).toBe(false);
    expect(hasKeyword('airplane', 'plan')).toBe(false);
  });
});

describe('⑤ 日文有了自己的词', () => {
  it('打招呼是闲聊，问自己的事要翻记忆', () => {
    expect(intentOf('こんにちは')).toBe('casual');
    expect(retrieves('私の仕事は何ですか')).toBe(true);
    expect(retrieves('前回の健康診断はいつ？')).toBe(true);
    expect(intentOf('来月の旅行を計画したい')).toBe('goal_planning');
  });
});
