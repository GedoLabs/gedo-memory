// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * WhatsApp / LINE 的文本导出共用的那几样（12-06，1.0 收口 B2）：日期顺序的判定、时刻归一、拼成一份文档。
 *
 * 两家的官方导出都是纯文本，日期与时刻跟着**导出那台手机的地区设置**走：美国 `11/3/26, 7:02 PM`，
 * 新加坡 `3/11/26, 7:02 pm`，日本 `2026/11/03 19:02`，中文 `2026/11/3 下午7:02`。同一份文件里写法是一致的，
 * 所以顺序按整份文件判一次，不逐行猜。
 *
 * 读成一份文档（`kind: 'doc'`），不读成「会话」：会话那条路把「我:」开头的当成用户的话，还会进专属模型的语料——
 * 而这里一半以上是别人说的。每条消息一行 `YYYY-MM-DD HH:MM 说话人: 正文`，说话人与时间都留着；
 * 管线见到 `personal_chat` 就把隐私档抬到至少「私密」（不进分身）、不自动收下，并换一版提取提示词。
 */

/** 落成正文的上限（字符）。管线的单来源上限是 50 万，超了它留的是开头；聊天记录要留的是最近的，所以在这里先裁。 */
export const CHAT_TEXT_BUDGET = 480_000;

const PM_WORDS = /^(?:下午|晚上|午後|오후|pm|p\.m\.)$/i;
const AM_WORDS = /^(?:上午|早上|凌晨|中午|午前|오전|am|a\.m\.)$/i;

/** 行里夹的方向标记、零宽字符、各种不换行空格：导出文件里到处都是，先收成普通写法。 */
export function tidyLine(line) {
  return String(line ?? '')
    .replace(/[‎‏‪-‮⁦-⁩﻿]/g, '')
    .replace(/[   ]/g, ' ');
}

/**
 * 时刻 → `HH:MM`（24 小时）。`marker` 是前置或后置的上下午词（上午 / 下午 / 午前 / 午後 / AM / PM…），没有就是 24 小时制。
 * 认不出返回 null。
 */
export function normalizeTime(hour, minute, marker = '') {
  let h = Number(hour);
  const m = Number(minute);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h > 24 || m > 59) return null;
  const mk = String(marker || '').trim();
  if (mk) {
    if (h > 12) return null;
    if (PM_WORDS.test(mk)) { if (h < 12) h += 12; }
    else if (AM_WORDS.test(mk)) { if (h === 12) h = 0; }
    else return null;
  }
  if (h === 24) h = 0;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** `a/b/c`（分隔符 / . -）拆成三个数。 */
export function splitDate(raw) {
  const m = /^(\d{1,4})[\/.\-](\d{1,2})[\/.\-](\d{1,4})$/.exec(String(raw || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function fullYear(y) {
  return y < 100 ? 2000 + y : y;
}

function toIso(y, mo, d) {
  if (!(y >= 1990 && y <= 2100) || !(mo >= 1 && mo <= 12) || !(d >= 1 && d <= 31)) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function isoWith(order, [a, b, c]) {
  if (order === 'ymd') return toIso(fullYear(a), b, c);
  if (order === 'mdy') return toIso(fullYear(c), a, b);
  return toIso(fullYear(c), b, a);
}

/**
 * 整份文件的日期顺序：'ymd' | 'mdy' | 'dmy'。
 *
 * 年在前（四位数，或第一段大于 31）一眼看得出。日月谁在前：哪一段出现过大于 12 的数，那一段就是日。
 * 整份里两段都没超过 12（比如只聊了一月头几天）时，按「导出是按时间顺序写的」判——换成日期后倒退次数少的
 * 那个顺序是对的；仍然分不出就按日在前（世界上用日 / 月 / 年的地方多，新加坡也是）。
 * @param {Array<[number, number, number]>} triples 文件里出现过的日期，按出现顺序
 */
export function detectDateOrder(triples) {
  const list = triples.filter(Boolean);
  if (!list.length) return 'dmy';
  if (list.some(([a]) => a > 31)) return 'ymd';
  if (list.some(([a]) => a > 12)) return 'dmy';
  if (list.some(([, b]) => b > 12)) return 'mdy';
  const descents = (order) => {
    let n = 0;
    let prev = '';
    for (const t of list) {
      const iso = isoWith(order, t);
      if (!iso) return Number.MAX_SAFE_INTEGER;
      if (prev && iso < prev) n += 1;
      prev = iso;
    }
    return n;
  };
  return descents('mdy') < descents('dmy') ? 'mdy' : 'dmy';
}

/** 按已定的顺序把三个数换成 `YYYY-MM-DD`；不成日期返回 null。 */
export function isoDate(order, triple) {
  return triple ? isoWith(order, triple) : null;
}

/**
 * 一对一聊天里认出「哪个是我」：导出的标题 / 文件名给的是**对方**的名字，另一个说话人就是本人。
 * 群聊（说话人不是正好两个）或对不上名字时返回 null——宁可不标，也不标错人。
 */
export function selfFromCounterpart(speakers, counterpart) {
  const other = String(counterpart || '').trim().toLowerCase();
  if (!other || speakers.length !== 2) return null;
  const hit = speakers.findIndex((s) => s.trim().toLowerCase() === other);
  return hit === -1 ? null : speakers[1 - hit];
}

/**
 * 消息 → 一份文档。
 * @param {{ app: 'WhatsApp'|'LINE', platform: 'whatsapp'|'line', name: string|null, counterpart: string|null,
 *           messages: Array<{ day: string, time: string, sender: string, text: string }> }} input
 * @returns {{ kind: 'doc', text: string, title: string, warnings: string[],
 *             personal_chat: { platform: string, messages: number, participants: number, self: string|null, from: string, to: string } }}
 */
export function chatDocFrom({ app, platform, name, counterpart, messages }) {
  if (!messages.length) {
    const err = new Error(`${app} 导出里没有读到文字消息`);
    err.code = 'NO_CONTENT';
    throw err;
  }
  const speakers = [...new Set(messages.map((m) => m.sender))];
  const self = selfFromCounterpart(speakers, counterpart);
  const lines = messages.map((m) => `${m.day} ${m.time} ${m.sender}: ${m.text}`);
  // 超出预算时留最近的：从尾往前攒
  let kept = lines;
  let truncated = false;
  let total = lines.reduce((n, l) => n + l.length + 1, 0);
  if (total > CHAT_TEXT_BUDGET) {
    truncated = true;
    let i = lines.length;
    total = 0;
    while (i > 0 && total + lines[i - 1].length + 1 <= CHAT_TEXT_BUDGET) { i -= 1; total += lines[i].length + 1; }
    kept = lines.slice(i);
  }
  const label = String(name || counterpart || '').trim();
  const title = label ? `${app} · ${label}`.slice(0, 160) : app;
  const head = [
    `# ${title}`,
    '',
    `Participants: ${speakers.slice(0, 30).join(', ')}${speakers.length > 30 ? ', …' : ''}`,
    self ? `Me: ${self}` : null,
    '',
  ].filter((l) => l !== null).join('\n');
  return {
    kind: 'doc',
    text: `${head}\n${kept.join('\n')}`,
    title,
    warnings: truncated ? ['text_truncated'] : [],
    personal_chat: {
      platform,
      messages: messages.length,
      participants: speakers.length,
      self,
      from: messages[0].day,
      to: messages[messages.length - 1].day,
    },
  };
}
