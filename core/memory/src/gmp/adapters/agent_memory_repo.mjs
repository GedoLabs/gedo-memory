// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Agent Memory Repo adapter。
 *
 * 把一份**已经按共享范围收窄、已经脱敏**的画像与记忆，排成 Agent Memory Repo 规范
 * （github.com/AgentMemoryRepo/agentmemoryrepo，MIT）的目录：
 *
 *   MEMORY.md            每次会话必读的入口：几条总要知道的 + 指向其余文件的 Index
 *   about.md             这个人：在乎什么、底线、做事偏好
 *   memories/<类型>.md    一行一条，行尾 [source: gedo://episode/<id>; added: YYYY-MM-DD]
 *                        （按情节类型分文件：GMP episode 形状里没有维度，类型是导出侧唯一可靠的分组键）
 *
 * 为什么要做：宿主不会在开场自动调第三方 MCP，但 Devin、Claude Code 这类编程 agent
 * 会在开场读 MEMORY.md——这是不靠宿主配合就能被它们看见的唯一一条路。
 *
 * 边界（与拍板同口径）：
 *   · **单向**：只导出，不读回；
 *   · 输入必须来自 mcp/memory-reads.mjs（readProfile / recentMemories），本模块**不碰原始数据**——
 *     共享范围与脱敏只在那一处执行，这里只排版；
 *   · 是快照：Gedo 里改了，这份不会跟着变，所以文件头写明日期，并提示只放私有仓库。
 *
 * 结构性文字用英文（规范与读它的 agent 都是英文语境），记忆正文保持用户原来的语言。
 */

const TYPE_ORDER = [
  'important_info', 'personal_trait', 'decision', 'relationship_event',
  'key_event', 'milestone', 'failure_learning', 'date_reminder',
];
const TYPE_FILE = {
  important_info: 'facts', personal_trait: 'traits', decision: 'decisions', relationship_event: 'people',
  key_event: 'events', milestone: 'milestones', failure_learning: 'lessons', date_reminder: 'dates',
};
const TYPE_TITLE = {
  important_info: 'Facts', personal_trait: 'What they are like', decision: 'Decisions', relationship_event: 'People',
  key_event: 'Events', milestone: 'Milestones', failure_learning: 'Lessons learned', date_reminder: 'Dates to remember',
};
const MAX_LINE = 400;
const MAX_TOP = 8;

/** 一条记忆排成一行：换行压成空格，太长截断。规范要求「一条一行」。 */
function oneLine(text) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > MAX_LINE ? `${s.slice(0, MAX_LINE - 1)}…` : s;
}

const day = (iso) => (/^\d{4}-\d{2}-\d{2}/.test(String(iso || '')) ? String(iso).slice(0, 10) : null);

function meta({ id, added }) {
  const parts = [];
  if (id) parts.push(`source: gedo://episode/${id}`);
  if (added) parts.push(`added: ${added}`);
  return parts.length ? ` [${parts.join('; ')}]` : '';
}

const typeOf = (ep) => (TYPE_ORDER.includes(ep.type) ? ep.type : 'important_info');

/**
 * @param {object} input
 * @param {object} [input.identity]   readProfile(...).identity（已收窄、已脱敏）
 * @param {object[]} [input.episodes] recentMemories(...).items（已收窄、已脱敏，GMP episode 形状）
 * @param {string} [input.generatedAt] ISO 时间
 * @returns {Record<string, string>} 相对路径 → 文件内容
 */
export function renderFiles({ identity = {}, episodes = [], generatedAt = new Date().toISOString() } = {}) {
  const name = identity.name || 'the user';
  const date = day(generatedAt) || '';
  const files = {};

  // ── about.md ──
  const about = [`# About ${name}`, ''];
  const aboutLines = [];
  if (identity.profession) aboutLines.push(`- Works as ${oneLine(identity.profession)}`);
  if (identity.north_star) aboutLines.push(`- North star: ${oneLine(identity.north_star)}`);
  for (const p of identity.values?.top_priorities || []) aboutLines.push(`- Priority: ${oneLine(p)}`);
  for (const n of identity.values?.non_negotiables || []) aboutLines.push(`- Won't compromise on: ${oneLine(n)}`);
  for (const tr of (identity.traits || []).slice(0, 6)) aboutLines.push(`- Trait: ${oneLine(tr)}`);
  if (identity.communication?.preferred_tone) aboutLines.push(`- Prefers a ${oneLine(identity.communication.preferred_tone)} tone`);
  const hasAbout = aboutLines.length > 0;
  if (hasAbout) files['about.md'] = `${[...about, ...aboutLines].join('\n')}\n`;

  // ── memories/<type>.md ──
  const byType = new Map();
  for (const ep of episodes) {
    const text = oneLine(ep.content_raw);
    if (!text) continue;
    const k = typeOf(ep);
    if (!byType.has(k)) byType.set(k, []);
    byType.get(k).push(`- ${text}${meta({ id: ep.id, added: day(ep.created_at) })}`);
  }
  const typeKeys = TYPE_ORDER.filter((k) => byType.has(k));
  for (const k of typeKeys) {
    files[`memories/${TYPE_FILE[k]}.md`] = `# ${TYPE_TITLE[k]}\n\n${byType.get(k).join('\n')}\n`;
  }

  // ── MEMORY.md ──
  const top = [];
  if (identity.profession) top.push(`- ${name} works as ${oneLine(identity.profession)}`);
  if (identity.north_star) top.push(`- ${name} is working toward: ${oneLine(identity.north_star)}`);
  for (const n of (identity.values?.non_negotiables || []).slice(0, 3)) top.push(`- ${name} won't compromise on: ${oneLine(n)}`);
  const index = [];
  if (hasAbout) index.push('- [[about]]');
  for (const k of typeKeys) index.push(`- [[memories/${TYPE_FILE[k]}]]`);

  files['MEMORY.md'] = [
    `# Memory: ${name}`,
    '',
    `> Exported from Gedo on ${date}. This is a snapshot: it does not update when ${name} changes something in Gedo.`,
    '> Keep it in a private repo. For anything current, ask Gedo (https://gedo.ai/api/mcp) instead of trusting this copy.',
    '',
    ...top.slice(0, MAX_TOP),
    ...(top.length ? [''] : []),
    '## Index',
    ...(index.length ? index : ['- (nothing shared yet)']),
    '',
  ].join('\n');

  return files;
}
