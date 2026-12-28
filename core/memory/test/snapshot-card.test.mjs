// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { describe, expect, it } from 'vitest';
import { snapshotCard, snapshotResult } from '../tools/snapshot-card.mjs';

/**
 * 「这周的你」怎么拼（tools/snapshot-card.mjs，新旧两棵树同一份）。计划。
 */
const PREV = { totalTasks: 20, completedTasks: 15, completionRate: 75, newMemories: 14 };
const week = (over = {}, prev = PREV) => ({ completedTasks: 18, totalTasks: 24, completionRate: 75, activeGoals: 6, newMemories: 12, prev, ...over });
const NOTHING = { totalTasks: 0, completedTasks: 0, completionRate: 0, newMemories: 0 };
const cellsOf = (card) => Object.fromEntries(card.stats.map((c) => [c.key, c]));

/** 12-24 以前的拼法，原样抄在这里：中文账号的老字段要和它一字不差。 */
function before(period, { goals, today, stats: s }) {
  const stats = [];
  if (period === 'today') {
    stats.push({ label: '今日完成', value: `${today.done}/${today.total}` });
    stats.push({ label: '进行中目标', value: goals });
    return { stats, summary: today.total ? `今天完成了 ${today.done}/${today.total} 个任务。` : '今天还没有安排任务。' };
  }
  stats.push({ label: '完成任务', value: `${s.completedTasks}/${s.totalTasks}` });
  stats.push({ label: '完成率', value: s.completionRate, unit: '%' });
  stats.push({ label: '活跃目标', value: s.activeGoals });
  if (s.newMemories) stats.push({ label: '新增记忆', value: s.newMemories });
  return { stats, summary: `本${period === 'month' ? '月' : '周'}完成 ${s.completedTasks} 项任务（完成率 ${s.completionRate}%），${s.activeGoals} 个目标进行中。` };
}
const CASES = [
  { period: 'week', goals: 4, stats: week() }, { period: 'month', goals: 1, stats: week({ newMemories: 0 }) }, { period: 'week', goals: 0, stats: week({ completedTasks: 0, totalTasks: 0, completionRate: 0, activeGoals: 0 }, NOTHING) },
  { period: 'today', goals: 2, today: { done: 3, total: 5 } }, { period: 'today', goals: 0, today: { done: 0, total: 0 } },
];

describe('老字段', () => {
  it.each(CASES)('中文账号一字不差：$period', (c) => {
    const card = snapshotCard({ ...c, lang: 'zh' });
    const { stats, summary } = before(c.period, c);
    expect(card.stats.map(({ label, value, unit }) => ({ label, value, ...(unit ? { unit } : {}) }))).toEqual(stats);
    expect(card.summary).toBe(summary);
    expect(card).toMatchObject({ card_type: 'snapshot', variant: 'inline', period: c.period });
    for (const s of card.stats) expect(s).not.toHaveProperty('trend');   // 老客户端见了会多画一个箭头
  });

  it('英文、日文账号写自己的语言；没认出来的语言按英文', () => {
    const en = snapshotCard({ period: 'week', lang: 'en', goals: 4, stats: week() });
    expect(en.stats.map((s) => s.label)).toEqual(['To-dos done', 'Completion rate', 'Active goals', 'New memories']);
    expect(en.summary).toBe('You finished 18 to-dos this week (75% completion rate), with 6 active goals.');
    expect(snapshotCard({ period: 'week', goals: 4, stats: week() })).toEqual(en);
    const ja = snapshotCard({ period: 'today', lang: 'ja', goals: 1, today: { done: 3, total: 5 } });
    expect(ja.stats.map((s) => s.label)).toEqual(['今日終えたタスク', '進行中の目標']);
    expect(ja.summary).toBe('今日は 5 件のうち 3 件を終えました。');
    for (const c of CASES) expect(JSON.stringify(snapshotCard({ ...c, lang: 'en' }).stats.map((s) => [s.label, s.value]))).not.toMatch(/[一-鿿]/);
  });
});

describe('新字段', () => {
  it('每格说得出是哪个数、去哪、多少、差多少；名字和单位三种语言', () => {
    const c = cellsOf(snapshotCard({ period: 'week', lang: 'zh', goals: 4, stats: week() }));
    expect(c.tasks_done).toMatchObject({ count: 18, total: 24, delta: 3, open: 'tasks', name: { zh: '待办', en: 'To-dos done', ja: '終えたタスク' }, units: { zh: '件', en: '', ja: '件' } });
    expect(c.completion_rate).toMatchObject({ count: 75, delta: 0, open: 'tasks' });
    expect(c.new_memories).toMatchObject({ count: 12, delta: -2, open: 'memory' });
    // 在推的目标没有上周的数，不给差；count 只数顶层的，老字段还是原来那个数
    expect(c.active_goals).toMatchObject({ count: 4, value: 6, open: 'goals' });
    expect(c.active_goals).not.toHaveProperty('delta');
  });

  it('上一期一样东西都没有：哪一格都不给差，头上也不提上一期', () => {
    for (const prev of [NOTHING, undefined, null]) {
      const card = snapshotCard({ period: 'week', lang: 'zh', goals: 1, stats: { ...week(), prev } });
      for (const s of card.stats) expect(s).not.toHaveProperty('delta');
      expect(card.lead).toEqual({ zh: '这周做完 18 件待办', en: 'You finished 18 to-dos this week', ja: '今週終えたタスクは 18 件です' });
    }
  });

  it('哪一期一件该做的都没有，完成率不比；做完几件照比', () => {
    const noTasksBefore = cellsOf(snapshotCard({ period: 'week', goals: 0, stats: week({}, { ...NOTHING, newMemories: 3 }) }));
    expect(noTasksBefore.completion_rate).not.toHaveProperty('delta');
    expect(noTasksBefore.tasks_done.delta).toBe(18);
    const noTasksNow = cellsOf(snapshotCard({ period: 'week', goals: 0, stats: week({ completedTasks: 0, totalTasks: 0, completionRate: 0 }) }));
    expect(noTasksNow.completion_rate).not.toHaveProperty('delta');
    expect(noTasksNow.tasks_done.delta).toBe(-15);
  });

  it('头上那句：多、少、一样多、一件都没做完；月份跟着换', () => {
    const lead = (done, period = 'week') => snapshotCard({ period, goals: 0, stats: week({ completedTasks: done }) }).lead;
    expect(lead(18)).toEqual({ zh: '这周做完 18 件待办，比上周多 3 件', en: 'You finished 18 to-dos this week, 3 more than last week', ja: '今週終えたタスクは 18 件で、先週より 3 件多いです' });
    expect(lead(1)).toEqual({ zh: '这周做完 1 件待办，比上周少 14 件', en: 'You finished 1 to-do this week, 14 fewer than last week', ja: '今週終えたタスクは 1 件で、先週より 14 件少ないです' });
    expect(lead(15)).toEqual({ zh: '这周做完 15 件待办，和上周一样多', en: 'You finished 15 to-dos this week, the same as last week', ja: '今週終えたタスクは 15 件で、先週と同じです' });
    expect(lead(0)).toEqual({ zh: '这周还没有做完的待办', en: 'No to-dos finished this week yet', ja: '今週終えたタスクはまだありません' });
    expect(lead(18, 'month')).toEqual({ zh: '这个月做完 18 件待办，比上个月多 3 件', en: 'You finished 18 to-dos this month, 3 more than last month', ja: '今月終えたタスクは 18 件で、先月より 3 件多いです' });
  });

  it('今天：没有上一天的差；四种情况各一句', () => {
    const today = (done, total) => snapshotCard({ period: 'today', goals: 2, today: { done, total } });
    expect(cellsOf(today(3, 5)).tasks_done).toMatchObject({ count: 3, total: 5 });
    for (const s of today(3, 5).stats) expect(s).not.toHaveProperty('delta');
    expect(today(3, 5).lead).toEqual({ zh: '今天 5 件待办，做完 3 件，还剩 2 件', en: '3 of 5 to-dos done today, 2 to go', ja: '今日は 5 件のうち 3 件を終え、残り 2 件です' });
    expect(today(5, 5).lead.zh).toBe('今天的 5 件待办都做完了');
    expect(today(1, 1).lead.en).toBe('Your one to-do for today is done');
    expect(today(0, 1).lead).toEqual({ zh: '今天有 1 件待办，还没有做完的', en: '1 to-do today, none done yet', ja: '今日のタスクは 1 件、まだ終えたものはありません' });
    expect(today(0, 0).lead.zh).toBe('今天没有排待办');
  });

  it('写给人看的字：没有感叹号，不用中点串，不用「您」', () => {
    for (const c of CASES) for (const lang of ['zh', 'en', 'ja']) expect(JSON.stringify(snapshotCard({ ...c, lang }))).not.toMatch(/[!！·・您]/);
  });
});

describe('工具的回执', () => {
  it('卡藏着：模型那一份没有卡，只有几个数和头上那句，用账号的语言；在推的目标给对的那个数', () => {
    const r = snapshotResult({ period: 'week', lang: 'zh', goals: 4, stats: week() });
    expect(r.card).toMatchObject({ card_type: 'snapshot', period: 'week' });
    expect(Object.keys(r)).toEqual(['success', 'snapshot', 'message', 'next_hint']);
    const given = JSON.parse(JSON.stringify(r));
    expect(given.snapshot).toEqual({
      period: 'week', summary: '这周做完 18 件待办，比上周多 3 件',
      stats: [
        { label: '待办', value: '18/24', unit: '件', vs_last_period: 3 },
        { label: '完成率', value: 75, unit: '%', vs_last_period: 0 },
        { label: '在推的目标', value: 4, unit: '个' },
        { label: '新记下的', value: 12, unit: '条', vs_last_period: -2 },
      ],
    });
    expect(JSON.stringify(given)).not.toMatch(/card_type|To-dos|タスク/);
  });
});
