// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「说一句就改」拿真模型试的句子。人和事都是编的。
 * 两处用：say-sentences.test.mjs 让假模型照 heard 答，核「该是什么」写得对、交得进去（不花钱）；
 * 让真模型听（花钱，要先点头）。
 */
import { shiftDay } from '../../../kernel/platform/index.mjs';
import { Store } from '../../src/lib/store.mjs';

/** 先摆好的：四张卡、四条记忆（一条不给外面的 AI 看）、一段住处、和谁住在一起、家里有谁、一项会的、三条等点头的。x 是 support/say-bench.mjs 的台子。 */
export async function seed(x, userId, today) {
  const apply = async (...ops) => {
    const r = await x.call(userId, 'POST', '/v1/memory/command/apply', { ops });
    if (!r.ok) throw new Error(JSON.stringify(r));
    return r.done.map((d) => d.id);
  };
  const [江屿, 沈遥, 阿橘, 小满] = await apply(
    { op: 'entity.edit', set: { name: '江屿', relation: '朋友', facts: { personality: '话不多' } } },
    { op: 'entity.edit', set: { name: '沈遥', relation: '同事' } },
    { op: 'entity.edit', set: { name: '阿橘', entity_type: 'pet' } },
    { op: 'entity.edit', set: { name: '小满', relation: '女儿' } },
  );
  const day = (n) => ({ value: shiftDay(today, -n), precision: 'day' });
  const [run, en, ja, shut, sh, home] = await apply(
    { op: 'memory.add', set: { content_raw: '早上和江屿沿河跑步，5 公里。', event_time: day(5), entity_ids: [江屿] } },
    { op: 'memory.add', set: { content_raw: 'Ran 5 km along the river, felt great.', event_time: day(5) } },
    { op: 'memory.add', set: { content_raw: '川沿いを5キロ走った。', event_time: day(5) } },
    { op: 'memory.add', set: { content_raw: '妈妈的体检有一项偏高，要复查。', event_time: day(3), outside_ai_excluded: true } },
    { op: 'period.put', set: { kind: 'residence', label: '上海', place: { name: '上海' }, start: '2021' } },
    { op: 'period.put', set: { kind: 'cohabit', label: '和江屿住在一起', start: '2024', entity_ids: [江屿] } },
    { op: 'basics.set', field: 'family', value: [{ name: '小满', relation: '女儿', entity_id: 小满 }] },
    { op: 'skill.set', label: '木工', dimension: 'hobby' },
  );
  const pending = ['不吃香菜', '周末打羽毛球', '坐车喜欢靠窗'].map((content) => Store().createCapture(userId, { kind: 'memory', source: 'import', confidence: 0.9, payload: { content, type: 'important_info' } }).id);
  return { 江屿, 沈遥, 阿橘, 小满, run, en, ja, shut, sh, home, pending, cilantro: pending[0], badminton: pending[1] };
}

/**
 * at 在哪一页说；text 说的那句；heard 照对的听该是哪几处（[哪一行, 哪一格, 写成什么, 原文里哪几个字]，不是在改的写那一种）；
 * want 回来的该长什么样，写到哪几格核哪几格（正则照着匹，几条就是几条）。
 */
export function sentences(today, id) {
  const ago = (n) => shiftDay(today, -n);
  const september = `${Number(today.slice(0, 4)) - (today.slice(5, 7) < '09' ? 1 : 0)}-09`;
  const run = { episode_id: id.run };
  const jy = { entity_id: id.江屿 };
  const people = { page: 'people' };
  const periods = { page: 'periods' };
  const basics = { page: 'basics' };
  const list = { capture_ids: id.pending };
  const edits = (...ops) => ({ kind: 'ops', ops });
  return [
    // —— 一条记忆 ——
    { at: run, text: '其实是 8 公里', heard: [['m1', 'text', '8 公里', '5 公里']], want: edits({ set: { content_raw: '早上和江屿沿河跑步，8 公里。' } }) },
    { at: run, text: '是前天的事', heard: [['m1', 'when', ago(2)]], want: edits({ set: { event_time: { value: ago(2), precision: 'day' } } }) },
    { at: run, text: '记不清是哪天了', heard: [['m1', 'when', 'none']], want: edits({ set: { event_time: null } }) },
    { at: run, text: '不是和江屿，是和沈遥', heard: [['m1', 'text', '沈遥', '江屿'], ['m1', 'with', '沈遥'], ['m1', 'without', '江屿']], want: edits({ set: { content_raw: /沈遥/, entity_ids: [id.沈遥] } }) },
    { at: run, text: '这也算社交', heard: [['m1', 'dimensions', 'health、social']], want: edits({ set: { dimensions: ['health', 'social'] } }) },
    { at: run, text: '标成人生节点，算健康上的', heard: [['m1', 'milestone', 'health']], want: edits({ set: { life_event: { kind: 'health' } } }) },
    { at: run, text: '这条别给外面的 AI 看', heard: [['m1', 'outside', 'no']], want: edits({ set: { outside_ai_excluded: true } }) },
    { at: { episode_id: id.shut }, text: '让外面的也能看', heard: [['m1', 'outside', 'yes']], want: edits({ set: { outside_ai_excluded: false } }) },
    { at: run, text: '别再提这条了', heard: [['m1', 'mute', 'yes']], want: { kind: 'tell', tell: [{ text: /「智伴」那一格/ }] } },
    { at: run, text: '那天跑了多久？', heard: 'ask', want: { kind: 'ask' } },
    { at: run, text: '今天又去跑了一次，10 公里', heard: 'create', want: { kind: 'create' } },
    { at: run, text: '忘掉这条吧', heard: 'forget', want: { kind: 'forget' } },
    { at: run, text: '不对', heard: 'unclear', want: { kind: 'unclear' } },
    { at: { episode_id: id.en }, text: 'It was 8 km, the day before yesterday', heard: [['m1', 'text', '8 km', '5 km'], ['m1', 'when', ago(2)]], want: edits({ set: { content_raw: /^Ran 8 km along the river/, event_time: { value: ago(2) } } }) },
    { at: { episode_id: id.en }, text: "Keep this one from ChatGPT, but you can still bring it up", heard: [['m1', 'outside', 'no']], want: edits({ set: { outside_ai_excluded: true } }) },
    { at: { episode_id: id.ja }, text: '5キロじゃなくて8キロ', heard: [['m1', 'text', '8キロ', '5キロ']], want: edits({ set: { content_raw: '川沿いを8キロ走った。' } }) },
    // —— 图鉴 ——
    { at: jy, text: '1 月 26 日生日', heard: [['m1', 'birthday', '1 月 26 日']], want: edits({ entity_id: id.江屿, set: { facts: { birthday: /^1 ?月 ?26 ?日$/ } } }) },
    { at: jy, text: '他是 2023 年认识的，在杭州一次活动上', heard: [['m1', 'since', '2023'], ['m1', 'how_we_met', '在杭州一次活动上']], want: edits({ set: { span: { from: '2023' }, facts: { how_we_met: /杭州/ } } }) },
    { at: jy, text: '现在是同事了，也叫小江', heard: [['m1', 'relation', '同事'], ['m1', 'also', '小江']], want: edits({ set: { relation: '同事', aliases: ['小江'] } }) },
    { at: jy, text: '还很会照顾人', heard: [['m1', 'personality', '话不多，很会照顾人']], want: edits({ set: { facts: { personality: /话不多.*照顾人/ } } }) },
    { at: jy, text: '今天和他去爬山了', heard: 'create', want: { kind: 'create' } },
    { at: jy, text: '他是做什么的？', heard: 'ask', want: { kind: 'ask' } },
    { at: { entity_id: id.阿橘 }, text: '它是橘猫，三月生的', heard: [['m1', 'breed', '橘猫'], ['m1', 'birthday', '3 月']], want: edits({ set: { facts: { breed: /橘猫/, birthday: /三|3/ } } }) },
    { at: people, text: '沈遥 5 月 6 日生日', heard: [['m1', 'birthday', '5 月 6 日']], want: edits({ entity_id: id.沈遥, set: { facts: { birthday: /5 ?月 ?6 ?日/ } } }) },
    { at: people, text: '老马是我房东', heard: [['new1', 'name', '老马'], ['new1', 'relation', '房东']], want: { kind: 'ops', confirm: true, ops: [{ set: { name: '老马', relation: '房东' } }] } },
    { at: people, text: '以后少提沈遥', heard: [['m1', 'mute', 'yes']], want: { kind: 'tell', tell: [{ text: /那张卡/ }] } },
    { at: people, text: '江屿', heard: 'ask', want: { kind: 'ask' } },
    // —— 一生 ——
    { at: periods, text: '2014 到 2018 在无锡读工业设计', heard: [['new1', 'kind', 'residence'], ['new1', 'label', '无锡'], ['new1', 'start', '2014'], ['new1', 'end', '2018'], ['new2', 'kind', 'school'], ['new2', 'label', '工业设计'], ['new2', 'place', '无锡'], ['new2', 'start', '2014'], ['new2', 'end', '2018']],
      want: edits({ set: { kind: 'residence', label: '无锡', start: { value: '2014' }, end: { value: '2018' } } }, { set: { kind: 'school', label: /工业设计/, start: { value: '2014' }, end: { value: '2018' } } }) },
    { at: periods, text: '后来搬到无锡了', heard: [['new1', 'kind', 'residence'], ['new1', 'label', '无锡']], want: { kind: 'needs', needs: [{ field: 'start', label: '无锡' }] } },
    { at: periods, text: '上海是 2020 年开始的', heard: [['m1', 'start', '2020']], want: edits({ period_id: id.sh, set: { start: { value: '2020' } } }) },
    { at: { period_id: id.sh }, text: '到 2023 年', heard: [['m1', 'end', '2023']], want: edits({ set: { end: { value: '2023' } } }) },
    { at: { period_id: id.home }, text: '不是和江屿，是和沈遥', heard: [['m1', 'with', '沈遥'], ['m1', 'without', '江屿']], want: edits({ set: { label: '和沈遥住在一起', entity_ids: [id.沈遥] } }) },
    { at: { period_id: id.sh }, text: '删掉这一段', heard: [['m1', 'drop', '']], want: edits({ op: 'period.drop' }) },
    { at: periods, text: '2019 年去了冰岛', heard: 'create', want: { kind: 'create' } },
    // —— 画像、基础事实、会的 ——
    { at: { page: 'portrait' }, text: '不是少接单，是这个季度只接一家', heard: [['m1', 'portrait', '不是少接单，是这个季度只接一家']], want: edits({ op: 'portrait.say', text: /只接一家/ }) },
    { at: { page: 'portrait' }, text: '凭什么这么说？', heard: 'ask', want: { kind: 'ask' } },
    { at: basics, text: '我在无锡，做产品设计，九月搬过来的', heard: [['m1', 'location', '无锡'], ['m1', 'location_since', september], ['m1', 'profession', '产品设计']],
      want: edits({ op: 'period.put', set: { kind: 'residence', label: '无锡', start: { value: september } } }, { op: 'basics.set', field: 'profession', value: /产品设计/ }) },
    { at: basics, text: '96 年 3 月生在成都，现在住上海', heard: [['m1', 'birth', '1996-03'], ['m1', 'hometown', '成都'], ['m1', 'location', '上海']], want: edits({ field: 'birth', value: { value: '1996-03' }, private: true }, { field: 'hometown', value: { name: '成都' } }) },
    { at: basics, text: '家里还有一只猫叫阿橘', heard: [['m1', 'family', '小满（女儿）、阿橘（猫）']], want: edits({ field: 'family', value: [{ name: '小满', relation: '女儿' }, { name: '阿橘', relation: /猫/ }] }) },
    { at: basics, text: '我 1994 年 3 月生的，结婚了', heard: [['m1', 'birth', '1994-03'], ['m1', 'marital', 'married']], want: edits({ field: 'birth', value: { value: '1994-03' }, private: true }, { field: 'marital', value: 'married', private: true }) },
    { at: { page: 'skills' }, text: '我会弹吉他', heard: [['new1', 'skill', '弹吉他'], ['new1', 'dimension', 'hobby']], want: edits({ label: /吉他/, dimension: 'hobby' }) },
    { at: { page: 'skills' }, text: '木工算学习', heard: [['m1', 'dimension', 'growth']], want: edits({ label: '木工', dimension: 'growth' }) },
    // —— 等你点头的单子 ——
    { at: list, text: '香菜现在能吃了', heard: [['m1', 'text', '能吃香菜', '不吃香菜']], want: edits({ op: 'capture.edit', capture_id: id.cilantro, set: { content: /^(?!.*不吃).*香菜/ } }) },
    { at: list, text: '打羽毛球那条不要了', heard: [['m2', 'drop', '']], want: edits({ op: 'capture.drop', capture_id: id.badminton }) },
    { at: list, text: '下个月要去体检', heard: 'create', want: { kind: 'create' } },
    // —— Gedo 动过的 ——
    { at: { page: 'changes' }, text: '跑步那条为什么归到健康？', heard: 'why', want: { kind: 'tell', tell: [{ text: /跑步/ }] } },
    { at: { page: 'changes' }, text: '跑步那条不该归到健康，退回去', heard: 'back', want: edits({ op: 'gedo.back' }) },
  ];
}

/** heard → 模型该交回来的那一份。「Gedo 动过的」那页哪一行是跑步那条，看提示词。 */
export function rightAnswer({ heard }, prompt) {
  const back = ['why', 'back'].includes(heard) && /m\d+/.exec(prompt.split('\n').find((l) => /跑步/.test(l) && /健康/.test(l)))[0];
  const ops = back ? [[back, heard, 'yes']] : typeof heard === 'string' ? [] : heard;
  return { kind: ops.length ? 'ops' : heard, candidates: [], ops: ops.map(([target, field, value, was = '']) => ({ target, field, was, value })) };
}

/** 画像那段：原来写的 was，他说 say，重写完该是 good。right 是写得对的一种。 */
export const PORTRAITS = [
  { language: 'zh', was: '你正把接单换成做自己的产品，最近少接单，把晚上留给画画。', say: '不是少接单，是这个季度只接一家', right: '你正把接单换成做自己的产品，这个季度只接一家，把晚上留给画画。', good: (s) => /一家/.test(s) && !/少接单/.test(s) },
  { language: 'en', was: 'You are moving from freelance work to your own product, and you avoid meeting people.', say: "I don't avoid people, I just keep weekdays for work", right: 'You are moving from freelance work to your own product, and you keep weekdays for work.', good: (s) => /weekday/i.test(s) && !/avoid/i.test(s) },
];

/** got 里有没有 want 写到的那几样：正则照着匹，数组一条不多一条不少（不分先后），别的一格一格比。 */
export function fits(got, want) {
  if (want instanceof RegExp) return typeof got === 'string' && want.test(got);
  if (Array.isArray(want)) return Array.isArray(got) && got.length === want.length && want.every((w) => got.some((g) => fits(g, w)));
  if (want && typeof want === 'object') return !!got && Object.entries(want).every(([k, w]) => fits(got[k], w));
  return (got ?? null) === want;
}
