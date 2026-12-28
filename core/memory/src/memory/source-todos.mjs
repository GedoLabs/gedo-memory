// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 资料里写着的待办（12-25，1.0 界面第 3 批；图 08、89、100）：「里面有两件待办，要加上吗？」
 *
 * 跟着抽记忆的那一次一起问模型，不多调；回来的每一件先在这里把关（newTodos）：
 *   · 只问你自己写的：贴的字、文件、图片（isOwnWordsSource）；
 *   · 原句在那一段里对得上才要，打了勾的、划掉的不要；
 *   · 资料里写明了几月几日的才带日子，已经过了的整件不问；
 *   · 一份至多 5 件。加上的、说过不要的留着记号，同一句不再问，重新提取也一样。
 * 记在这份资料自己的 meta.json 里（todos；整份加密，资料删了跟着没）。不是候选：不进收件箱，不算进「挑出 n 条」。
 *
 * 只有这一份：旧树转出它，所以不引带宿主的东西，库由调用方递进来。
 */
import { randomUUID } from 'node:crypto';
import { foldText, quoteIn } from './source-marks.mjs';

export const MAX_SOURCE_TODOS = 5;

/** 文件里算你自己写的：文字、办公文档、图片。存下来的网页和邮件、压缩包、数据文件不算。 */
const OWN_FILES = /^(?:txt|text|md|markdown|docx|pdf|pptx|xlsx|csv|tsv|jpe?g|png|webp|gif|hei[cf])$/i;

/**
 * 这份资料是不是你自己写下的。网页、邮件、聊天记录、别家的导出、同步和采集来的都是别人的话，里面的事不拿来问你。
 * 分不出来的（传上来的会议纪要、通知）照问，加成待办时带「外来」记号（answerTodos）。
 */
export function isOwnWordsSource(meta) {
  const o = meta?.origin || {};
  if (!['text', 'file'].includes(meta?.type) || meta.platform || meta.personal_chat || meta.parsed?.exported) return false;
  if (!['manual', 'chat'].includes(o.channel || 'manual') || o.url || o.format) return false;
  const ext = /\.([a-z][a-z0-9]*)$/i.exec(o.filename || '')?.[1];
  return (!ext || OWN_FILES.test(ext)) && !/html|rfc822|zip|json/.test(o.mime || '');
}

/** 资料是哪天写下的：照片按拍的那天，PDF 按导出的那天，别的按加进来那天。Word 不按它自己记的：那常常是老模板头一次建的那天。 */
export function writtenOn(meta, addedOn) {
  const own = meta?.origin?.original_time;
  return ['exif', 'pdf'].includes(own?.from) && own.value < addedOn ? own.value : addedOn;
}

const BOX = /\[[ x✓✔√]\]|[☐⬜□☑☒✅✔✓√]/gi;
const TICKED = /[x☑☒✅✔✓√]/i;
/** 那一行打了勾、划掉了：做完了的。看前面离它最近的那个框，前面没有才往后看（「交房租 ✅」）。 */
function isCrossedOff(passage, quote) {
  const at = passage.indexOf(quote);
  const start = passage[at - 1] === '[' && /^x\]/i.test(quote) ? at + 2 : at;   // 连方框一起抄来的，对过以后只剩中间那个 x
  const before = passage.slice(passage.lastIndexOf('\n', at) + 1, start);
  const after = passage.slice(start, at + quote.length) + passage.slice(at + quote.length).split('\n', 1)[0];
  const box = before.match(BOX)?.at(-1) ?? after.match(BOX)?.[0];
  return TICKED.test(box || '') || before.split('~~').length % 2 === 0;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const CN = '零一二三四五六七八九十';
/** 1–31 写成汉字：十二、三十一。 */
const inHan = (n) => (n <= 10 ? CN[n] : `${n < 20 ? '' : CN[Math.floor(n / 10)]}十${n % 10 ? CN[n % 10] : ''}`);

/**
 * 这一段里真写着几月几日。中文、日文都是先月后日；别的文字里 5/6 这种两头都说得通的不认，13/5、5/13 认。
 */
function saysDay(passage, m, d) {
  const text = passage.normalize('NFKC');
  const [mm, dd] = [`0?${m}`, `0?${d}`];
  const name = `(?:${MONTHS[m - 1]}|${MONTHS[m - 1].slice(0, 3)}${m === 9 ? '|Sept' : ''})\\.?`;
  const sep = '\\s?[-/.]\\s?';
  const monthFirst = d > 12 || m === d || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text);
  return new RegExp([
    `(?<!\\d)${mm}\\s*月\\s*${dd}(?!\\d)`,
    `(?<![一二三四五六七八九十])${inHan(m)}月${inHan(d)}(?![一二三四五六七八九十])`,
    `(?<![a-z])${name}\\s*${dd}(?:st|nd|rd|th)?(?!\\d)`,
    `(?<!\\d)${dd}(?:st|nd|rd|th)?\\s*(?:of\\s+)?${name}(?![a-z])`,
    `(?<!\\d)\\d{4}${sep}${mm}${sep}${dd}(?!\\d)`,
    ...(monthFirst ? [`(?<![\\d/.-])${mm}${sep}${dd}(?!\\d)`] : []),
    ...(d > 12 || m === d ? [`(?<![\\d/.-])${dd}${sep}${mm}(?!\\d)`] : []),
  ].join('|'), 'i').test(text);
}

const isoDay = (y, m, d) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : null;
};
/** 没写年份、刚过去这么多天以内的，是已经过了，不是明年的。 */
const JUST_PASSED_DAYS = 45;

/**
 * 那件事是哪一天。模型说的月和日得真写在这一段里，核不到就没有日子；没写年份的取资料写下那天起最近的一次，刚过去不久的给过去的那次。
 */
function dueOf(said, passage, from) {
  const [, year, m, d] = /^(?:(\d{4})[-/.])?(\d{1,2})[-/.](\d{1,2})(?!\d)/.exec(String(said ?? '').normalize('NFKC').trim()) || [];
  if (!isoDay(2024, Number(m), Number(d)) || !saysDay(passage, Number(m), Number(d))) return null;
  const on = (y) => isoDay(y, Number(m), Number(d));
  if (year && passage.normalize('NFKC').includes(year)) return on(Number(year));
  const y = Number(from.slice(0, 4));
  const last = [on(y), on(y - 1)].find((x) => x && x < from);
  if (last && Date.parse(from) - Date.parse(last) <= JUST_PASSED_DAYS * 86_400_000) return last;
  return [on(y), on(y + 1)].find((x) => x && x >= from) || null;
}

/** 两句是不是出自同一处：一句套着一句，或者在这一段里有重叠（模型两次抄的头尾常不一样）。 */
function sameSpot(passage, a, b) {
  const [x, y] = [foldText(a), foldText(b)];
  if (x.includes(y) || y.includes(x)) return true;
  const [i, j] = [passage.indexOf(a), passage.indexOf(b)];
  return i >= 0 && j >= 0 && i < j + b.length && j < i + a.length;
}

/**
 * 模型说的那几件里，要拿去问你的。
 * @param {object[]} said 模型交的那几项
 * @param {object} ctx
 * @param {string} ctx.passage 它们出自的那一段 @param {number|null} [ctx.chunk_i] 第几段
 * @param {object[]} [ctx.known] 这份资料已经有的，答过的也算
 * @param {string} ctx.from 资料是哪天写下的 @param {string} ctx.today 今天；都是你那边的日子，YYYY-MM-DD
 */
export function newTodos(said, { passage, chunk_i = null, known = [], from, today }) {
  const out = [];
  for (const it of said) {
    const title = typeof it?.title === 'string' ? it.title.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    const quote = quoteIn(passage, it?.quote);
    if (!foldText(title) || !quote || isCrossedOff(passage, quote)) continue;
    // 出自问过的那一句的不再问；同一次里一句话说了两件事的，两件都要
    if (known.some((t) => sameSpot(passage, t.quote, quote))) continue;
    if ([...known, ...out].some((t) => foldText(t.title) === foldText(title))) continue;
    const due = dueOf(it.due, passage, from);
    if (due && due < today) continue;
    out.push({ id: `todo_${randomUUID()}`, title, ...(due ? { due_date: due } : {}), quote, chunk_i, state: 'open' });
  }
  return out.slice(0, Math.max(0, MAX_SOURCE_TODOS - known.length));
}

/** 还没答的。日子已经过了的不再问：加上就是一件逾期的。 */
const openTodos = (meta, today) => (meta?.todos || []).filter((t) => t.state === 'open' && !(t.due_date && t.due_date < today));

const HOW_MANY = { zh: ['', '一', '两', '三', '四', '五'], en: ['', 'one', 'two', 'three', 'four', 'five'] };
const QUESTION = {
  zh: (n) => `里面有${HOW_MANY.zh[n]}件待办，要加上吗？`,
  en: (n) => (n === 1 ? "There's one to-do in here. Add it?" : `There are ${HOW_MANY.en[n]} to-dos in here. Add them?`),
  ja: (n) => `この中にタスクが ${n} 件あります。追加しますか？`,
};

/** 要问的那几件和那句问话；没有要问的回 null。 */
export function todosToAsk(meta, { lang, today }) {
  const open = openTodos(meta, today);
  if (!open.length) return null;
  return {
    text: QUESTION[lang](open.length),
    items: open.map((t) => ({ id: t.id, title: t.title, due_date: t.due_date || null, quote: t.quote })),
  };
}

/**
 * 你答了：add 里的当场建成待办，decline 里的不要。不认识的、答过的编号跳过。
 * 撞上在办的同名待办就用那一条（existed），不另建，也不改它。
 * 标题出自资料，带「外来」记号：交给分身办时，往外发的先问你。
 *
 * @param {{ add?: string[], decline?: string[] }} answer
 * @param {{ store: object, today: string, now?: string }} deps
 * @returns {Promise<{ added: { id: string, task_id: string, existed: boolean }[], declined: string[] }|null>} 建不出来回 null，什么都别记
 */
export async function answerTodos(userId, meta, { add = [], decline = [] }, { store, today, now = new Date().toISOString() }) {
  const open = openTodos(meta, today);
  const adding = open.filter((t) => add.includes(t.id));
  const declined = open.filter((t) => decline.includes(t.id) && !adding.includes(t)).map((t) => t.id);
  if (!adding.length) return { added: [], declined };
  const rows = store.createTasks(userId, adding.map((t) => ({
    title: t.title,
    due_date: t.due_date || null,
    priority: 'medium',
    created_via: 'user',
    metadata: { origin: { type: 'source', untrusted: true, source: { key: `source:${meta.id}` } } },
  })));
  if (!await store.getTask(userId, rows[0]?.id)) return null;
  return { added: adding.map((t, i) => ({ id: t.id, task_id: rows[i].id, existed: rows[i].created_at < now })), declined };
}

/** 答过的记上，以后不再问。todos 要现读的：答的这一会儿，后面几段可能又认出来几件。 */
export function settleTodos(todos = [], { added, declined }, at = new Date().toISOString()) {
  return todos.map((t) => {
    const task = added.find((a) => a.id === t.id);
    if (task) return { ...t, state: 'added', task_id: task.task_id, decided_at: at };
    return declined.includes(t.id) ? { ...t, state: 'declined', decided_at: at } : t;
  });
}
