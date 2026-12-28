// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「这周的你」这张卡（show_snapshot）怎么拼。纯函数，新旧两棵树拼的是同一张：本目录的 execute.mjs 和旧树
 * 各自取数，拼法只有这一份
 * 数都是后端算的，不让模型估；那句小结也照数拼，不经过模型。
 *
 *   · 老客户端读 label / value / unit / summary：中文账号一个字、一个数都不变，别的账号换成自己的语言（以前也是中文）；
 *   · 新的两端读 key / name / units / count / total / delta / open 和整张的 lead（契约在 packages/genui-schema 的 SnapshotCard）；
 *   · 卡只给人看：模型那一份是新字段那几个数，不带三种语言的字。
 * 两套数只有一处不同：周 / 月那张的「活跃目标」，getInsightStats 把拆出来的关键结果、每月阶段也数成了目标，和目标页对不上。
 * 老字段照旧给那个数，count 只数顶层的。
 */
import { normalizeLang } from '../../kernel/platform/language.mjs';

const WORDS = Object.freeze({
  tasks_done: { name: { zh: '待办', en: 'To-dos done', ja: '終えたタスク' }, units: { zh: '件', en: '', ja: '件' }, open: 'tasks',
    label: { zh: '完成任务', en: 'To-dos done', ja: '終えたタスク' }, todayLabel: { zh: '今日完成', en: 'Done today', ja: '今日終えたタスク' } },
  completion_rate: { name: { zh: '完成率', en: 'Completion rate', ja: '完了率' }, units: { zh: '%', en: '%', ja: '%' }, open: 'tasks',
    label: { zh: '完成率', en: 'Completion rate', ja: '完了率' } },
  active_goals: { name: { zh: '在推的目标', en: 'Active goals', ja: '進行中の目標' }, units: { zh: '个', en: '', ja: '件' }, open: 'goals',
    label: { zh: '活跃目标', en: 'Active goals', ja: '進行中の目標' }, todayLabel: { zh: '进行中目标', en: 'Active goals', ja: '進行中の目標' } },
  new_memories: { name: { zh: '新记下的', en: 'New memories', ja: '新しい記憶' }, units: { zh: '条', en: '', ja: '件' }, open: 'memory',
    label: { zh: '新增记忆', en: 'New memories', ja: '新しい記憶' } },
});

const todos = (n) => `${n} ${n === 1 ? 'to-do' : 'to-dos'}`;

/** 头上那句（当标题用，不带句号）：先说做完几件、和上一期比怎么样。比不了的（上一期没有数）只说这一期。 */
function leadOf(period, done, diff) {
  const [zh, zhBefore] = period === 'month' ? ['这个月', '上个月'] : ['这周', '上周'];
  const [en, enBefore] = period === 'month' ? ['this month', 'last month'] : ['this week', 'last week'];
  const [ja, jaBefore] = period === 'month' ? ['今月', '先月'] : ['今週', '先週'];
  if (!done) return { zh: `${zh}还没有做完的待办`, en: `No to-dos finished ${en} yet`, ja: `${ja}終えたタスクはまだありません` };
  const n = Math.abs(diff ?? 0);
  const than = diff === undefined ? { zh: '', en: '', ja: '件です' }
    : diff > 0 ? { zh: `，比${zhBefore}多 ${n} 件`, en: `, ${n} more than ${enBefore}`, ja: `件で、${jaBefore}より ${n} 件多いです` }
    : diff < 0 ? { zh: `，比${zhBefore}少 ${n} 件`, en: `, ${n} fewer than ${enBefore}`, ja: `件で、${jaBefore}より ${n} 件少ないです` }
    : { zh: `，和${zhBefore}一样多`, en: `, the same as ${enBefore}`, ja: `件で、${jaBefore}と同じです` };
  return { zh: `${zh}做完 ${done} 件待办${than.zh}`, en: `You finished ${todos(done)} ${en}${than.en}`, ja: `${ja}終えたタスクは ${done} ${than.ja}` };
}

function todayLead(done, total) {
  if (!total) return { zh: '今天没有排待办', en: 'No to-dos for today', ja: '今日のタスクはありません' };
  if (!done) return { zh: `今天有 ${total} 件待办，还没有做完的`, en: `${todos(total)} today, none done yet`, ja: `今日のタスクは ${total} 件、まだ終えたものはありません` };
  if (done === total) return { zh: `今天的 ${total} 件待办都做完了`, en: total === 1 ? 'Your one to-do for today is done' : `All ${total} to-dos for today are done`, ja: `今日の ${total} 件はすべて終わりました` };
  return { zh: `今天 ${total} 件待办，做完 ${done} 件，还剩 ${total - done} 件`, en: `${done} of ${total} to-dos done today, ${total - done} to go`, ja: `今日は ${total} 件のうち ${done} 件を終え、残り ${total - done} 件です` };
}

/** 老客户端读的那句（中文是 12-24 以前的原文）。 */
function oldSummary(period, lang, { done, total, rate, goals }) {
  if (period === 'today') {
    return total
      ? { zh: `今天完成了 ${done}/${total} 个任务。`, en: `${done} of ${total} to-dos done today.`, ja: `今日は ${total} 件のうち ${done} 件を終えました。` }[lang]
      : { zh: '今天还没有安排任务。', en: 'No to-dos for today yet.', ja: '今日のタスクはまだありません。' }[lang];
  }
  const month = period === 'month';
  return {
    zh: `本${month ? '月' : '周'}完成 ${done} 项任务（完成率 ${rate}%），${goals} 个目标进行中。`,
    en: `You finished ${todos(done)} this ${month ? 'month' : 'week'} (${rate}% completion rate), with ${goals} active ${goals === 1 ? 'goal' : 'goals'}.`,
    ja: `${month ? '今月' : '今週'}は ${done} 件のタスクを終えました（完了率 ${rate}%）。進行中の目標は ${goals} 件です。`,
  }[lang];
}

/**
 * @param {object} o
 * @param {'today'|'week'|'month'} o.period
 * @param {string} [o.lang] 账号的语言（老客户端读的字用它写）
 * @param {number} o.goals 在推的目标几个（顶层、进行中的；拆出来的关键结果和每月阶段不算）——给 count
 * @param {{ done: number, total: number }} [o.today] 今天那张：taskDay 数出来的
 * @param {object} [o.stats] 周 / 月那张：getInsightStats 的结果
 */
export function snapshotCard({ period, lang, goals = 0, today = null, stats = null }) {
  const l = normalizeLang(lang);
  const cells = [];
  const cell = (key, count, { value = count, total, delta } = {}) => {
    const w = WORDS[key];
    cells.push({
      label: (period === 'today' && w.todayLabel ? w.todayLabel : w.label)[l], value, ...(key === 'completion_rate' ? { unit: '%' } : {}),
      key, name: w.name, units: w.units, count, ...(total === undefined ? {} : { total }), ...(delta === undefined ? {} : { delta }), open: w.open,
    });
  };
  const done = (period === 'today' ? today?.done : stats?.completedTasks) ?? 0;
  const total = (period === 'today' ? today?.total : stats?.totalTasks) ?? 0;
  const rate = stats?.completionRate ?? 0;

  if (period === 'today') {
    cell('tasks_done', done, { value: `${done}/${total}`, total });
    cell('active_goals', goals);
    return { card_type: 'snapshot', variant: 'inline', period, stats: cells, summary: oldSummary(period, l, { done, total }), lead: todayLead(done, total) };
  }

  // 上一期一件待办、一条记忆都没有，就是没有上一期的数：不给差，也不提上一期
  const prev = stats?.prev;
  const before = prev && (prev.totalTasks || prev.completedTasks || prev.newMemories) ? prev : null;
  const delta = before ? done - (before.completedTasks ?? 0) : undefined;
  cell('tasks_done', done, { value: `${done}/${total}`, total, delta });
  // 哪一期一件该做的都没有，完成率就没有意义，比不了
  cell('completion_rate', rate, { delta: before?.totalTasks && total ? rate - (before.completionRate ?? 0) : undefined });
  const oldGoals = stats?.activeGoals ?? goals;
  cell('active_goals', goals, { value: oldGoals });
  if (stats?.newMemories) cell('new_memories', stats.newMemories, { delta: before ? stats.newMemories - (before.newMemories ?? 0) : undefined });
  return { card_type: 'snapshot', variant: 'inline', period, stats: cells, summary: oldSummary(period, l, { done, total, rate, goals: oldGoals }), lead: leadOf(period, done, delta) };
}

/**
 * show_snapshot 的回执（参数同 snapshotCard）：卡藏着（不可枚举，发给客户端之前由身份那一步摊开），模型那一份只有几个数和
 * 头上那句，用账号的语言。vs_last_period＝和上一期的差，带正负；没有就是比不了。
 */
export function snapshotResult(facts) {
  const card = snapshotCard(facts);
  const l = normalizeLang(facts.lang);
  return Object.defineProperty({
    success: true,
    snapshot: {
      period: card.period,
      summary: card.lead[l],
      stats: card.stats.map((c) => ({
        label: c.name[l], value: c.total === undefined ? c.count : `${c.count}/${c.total}`,
        ...(c.units[l] ? { unit: c.units[l] } : {}), ...(c.delta === undefined ? {} : { vs_last_period: c.delta }),
      })),
    },
    message: '已展示真实状态快照',
    next_hint: '快照卡片已用真实数据渲染给用户。回复保持 1-2 句点评，不要把卡片里的数字再抄一遍。',
  }, 'card', { value: card, enumerable: false, configurable: true });
}

export default { snapshotCard, snapshotResult };
