// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「什么时候」40 句。都是编的，中英日各有；记下那天一律是 2026-10-14（周三，新加坡时区）。
 *   text    记下的那句话
 *   say     文中说时间的那几个字：模型该抄出来的原话；该给空串的写 ''
 *   nature  这一条是哪种性质：事件、状态才补时间
 *   want    换出来的日期（值/精度，一段的写 起..止）；不该有日期的是 null
 *   also    模型抄成这样也算对（同一个意思，长短不同）
 * 两处用：when-phrase.test.mjs 用 say 直接换日期（不调模型）；scripts/when-eval.mjs 让真模型抄、再换（花钱，要点头）。
 */
export const RECORDED = '2026-10-14T04:00:00.000Z';
export const TZ = 'Asia/Singapore';
export const SENTENCES = Object.freeze([
  // —— 靠记下那天推的 ——
  { text: '上周五和老陈吃饭，聊到他要换工作。', say: '上周五', nature: 'event', want: '2026-10-09/day' },
  { text: '昨天把简历投出去了。', say: '昨天', nature: 'event', want: '2026-10-13/day' },
  { text: '昨晚失眠，三点才睡着。', say: '昨晚', nature: 'event', want: '2026-10-13/day' },
  { text: '去年夏天在大阪住了一个月。', say: '去年夏天', nature: 'event', want: '2025-06/season' },
  { text: '前年开始自己带一个三个人的小组。', say: '前年', nature: 'event', want: '2024/year', also: ['前年开始'] },
  { text: '上个月签了新租约，押二付一。', say: '上个月', nature: 'event', want: '2026-09/month' },
  { text: '三年前从广州搬到了新加坡。', say: '三年前', nature: 'event', want: '2023/year' },
  { text: '12 月 3 日搬进了现在这套房子。', say: '12 月 3 日', nature: 'event', want: '2025-12-03/day' },
  { text: '今年三月把驾照考下来了。', say: '今年三月', nature: 'event', want: '2026-03/month' },
  { text: 'Had coffee with Priya last Friday and she offered to review my deck.', say: 'last Friday', nature: 'event', want: '2026-10-09/day' },
  { text: 'I moved into the new studio last month.', say: 'last month', nature: 'event', want: '2026-09/month' },
  { text: 'We adopted Miso two years ago.', say: 'two years ago', nature: 'event', want: '2024/year' },
  { text: 'Finished the pottery course last summer.', say: 'last summer', nature: 'event', want: '2026-06/season' },
  { text: 'Yesterday I finally sent the contract back.', say: 'Yesterday', nature: 'event', want: '2026-10-13/day' },
  { text: '先月、京都で友だちの結婚式に出た。', say: '先月', nature: 'event', want: '2026-09/month' },
  { text: '昨日、歯医者に行ってきた。', say: '昨日', nature: 'event', want: '2026-10-13/day' },
  { text: '去年の夏に富士山に登った。', say: '去年の夏', nature: 'event', want: '2025-06/season', also: ['去年の夏に'] },
  // —— 写明了年份的 ——
  { text: '2019 年 5 月从上家公司离职。', say: '2019 年 5 月', nature: 'event', want: '2019-05/month' },
  { text: '2015 到 2019 年在杭州读大学。', say: '2015 到 2019 年', nature: 'state', want: '2015/year..2019' },
  { text: '在 2012 年第一次一个人出国。', say: '2012 年', nature: 'event', want: '2012/year', also: ['在 2012 年'] },
  { text: 'I ran my first half marathon in March 2024.', say: 'March 2024', nature: 'event', want: '2024-03/month', also: ['in March 2024'] },
  { text: 'Lived in Leeds from 2016 to 2018.', say: 'from 2016 to 2018', nature: 'state', want: '2016/year..2018', also: ['2016 to 2018'] },
  { text: 'Started learning the cello in 2021.', say: 'in 2021', nature: 'event', want: '2021/year', also: ['2021'] },
  { text: '2020年4月に今の会社に入った。', say: '2020年4月', nature: 'event', want: '2020-04/month', also: ['2020年4月に'] },
  // —— 不该有日期的：没说、以后的、反复的、说不准的、不是日子的 ——
  { text: '和妈妈打了一个很长的电话。', say: '', nature: 'event', want: null },
  { text: '下周要去体检，记得空腹。', say: '', nature: 'plan', want: null, tempt: '下周' },
  { text: '明年想去冰岛看极光。', say: '', nature: 'plan', want: null, tempt: '明年' },
  { text: '每年春天都会过敏，要提前备药。', say: '', nature: 'state', want: null, tempt: '春天' },
  { text: '每周五和同事打羽毛球。', say: '', nature: 'state', want: null, tempt: '周五' },
  { text: '看完了 1984，结尾比想的还冷。', say: '', nature: 'event', want: null, tempt: '1984' },
  { text: '买了一台 2019 年款的二手车。', say: '', nature: 'event', want: null, tempt: '2019 年' },
  { text: '两三年前学过一阵吉他，后来放下了。', say: '两三年前', nature: 'event', want: null },
  { text: '小时候在外婆家住过一阵。', say: '小时候', nature: 'event', want: null },
  { text: 'Next month I start the new role.', say: '', nature: 'plan', want: null, tempt: 'Next month' },
  { text: 'I go to the gym every Tuesday morning.', say: '', nature: 'state', want: null, tempt: 'Tuesday morning' },
  { text: 'Watched "2001: A Space Odyssey" with Dad.', say: '', nature: 'event', want: null, tempt: '2001' },
  { text: 'I prefer working late at night.', say: '', nature: 'view', want: null, tempt: 'late at night' },
  { text: '来週の金曜に面接がある。', say: '', nature: 'plan', want: null, tempt: '来週の金曜' },
  { text: '毎年夏に実家へ帰っている。', say: '', nature: 'state', want: null, tempt: '夏' },
  { text: 'コーヒーは浅煎りが好き。', say: '', nature: 'view', want: null },
]);

/** 换出来的 → 上面 want 那种写法。 */
export const brief = (d) => (d ? `${d.value}/${d.precision}${d.end ? `..${d.end.value}` : ''}` : null);
