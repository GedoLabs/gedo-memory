// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「一分钟搬家」清单。
 *
 * 用户把我们的提示词（附录 E，三语）贴给 ChatGPT / Claude / Gemini …，对方回一份
 * 每行一条的清单：
 *
 *   - [2024-03-01] [preference] I prefer window seats on long flights.
 *   - [unknown] [person] Aiko, my wife, is allergic to shellfish.
 *
 * 类别词三种语言的提示词里都用同一组英文，所以这里的解析是**确定的**：不过模型、
 * 秒级、零成本。它产出的是 A 类结构化记忆（与 generic.mjs 同一条直通道），只是多带
 * 了类别——类别决定落成什么（特质 / 重要信息 / 关键事件 / 日期提醒 / 人物 / 回复偏好）。
 *
 * ── 与 generic.mjs「不从粘贴文本自动探测」那条的关系 ────────────────────────────
 * 那条防的是「任何多行文本都像清单」。这个格式不一样：每行开头两对方括号、第二对是
 * 十二个固定英文词之一——普通笔记几乎不可能写成这样。所以两种进来的方式：
 *   · 显式：搬家流程提交时带 `format: 'memory_move'`，认出一行算一行；
 *   · 自动：没带标记的粘贴，要**至少 3 行、且八成以上的内容行**都严格合格才认。
 * 认不出时交回调用方走普通提取（显式的那种会带一条警告，界面据此说「这份不是
 * 标准格式，改用提取，会慢一些」）。
 */

import { MAX_MEMORY_ITEMS } from './generic.mjs';

/** 提示词里给出的十二个类别（附录 E）。 */
export const MOVE_CATEGORIES = Object.freeze([
  'identity', 'preference', 'instruction', 'work', 'project', 'goal',
  'person', 'event', 'date', 'health', 'interest', 'other',
]);

/**
 * 类别 → 碎片类型（episode type）。`instruction` 不进记忆（§8 Q6：它是「怎么回复我」，
 * 不是「我是谁」）；`person` 仍落一条重要信息，另由管线给一张图鉴卡的候选。
 */
const CATEGORY_TYPE = Object.freeze({
  identity: 'personal_trait',
  preference: 'personal_trait',
  interest: 'personal_trait',
  work: 'important_info',
  project: 'important_info',
  goal: 'important_info',
  health: 'important_info',
  other: 'important_info',
  person: 'important_info',
  event: 'key_event',
  date: 'date_reminder',
  instruction: null,
});

/** 对方偶尔写复数或近义词：宽进（归到最近的那个），但记下来——多了说明提示词没被照做。 */
const CATEGORY_ALIASES = Object.freeze({
  identities: 'identity', preferences: 'preference', likes: 'preference',
  instructions: 'instruction', 'custom instruction': 'instruction', 'custom instructions': 'instruction',
  job: 'work', career: 'work', projects: 'project', goals: 'goal',
  people: 'person', persons: 'person', relationship: 'person', relationships: 'person', family: 'person',
  events: 'event', milestone: 'event', dates: 'date', birthday: 'date', anniversary: 'date',
  interests: 'interest', hobby: 'interest', hobbies: 'interest', misc: 'other',
});

/** 单条的合理长度上限：与 generic.mjs 同口径——再长就是段落，不是一条记忆。 */
const MAX_STATEMENT_CHARS = 1200;

/**
 * 一行的形状：可选的列表记号 → [日期] → [类别] → 陈述。
 * 第一对括号只收日期（`2024-03-01` / `2024-03` / `2024/3/1` / `2024`）或「不知道」的几种写法
 * ——对方偶尔会把 unknown 译成本地话。收得太宽的话，`- [ ] [work] 交周报` 这种 markdown
 * 待办清单也会被认成搬家清单。
 */
const DATE_TOKEN = String.raw`(?:19|20)\d{2}(?:[-/.]\d{1,2}){0,2}|unknown|unsure|n\/?a|none|未知|不详|不确定|不明|わからない|不明確`;
const LINE = new RegExp(
  String.raw`^\s*(?:[-*•・‣▪–—]|\d{1,4}[.)、])?\s*[[【［]\s*(${DATE_TOKEN})\s*[\]】］]\s*[[【［]\s*([A-Za-z][A-Za-z _-]{1,30}?)\s*[\]】］]\s*[:：\-–—]?\s*(.+?)\s*$`,
  'i',
);

/** 代码块围栏、空行、提示语之外的「内容行」：以列表记号或方括号开头。 */
const CONTENT_LINE = /^\s*(?:[-*•・‣▪–—]|\d{1,4}[.)、]|[[【［])/;

function parseDate(raw) {
  const s = String(raw || '').trim();
  let m = s.match(/^((?:19|20)\d{2})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return { value: `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`, precision: 'day' };
    }
    return null;
  }
  m = s.match(/^((?:19|20)\d{2})[-/.](\d{1,2})$/);
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) {
    return { value: `${m[1]}-${String(Number(m[2])).padStart(2, '0')}`, precision: 'month' };
  }
  m = s.match(/^((?:19|20)\d{2})$/);
  if (m) return { value: m[1], precision: 'year' };
  return null;   // unknown / 不确定 / 空 → 没有日期（不是错误）
}

function normalizeCategory(raw) {
  const c = String(raw || '').trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (MOVE_CATEGORIES.includes(c)) return { category: c, aliased: false };
  if (CATEGORY_ALIASES[c]) return { category: CATEGORY_ALIASES[c], aliased: true };
  return null;
}

function cleanStatement(raw) {
  let s = String(raw || '').trim();
  // 对方有时给整句加引号或反引号
  s = s.replace(/^[`"“”「『'‘]+/, '').replace(/[`"“”」』'’]+$/, '').trim();
  return s;
}

/**
 * 人物行的「名字 + 与我的关系」。提示词要求先写名字和关系：
 *   en  "Aiko, my wife, is allergic to shellfish."  / "Aiko (my wife) …"
 *   zh  「Aiko，我的妻子，对贝类过敏。」             / 「Aiko（妻子）…」
 *   ja  「妻の Aiko は甲殻類アレルギーです。」        / 「Aiko（妻）は…」
 * 认不出就返回 null——那一行照样作为一条记忆进来，只是不出图鉴卡的候选。
 */
export function parsePersonLine(statement) {
  const s = String(statement || '').trim();
  const cleanRel = (r) => String(r || '').trim()
    .replace(/^(my|our)\s+/i, '')
    .replace(/^(我的|我们的|我)/, '')
    .replace(/^(私の|僕の|俺の)/, '')
    .trim();
  const okName = (n) => n && n.length <= 40 && !/[。.!?！？]/.test(n) && !/^(my|our|i|我|私)\b/i.test(n);

  // 名字（关系）…
  let m = s.match(/^([^()（）,，、]{1,40}?)\s*[（(]\s*([^()（）]{1,40}?)\s*[)）]\s*(.*)$/);
  if (m && okName(m[1].trim())) return { name: m[1].trim(), relation: cleanRel(m[2]) || null };
  // 名字, 关系, …（en / zh）
  m = s.match(/^([^,，、]{1,40}?)\s*[,，、]\s*([^,，、]{1,40}?)\s*[,，、]\s*(.+)$/);
  if (m && okName(m[1].trim()) && /^(my|our|我|私|僕|俺)/i.test(m[2].trim())) {
    return { name: m[1].trim(), relation: cleanRel(m[2]) || null };
  }
  // 関係の 名前 は…（ja）
  m = s.match(/^(?:私の|僕の|俺の)?([^\s、，。のは]{1,12})の\s*([^\s、，。のは]{1,30}?)\s*(?:さん|くん|ちゃん|様)?\s*(?:は|が)(.+)$/);
  if (m && okName(m[2].trim())) return { name: m[2].trim(), relation: cleanRel(m[1]) || null };
  return null;
}

/**
 * @param {string} text 对方的整段回答（可以带开场白、代码块围栏、结尾说明）
 * @param {{ explicit?: boolean }} [opts] 是否由搬家流程显式提交
 * @returns {null | {
 *   items: Array<{ content:string, category:string, type:string|null, said_at:string|null,
 *                  said_precision:string|null, person?: {name:string, relation:string|null}|null }>,
 *   truncated: boolean,
 *   stats: { lines:number, matched:number, aliased:number, unknown_category:number, dropped_long:number, duplicates:number },
 * }}
 *   null ＝ 不是这个格式（调用方走普通提取）。
 */
export function parseMoveList(text, { explicit = false } = {}) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const stats = { lines: 0, matched: 0, aliased: 0, unknown_category: 0, dropped_long: 0, duplicates: 0 };
  const items = [];
  const seen = new Set();
  let truncated = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('```')) continue;
    const m = trimmed.match(LINE);
    if (!m) {
      if (CONTENT_LINE.test(trimmed)) stats.lines += 1;   // 像条目但没对上格式
      continue;
    }
    stats.lines += 1;
    // 认不出的类别词归到 other：这一行的形状是对的，内容是用户的，不该因为对方
    // 自创了一个类别就整行丢掉。计数留着——多了说明提示词没被照做。
    let cat = normalizeCategory(m[2]);
    if (!cat) { stats.unknown_category += 1; cat = { category: 'other', aliased: true }; }
    const content = cleanStatement(m[3]);
    if (!content) continue;
    if (content.length > MAX_STATEMENT_CHARS) { stats.dropped_long += 1; continue; }
    stats.matched += 1;
    if (cat.aliased) stats.aliased += 1;
    const key = `${cat.category}\u0000${content.toLowerCase()}`;
    if (seen.has(key)) { stats.duplicates += 1; continue; }
    seen.add(key);
    if (items.length >= MAX_MEMORY_ITEMS) { truncated = true; continue; }
    const date = parseDate(m[1]);
    items.push({
      content,
      category: cat.category,
      type: CATEGORY_TYPE[cat.category],
      said_at: date?.value || null,
      said_precision: date?.precision || null,
      ...(cat.category === 'person' ? { person: parsePersonLine(content) } : {}),
    });
  }

  if (!items.length) return null;
  if (!explicit) {
    // 没带标记的粘贴：宁可漏认走提取，也不能把一段普通笔记劫持成记忆直接进确认队列
    if (stats.matched < 3) return null;
    if (stats.matched < Math.ceil(stats.lines * 0.8)) return null;
  }
  return { items, truncated, stats };
}
