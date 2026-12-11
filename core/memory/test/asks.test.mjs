// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 引导补齐 P0（MEMORY_UNDERSTANDING_LOOP_2026-11 §5.2–§5.8、§9 P0 ③④⑤）：
 *   ① 题库与挑法（src/memory/ask-bank.mjs，纯函数）：答过的不出、价值与好答、话题相关、退让、熟悉度到顶以后空界面只出能认的、问没问的判法；
 *   ② 答题写到哪（src/memory/asks.service.mjs answerAsk）：基础事实带来源、现在住的城带年份成时期、不带年份进画像、预填只认服务端算的；
 *   ③ 对话里顺带一问（context.mjs + after-turn.mjs，开关 MEMORY_ASK_V2=on）：额度按账号时区、每段 ≤ 1、只放进上下文不算问过、
 *      关掉「对话里顺带问我」不出、题库答完退回图鉴补缺；
 *      回复下面那张小卡（openChatAsk，§5.5 第 2 条）：问了才有、卡上答了 / 接了话 / 别处答过 / 7 天以后就没，卡上答的记在那段对话名下。
 *   ④ 「聊聊」（§5.4 F）：你自己要聊的一段——一轮一题、至多 5 题、说停就停、没题可问就收尾；不占顺带一问的额度、不受头三段对话管；
 *      深度档 3 只在聊聊和熟悉度卡出；收尾以后的回执（talkSummary）列出问过的每一题现在记成什么。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Readable } from 'node:stream';
import { createRoutes } from '../routes.mjs';
import { createRealTestHost } from './helpers/real-host.mjs';
import { createApi } from '../api.mjs';
import { createContextProvider, takePendingDailyProbe } from '../context.mjs';
import { createAfterTurn } from '../after-turn.mjs';
import { unbindHost } from '../src/_host/binding.mjs';
import { Store } from '../src/lib/store.mjs';
import {
  ASK_BANK, askById, isAnswered, prefillFor, birthFromLegacy, pickAsk, appendLedger, readLedger, chatQuotaLeft, askedInReply, askedAboutName, localDay, askV2On,
  chatSkipReason, repliedTo, markSeen, pendingChatAsk, ignoredStreakActive, STOP_ASKING_RE, TALK_START_RE, TALK_END_RE, answeredValue, activeTalk,
  parseTypedAnswer, listRowsFor, renderAsk, gapsFor, peopleFor, splitChapters, chaptersDisplay, askSectionText, talkSectionText, gapRefIn, lifeGapNext,
} from '../src/memory/ask-bank.mjs';
import { savePeriod, listPeriods, listEpisodes } from '../src/memory/memory-file.service.mjs';
import { answerAsk, askLedgerOf, nextAsk, guessesFor, guessBasis, forgetGuesses, openGuesses, openGuessCount, openChatAsk, notedChatAsk, recordAsk, talkSummary, takeTypedAnswer, cardLifeGap } from '../src/memory/asks.service.mjs';

const NOW = new Date('2026-11-03T08:00:00.000Z');
const DAY = 86_400_000;

describe('① 题库与挑法', () => {
  it('一串认（Q-P-01 / Q-P-02，11-28）：拿还没认的草稿拼题、至多 5 段按起始年排；只在聊聊和熟悉度卡出；没有草稿不出', () => {
    const drafts = [
      { id: 'drv_residence_2016_Shanghai', kind: 'residence', label: '上海', start: { value: '2016' }, end: null, status: 'draft' },
      { id: 'drv_residence_2014_Xiamen', kind: 'residence', label: '厦门', start: { value: '2014' }, end: { value: '2016' }, status: 'draft' },
      { id: 'per_x', kind: 'residence', label: '新加坡', start: { value: '2020' }, end: null, status: 'confirmed' },
      { id: 'drv_work_2016_A', kind: 'work', label: '一家设计公司', start: { value: '2016' }, end: null, status: 'draft' },
    ];
    expect(listRowsFor(askById('Q-P-01'), drafts, 'zh').map((r) => r.display)).toEqual(['厦门 2014–2016', '上海 2016 至今']);
    expect(listRowsFor(askById('Q-P-02'), drafts, 'en').map((r) => r.display)).toEqual(['Work · 一家设计公司 since 2016']);
    const pf = prefillFor(askById('Q-P-01'), {}, { drafts, lang: 'zh' });
    expect(renderAsk(askById('Q-P-01'), { prefill: pf, lang: 'zh' })).toMatchObject({ form: 'list', text: '你住过这些地方，对不对？', list: [{ display: '厦门 2014–2016' }, { display: '上海 2016 至今' }] });
    const others = ASK_BANK.filter((q) => q.id !== 'Q-P-01').map((q) => q.id);
    const at = (where) => pickAsk({ profile: {}, percent: 40, where, drafts, exclude: others })?.id ?? null;
    expect(['talk', 'card', 'chat', 'empty', 'brief'].map(at)).toEqual(['Q-P-01', 'Q-P-01', null, null, null]);
    expect(pickAsk({ profile: {}, percent: 40, where: 'talk', drafts: [], exclude: others })).toBeNull();
  });

  it('按实例问（Q-P-03 / Q-P-04，11-28）：空着的几年、还不知道从哪年认识的人；题号带实例、账按实例记；只在聊聊和熟悉度卡出', () => {
    const periods = [
      { kind: 'school', start: { value: '2004' }, end: { value: '2008' }, status: 'confirmed' },
      { kind: 'residence', start: { value: '2012' }, end: { value: '2014' }, status: 'draft' },
      { kind: 'work', start: { value: '2016' }, end: null, status: 'confirmed' },
      { kind: 'partner', start: { value: '2009' }, end: null },   // 伴侣是和谁，不算「在哪、在做什么」有着落
    ];
    // 2009–2011 整整空了三年；2015 只空一年不算；最早那段之前、还开着的那段之后不算
    expect(gapsFor({ periods, episodes: [], nowYear: 2026 })).toEqual([{ ref: '2009-2011', from: 2009, to: 2011 }]);
    // 那几年碎片超过 2 条不算「几乎没有留下记录」；带起止年的那条也算在里面
    const eps = [{ event_time: { value: '2009' } }, { event_time: { value: '2010-05' } }, { event_time: { value: '2005', end: { value: '2011' } } }];
    expect(gapsFor({ periods, episodes: eps, nowYear: 2026 })).toEqual([]);
    expect(gapsFor({ periods, episodes: eps.slice(0, 2), nowYear: 2026 })).toHaveLength(1);
    const people = peopleFor([
      { id: 'p1', entity_type: 'person', name: '小林', relation: '同事', interaction_count: 3 },
      { id: 'p2', entity_type: 'person', name: '阿明', relation: '朋友', interaction_count: 9, span: { from: '2012' } },   // 有「从哪天起」
      { id: 'p3', entity_type: 'person', name: '妈妈', relation: '妈妈', interaction_count: 20 },                         // 家里人
      { id: 'p4', entity_type: 'person', name: 'Mei', relation: 'wife', interaction_count: 5 },
      { id: 'p5', entity_type: 'person', name: 'Ken', relation: 'brother', interaction_count: 7 },
      { id: 'p6', entity_type: 'place', name: '厦门' },
      { id: 'p7', entity_type: 'person', name: '老周', relation: '同学', relations: [{ relation: '同学', from: '2004', to: null }] },   // 关系有起点
      { id: 'p8', entity_type: 'person', name: '某人', ai_excluded: true },
      { id: 'p9', entity_type: 'person', name: '大刘', relation: '哥们', interaction_count: 1 },                        // 哥们不是家里人
    ]);
    expect(people.map((x) => x.id)).toEqual(['p4', 'p1', 'p9']);
    const deep = { gaps: gapsFor({ periods, nowYear: 2026 }), people };
    const only = (id) => ASK_BANK.filter((q) => q.id !== id).map((q) => q.id);
    const at = (id, where, o = {}) => pickAsk({ profile: {}, percent: 40, where, deep, lang: 'zh', ...o, exclude: [...only(id), ...(o.exclude || [])] });
    expect(at('Q-P-03', 'talk')).toMatchObject({ id: 'Q-P-03@2009-2011', form: 'open', text: '2009–2011 这几年几乎没有留下记录。这几年你在哪里、在做什么？', label: '空着的几年' });
    expect(at('Q-P-03', 'talk', { lang: 'ja' }).text).toBe('2009〜2011 年の記録はほとんどない。その頃はどこで、何をしていた？');
    // 中日文里欧文名字前后留半角空格
    expect(at('Q-P-04', 'card').text).toBe('你和 Mei 是怎么认识的？哪一年？');
    expect(at('Q-P-04', 'card', { lang: 'ja' }).text).toBe('Mei とはどうやって知り合った？何年のこと？');
    expect(at('Q-P-04', 'card', { lang: 'en' })).toMatchObject({ id: 'Q-P-04@p4', text: 'How did you and Mei meet? What year was that?' });
    expect(['talk', 'card', 'chat', 'empty', 'brief'].map((w) => at('Q-P-04', w)?.id ?? null)).toEqual(['Q-P-04@p4', 'Q-P-04@p4', null, null, null]);
    // 答过的这一个不再问、换下一个；跳过的这一个三天里不问
    const answered = appendLedger(null, { q: 'Q-P-04@p4', where: 'talk', result: 'answered' }, NOW);
    expect(readLedger(answered).answered).toEqual({ 'Q-P-04@p4': NOW.toISOString() });
    expect(at('Q-P-04', 'talk', { ledger: answered, now: NOW })?.id).toBe('Q-P-04@p1');
    const skipped = appendLedger(null, { q: 'Q-P-04@p4', where: 'talk', result: 'skipped' }, NOW);
    expect(at('Q-P-04', 'talk', { ledger: skipped, now: NOW })?.id).toBe('Q-P-04@p1');
    // 「答过」一栏不随 30 天的流水过期
    const later = appendLedger(answered, { q: 'Q-B-01', where: 'card', result: 'skipped' }, new Date(NOW.getTime() + 40 * DAY));
    expect(readLedger(later).entries.map((e) => e.q)).toEqual(['Q-B-01']);
    expect(readLedger(later).answered['Q-P-04@p4']).toBeTruthy();
    // 这一段聊聊问过一个实例：同一题的别的实例不再问
    expect(at('Q-P-04', 'talk', { exclude: ['Q-P-04@p4'] })).toBeNull();
    // 没有空白、没有人：不出
    expect(at('Q-P-03', 'talk', { deep: { gaps: [], people: [] } })).toBeNull();
    expect(at('Q-P-04', 'talk', { deep: null })).toBeNull();
    expect(askById('Q-P-04@p4')?.id).toBe('Q-P-04');
    // 没记过「答过」的，账的形状和以前一样
    expect(Object.keys(appendLedger(null, { q: 'Q-B-01', where: 'card', result: 'skipped' }, NOW))).toEqual(['v', 'entries', 'totals']);
    // 打字答：聊聊里整句就是答案（「2015 年」也算），反问不算；别处不认
    expect(parseTypedAnswer(askById('Q-P-04'), '2015 年', { talk: true })).toEqual({ action: 'answer', value: '2015 年' });
    expect(parseTypedAnswer(askById('Q-P-03'), '你问这个干嘛？', { talk: true })).toBeNull();
    expect(parseTypedAnswer(askById('Q-P-03'), '在北京读研', { talk: false })).toBeNull();
  });

  it('一生分几章（Q-M-01，11-28）：按规则拆成章名，两章起才算；名字后面的年份段认成起止；拆得出来才认打字答', () => {
    const S = (text) => splitChapters(text, { nowYear: 2026 });
    expect(S('三章吧：读书、北漂、回老家')).toEqual([{ name: '读书' }, { name: '北漂' }, { name: '回老家' }]);
    expect(S('第一章叫求学，第二章叫打拼，第三章叫安家')).toEqual([{ name: '求学' }, { name: '打拼' }, { name: '安家' }]);
    expect(S('小时候在老家算一章，大学到工作前几年算一章，现在算一章')).toEqual([{ name: '小时候在老家' }, { name: '大学到工作前几年' }, { name: '现在' }]);
    expect(S('1. 求学（2000–2010） 2. 北漂 2010 到 2016 3. 安家 2016 至今')).toEqual([{ name: '求学', from: '2000', to: '2010' }, { name: '北漂', from: '2010', to: '2016' }, { name: '安家', from: '2016', to: null }]);
    expect(S("I'd split it into three: school, Shanghai, and family")).toEqual([{ name: 'school' }, { name: 'Shanghai' }, { name: 'family' }]);
    expect(S('学生時代、東京での仕事、今の生活')).toEqual([{ name: '学生時代' }, { name: '東京での仕事' }, { name: '今の生活' }]);
    expect(S('我觉得分不了')).toBeNull();
    expect(S('就一章')).toBeNull();
    expect(chaptersDisplay(S('读书、北漂'))).toBe('读书 · 北漂');
    expect(parseTypedAnswer(askById('Q-M-01'), '读书、北漂、回老家', { talk: true })).toEqual({ action: 'answer', value: '读书、北漂、回老家' });
    expect(parseTypedAnswer(askById('Q-M-01'), '不好说', { talk: true })).toBeNull();
    expect(parseTypedAnswer(askById('Q-M-01'), '读书、北漂', { talk: false })).toBeNull();
    // 回执要这一项的名字：卡上带 label（走查时缺了）
    expect(renderAsk(askById('Q-M-01'), { lang: 'en' })).toMatchObject({ form: 'open', label: 'Chapters of your life' });
    expect(isAnswered(askById('Q-M-01'), { semantic_memory: { life: { chapters: [{ name: '读书' }] } } })).toBe(true);
    expect(isAnswered(askById('Q-M-01'), {})).toBe(false);
  });

  it('打字答的认得出来吗（parseTypedAnswer，§5.5 第 4 条）：只认规则认得准的，认不准回 null 交给抽取', () => {
    const P = (id, text, o = {}) => parseTypedAnswer(askById(id), text, { nowYear: 2026, ...o });
    expect(P('Q-B-02', '我是1993年生的')).toEqual({ action: 'answer', value: '1993' });
    expect(P('Q-B-02', '1993 或者 1994 吧')).toBeNull();                       // 两个年份
    expect(P('Q-B-02', '我今年33岁')).toBeNull();                              // 只说岁数：差一岁，不写
    expect(P('Q-B-02', '2020')).toBeNull();                                     // 太近
    expect(P('Q-B-04', '我在厦门长大的')).toEqual({ action: 'answer', value: '厦门' });
    expect(P('Q-B-04', '厦门出生，后来去了新加坡')).toBeNull();                  // 两座城
    expect(P('Q-B-03', 'I live in Singapore now')).toEqual({ action: 'answer', value: 'Singapore' });
    expect(P('Q-B-01', '叫我阿明就好')).toEqual({ action: 'answer', value: '阿明' });
    expect(P('Q-B-01', '就叫我小王吧')).toEqual({ action: 'answer', value: '小王' });
    expect(P('Q-B-01', 'call me Alex, please')).toEqual({ action: 'answer', value: 'Alex' });
    expect(P('Q-B-01', 'Alex Tan')).toEqual({ action: 'answer', value: 'Alex Tan' });
    expect(P('Q-B-01', 'アレックスって呼んで')).toEqual({ action: 'answer', value: 'アレックス' });
    expect(P('Q-B-01', '随便')).toBeNull();
    expect(P('Q-B-01', '我叫什么都行')).toBeNull();
    // 整句「是」：问的是「认一下」（预填只摆一个）才认；「选一个」不认；没有预填不认
    expect(P('Q-B-04', '是的', { prefill: { value: '厦门', display: '厦门', options: [{ value: '厦门' }], choose: false } })).toEqual({ action: 'confirm', option: 0 });
    expect(P('Q-B-02', '对', { prefill: { value: '1993', options: [{ value: '1993' }, { value: '1992' }], choose: true } })).toBeNull();
    expect(P('Q-B-04', '是的')).toBeNull();
    // 家里有谁、在做什么：要拆结构，不认
    expect(P('Q-B-06', '我太太 Mei 和儿子')).toBeNull();
    expect(P('Q-B-05', '在一家公司做产品')).toBeNull();
    // 聊聊里深度档 3：整句；不在聊聊里、反问、说停都不认
    expect(P('Q-M-03', '不拿家人冒险', { talk: true })).toEqual({ action: 'answer', value: '不拿家人冒险' });
    expect(P('Q-M-03', '不拿家人冒险')).toBeNull();
    expect(P('Q-M-03', '为什么问这个？', { talk: true })).toBeNull();
    expect(P('Q-M-03', '先到这吧', { talk: true })).toBeNull();
    expect(P('Q-B-04', '别问了')).toBeNull();
  });

  it('题库：6 道深度档 1 + 4 道深度档 2（两道「一串认」、两道按实例问，11-28）+ 4 道深度档 3（聊聊里问），编号稳定、三语齐全；与 Gedo World 共用的四题带世界的题号', () => {
    expect(ASK_BANK.map((q) => q.id)).toEqual(['Q-B-01', 'Q-B-02', 'Q-B-03', 'Q-B-04', 'Q-B-05', 'Q-B-06', 'Q-P-01', 'Q-P-02', 'Q-P-03', 'Q-P-04', 'Q-M-01', 'Q-M-02', 'Q-M-03', 'Q-M-04']);
    expect(ASK_BANK.map((q) => q.depth)).toEqual([1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]);
    for (const q of ASK_BANK) {
      for (const k of ['confirm', 'open', 'purpose', 'label']) for (const l of ['zh', 'en', 'ja']) expect(q[k][l], `${q.id} ${k} ${l}`).toBeTruthy();
      // 文案规矩：中文不用「您」、不用感叹号
      for (const k of ['confirm', 'open', 'purpose', 'label']) expect(q[k].zh).not.toMatch(/您|！|!/);
    }
    expect(Object.fromEntries(ASK_BANK.filter((q) => q.world).map((q) => [q.id, q.world]))).toEqual({ 'Q-B-01': 'names', 'Q-B-02': 'birth_year', 'Q-B-03': 'home_city', 'Q-B-05': 'current_stage' });
  });

  it('答过没有看数据：基础事实、开着的确认时期、旧问卷的常驻城市 / 当前角色都算；草稿和已结束的时期不算', () => {
    const p = (ci = {}, periods = []) => ({ core_identity: ci, semantic_memory: { life: { periods } } });
    expect(isAnswered(askById('Q-B-02'), p({ basics: { birth: { value: '1990' } } }))).toBe(true);
    expect(isAnswered(askById('Q-B-02'), p({ birthday: '1990-05-01' }))).toBe(false); // 旧生日只拿来预填
    expect(isAnswered(askById('Q-B-03'), p({ location: 'Hangzhou' }))).toBe(true);
    expect(isAnswered(askById('Q-B-03'), p({}, [{ kind: 'residence', label: 'Melbourne', start: { value: '2012' }, end: { value: '2016' } }]))).toBe(false);
    expect(isAnswered(askById('Q-B-03'), p({}, [{ id: 'drv_x', kind: 'residence', label: 'Singapore', start: { value: '2016' }, end: null }]))).toBe(false);
    expect(isAnswered(askById('Q-B-03'), p({}, [{ id: 'per_x', kind: 'residence', label: 'Singapore', start: { value: '2016' }, end: null }]))).toBe(true);
    expect(isAnswered(askById('Q-B-05'), p({}, [{ id: 'per_y', kind: 'work', label: 'Acme', start: { value: '2020' } }]))).toBe(true);
    expect(isAnswered(askById('Q-B-04'), p({ basics: { birthplace: { name: 'Penang' } } }))).toBe(true);
    expect(isAnswered(askById('Q-B-06'), p({ basics: { family: [] } }))).toBe(false);
  });

  it('预填只来自你给过、还没写进这一项的：旧的名字 → 称呼，旧生日 → 出生年（认不出不预填）', () => {
    expect(prefillFor(askById('Q-B-01'), { core_identity: { name: ' Alex ' } })).toEqual({ value: 'Alex', display: 'Alex', from: 'profile.name' });
    expect(prefillFor(askById('Q-B-02'), { core_identity: { birthday: '1990年5月12日' } })).toEqual({ value: '1990-05', display: '1990', from: 'profile.birthday' });
    expect(birthFromLegacy('1994')).toBe('1994');
    expect(birthFromLegacy('5/12')).toBeNull();
    expect(birthFromLegacy('2099', 2026)).toBeNull();
    expect(prefillFor(askById('Q-B-03'), { core_identity: { name: 'Alex' } })).toBeNull();
  });

  it('挑法：没答过的按价值 × 好答；能认的先问；话题相关翻倍；排除同一界面已经摆着的', () => {
    expect(pickAsk({ now: NOW })).toMatchObject({ id: 'Q-B-02', form: 'open', text: '你是哪一年出生的？', score: 3.5 });
    expect(pickAsk({ now: NOW, exclude: ['Q-B-02'] }).id).toBe('Q-B-03');
    expect(pickAsk({ now: NOW, topic: '我妈妈下周来看我' })).toMatchObject({ id: 'Q-B-06', score: 4.2 });
    expect(pickAsk({ now: NOW, lang: 'ja', topic: '母が来週来る' })).toMatchObject({ id: 'Q-B-06', text: '今の家族は誰？' });
    const named = pickAsk({ now: NOW, profile: { core_identity: { name: 'Alex' } }, lang: 'en' });
    expect(named).toMatchObject({ id: 'Q-B-01', form: 'confirm', text: 'Should I call you Alex?', score: 4, prefill: { value: 'Alex' } });
  });

  it('退让：空界面刚跳过的三天里不出；跳过一次减半（三天内在别处再减半）；跳过两次对话里 90 天、空界面 30 天不出；预填被说「不对」180 天改问开放式', () => {
    let led = appendLedger(null, { q: 'Q-B-02', where: 'empty', result: 'skipped' }, NOW);
    const rest = ['Q-B-01', 'Q-B-03', 'Q-B-04', 'Q-B-05', 'Q-B-06'];
    expect(pickAsk({ now: NOW, ledger: led, where: 'empty', exclude: rest })).toBeNull();
    expect(pickAsk({ now: NOW, ledger: led, where: 'card', exclude: rest })).toBeNull();
    expect(pickAsk({ now: NOW, ledger: led, where: 'chat', exclude: rest })).toMatchObject({ id: 'Q-B-02', score: 0.88 }); // 5 × 0.7 × 0.5 × 0.5
    const later = new Date(NOW.getTime() + 4 * DAY);
    expect(pickAsk({ now: later, ledger: led, exclude: ['Q-B-03', 'Q-B-04', 'Q-B-05', 'Q-B-06'] })).toMatchObject({ id: 'Q-B-02', score: 1.75 });
    led = appendLedger(led, { q: 'Q-B-02', where: 'empty', result: 'skipped' }, later);
    const only2 = ['Q-B-01', 'Q-B-03', 'Q-B-04', 'Q-B-05', 'Q-B-06'];
    expect(pickAsk({ now: new Date(later.getTime() + 29 * DAY), ledger: led, where: 'empty', exclude: only2 })).toBeNull();
    expect(pickAsk({ now: new Date(later.getTime() + 31 * DAY), ledger: led, where: 'empty', exclude: only2 })?.id).toBe('Q-B-02');
    expect(pickAsk({ now: new Date(later.getTime() + 31 * DAY), ledger: led, where: 'chat', exclude: only2 })).toBeNull();
    expect(pickAsk({ now: new Date(later.getTime() + 91 * DAY), ledger: led, where: 'chat', exclude: only2 })?.id).toBe('Q-B-02');
    // 跳过的计数在 totals 里：30 天以前的明细删了，退让照样算得出
    expect(readLedger(led).totals['Q-B-02']).toMatchObject({ skipped: 2 });
    const denied = appendLedger(null, { q: 'Q-B-01', where: 'card', result: 'denied' }, NOW);
    const profile = { core_identity: { name: 'Alex' } };
    const others = ['Q-B-02', 'Q-B-03', 'Q-B-04', 'Q-B-05', 'Q-B-06'];
    expect(pickAsk({ now: NOW, ledger: denied, profile, exclude: others })).toBeNull();   // 刚说了「不是」：三天里不出
    expect(pickAsk({ now: new Date(NOW.getTime() + 4 * DAY), ledger: denied, profile, exclude: others })).toMatchObject({ id: 'Q-B-01', form: 'open' });
    expect(pickAsk({ now: new Date(NOW.getTime() + 181 * DAY), ledger: denied, profile }).form).toBe('confirm');
  });

  it('熟悉度：到「懂你」（85%）以后空界面只出能认的题；问答账只留 30 天、至多 200 条', () => {
    expect(pickAsk({ now: NOW, percent: 90, where: 'empty' })).toBeNull();
    expect(pickAsk({ now: NOW, percent: 90, where: 'card' })?.id).toBe('Q-B-02');
    expect(pickAsk({ now: NOW, percent: 90, where: 'empty', profile: { core_identity: { name: 'Alex' } } })?.id).toBe('Q-B-01');
    let led = null;
    for (let i = 0; i < 250; i++) led = appendLedger(led, { q: 'Q-B-02', where: 'chat', result: 'asked' }, new Date(NOW.getTime() - (250 - i) * 3_600_000));
    expect(readLedger(led).entries).toHaveLength(200);
    led = appendLedger(led, { q: 'Q-B-03', where: 'chat', result: 'asked' }, new Date(NOW.getTime() + 40 * DAY));
    expect(readLedger(led).entries).toHaveLength(1);
  });

  it('深度档 3（转折、底线、五年后）：只在「聊聊」和熟悉度卡出；聊聊里熟悉度放宽一档（25% 起），熟悉度卡照旧 60% 起；对话里顺带问和空界面都不出', () => {
    const allBasics = {
      core_identity: { location: 'Singapore', profession: '设计师', basics: { call_me: '阿夏', birth: { value: '1990' }, hometown: { name: '厦门' }, family: [{ name: '妈妈' }] } },
    };
    expect(pickAsk({ now: NOW, percent: 30, where: 'talk', profile: allBasics })?.id).toMatch(/^Q-M-0[34]$/);
    expect(pickAsk({ now: NOW, percent: 10, where: 'talk', profile: allBasics })).toBeNull();
    expect(pickAsk({ now: NOW, percent: 30, where: 'card', profile: allBasics })).toBeNull();
    expect(pickAsk({ now: NOW, percent: 70, where: 'card', profile: allBasics })?.id).toMatch(/^Q-M-0/);
    expect(pickAsk({ now: NOW, percent: 90, where: 'chat', profile: allBasics })).toBeNull();
    expect(pickAsk({ now: NOW, percent: 90, where: 'empty', profile: allBasics })).toBeNull();
    // 答过没有：和熟悉度的核心槽位同一口径
    expect(isAnswered(askById('Q-M-03'), { core_identity: { values: { non_negotiables: ['不拿家人冒险'] } } })).toBe(true);
    expect(isAnswered(askById('Q-M-04'), { core_identity: { vision: { five_year: '开一家小店' } } })).toBe(true);
    expect(isAnswered(askById('Q-M-02'), { semantic_memory: { milestone_events: [{ event: '2016 年搬到新加坡' }] } })).toBe(true);
    expect(isAnswered(askById('Q-M-02'), {})).toBe(false);
    // 回执里那一项现在记成什么
    expect(answeredValue(askById('Q-B-06'), { core_identity: { basics: { family: [{ name: 'Mei', relation: 'wife' }, { name: 'Tom' }] } } }, 'en')).toBe('Mei (wife), Tom');
    expect(answeredValue(askById('Q-M-03'), { core_identity: { values: { non_negotiables: ['a', '不拿家人冒险'] } } })).toBe('不拿家人冒险');
    expect(answeredValue(askById('Q-B-02'), {})).toBeNull();
  });

  it('「聊聊」的开头与收尾说法（三语；熟悉度卡、还没聊到的芯片、空界面那道题发的原句都认）', () => {
    for (const s of ['和我聊聊我自己吧', '我想补全画像里的「价值观」这一块，先问我一个具体的问题吧。', '我想补全画像，就从这个问题开始问我吧：你是哪一年出生的？',
      "Let's talk about me", 'I want to fill in the "Values" part of my portrait — ask me one specific question to start.', 'I want to fill in my portrait — start by asking me this: x',
      '私のことを聞いて', 'ポートレートの「価値観」を埋めたい。まず具体的な質問をひとつして。', 'ポートレートを埋めたい。まずこれを聞いて：x']) expect(TALK_START_RE.test(s), s).toBe(true);
    for (const s of ['帮我订明天的会议室', '聊聊这个项目', 'talk about the project']) expect(TALK_START_RE.test(s), s).toBe(false);
    for (const s of ['先到这吧', '够了', "That's enough for now", 'ここまでにしよう']) expect(TALK_END_RE.test(s), s).toBe(true);
  });

  it('熟悉度卡到「懂你」以后的下一步（§6 第 4 条，11-29）：一生里最该补的那一段；点进来的那句开聊聊、带着那一段', () => {
    // 点了「2003–2006 年空着」替你发的三语原句都开聊聊；带的那一段认得出（三语的连字符都认），倒着写的不认
    for (const s of ['和我聊聊 2003–2006 那几年吧', "Let's talk about my 2003–2006 years", '2003〜2006 年の頃の私のことを聞いて']) {
      expect(TALK_START_RE.test(s), s).toBe(true);
      expect(gapRefIn(s), s).toBe('2003-2006');
    }
    expect(TALK_START_RE.test('聊聊 2003–2006 年的房价')).toBe(false);
    expect(gapRefIn('2006–2003')).toBeNull();
    expect(gapRefIn('和我聊聊我自己吧')).toBeNull();
    expect(gapRefIn('电话 20032006')).toBeNull();
    // 挑法和聊聊里 Q-P-03 挑实例同一个：空得最久的在前；「懂你」以下不出；答过、刚跳过的那段换下一段
    const deep = { gaps: [{ ref: '2009-2012', from: 2009, to: 2012 }, { ref: '2001-2003', from: 2001, to: 2003 }], people: [] };
    expect(lifeGapNext({ deep, percent: 90, now: NOW })).toEqual({ from: 2009, to: 2012 });
    expect(lifeGapNext({ deep, percent: 84, now: NOW })).toBeNull();
    expect(lifeGapNext({ deep: { gaps: [], people: [] }, percent: 90, now: NOW })).toBeNull();
    const answered = appendLedger(null, { q: 'Q-P-03@2009-2012', where: 'talk', result: 'answered' }, NOW);
    expect(lifeGapNext({ deep, ledger: answered, percent: 90, now: NOW })).toEqual({ from: 2001, to: 2003 });
    const skipped = appendLedger(null, { q: 'Q-P-03@2009-2012', where: 'card', result: 'skipped' }, NOW);
    expect(lifeGapNext({ deep, ledger: skipped, percent: 90, now: NOW })).toEqual({ from: 2001, to: 2003 });
    // focus：只出那一题的那一段——没开着就没有（调用处退回照常挑）
    expect(pickAsk({ now: NOW, percent: 90, where: 'talk', deep, focus: 'Q-P-03@2001-2003' })?.id).toBe('Q-P-03@2001-2003');
    expect(pickAsk({ now: NOW, percent: 90, where: 'talk', deep, ledger: answered, focus: 'Q-P-03@2009-2012' })).toBeNull();
    expect(pickAsk({ now: NOW, percent: 90, where: 'talk', deep, focus: 'Q-P-03@1990-1995' })).toBeNull();
  });

  it('对话里的额度：每天 ≤ 1（按账号时区）、每周 ≤ 3、每段 ≤ 1；只数真问了的', () => {
    const lateSgt = new Date('2026-11-03T15:30:00.000Z');   // 新加坡 11-03 23:30
    const led = appendLedger(null, { q: 'Q-B-02', where: 'chat', result: 'asked', conv: 'c1' }, lateSgt);
    const afterMidnightSgt = new Date('2026-11-03T16:30:00.000Z'); // 新加坡 11-04 00:30，UTC 还是 11-03
    expect(localDay('Asia/Singapore', afterMidnightSgt)).toBe('2026-11-04');
    expect(chatQuotaLeft(led, { tz: 'UTC', now: afterMidnightSgt })).toBe(false);
    expect(chatQuotaLeft(led, { tz: 'Asia/Singapore', now: afterMidnightSgt })).toBe(true);
    expect(chatQuotaLeft(led, { tz: 'Asia/Singapore', now: afterMidnightSgt, conv: 'c1' })).toBe(false);
    let week = null;
    for (const d of [0, 1, 2]) week = appendLedger(week, { q: 'Q-B-02', where: 'chat', result: 'asked', conv: `w${d}` }, new Date(NOW.getTime() + d * DAY));
    expect(chatQuotaLeft(week, { now: new Date(NOW.getTime() + 3 * DAY) })).toBe(false);
    expect(chatQuotaLeft(week, { now: new Date(NOW.getTime() + 7 * DAY + 1) })).toBe(true);
    const skippedOnly = appendLedger(null, { q: 'Q-B-02', where: 'empty', result: 'skipped' }, NOW);
    expect(chatQuotaLeft(skippedOnly, { now: NOW })).toBe(true);
  });

  it('问没问：只看回复末尾的问句里有没有这一题的关键词', () => {
    const q = askById('Q-B-02');
    expect(askedInReply(q, '明白了，周末去爬山挺好。顺便问一句，你是哪一年出生的？')).toBe(true);
    expect(askedInReply(q, 'Got it. By the way, what year were you born?')).toBe(true);
    expect(askedInReply(q, 'ところで、何年生まれ？')).toBe(true);
    expect(askedInReply(q, '你出生那年发生了很多事。')).toBe(false);            // 没有问句
    expect(askedInReply(q, '你周末想去哪里？')).toBe(false);                     // 问句里没有这一题
    expect(askedInReply(q, `你是哪一年出生的？${'后面又说了很多别的。'.repeat(40)}`)).toBe(false); // 不在末尾
    expect(askedAboutName('妈妈', '记下了。妈妈的生日是哪天？')).toBe(true);
    expect(askedAboutName('妈妈', '记下了。')).toBe(false);
  });

  it('推测当预填（§5.7）：把握 ≥ 0.7 或只有一个候选——认一下（排前面）；几个候选都不到 0.7——选一个（带候选，排在开放式前面）；< 0.3 不用', () => {
    const guesses = {
      'basics.hometown': { options: [{ value: { hometown: '厦门' }, display: '厦门', p: 0.75 }], evidence: [{ kind: 'episode', id: 'e1' }] },
      'basics.birth': { options: [{ value: '1993', display: '1993', p: 0.45 }, { value: '1992', display: '1992', p: 0.45 }], evidence: [{ kind: 'episode', id: 'e2' }] },
      'basics.family': { options: [{ value: [{ name: 'Mei' }, { name: 'Tom' }], display: [{ name: 'Mei', relation: '妻子' }, { name: 'Tom', relation: '儿子' }], p: 0.8 }], evidence: [{ kind: 'entity', id: 'c1' }] },
      'period.residence': { options: [{ value: { city: '新加坡' }, display: '新加坡', p: 0.2 }], evidence: [{ kind: 'episode', id: 'e3' }] },
    };
    // 长大的地方 4 × 认一下 2 = 8 排第一
    expect(pickAsk({ now: NOW, guesses })).toMatchObject({ id: 'Q-B-04', form: 'confirm', text: '你是在厦门长大的吧？', prefill: { from: 'guess', p: 0.75, value: { hometown: '厦门' } } });
    // 家里有谁（3 × 2，和出生年「选一个」5 × 1.2 打平、题号在后）：一串名字按语言接起来
    expect(pickAsk({ now: NOW, guesses, exclude: ['Q-B-04', 'Q-B-02'], lang: 'en' })).toMatchObject({ id: 'Q-B-06', form: 'confirm', text: 'Right now your household is Mei (妻子), Tom (儿子), right?' });
    expect(pickAsk({ now: NOW, guesses, exclude: ['Q-B-04', 'Q-B-02'], lang: 'zh' }).text).toBe('现在家里有Mei（妻子）、Tom（儿子），对吗？');
    // 出生年 5 × 选一个 1.2 = 6 > 现在住的城（把握 0.2 不用、开放式 3.5）
    const birth = pickAsk({ now: NOW, guesses, exclude: ['Q-B-04', 'Q-B-06'] });
    expect(birth).toMatchObject({ id: 'Q-B-02', form: 'choose', text: '你是哪一年出生的？', score: 6 });
    expect(birth.options).toEqual([{ value: '1993', display: '1993' }, { value: '1992', display: '1992' }]);
    expect(pickAsk({ now: NOW, guesses, exclude: ['Q-B-01', 'Q-B-02', 'Q-B-04', 'Q-B-05', 'Q-B-06'] })).toMatchObject({ id: 'Q-B-03', form: 'open' });
    // 旧字段排在推测前面；说过「不对」的 180 天不拿推测问
    expect(pickAsk({ now: NOW, guesses, profile: { core_identity: { birthday: '1990-05-12' } }, exclude: ['Q-B-04', 'Q-B-06'] })).toMatchObject({ id: 'Q-B-02', form: 'confirm', prefill: { from: 'profile.birthday' } });
    const denied = appendLedger(null, { q: 'Q-B-04', where: 'card', result: 'denied' }, new Date(NOW.getTime() - 10 * DAY));
    expect(pickAsk({ now: NOW, guesses, ledger: denied, where: 'chat', exclude: ['Q-B-01', 'Q-B-02', 'Q-B-03', 'Q-B-05', 'Q-B-06'] })).toMatchObject({ id: 'Q-B-04', form: 'open' });
  });

  it('对话里不问的时候（§5.5）：深究档、心情不好、刚纠正过（三语）；头三段对话——只对熟悉度还在「初识」的人', () => {
    expect(chatSkipReason({ mode: { model: 'deep' } })).toBe('deep');
    for (const t of ['今天好累，心情不好', 'I feel so overwhelmed today', '今日はしんどい']) expect(chatSkipReason({ text: t }), t).toBe('low_mood');
    for (const t of ['不对，我说的是上周', "That's wrong, I meant Tuesday", 'それは違う']) expect(chatSkipReason({ text: t }), t).toBe('correction');
    expect(chatSkipReason({ text: '周末去爬山了' })).toBeNull();
    // 初识（< 25%）：没记满三段、或者这一段是头三段之一——不问；第四段起可以问；不在初识的人不看这一条
    expect(chatSkipReason({ percent: 10, seen: ['a', 'b'], conv: 'c' })).toBe('new_user');
    expect(chatSkipReason({ percent: 10, seen: ['a', 'b', 'c'], conv: 'b' })).toBe('new_user');
    expect(chatSkipReason({ percent: 10, seen: ['a', 'b', 'c'], conv: 'd' })).toBeNull();
    expect(chatSkipReason({ percent: 40, seen: [], conv: 'a' })).toBeNull();
    // 头三段只记三段，记满了就不再写
    let led = null;
    for (const c of ['a', 'b', 'c']) led = markSeen(led, c) ?? led;
    expect(readLedger(led).seen).toEqual(['a', 'b', 'c']);
    expect(markSeen(led, 'd')).toBeNull();
    expect(markSeen(led, 'a')).toBeNull();
  });

  it('接没接话（宽一点）：说到这一题、像个答案、一句「是 / 对 / yes」都算；岔开说别的算没接', () => {
    expect(repliedTo('Q-B-02', '1990 年')).toBe(true);
    expect(repliedTo('Q-B-02', "I'm 34 years old")).toBe(true);
    expect(repliedTo('Q-B-03', '我住在新加坡')).toBe(true);
    expect(repliedTo('Q-B-06', '我和老婆孩子一起住')).toBe(true);
    expect(repliedTo('Q-B-04', '对')).toBe(true);
    expect(repliedTo('Q-B-02', '先不说这个，帮我订个明天的会议室')).toBe(false);
    expect(repliedTo('entity:c1:birthday', '妈妈是 3 月 8 号', { name: '妈妈' })).toBe(true);
    expect(repliedTo('Q-B-03', '')).toBe(false);
  });

  it('连续三次顺带一问都没接话：最后那次起 14 天对话里不问；中间接过一次就重新数', () => {
    const at = (d) => new Date(NOW.getTime() + d * DAY);
    let led = null;
    for (const [d, r] of [[0, 'ignored'], [1, 'ignored'], [2, 'ignored']]) {
      led = appendLedger(led, { q: 'Q-B-02', where: 'chat', result: 'asked', conv: `c${d}` }, at(d));
      led = appendLedger(led, { q: 'Q-B-02', where: 'chat', result: r, conv: `c${d}` }, at(d));
    }
    expect(ignoredStreakActive(led, at(3))).toBe(true);
    expect(ignoredStreakActive(led, at(17))).toBe(false);
    const broken = appendLedger(appendLedger(null, { q: 'Q-B-02', where: 'chat', result: 'ignored', conv: 'x' }, at(0)), { q: 'Q-B-03', where: 'chat', result: 'replied', conv: 'y' }, at(1));
    expect(ignoredStreakActive(appendLedger(broken, { q: 'Q-B-04', where: 'chat', result: 'ignored', conv: 'z' }, at(2)), at(3))).toBe(false);
    // 这段对话里上一轮问的还在等接话；记了 replied / ignored 就不等了
    const p = appendLedger(null, { q: 'Q-B-02', where: 'chat', result: 'asked', conv: 'c9' }, NOW);
    expect(pendingChatAsk(p, 'c9')?.q).toBe('Q-B-02');
    expect(pendingChatAsk(p, 'other')).toBeNull();
    expect(pendingChatAsk(appendLedger(p, { q: 'Q-B-02', where: 'chat', result: 'replied', conv: 'c9' }, NOW), 'c9')).toBeNull();
  });

  it('「别问了」（三语）', () => {
    for (const t of ['别问了', '不要再问这些了', 'Please stop asking me that', 'もう聞かないで']) expect(STOP_ASKING_RE.test(t), t).toBe(true);
    expect(STOP_ASKING_RE.test('我问了一下老板')).toBe(false);
  });

  it('开关 MEMORY_ASK_V2：on / 1 / true 才开，缺省关', () => {
    expect(askV2On({})).toBe(false);
    expect(askV2On({ MEMORY_ASK_V2: 'off' })).toBe(false);
    expect(askV2On({ MEMORY_ASK_V2: 'on' })).toBe(true);
    expect(askV2On({ MEMORY_ASK_V2: ' TRUE ' })).toBe(true);
  });
});

describe('② 答题写到哪（answerAsk）', () => {
  let t; let api;
  beforeAll(async () => { t = await createRealTestHost(); api = createApi(t.host); });
  afterAll(() => { unbindHost(); t.cleanup(); });
  const basicsOf = (u) => api['profile.get'](u).core_identity.basics || {};

  it('认一下：写服务端算出来的预填，来源「本人确认」；没有可认的抛 nothing_to_confirm；回包带同一入口的下一题', () => {
    const u = 'asks-confirm';
    api['profile.update'](u, { core_identity: { name: 'Alex', birthday: '1990-05-12' } });
    const r = answerAsk(u, 'Q-B-02', { action: 'confirm', value: '1700', where: 'card', now: NOW });
    expect(r).toMatchObject({ ok: true, id: 'Q-B-02', result: 'confirmed', wrote: { field: 'birth', value: '1990-05' } });
    expect(basicsOf(u).source.birth).toBe('self_confirmed');
    expect(r.next?.id).toBe('Q-B-01'); // 称呼还能认一下，排最前
    expect(() => answerAsk(u, 'Q-B-04', { action: 'confirm', now: NOW })).toThrow(/nothing_to_confirm/);
    expect(askLedgerOf(u).entries.map((e) => [e.q, e.where, e.result])).toEqual([['Q-B-02', 'card', 'confirmed']]);
  });

  it('自己填：出生年按画像同一套校验、来源「本人写的」；出生地 / 长大的地方；家里有谁按分隔符拆（不拆裸的「和」）', () => {
    const u = 'asks-answer';
    expect(() => answerAsk(u, 'Q-B-02', { action: 'answer', value: 'someday' })).toThrow(/bad_birth/);
    expect(answerAsk(u, 'Q-B-02', { action: 'answer', value: '1994', now: NOW }).wrote).toEqual({ field: 'birth', value: '1994' });
    expect(basicsOf(u).source.birth).toBe('self_written');
    expect(answerAsk(u, 'Q-B-04', { action: 'answer', value: { birthplace: 'Ipoh', hometown: 'Penang' }, now: NOW }).wrote).toEqual({ field: 'hometown', value: 'Penang' });
    expect(basicsOf(u).birthplace).toEqual({ name: 'Ipoh' });
    expect(answerAsk(u, 'Q-B-06', { action: 'answer', value: '妈妈、爸爸和弟弟, 和子', now: NOW }).wrote).toEqual({ field: 'family', value: ['妈妈', '爸爸和弟弟', '和子'] });
    expect(() => answerAsk(u, 'Q-B-01', { action: 'answer', value: '   ' })).toThrow(/bad_value/);
  });

  it('现在住的城、现在在做什么：带年份存成确认过的时期，不带年份写进画像的常驻城市 / 当前角色', () => {
    const u = 'asks-periods';
    const r = answerAsk(u, 'Q-B-03', { action: 'answer', value: { city: 'Singapore', since: '2016' }, now: NOW });
    expect(r.wrote).toMatchObject({ field: 'residence', value: 'Singapore' });
    const periods = api['profile.get'](u).semantic_memory.life.periods;
    expect(periods.find((p) => p.id === r.wrote.period_id)).toMatchObject({ kind: 'residence', label: 'Singapore', start: { value: '2016' }, end: null, place: { name: 'Singapore' }, authority: 'user' });
    expect(answerAsk(u, 'Q-B-05', { action: 'answer', value: '自由职业', now: NOW }).wrote).toEqual({ field: 'profession', value: '自由职业' });
    expect(api['profile.get'](u).core_identity.profession).toBe('自由职业');
    const u2 = 'asks-periods-2';
    expect(answerAsk(u2, 'Q-B-03', { action: 'answer', value: 'Hangzhou', now: NOW }).wrote).toEqual({ field: 'location', value: 'Hangzhou' });
    expect(answerAsk(u2, 'Q-B-05', { action: 'answer', value: { label: '读研', since: '2025', kind: 'school' }, now: NOW }).wrote).toMatchObject({ field: 'stage', value: '读研' });
    expect(api['profile.get'](u2).semantic_memory.life.periods.find((p) => p.label === '读研')).toMatchObject({ kind: 'school' });
  });

  it('推测（现算）：从你的碎片和图鉴卡拼出来当预填；「选一个」认第几个、服务端重算候选再写；「让 Gedo 推测」关了不算', () => {
    const u = 'asks-guess';
    for (const text of ['回老家厦门过年', '小时候在厦门长大', '我今年32岁']) api['capture.write']({ userId: u, type: 'important_info', contentRaw: text, writeOrigin: 'test' });
    Store().upsertEntity(u, { entity_type: 'person', name: 'Mei', relation: '妻子' });
    const g = guessesFor(u);
    expect(g['basics.hometown'].options[0].value).toEqual({ hometown: '厦门' });
    expect(g['basics.family'].options[0].value).toEqual([expect.objectContaining({ name: 'Mei', relation: '妻子' })]);
    expect(nextAsk(u, { where: 'card', lang: 'zh' })).toMatchObject({ id: 'Q-B-04', form: 'confirm', text: '你是在厦门长大的吧？' });
    // 认：写进基础事实、来源「本人确认」，推测的缓存跟着清
    expect(answerAsk(u, 'Q-B-04', { action: 'confirm', where: 'card' }).wrote).toEqual({ field: 'hometown', value: '厦门' });
    expect(api['profile.get'](u).core_identity.basics.source.hometown).toBe('self_confirmed');
    // 出生年两个候选：选第二个；不存在的第几个 400
    const birth = nextAsk(u, { where: 'card', lang: 'zh', exclude: ['Q-B-06'] });
    expect(birth).toMatchObject({ id: 'Q-B-02', form: 'choose' });
    const year = new Date().getUTCFullYear();
    expect(birth.options.map((o) => o.value)).toEqual([String(year - 32), String(year - 33)]);
    expect(() => answerAsk(u, 'Q-B-02', { action: 'confirm', option: 5 })).toThrow(/bad_option/);
    expect(answerAsk(u, 'Q-B-02', { action: 'confirm', option: 1 }).wrote).toEqual({ field: 'birth', value: String(year - 33) });
    // 关掉「让 Gedo 推测」：不再算、不再拿来预填
    t.ports.seed.setSettings(u, { privacy_settings: { allow_guess: false } });
    forgetGuesses(u);
    expect(guessesFor(u)).toEqual({});
    expect(nextAsk(u, { where: 'card', lang: 'zh', exclude: ['Q-B-03', 'Q-B-05'] })).toMatchObject({ id: 'Q-B-06', form: 'open' });
  });

  it('画像里的「推测」一栏（openGuesses）：只列还开着的——答过的、有旧问卷字段可认的、说过「不对」的不列；记了新的立刻重算；关了 enabled false', () => {
    const u = 'asks-open-guesses';
    api['profile.update'](u, { core_identity: { birthday: '1990-05-01' } });
    for (const text of ['回老家厦门过年', '小时候在厦门长大', '我今年32岁']) api['capture.write']({ userId: u, type: 'important_info', contentRaw: text, writeOrigin: 'test' });
    Store().upsertEntity(u, { entity_type: 'person', name: 'Mei', relation: '妻子' });
    const first = openGuesses(u, { lang: 'en' });
    expect(first.enabled).toBe(true);
    // 出生年有旧问卷的生日可认，不列推测；长大的地方、家里有谁列出来（家里有谁按语言接名字）
    expect(first.items.map((i) => i.question_id)).toEqual(['Q-B-04', 'Q-B-06']);
    // 英文界面括号用半角：Mei (妻子)；中文用全角
    expect(first.items[1].options).toEqual([{ display: 'Mei (妻子)', p: 0.8 }]);
    expect(openGuesses(u, { lang: 'zh' }).items[1].options[0].display).toBe('Mei（妻子）');
    expect(first.items[0].evidence.length).toBe(2);
    // 说了「不对」：长大的地方 180 天不列
    answerAsk(u, 'Q-B-04', { action: 'deny', where: 'card', now: new Date() });
    expect(openGuesses(u).items.map((i) => i.question_id)).toEqual(['Q-B-06']);
    // 认了家里有谁：答过了，不列
    answerAsk(u, 'Q-B-06', { action: 'confirm', option: 0, where: 'card' });
    expect(openGuesses(u).items).toEqual([]);
    // 记了一条新的（现在住的城没有草稿、最近三个月反复说）——不用等，立刻重算
    for (const text of ['今天在新加坡开会', '新加坡今天下雨', '新加坡的地铁很方便']) api['capture.write']({ userId: u, type: 'important_info', contentRaw: text, writeOrigin: 'test' });
    expect(openGuesses(u, { lang: 'zh' }).items).toEqual([expect.objectContaining({ question_id: 'Q-B-03', options: [{ display: '新加坡', p: 0.6 }] })]);
    t.ports.seed.setSettings(u, { privacy_settings: { allow_guess: false } });
    expect(openGuesses(u)).toEqual({ enabled: false, items: [] });
  });

  it('学制推出来的出生年（P3）：推测那一栏带上用了哪一格（不带你说的原话）；给模型的那一段带依据，请它说出来；卡不带', () => {
    const u = 'asks-school-basis';
    api['capture.write']({ userId: u, type: 'important_info', contentRaw: '2002 年在新加坡上小学', writeOrigin: 'test' });
    const item = openGuesses(u, { lang: 'zh' }).items.find((i) => i.question_id === 'Q-B-02');
    expect(item.options).toEqual([{ display: '1995', p: 0.7 }]);
    expect(item.background).toEqual([{ kind: 'school_system', region: 'SG', key: 'primary.start', grade: 'summary', source: 'regions-draft/SG.md §7.4', as_of: '2026-11', year: 2002 }]);
    // 界面上候选下面那一行：按你的语言；不带你说的原话
    expect(item.basis).toEqual(['你说 2002 年上小学；新加坡一般 7 岁上小学']);
    expect(openGuesses(u, { lang: 'en' }).items.find((i) => i.question_id === 'Q-B-02').basis).toEqual(["You said you started primary school in 2002; in Singapore that's usually at 7"]);
    expect(JSON.stringify(item)).not.toContain('在新加坡上小学');
    const ask = nextAsk(u, { where: 'card', lang: 'zh', exclude: ASK_BANK.filter((x) => x.id !== 'Q-B-02').map((x) => x.id) });
    expect(ask).toMatchObject({ id: 'Q-B-02', form: 'confirm', prefill: { value: '1995', from: 'guess' } });
    expect(JSON.stringify(ask)).not.toMatch(/依据|新加坡一般/);
    const basis = guessBasis(u, ask);
    expect(basis).toBe('用户说过「2002 年在新加坡上小学」，新加坡一般 7 岁那年的 1 月上小学（摘要）');
    expect(askSectionText(ask, { basis })).toContain(`依据：${basis}。问的时候把这条依据说出来`);
    expect(talkSectionText(ask, { basis })).toContain(`依据：${basis}`);
    // 没有背景常识的推测、不是推测的预填：不带依据
    expect(askSectionText(ask)).not.toContain('依据');
    expect(guessBasis(u, { ...ask, prefill: { ...ask.prefill, from: 'profile.birthday' } })).toBe('');
  });

  it('简报那一张只要数（openGuessCount，§5.4 E）：开关不是 on 回 0；开着＝还开着的推测几项；简报里认的记 where brief；不让推测、暂停记忆回 0', () => {
    const u = 'asks-guess-count';
    for (const text of ['回老家厦门过年', '小时候在厦门长大']) api['capture.write']({ userId: u, type: 'important_info', contentRaw: text, writeOrigin: 'test' });
    Store().upsertEntity(u, { entity_type: 'person', name: 'Mei', relation: '妻子' });
    expect(openGuessCount(u, { env: {} })).toBe(0);
    const on = { MEMORY_ASK_V2: 'on' };
    expect(openGuessCount(u, { env: on })).toBe(openGuesses(u).items.length);
    expect(openGuessCount(u, { env: on })).toBe(2);
    answerAsk(u, 'Q-B-06', { action: 'confirm', option: 0, where: 'brief' });
    expect(openGuessCount(u, { env: on })).toBe(1);
    expect(askLedgerOf(u).entries.at(-1)).toMatchObject({ q: 'Q-B-06', where: 'brief', result: 'confirmed' });
    t.ports.seed.setSettings(u, { privacy_settings: { pause_memory: true } });
    expect(openGuessCount(u, { env: on })).toBe(0);
    t.ports.seed.setSettings(u, { privacy_settings: { pause_memory: false, allow_guess: false } });
    expect(openGuessCount(u, { env: on })).toBe(0);
  });

  it('导入结果页（sourceId，§5.4 末尾）：只留依据里有这份资料的推测；别的资料、对话里的不出；资料不是你的回空；认的记 where import', () => {
    const u = 'asks-guess-source';
    const mei = Store().upsertEntity(u, { entity_type: 'person', name: 'Mei', relation: '妻子' });
    for (const text of ['回老家厦门过年', '小时候在厦门长大']) api['capture.write']({ userId: u, type: 'important_info', contentRaw: text, writeOrigin: 'test', sourceId: 'src-a' });
    api['capture.write']({ userId: u, type: 'important_info', contentRaw: 'Mei 是我太太', writeOrigin: 'test', sourceId: 'src-a', entityIds: [mei.id] });
    // 对话里说的：出生年的推测，依据不在这份资料里；又说了六句老家，长大的地方这一项的依据过了 5 条（算的时候不截）
    api['capture.write']({ userId: u, type: 'important_info', contentRaw: '我今年33岁', writeOrigin: 'test' });
    for (let i = 0; i < 6; i += 1) api['capture.write']({ userId: u, type: 'important_info', contentRaw: `老家厦门的第${i + 1}件事`, writeOrigin: 'test' });
    expect(guessesFor(u)['basics.hometown'].evidence.length).toBe(8);
    expect(openGuesses(u).items.map((g) => g.question_id)).toEqual(['Q-B-02', 'Q-B-04', 'Q-B-06']);
    expect(openGuesses(u).items.every((g) => g.evidence.length <= 5)).toBe(true);
    expect(openGuesses(u, { sourceId: 'src-a' }).items.map((g) => g.question_id)).toEqual(['Q-B-04', 'Q-B-06']);
    expect(openGuesses(u, { sourceId: 'src-b' }).items).toEqual([]);
    expect(openGuesses('asks-guess-source-other', { sourceId: 'src-a' }).items).toEqual([]);
    answerAsk(u, 'Q-B-04', { action: 'confirm', option: 0, where: 'import' });
    expect(askLedgerOf(u).entries.at(-1)).toMatchObject({ q: 'Q-B-04', where: 'import', result: 'confirmed' });
    expect(openGuesses(u, { sourceId: 'src-a' }).items.map((g) => g.question_id)).toEqual(['Q-B-06']);
  });

  it('账号上有年龄确认时填的出生日期：不问出生年、不出出生年的推测，也不拿它写画像；自己补录照常（11-27 定）', () => {
    const u = 'asks-birth-account';
    api['capture.write']({ userId: u, type: 'important_info', contentRaw: '我今年33岁', writeOrigin: 'test' });
    const onlyBirth = ASK_BANK.filter((q) => q.id !== 'Q-B-02').map((q) => q.id);
    expect(openGuesses(u).items.map((g) => g.question_id)).toContain('Q-B-02');
    expect(nextAsk(u, { where: 'empty', now: NOW, exclude: onlyBirth })?.id).toBe('Q-B-02');
    t.ports.seed.setUser(u, { birth_date: '1993-05-01' });
    expect(openGuesses(u).items.map((g) => g.question_id)).not.toContain('Q-B-02');
    for (const where of ['empty', 'chat', 'talk', 'card', 'brief', 'import']) expect(nextAsk(u, { where, now: NOW, exclude: onlyBirth })).toBeNull();
    expect(nextAsk(u, { where: 'empty', now: NOW })?.id).toBeTruthy();
    expect(basicsOf(u).birth).toBeUndefined();
    answerAsk(u, 'Q-B-02', { action: 'answer', value: '1993', where: 'card', now: NOW });
    expect(basicsOf(u).birth).toMatchObject({ value: '1993' });
  });

  it('跳过与不对：不写、记账；题号不认识、动作不认识、暂停记忆时抛', () => {
    const u = 'asks-skip';
    api['profile.update'](u, { core_identity: { name: 'Alex' } });
    expect(answerAsk(u, 'Q-B-01', { action: 'deny', where: 'empty', now: NOW })).toMatchObject({ result: 'denied', wrote: null });
    expect(answerAsk(u, 'Q-B-02', { action: 'skip', where: 'empty', now: NOW })).toMatchObject({ result: 'skipped', wrote: null });
    expect(basicsOf(u).call_me).toBeUndefined();
    expect(readLedger(Store().getSettings(u).memory_asks).totals).toMatchObject({ 'Q-B-01': { denied: 1 }, 'Q-B-02': { skipped: 1 } });
    expect(() => answerAsk(u, 'Q-X-01', { action: 'skip' })).toThrow(/unknown_question/);
    expect(() => answerAsk(u, 'Q-B-02', { action: 'maybe' })).toThrow(/bad_action/);
    t.ports.seed.setSettings(u, { privacy_settings: { pause_memory: true } });
    expect(() => answerAsk(u, 'Q-B-02', { action: 'skip' })).toThrow(/memory_paused/);
  });
  it('熟悉度卡上的那一段（cardLifeGap，§6 第 4 条）：「懂你」、开关开着、没暂停才给；答了那一段就不再给', () => {
    const u = 'asks-card-gap';
    const on = { MEMORY_ASK_V2: 'on' };
    savePeriod(u, { kind: 'school', label: '厦大', start: '2004', end: '2008' });
    savePeriod(u, { kind: 'work', label: '一家设计公司', start: '2013' });
    expect(cardLifeGap(u, { percent: 90, now: NOW, env: on })).toEqual({ from: 2009, to: 2012 });
    expect(cardLifeGap(u, { percent: 84, now: NOW, env: on })).toBeNull();
    expect(cardLifeGap(u, { percent: 90, now: NOW, env: {} })).toBeNull();
    answerAsk(u, 'Q-P-03@2009-2012', { action: 'answer', value: '在北京读研', where: 'talk', conv: 'cg1', lang: 'zh', now: NOW });
    expect(cardLifeGap(u, { percent: 90, now: NOW, env: on })).toBeNull();
    const p = 'asks-card-gap-paused';
    savePeriod(p, { kind: 'school', label: '厦大', start: '2004', end: '2008' });
    savePeriod(p, { kind: 'work', label: '一家设计公司', start: '2013' });
    Store().updateSettings(p, { privacy_settings: { pause_memory: true } });
    expect(cardLifeGap(p, { percent: 90, now: NOW, env: on })).toBeNull();
  });
  it('按实例问的答写到哪（Q-P-03 / Q-P-04，11-28）：空着的几年记成带起止年的碎片；怎么认识的年份写进卡、那句话挂在卡上；题号要带实例', () => {
    const others = (id) => ASK_BANK.filter((q) => q.id !== id).map((q) => q.id);
    const u = 'asks-deep-gap';
    savePeriod(u, { kind: 'school', label: '厦大', start: '2004', end: '2008' });
    savePeriod(u, { kind: 'work', label: '一家设计公司', start: '2013' });
    const ask = nextAsk(u, { where: 'talk', lang: 'zh', now: NOW, exclude: others('Q-P-03') });
    expect(ask).toMatchObject({ id: 'Q-P-03@2009-2012', form: 'open' });
    expect(ask.text).toContain('2009–2012');
    expect(() => answerAsk(u, 'Q-P-03', { action: 'answer', value: '在北京读研' })).toThrow(/unknown_question/);
    const r = answerAsk(u, 'Q-P-03@2009-2012', { action: 'answer', value: '在北京读研，后来在深圳待了两年', where: 'talk', conv: 'dg1', lang: 'zh', now: NOW });
    expect(r).toMatchObject({ id: 'Q-P-03@2009-2012', result: 'answered', wrote: { field: 'gap_years', value: '2009–2012', episode_id: expect.any(String) } });
    const ep = listEpisodes(u, { limit: 100 }).find((e) => e.id === r.wrote.episode_id);
    expect(ep).toMatchObject({ content_raw: '在北京读研，后来在深圳待了两年', authority: 'user_authored', event_time: { value: '2009', precision: 'year', end: { value: '2012', precision: 'year' } } });
    expect(ep.tags).toContain('gap_years');
    expect(askLedgerOf(u).answered).toEqual({ 'Q-P-03@2009-2012': NOW.toISOString() });
    expect(nextAsk(u, { where: 'talk', now: NOW, exclude: others('Q-P-03') })).toBeNull();
    expect(answeredValue(askById('Q-P-03'), {}, 'zh', { id: 'Q-P-03@2009-2012', ledger: Store().getSettings(u)?.memory_asks })).toBe('2009–2012');

    const v = 'asks-deep-met';
    const lin = Store().upsertEntity(v, { entity_type: 'person', name: '小林', relation: '同事' });
    const zhou = Store().upsertEntity(v, { entity_type: 'person', name: '小周' });
    const met = nextAsk(v, { where: 'talk', lang: 'zh', now: NOW, exclude: others('Q-P-04') });   // 新人熟悉度 0%：深度档 2 只在聊聊里出
    expect(met).toMatchObject({ form: 'open', label: '怎么认识的' });
    expect([`Q-P-04@${lin.id}`, `Q-P-04@${zhou.id}`]).toContain(met.id);
    const m = answerAsk(v, `Q-P-04@${lin.id}`, { action: 'answer', value: '2015 年在上海一个项目上认识的', where: 'card', now: NOW });
    expect(m.wrote).toMatchObject({ field: 'how_met', value: '小林 · 2015', entity_id: lin.id, year: '2015', episode_id: expect.any(String) });
    const card = Store().listEntities(v).find((e) => e.id === lin.id);
    expect(card.span?.from).toBe('2015');
    expect(card.relations).toEqual([{ relation: '同事', from: '2015', to: null }]);
    const story = listEpisodes(v, { limit: 100 }).find((e) => e.id === m.wrote.episode_id);
    expect(story).toMatchObject({ entity_ids: [lin.id], event_time: { value: '2015', precision: 'year' } });
    // 只说了年份：只写卡，不记碎片；卡上没有关系词就只写「从哪天起」
    const y = answerAsk(v, `Q-P-04@${zhou.id}`, { action: 'answer', value: '2018', where: 'card', now: NOW });
    expect(y.wrote).toMatchObject({ value: '小周 · 2018', episode_id: null });
    expect(Store().listEntities(v).find((e) => e.id === zhou.id)).toMatchObject({ span: { from: '2018' } });
    expect(nextAsk(v, { where: 'talk', now: NOW, exclude: others('Q-P-04') })).toBeNull();
    // 什么都没说出来：不写
    const w = 'asks-deep-met-empty';
    const ann = Store().upsertEntity(w, { entity_type: 'person', name: 'Ann', relation: 'friend' });
    expect(() => answerAsk(w, `Q-P-04@${ann.id}`, { action: 'answer', value: '嗯', now: NOW })).toThrow(/bad_value/);
    expect(() => answerAsk(w, 'Q-P-04@nope', { action: 'answer', value: '2015', now: NOW })).toThrow(/unknown_question/);
    // 聊聊里问了、你直接打字答：回复下面那张卡带着这一个人，打字答下按题号（带实例）写，回执带名字和年份
    const x = 'asks-deep-typed';
    const kim = Store().upsertEntity(x, { entity_type: 'person', name: '小金', relation: '朋友' });
    recordAsk(x, { q: `Q-P-04@${kim.id}`, where: 'talk', result: 'asked', conv: 'dt1' }, NOW);
    expect(openChatAsk(x, { conv: 'dt1', lang: 'zh', now: NOW })).toMatchObject({ id: `Q-P-04@${kim.id}`, form: 'open', text: '你和小金是怎么认识的？哪一年？', label: '怎么认识的', where: 'talk' });
    expect(takeTypedAnswer(x, { conv: 'dt1', text: '大学室友，2010 年认识的', lang: 'zh', now: NOW })).toEqual({ id: `Q-P-04@${kim.id}`, label: '怎么认识的', value: '小金 · 2010' });
    expect(askLedgerOf(x).entries.at(-1)).toMatchObject({ q: `Q-P-04@${kim.id}`, where: 'talk', result: 'answered', by: 'typed' });
    expect(openChatAsk(x, { conv: 'dt1', now: NOW })).toBeNull();
    expect(notedChatAsk(x, { conv: 'dt1', lang: 'zh', now: NOW })).toMatchObject({ id: `Q-P-04@${kim.id}`, target: 'people.met', value: '小金 · 2010' });
  });

  it('一生分几章（Q-M-01）：拆成章名整份存进画像，时期接口带回来；拆不出来回 bad_value；答过以后不再问', () => {
    const u = 'asks-chapters';
    const r = answerAsk(u, 'Q-M-01', { action: 'answer', value: '1. 求学（2000–2010） 2. 北漂 3. 安家', where: 'card', now: NOW });
    expect(r.wrote).toEqual({ field: 'chapters', value: ['求学', '北漂', '安家'] });
    expect(listPeriods(u).chapters).toEqual([{ name: '求学', from: '2000', to: '2010' }, { name: '北漂' }, { name: '安家' }]);
    expect(answeredValue(askById('Q-M-01'), api['profile.get'](u), 'zh')).toBe('求学 · 北漂 · 安家');
    expect(() => answerAsk(u, 'Q-M-01', { action: 'answer', value: '不好说', now: NOW })).toThrow(/bad_value/);
    expect(nextAsk(u, { where: 'card', now: NOW, exclude: ASK_BANK.filter((q) => q.id !== 'Q-M-01').map((q) => q.id) })).toBeNull();
    // 改：再答一次整份换掉
    answerAsk(u, 'Q-M-01', { action: 'answer', value: '厦门、新加坡', where: 'card', now: NOW });
    expect(listPeriods(u).chapters).toEqual([{ name: '厦门' }, { name: '新加坡' }]);
    // 没有章的人，时期接口不带这一项
    expect('chapters' in listPeriods('asks-chapters-none')).toBe(false);
  });
});

describe('③ 对话里顺带一问（MEMORY_ASK_V2=on）', () => {
  let t; let api; let prev;
  beforeAll(async () => { prev = process.env.MEMORY_ASK_V2; process.env.MEMORY_ASK_V2 = 'on'; t = await createRealTestHost(); api = createApi(t.host); });
  afterAll(() => { unbindHost(); t.cleanup(); if (prev === undefined) delete process.env.MEMORY_ASK_V2; else process.env.MEMORY_ASK_V2 = prev; });
  const turnOf = (userId, over = {}) => ({
    userId, turnId: `turn-${userId}-${Math.random().toString(36).slice(2, 7)}`, conversationId: `conv-${userId}`, channel: 'text', lang: 'zh',
    message: { text: '我这周搬到新加坡了' }, history: [], mode: { memory: 'standard', unattended: false, model: 'standard', turnContext: 'system' }, ...over,
  });
  const probeOf = async (provide, turn) => (await provide(turn))?.find((b) => b.block === 'memory.daily_probe') ?? null;
  // 头三段对话什么都不问（只对熟悉度还在「初识」的人）：下面多数用例要的是「已经聊过几段的人」，先记三段旧对话
  const veteran = (u) => Store().updateSettings(u, { memory_asks: { v: 1, entries: [], totals: {}, seen: ['old-1', 'old-2', 'old-3'] } });

  it('挑的是和这句话相关的那一题；守卫带题号；只放进上下文、模型没问不算问过，问了才记、当天不再问、这段对话不再问', async () => {
    const provide = createContextProvider(t.host, { now: () => NOW });
    const hook = createAfterTurn(t.host, { now: () => NOW });
    const u = 'asks-chat';
    veteran(u);
    const turn = turnOf(u);
    const b = await probeOf(provide, turn);
    expect(b.text).toContain('## 可以顺带问的一题（非必须）');
    expect(b.text).toContain('「你现在主要住在哪座城？」');
    expect(b.text).toContain('天气、时区和身边的事都按这座城算');
    expect(b.text).not.toContain('推测');                                                 // 开放式，没有预填
    expect(b.text.length).toBeLessThanOrEqual(600);
    expect(takePendingDailyProbe(turn)).toEqual({ v2: true, q: 'Q-B-03' });

    const t2 = turnOf(u);
    await probeOf(provide, t2);
    await hook(t2, { status: 'done', text: '恭喜！新加坡这阵子挺热的。' }, {});
    expect(askLedgerOf(u).entries).toEqual([]);
    expect(Store().getSettings(u)?.daily_probe).toBeUndefined();

    const t3 = turnOf(u);
    expect(await probeOf(provide, t3)).toBeTruthy();
    await hook(t3, { status: 'done', text: '恭喜搬家。顺便问一句，你现在主要住在哪座城？' }, {});
    expect(askLedgerOf(u).entries.map((e) => [e.q, e.where, e.result, e.conv])).toEqual([['Q-B-03', 'chat', 'asked', `conv-${u}`]]);
    // （接的话里没有能记的答案：带了城就会按题号记下，见下面「打字答的按题号写」）
    expect(await probeOf(provide, turnOf(u, { message: { text: '最近天气怎么样' } }))).toBeNull();   // 这段对话问过了
    expect(await probeOf(provide, turnOf(u, { conversationId: 'conv-same-day' }))).toBeNull();  // 换一段也不行：当天额度用完
    const tomorrow = createContextProvider(t.host, { now: () => new Date(NOW.getTime() + DAY) });
    expect(await probeOf(tomorrow, turnOf(u, { message: { text: '最近天气怎么样' } }))).toBeNull();   // 同一段对话 ≤ 1
    expect(await probeOf(tomorrow, turnOf(u, { conversationId: 'conv-other' }))).toBeTruthy();
  });

  it('额度按账号时区算：新加坡过了零点算新的一天，UTC 还是同一天', async () => {
    const u = 'asks-tz';
    t.ports.seed.setSettings(u, { timezone: 'Asia/Singapore' });
    veteran(u);
    const at = (iso) => createContextProvider(t.host, { now: () => new Date(iso) });
    const turn = turnOf(u, { conversationId: 'c-1' });
    await probeOf(at('2026-11-03T15:30:00.000Z'), turn);
    // 新加坡 11-03 23:30 问了
    await createAfterTurn(t.host, { now: () => new Date('2026-11-03T15:30:00.000Z') })(turn, { status: 'done', text: '你现在主要住在哪座城？' }, {});
    expect(askLedgerOf(u).entries).toHaveLength(1);
    expect(await probeOf(at('2026-11-03T15:50:00.000Z'), turnOf(u, { conversationId: 'c-2' }))).toBeNull();
    expect(await probeOf(at('2026-11-03T16:30:00.000Z'), turnOf(u, { conversationId: 'c-2' }))).toBeTruthy();
  });

  it('预填是推测的：给模型的那一段说明这是推测、只能当猜测问（§4.4、§5.7）', async () => {
    const provide = createContextProvider(t.host, { now: () => NOW });
    const u = 'asks-chat-guess';
    veteran(u);
    for (const text of ['回老家厦门过年', '小时候在厦门长大']) api['capture.write']({ userId: u, type: 'important_info', contentRaw: text, writeOrigin: 'test' });
    const b = await probeOf(provide, turnOf(u, { message: { text: '下个月想回老家看看' } }));
    expect(b.text).toContain('「你是在厦门长大的吧？」——这是从用户说过的话里推测的，问的时候当成猜测');
  });

  it('不在的时候：深究档、心情不好、刚纠正过——不出；头三段对话不出，第四段起出（回合后记下见过的对话）', async () => {
    const provide = createContextProvider(t.host, { now: () => NOW });
    const hook = createAfterTurn(t.host, { now: () => NOW });
    const v = 'asks-skip-cases';
    veteran(v);
    expect(await probeOf(provide, turnOf(v, { mode: { memory: 'standard', unattended: false, model: 'deep', turnContext: 'system' } }))).toBeNull();
    expect(await probeOf(provide, turnOf(v, { message: { text: '今天好累，心情不好，我搬到新加坡快撑不住了' } }))).toBeNull();
    expect(await probeOf(provide, turnOf(v, { message: { text: '不对，我是去年搬到新加坡的' } }))).toBeNull();
    expect(await probeOf(provide, turnOf(v))).toBeTruthy();
    // 新人：头三段对话不出
    const n = 'asks-new-user';
    for (const c of ['n1', 'n2', 'n3']) {
      const turn = turnOf(n, { conversationId: c });
      expect(await probeOf(provide, turn)).toBeNull();
      await hook(turn, { status: 'done', text: '好的。' }, {});
    }
    expect(readLedger(Store().getSettings(n).memory_asks).seen).toEqual(['n1', 'n2', 'n3']);
    expect(await probeOf(provide, turnOf(n, { conversationId: 'n1' }))).toBeNull();
    expect(await probeOf(provide, turnOf(n, { conversationId: 'n4' }))).toBeTruthy();
  });

  it('问过之后下一句：接了记 replied，岔开记 ignored；连着三次没接，14 天里对话里不再问', async () => {
    const u = 'asks-ignored';
    veteran(u);
    const day = (d) => new Date(NOW.getTime() + d * DAY);
    for (const d of [0, 1, 2]) {
      const provide = createContextProvider(t.host, { now: () => day(d) });
      const hook = createAfterTurn(t.host, { now: () => day(d) });
      const ask = turnOf(u, { conversationId: `ig${d}` });
      const offered = await probeOf(provide, ask);
      expect(offered).toBeTruthy();
      // 模型照着那一段问了（哪一题由挑法定，每天不一定是同一题）
      await hook(ask, { status: 'done', text: `好的。顺便问一句，${/「(.+?)」/.exec(offered.text)[1]}` }, {});
      // 下一句岔开了
      const next = turnOf(u, { conversationId: `ig${d}`, message: { text: '帮我把明天下午的会挪到四点' } });
      await probeOf(provide, next);
      await hook(next, { status: 'done', text: '挪好了。' }, {});
    }
    expect(askLedgerOf(u).entries.filter((e) => e.result === 'ignored')).toHaveLength(3);
    expect(await probeOf(createContextProvider(t.host, { now: () => day(5) }), turnOf(u, { conversationId: 'ig5' }))).toBeNull();
    expect(await probeOf(createContextProvider(t.host, { now: () => day(17) }), turnOf(u, { conversationId: 'ig17' }))).toBeTruthy();
    // 接了话的记 replied
    const w = 'asks-replied';
    veteran(w);
    const provide = createContextProvider(t.host, { now: () => NOW });
    const hook = createAfterTurn(t.host, { now: () => NOW });
    const ask = turnOf(w, { conversationId: 'r1' });
    await probeOf(provide, ask);
    await hook(ask, { status: 'done', text: '你现在主要住在哪座城？' }, {});
    const reply = turnOf(w, { conversationId: 'r1', message: { text: '我住的地方离海边很近' } });   // 接了话、没有能记的城
    await probeOf(provide, reply);
    await hook(reply, { status: 'done', text: '记下了。' }, {});
    expect(askLedgerOf(w).entries.map((e) => e.result)).toEqual(['asked', 'replied']);
  });

  it('「别问了」：问过之后说了，这一轮先答应、说怎么再打开；回合后关掉「对话里顺带问我」，之后不再问', async () => {
    const u = 'asks-stop';
    veteran(u);
    const provide = createContextProvider(t.host, { now: () => NOW });
    const hook = createAfterTurn(t.host, { now: () => NOW });
    const ask = turnOf(u, { conversationId: 's1' });
    await probeOf(provide, ask);
    await hook(ask, { status: 'done', text: '你现在主要住在哪座城？' }, {});
    const stop = turnOf(u, { conversationId: 's1', message: { text: '别问了' } });
    const b = await probeOf(provide, stop);
    expect(b.text).toContain('## 不再顺带问（这一轮）');
    expect(b.text).toContain('设置 › 隐私 › 对话里顺带问我');
    await hook(stop, { status: 'done', text: '好，不再问了。' }, {});
    expect(Store().getSettings(u).memory_settings).toMatchObject({ ask_in_chat: false });
    expect(askLedgerOf(u).entries.map((e) => e.result)).toContain('stopped');
    const tomorrow = createContextProvider(t.host, { now: () => new Date(NOW.getTime() + 2 * DAY) });
    expect(await probeOf(tomorrow, turnOf(u, { conversationId: 's2' }))).toBeNull();
    // 没问过就说「别问了」：多半说的是别的事，不当真
    const v = 'asks-stop-unrelated';
    veteran(v);
    const p = await probeOf(provide, turnOf(v, { message: { text: '别问了，我不想说他的事' } }));
    expect(p?.text ?? '').not.toContain('不再顺带问');
  });

  it('「对话里顺带问我」关掉、暂停记忆、无痕对话：都不出', async () => {
    const provide = createContextProvider(t.host, { now: () => NOW });
    t.ports.seed.setSettings('asks-off', { memory_settings: { ask_in_chat: false } });
    expect(await probeOf(provide, turnOf('asks-off'))).toBeNull();
    t.ports.seed.setSettings('asks-paused', { privacy_settings: { pause_memory: true } });
    expect(await probeOf(provide, turnOf('asks-paused'))).toBeNull();
    expect(await probeOf(provide, turnOf('asks-temp', { mode: { memory: 'temporary', unattended: false, model: 'standard', turnContext: 'system' } }))).toBeNull();
  });

  it('题库都答过了：退回图鉴补缺；问句里提到那张卡的名字才记一笔', async () => {
    const provide = createContextProvider(t.host, { now: () => NOW });
    const hook = createAfterTurn(t.host, { now: () => NOW });
    const u = 'asks-gap';
    api['profile.update'](u, { core_identity: { location: 'Singapore', profession: '设计师', basics: { call_me: '阿夏', birth: '1990', hometown: '厦门', family: [{ name: '妈妈' }] } } });
    const mom = Store().upsertEntity(u, { entity_type: 'person', name: '妈妈', relation: '母亲' });
    const turn = turnOf(u);
    const b = await probeOf(provide, turn);
    expect(b.text).toContain('妈妈 的生日');
    const guard = takePendingDailyProbe(turn);
    expect(guard).toMatchObject({ v2: true, q: `entity:${mom.id}:birthday`, name: '妈妈' });
    const t2 = turnOf(u);
    await probeOf(provide, t2);
    await hook(t2, { status: 'done', text: '好的。妈妈的生日是哪一天？' }, {});
    expect(askLedgerOf(u).entries.map((e) => e.q)).toEqual([`entity:${mom.id}:birthday`]);
    // 第二天换一段对话：同一格 14 天里不再问；图鉴里没有别的缺口了就不出
    const tomorrow = createContextProvider(t.host, { now: () => new Date(NOW.getTime() + DAY) });
    expect(await probeOf(tomorrow, turnOf(u, { conversationId: 'conv-next-day' }))).toBeNull();
    const later = createContextProvider(t.host, { now: () => new Date(NOW.getTime() + 15 * DAY) });
    expect((await probeOf(later, turnOf(u, { conversationId: 'conv-later' })))?.text).toContain('妈妈 的生日');
  });

  it('回复下面那张小卡（openChatAsk）：模型真问了才有；只这段对话、7 天内；卡上跳过就收尾，再说一句岔开的话不记「没接话」', async () => {
    const provide = createContextProvider(t.host, { now: () => NOW });
    const hook = createAfterTurn(t.host, { now: () => NOW });
    const u = 'asks-card';
    veteran(u);
    const ask = turnOf(u, { conversationId: 'k1' });
    await probeOf(provide, ask);
    expect(openChatAsk(u, { conv: 'k1', now: NOW })).toBeNull();                 // 只放进上下文、模型没问：没有卡
    await hook(ask, { status: 'done', text: '恭喜搬家。你现在主要住在哪座城？' }, {});
    expect(openChatAsk(u, { conv: 'k1', lang: 'zh', now: NOW })).toEqual({
      id: 'Q-B-03', target: 'period.residence', form: 'open', text: '你现在主要住在哪座城？', purpose: expect.stringContaining('天气、时区和身边的事都按这座城算'), asked_at: NOW.toISOString(),
    });
    expect(openChatAsk(u, { conv: 'k1', lang: 'en', now: NOW }).text).toMatch(/city/i);
    expect(openChatAsk(u, { conv: 'k-other', now: NOW })).toBeNull();
    expect(openChatAsk(u, { conv: 'k1', now: new Date(NOW.getTime() + 8 * DAY) })).toBeNull();   // 7 天以后不再摆
    expect(openChatAsk(u, { conv: '', now: NOW })).toBeNull();
    answerAsk(u, 'Q-B-03', { action: 'skip', where: 'chat', conv: 'k1', now: NOW });
    expect(openChatAsk(u, { conv: 'k1', now: NOW })).toBeNull();
    const next = turnOf(u, { conversationId: 'k1', message: { text: '帮我把明天下午的会挪到四点' } });
    await probeOf(provide, next);
    await hook(next, { status: 'done', text: '挪好了。' }, {});
    expect(askLedgerOf(u).entries.map((e) => [e.q, e.where, e.result, e.conv])).toEqual([['Q-B-03', 'chat', 'asked', 'k1'], ['Q-B-03', 'chat', 'skipped', 'k1']]);
  });

  it('一串认（Q-P-01）：都对＝那几段草稿成确认过的时期、没有草稿就不再出；不对＝180 天不问；打字「对」也算都对', async () => {
    const seed = (u) => {
      for (const [y, name, city] of [['2014', '厦门', 'Xiamen'], ['2016', '上海', 'Shanghai']]) {
        api['capture.write']({ userId: u, type: 'important_info', contentRaw: `${y} 年搬到${name}`, writeOrigin: 'test', eventTime: { value: y, precision: 'year' }, lifeEvent: { kind: 'relocation', level: 'major', status: 'happened', place: { name, city, country: 'CN' }, provenance: 'model' } });
      }
    };
    const others = ASK_BANK.filter((q) => q.id !== 'Q-P-01').map((q) => q.id);
    const confirmedRes = (u) => api['profile.get'](u).semantic_memory?.life?.periods?.filter((p) => p.kind === 'residence').map((p) => [p.label, p.start?.value, p.end?.value ?? null]) ?? [];

    const u = 'asks-list-yes';
    seed(u);
    const ask = nextAsk(u, { where: 'talk', lang: 'zh', now: NOW, exclude: others });
    expect(ask).toMatchObject({ id: 'Q-P-01', form: 'list', list: [{ display: '厦门 2014–2016' }, { display: '上海 2016 至今' }] });
    expect(nextAsk(u, { where: 'chat', now: NOW, exclude: others })).toBeNull();
    const r = answerAsk(u, 'Q-P-01', { action: 'confirm', where: 'talk', conv: 'tl1', now: NOW });
    expect(r).toMatchObject({ result: 'confirmed', wrote: { field: 'periods', value: ['厦门', '上海'], count: 2 } });
    expect(confirmedRes(u)).toEqual([['厦门', '2014', '2016'], ['上海', '2016', null]]);
    expect(nextAsk(u, { where: 'talk', now: NOW, exclude: others })).toBeNull();

    const v = 'asks-list-no';
    seed(v);
    answerAsk(v, 'Q-P-01', { action: 'deny', where: 'talk', conv: 'tl2', now: NOW });
    expect(nextAsk(v, { where: 'talk', now: NOW, exclude: others })).toBeNull();
    expect(confirmedRes(v)).toEqual([]);

    const w = 'asks-list-typed';
    seed(w);
    recordAsk(w, { q: 'Q-P-01', where: 'talk', result: 'asked', conv: 'tl3' }, NOW);
    // 回复下面那张卡（/asks/pending）带上那几段和这一项的名字（走查时缺了：卡上只剩按钮）
    expect(openChatAsk(w, { conv: 'tl3', lang: 'zh', now: NOW })).toMatchObject({ form: 'list', label: '住过的城', list: [{ display: '厦门 2014–2016' }, { display: '上海 2016 至今' }] });
    expect(takeTypedAnswer(w, { conv: 'tl3', text: '对', lang: 'zh', now: NOW })).toMatchObject({ id: 'Q-P-01', value: '厦门、上海' });
    expect(confirmedRes(w)).toHaveLength(2);
  });

  it('打字答的按题号写（§5.5 第 4 条）：下一轮开头写进去、账上 by typed、模型这一轮拿到「刚记下」；回执 30 分钟；认不准照旧只记接了话', async () => {
    const provide = createContextProvider(t.host, { now: () => NOW });
    const hook = createAfterTurn(t.host, { now: () => NOW });
    const u = 'asks-typed';
    veteran(u);
    const ask = turnOf(u, { conversationId: 'ty1' });
    await probeOf(provide, ask);
    await hook(ask, { status: 'done', text: '恭喜搬家。你现在主要住在哪座城？' }, {});
    expect(openChatAsk(u, { conv: 'ty1', now: NOW })?.id).toBe('Q-B-03');
    expect(notedChatAsk(u, { conv: 'ty1', now: NOW })).toBeNull();
    const reply = turnOf(u, { conversationId: 'ty1', message: { text: '现在住在新加坡' } });
    const b = await probeOf(provide, reply);
    expect(b?.text).toContain('## 刚记下的一项');
    expect(b?.text).toContain('新加坡');
    expect(askLedgerOf(u).entries.at(-1)).toMatchObject({ q: 'Q-B-03', where: 'chat', result: 'answered', by: 'typed', conv: 'ty1' });
    expect(answeredValue(askById('Q-B-03'), api['profile.get'](u), 'zh')).toBe('新加坡');
    expect(openChatAsk(u, { conv: 'ty1', now: NOW })).toBeNull();
    expect(notedChatAsk(u, { conv: 'ty1', lang: 'zh', now: NOW })).toEqual({ id: 'Q-B-03', target: 'period.residence', label: expect.any(String), value: '新加坡' });
    expect(notedChatAsk(u, { conv: 'ty-other', now: NOW })).toBeNull();
    expect(notedChatAsk(u, { conv: 'ty1', now: new Date(NOW.getTime() + 31 * 60_000) })).toBeNull();
    await hook(reply, { status: 'done', text: '记下了。新加坡这几天下雨。' }, {});
    expect(askLedgerOf(u).entries.filter((e) => e.conv === 'ty1').map((e) => e.result)).toEqual(['asked', 'answered']);   // 回合后不再记「接了话」

    // 认不准（两座城）：不写，回合后照旧记「接了话」
    const v = 'asks-typed-unsure';
    veteran(v);
    const ask2 = turnOf(v, { conversationId: 'ty2' });
    await probeOf(provide, ask2);
    await hook(ask2, { status: 'done', text: '恭喜搬家。你现在主要住在哪座城？' }, {});
    const reply2 = turnOf(v, { conversationId: 'ty2', message: { text: '我住在新加坡，周末常回吉隆坡' } });
    expect((await probeOf(provide, reply2))?.text ?? '').not.toContain('刚记下');
    await hook(reply2, { status: 'done', text: '两边跑挺辛苦的。' }, {});
    expect(askLedgerOf(v).entries.filter((e) => e.conv === 'ty2').map((e) => e.result)).toEqual(['asked', 'replied']);
    expect(answeredValue(askById('Q-B-03'), api['profile.get'](v), 'zh')).toBeNull();

    // 暂停记忆：不写
    const w = 'asks-typed-paused';
    veteran(w);
    const ask3 = turnOf(w, { conversationId: 'ty3' });
    await probeOf(provide, ask3);
    await hook(ask3, { status: 'done', text: '恭喜搬家。你现在主要住在哪座城？' }, {});
    t.ports.seed.setSettings(w, { ...Store().getSettings(w), privacy_settings: { pause_memory: true } });
    await probeOf(provide, turnOf(w, { conversationId: 'ty3', message: { text: '现在住在新加坡' } }));
    expect(answeredValue(askById('Q-B-03'), api['profile.get'](w), 'zh')).toBeNull();
  });

  it('卡上认 / 填：写进去、记在那段对话名下，卡就没了；问了以后在别处答过、图鉴补缺的题、暂停记忆：不出卡', async () => {
    // 认一下：旧生日预填出生年
    const u = 'asks-card-confirm';
    api['profile.update'](u, { core_identity: { birthday: '1990-05-12' } });
    recordAsk(u, { q: 'Q-B-02', where: 'chat', result: 'asked', conv: 'c1' }, NOW);
    const card = openChatAsk(u, { conv: 'c1', lang: 'zh', now: NOW });
    expect(card).toMatchObject({ id: 'Q-B-02', form: 'confirm', prefill: { display: '1990' } });
    expect(card.text).toContain('1990');
    expect(card).not.toHaveProperty('options');
    expect(answerAsk(u, 'Q-B-02', { action: 'confirm', where: 'chat', conv: 'c1', now: NOW }).wrote).toEqual({ field: 'birth', value: '1990-05' });
    expect(openChatAsk(u, { conv: 'c1', now: NOW })).toBeNull();
    expect(askLedgerOf(u).entries.at(-1)).toMatchObject({ q: 'Q-B-02', where: 'chat', result: 'confirmed', conv: 'c1' });
    // 自己填（卡上的「改」）
    const w = 'asks-card-answer';
    recordAsk(w, { q: 'Q-B-03', where: 'chat', result: 'asked', conv: 'a1' }, NOW);
    expect(answerAsk(w, 'Q-B-03', { action: 'answer', value: '新加坡', where: 'chat', conv: 'a1', now: NOW }).wrote).toEqual({ field: 'location', value: '新加坡' });
    expect(openChatAsk(w, { conv: 'a1', now: NOW })).toBeNull();
    // 不在对话里答的（空界面、熟悉度卡）不带对话
    answerAsk(w, 'Q-B-04', { action: 'skip', where: 'empty', conv: 'a1', now: NOW });
    expect(askLedgerOf(w).entries.at(-1)).toMatchObject({ q: 'Q-B-04', where: 'empty', result: 'skipped' });
    expect(askLedgerOf(w).entries.at(-1)).not.toHaveProperty('conv');
    // 问了以后你去画像里填了
    const v = 'asks-card-elsewhere';
    recordAsk(v, { q: 'Q-B-03', where: 'chat', result: 'asked', conv: 'e1' }, NOW);
    expect(openChatAsk(v, { conv: 'e1', now: NOW })?.id).toBe('Q-B-03');
    api['profile.update'](v, { core_identity: { location: 'Singapore' } });
    expect(openChatAsk(v, { conv: 'e1', now: NOW })).toBeNull();
    // 图鉴补缺的题没有题库里的问法
    recordAsk(v, { q: 'entity:x:birthday', where: 'chat', result: 'asked', conv: 'g1' }, NOW);
    expect(openChatAsk(v, { conv: 'g1', now: NOW })).toBeNull();
    // 暂停记忆
    const p = 'asks-card-paused';
    recordAsk(p, { q: 'Q-B-03', where: 'chat', result: 'asked', conv: 'p1' }, NOW);
    Store().updateSettings(p, { privacy_settings: { pause_memory: true } });
    expect(openChatAsk(p, { conv: 'p1', now: NOW })).toBeNull();
  });
});

describe('④ 「聊聊」（MEMORY_ASK_V2=on）', () => {
  let t; let prev; let apiOf = null;
  const api = (host) => (apiOf ??= createApi(host.host));
  beforeAll(async () => { prev = process.env.MEMORY_ASK_V2; process.env.MEMORY_ASK_V2 = 'on'; t = await createRealTestHost(); });
  afterAll(() => { unbindHost(); t.cleanup(); if (prev === undefined) delete process.env.MEMORY_ASK_V2; else process.env.MEMORY_ASK_V2 = prev; });
  const turnOf = (userId, conv, text) => ({
    userId, turnId: `turn-${userId}-${Math.random().toString(36).slice(2, 7)}`, conversationId: conv, channel: 'text', lang: 'zh',
    message: { text }, history: [], mode: { memory: 'standard', unattended: false, model: 'standard', turnContext: 'system' },
  });
  const sectionOf = async (provide, turn) => (await provide(turn))?.find((b) => b.block === 'memory.daily_probe')?.text ?? null;
  /** 模型照着那一段问了：回复最后一句就是那一题。 */
  const askedLine = (section) => `好的。${/这一轮的题：「(.+?)」/.exec(section)[1]}`;

  it('卡上答了 / 跳过了上一题再说「下一题」：这一轮告诉模型上一题怎么了，不让它说「先放一边」；打字答的不算（另有「刚记下」）', async () => {
    const provide = createContextProvider(t.host, { now: () => NOW });
    const hook = createAfterTurn(t.host, { now: () => NOW });
    const u = 'talk-card-prev';
    const conv = 'talk-prev-c1';
    let turn = turnOf(u, conv, '和我聊聊我自己吧');
    let sec = await sectionOf(provide, turn);
    await hook(turn, { status: 'done', text: askedLine(sec) }, {});
    let q = askLedgerOf(u).entries.filter((e) => e.where === 'talk' && e.result === 'asked').at(-1).q;
    const value = { 'Q-B-01': 'Alex', 'Q-B-02': '1990', 'Q-B-03': '新加坡', 'Q-B-04': '厦门', 'Q-B-05': '产品经理', 'Q-B-06': 'Mei（妻子）' }[q];
    answerAsk(u, q, { action: 'answer', value, where: 'talk', conv, now: NOW });
    turn = turnOf(u, conv, '下一题');
    sec = await sectionOf(provide, turn);
    expect(sec).toContain('上一题用户已经在卡上答了');
    expect(sec).not.toContain('先用一两句接住');
    await hook(turn, { status: 'done', text: askedLine(sec) }, {});
    q = askLedgerOf(u).entries.filter((e) => e.where === 'talk' && e.result === 'asked').at(-1).q;
    answerAsk(u, q, { action: 'skip', where: 'talk', conv, now: NOW });
    sec = await sectionOf(provide, turnOf(u, conv, '下一题'));
    expect(sec).toContain('上一题用户在卡上跳过了');
  });

  it('最后一题在卡上答了再说「下一题」：收尾那一轮也告诉模型上一题答了（走查时模型说成「先跳过」）', async () => {
    const provide = createContextProvider(t.host, { now: () => NOW });
    const hook = createAfterTurn(t.host, { now: () => NOW });
    const u = 'talk-card-last';
    const conv = 'talk-last-c1';
    api(t)['profile.update'](u, {
      core_identity: {
        location: 'Singapore', profession: '设计师', basics: { call_me: '阿夏', birth: '1990', hometown: '厦门', family: [{ name: '妈妈' }] },
        values: { non_negotiables: ['不拿家人冒险'] }, vision: { north_star: '在海边开一家书店' },
      },
      semantic_memory: { milestone_events: [{ event: '2016 年搬到新加坡' }] },
    });
    let turn = turnOf(u, conv, '和我聊聊我自己吧');
    let sec = await sectionOf(provide, turn);
    expect(sec).toContain('如果把这些年分成几章');
    await hook(turn, { status: 'done', text: askedLine(sec) }, {});
    answerAsk(u, 'Q-M-01', { action: 'answer', value: '厦门读书、新加坡工作', where: 'talk', conv, now: NOW });
    turn = turnOf(u, conv, '下一题');
    sec = await sectionOf(provide, turn);
    expect(sec).toContain('能问的题都问完了');
    expect(sec).toContain('上一题用户已经在卡上答了（记下了：一生的几章＝厦门读书 · 新加坡工作）');
  });

  it('在别的对话里新开了一段「聊聊」：旧对话那张还在等的卡不带「第几题」（账上的数是新那一段的），答题照旧记在聊聊名下', async () => {
    const provide = createContextProvider(t.host, { now: () => NOW });
    const hook = createAfterTurn(t.host, { now: () => NOW });
    const u = 'talk-superseded';
    let turn = turnOf(u, 'talk-old', '和我聊聊我自己吧');
    let sec = await sectionOf(provide, turn);
    await hook(turn, { status: 'done', text: askedLine(sec) }, {});
    expect(openChatAsk(u, { conv: 'talk-old', now: NOW })).toMatchObject({ where: 'talk', step: { k: 1, max: 5 } });
    turn = turnOf(u, 'talk-new', '和我聊聊我自己吧');
    sec = await sectionOf(provide, turn);
    await hook(turn, { status: 'done', text: askedLine(sec) }, {});
    const old = openChatAsk(u, { conv: 'talk-old', now: NOW });
    expect(old).toMatchObject({ where: 'talk' });
    expect(old.step).toBeUndefined();
    expect(openChatAsk(u, { conv: 'talk-new', now: NOW })).toMatchObject({ where: 'talk', step: { k: 1, max: 5 } });
  });

  it('一轮一题、问满 5 题收尾；不占顺带一问的额度、头三段对话也能聊；回执列出问过的每一题现在记成什么', async () => {
    const provide = createContextProvider(t.host, { now: () => NOW });
    const hook = createAfterTurn(t.host, { now: () => NOW });
    const u = 'talk-full';                       // 新人（头三段对话、熟悉度 0）：顺带一问不出，聊聊照样能开
    const conv = 'talk-c1';
    let turn = turnOf(u, conv, '和我聊聊我自己吧');
    let sec = await sectionOf(provide, turn);
    expect(sec).toContain('## 聊聊（用户自己要聊的，这一轮问第 1 题，至多 5 题）');
    expect(sec).toContain('先用一句话答应');
    expect(takePendingDailyProbe(turn)).toMatchObject({ v2: true, talk: 'ask', start: true });
    turn = turnOf(u, conv, '和我聊聊我自己吧');
    sec = await sectionOf(provide, turn);
    await hook(turn, { status: 'done', text: askedLine(sec) }, {});
    expect(activeTalk(askLedgerOf(u), conv, NOW)).toMatchObject({ conv, n: 1 });
    const asked = [];
    for (let k = 2; k <= 5; k++) {
      // 卡上答了上一题（第一题填出生年，其余跳过），再说一句「下一题」
      const last = askLedgerOf(u).entries.filter((e) => e.where === 'talk' && e.result === 'asked').at(-1).q;
      asked.push(last);
      answerAsk(u, last, last === 'Q-B-02' ? { action: 'answer', value: '1990', where: 'talk', conv, now: NOW } : { action: 'skip', where: 'talk', conv, now: NOW });
      turn = turnOf(u, conv, '下一题');
      sec = await sectionOf(provide, turn);
      expect(sec).toContain(`这一轮问第 ${k} 题`);
      expect(sec).not.toContain('先用一句话答应');
      await hook(turn, { status: 'done', text: askedLine(sec) }, {});
    }
    asked.push(askLedgerOf(u).entries.filter((e) => e.where === 'talk' && e.result === 'asked').at(-1).q);
    expect(new Set(asked).size).toBe(5);                                                   // 一段里不重复问
    expect(activeTalk(askLedgerOf(u), conv, NOW)).toMatchObject({ n: 5 });
    // 第 5 题之后你接了一句：这一轮收尾，不再问
    turn = turnOf(u, conv, '这个我想想');
    sec = await sectionOf(provide, turn);
    expect(sec).toContain('## 聊聊收尾（这一轮）');
    expect(sec).toContain('这一段已经问满了');
    await hook(turn, { status: 'done', text: '好，今天就聊到这。' }, {});
    expect(activeTalk(askLedgerOf(u), conv, NOW)).toBeNull();
    // 不占顺带一问的额度：问答账里对话那一种一笔 asked 都没有
    expect(askLedgerOf(u).entries.filter((e) => e.where === 'chat' && e.result === 'asked')).toEqual([]);
    // 回执：问过的 5 题、记下了什么
    const sum = talkSummary(u, { conv, lang: 'zh', now: NOW });
    expect(sum).toMatchObject({ n: 5, max: 5, done: true });
    expect(sum.items.map((x) => x.id)).toEqual(asked);
    const birth = sum.items.find((x) => x.id === 'Q-B-02');
    if (birth) expect(birth).toMatchObject({ label: '出生', value: '1990' });
    expect(sum.items.filter((x) => x.id !== 'Q-B-02').every((x) => x.value === null)).toBe(true);
    expect(talkSummary(u, { conv: 'other', now: NOW })).toBeNull();
    expect(talkSummary(u, { conv, now: new Date(NOW.getTime() + 2 * DAY) })).toBeNull();   // 收尾一天以后不再摆
    // 卡上在聊聊里答的记回 talk、收尾了那一题；只有第 5 题（卡上没答、你接的话不相干）记一笔没接话
    expect(askLedgerOf(u).entries.filter((e) => e.where === 'talk' && e.result === 'ignored').map((e) => e.q)).toEqual([asked[4]]);
  });

  it('说「先到这」「别问了」就收尾（「别问了」在聊聊里只停这一段，不关对话里顺带问）；心情不好这一轮先不问；没题可问直接说', async () => {
    const provide = createContextProvider(t.host, { now: () => NOW });
    const hook = createAfterTurn(t.host, { now: () => NOW });
    const u = 'talk-stop';
    const start = turnOf(u, 's1', '和我聊聊我自己吧');
    const sec = await sectionOf(provide, start);
    await hook(start, { status: 'done', text: askedLine(sec) }, {});
    const sad = turnOf(u, 's1', '唉，今天好累');
    expect(await sectionOf(provide, sad)).toContain('## 聊聊先放一放（这一轮）');
    expect(takePendingDailyProbe(sad)).toBeNull();
    const stop = turnOf(u, 's1', '别问了');
    expect(await sectionOf(provide, stop)).toContain('用户说先到这');
    await hook(stop, { status: 'done', text: '好。' }, {});
    expect(activeTalk(askLedgerOf(u), 's1', NOW)).toBeNull();
    expect(Store().getSettings(u)?.memory_settings?.ask_in_chat).not.toBe(false);
    expect(askLedgerOf(u).entries.map((e) => e.result)).not.toContain('stopped');
    // 收尾以后同一段对话再说话：回到普通对话（新人，顺带一问也不出）
    expect(await sectionOf(provide, turnOf(u, 's1', '对了，明天天气怎么样'))).toBeNull();
    // 能问的都答过了：照实说，不编题
    const v = 'talk-empty';
    api(t)['profile.update'](v, {
      core_identity: {
        location: 'Singapore', profession: '设计师', basics: { call_me: '阿夏', birth: '1990', hometown: '厦门', family: [{ name: '妈妈' }] },
        values: { non_negotiables: ['不拿家人冒险'] }, vision: { north_star: '在海边开一家书店' },
      },
      semantic_memory: { milestone_events: [{ event: '2016 年搬到新加坡' }] },
    });
    answerAsk(v, 'Q-M-01', { action: 'answer', value: '厦门那几年、新加坡这几年', where: 'card', now: NOW });
    const e = turnOf(v, 'e1', '和我聊聊我自己吧');
    expect(await sectionOf(provide, e)).toContain('能问的这几项他都已经答过了');
    expect(takePendingDailyProbe(e)).toBeNull();
  });

  it('从空界面那道题点进来：先问那一题；卡上在聊聊里答，回复下面的小卡带「第几题」', async () => {
    const provide = createContextProvider(t.host, { now: () => NOW });
    const hook = createAfterTurn(t.host, { now: () => NOW });
    const u = 'talk-named';
    const turn = turnOf(u, 'n1', '我想补全画像，就从这个问题开始问我吧：你现在主要住在哪座城？');
    const sec = await sectionOf(provide, turn);
    expect(sec).toContain('「你现在主要住在哪座城？」');
    await hook(turn, { status: 'done', text: '好，我们一次聊一件。你现在主要住在哪座城？' }, {});
    expect(openChatAsk(u, { conv: 'n1', lang: 'zh', now: NOW })).toMatchObject({ id: 'Q-B-03', where: 'talk', step: { k: 1, max: 5 } });
    answerAsk(u, 'Q-B-03', { action: 'answer', value: '新加坡', where: 'talk', conv: 'n1', now: NOW });
    expect(openChatAsk(u, { conv: 'n1', now: NOW })).toBeNull();
    expect(talkSummary(u, { conv: 'n1', lang: 'zh', now: NOW })).toMatchObject({ n: 1, done: false, items: [{ id: 'Q-B-03', label: '现居', value: '新加坡' }] });
  });

  it('从熟悉度卡的「2009–2012 年空着」点进来：第一题就问那一段；那一段不是还开着的空白就照常挑', async () => {
    const provide = createContextProvider(t.host, { now: () => NOW });
    const u = 'talk-gap';
    savePeriod(u, { kind: 'school', label: '厦大', start: '2004', end: '2008' });
    savePeriod(u, { kind: 'work', label: '一家设计公司', start: '2013' });
    const sec = await sectionOf(provide, turnOf(u, 'g1', '和我聊聊 2009–2012 那几年吧'));
    expect(sec).toContain('「2009–2012 这几年几乎没有留下记录。这几年你在哪里、在做什么？」');
    const en = await sectionOf(provide, { ...turnOf(u, 'g2', "Let's talk about my 2009–2012 years"), lang: 'en' });
    expect(en).toContain('Your records from 2009–2012 are almost empty.');
    const other = await sectionOf(provide, turnOf(u, 'g3', '和我聊聊 1995–1998 那几年吧'));
    expect(other).toContain('这一轮的题：');
    expect(other).not.toContain('1995–1998');
  });

  it('深度档 3 在卡上能直接答：底线接在后面、五年后写进北极星、转折记成一件大事', () => {
    const u = 'talk-deep';
    expect(answerAsk(u, 'Q-M-03', { action: 'answer', value: '不拿家人冒险', where: 'talk', conv: 'd1', now: NOW }).wrote).toEqual({ field: 'non_negotiables', value: '不拿家人冒险' });
    expect(answerAsk(u, 'Q-M-04', { action: 'answer', value: '在海边开一家书店', where: 'talk', conv: 'd1', now: NOW }).wrote).toEqual({ field: 'north_star', value: '在海边开一家书店' });
    expect(answerAsk(u, 'Q-M-02', { action: 'answer', value: '2016 年辞职搬到新加坡', where: 'talk', conv: 'd1', now: NOW }).wrote).toEqual({ field: 'turning_point', value: '2016 年辞职搬到新加坡' });
    const p = api(t)['profile.get'](u);
    expect(p.core_identity.values.non_negotiables).toEqual(['不拿家人冒险']);
    expect(p.core_identity.vision.north_star).toBe('在海边开一家书店');
    expect(p.semantic_memory.milestone_events.at(-1)).toMatchObject({ event: '2016 年辞职搬到新加坡', tags: ['self_answered', 'turning_point'] });
  });
});


describe('⑤ GET /v1/memory/overview 带 life_gap（§6 第 4 条，MEMORY_ASK_V2=on；没有就不落键）', () => {
  let t; let routes; let api; let prev;
  beforeAll(async () => { prev = process.env.MEMORY_ASK_V2; process.env.MEMORY_ASK_V2 = 'on'; t = await createRealTestHost(); routes = createRoutes(t.host); api = createApi(t.host); });
  afterAll(() => { unbindHost(); t?.cleanup(); if (prev === undefined) delete process.env.MEMORY_ASK_V2; else process.env.MEMORY_ASK_V2 = prev; });
  const overview = async (userId) => {
    const path = '/v1/memory/overview?window=30';
    const r = routes.find((x) => x.method === 'GET' && x.path === '/v1/memory/overview');
    let out = '';
    const req = Object.assign(Readable.from([]), { method: 'GET', url: path, headers: {} });
    const res = { req, writeHead() {}, setHeader() {}, end(x) { out += x ?? ''; }, write(x) { out += x; } };
    await r.handler(req, res, { u: new URL(path, 'http://local'), params: {}, user: { id: userId, email: `${userId}@example.com` } });
    return JSON.parse(out);
  };

  it('「懂你」以前不带；填到「懂你」以后给一生里最该补的那一段；答了那一段就不带', async () => {
    const u = 'overview-gap';
    savePeriod(u, { kind: 'school', label: '厦大', start: '2004', end: '2008' });
    savePeriod(u, { kind: 'work', label: '一家设计公司', start: '2013' });
    let o = await overview(u);
    expect(o.stats.core_slots.percent).toBeLessThan(85);
    expect('life_gap' in o).toBe(false);
    api['profile.update'](u, {
      core_identity: {
        name: 'Alex', profession: '设计师', basics: { birth: '1986' }, values: { top_priorities: ['家人'], non_negotiables: ['不拿家人冒险'] },
        key_relationships: [{ name: 'Mei', relation: '妻子' }], vision: { north_star: '在海边开一家书店' }, preferences: { communication_style: '直接' },
      },
      semantic_memory: { milestone_events: [{ event: '2013 年进了一家设计公司' }], dimensions: { career: { summary: '做设计十年' } } },
    });
    o = await overview(u);
    expect(o.stats.core_slots.percent).toBeGreaterThanOrEqual(85);
    expect(o.life_gap).toEqual({ from: 2009, to: 2012 });
    answerAsk(u, 'Q-P-03@2009-2012', { action: 'answer', value: '在北京读研', where: 'card', lang: 'zh', now: new Date() });
    expect('life_gap' in (await overview(u))).toBe(false);
  });
});
