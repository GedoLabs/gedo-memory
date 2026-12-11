// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 模型交回来的英文标题若是 Title Case，改成 sentence case（GLOSSARY 硬规则第 2 条：界面上的英文不用 Title Case）。
 *
 * 提示词里已经要了 sentence case，cheap 车道大约四回里还有一回照样每个词大写
 * （「Half Marathon Training Plan」，09-28 发布片实拍，重算四个会话标题时出现）——所以在代码里兜住。
 *
 * 专有名词靠用户原话认：原话里**句中**大写的词（Tokyo、Studio Kumo）照留；原话里是小写的词改回小写；
 * 原话里没有的词，缩写（全大写 / 带数字）与星期、月份照留，其余小写。句首的词在原话里看不出是不是专有名词，
 * 所以不作数。只在「像 Title Case」时动手：三个以上的拉丁字母词、首字母大写的占四分之三以上。
 */

const ALWAYS_CAPITAL = new Set([
  'i', 'mom', 'dad',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
]);

// 句首大写的常用词（My / Can / Save …）不是专有名词；句首大写的别的词（Sato）多半是
const COMMON = new Set(`a an the my your our his her their its i i'm im me we you it this that these those
is are was were be been am do does did can could should would will shall may might must
what why how when where who which whose please help hi hey hello ok okay so and or but if then
not no yes let let's need want get make plan find show tell give take look check save add remind
for to in on at of with about from by into over under after before next last new first`.split(/\s+/));

const norm = (w) => w.toLowerCase().replace(/’/g, "'").replace(/'s$/, '');

/** 原话里句中大写的词、只在句首大写过的词、以及出现过小写形式的词。 */
function sourceCasing(source) {
  const midCaps = new Set();
  const startCaps = new Set();
  const lower = new Set();
  for (const sentence of String(source || '').split(/(?<=[.!?。！？])\s+|\n+/)) {
    sentence.split(/\s+/).forEach((raw, i) => {
      const w = raw.replace(/^[^A-Za-z]+|[^A-Za-z'’]+$/g, '');
      if (!w) return;
      if (/^[a-z]/.test(w)) lower.add(norm(w));
      else if (i > 0) midCaps.add(norm(w));
      else startCaps.add(norm(w));
    });
  }
  return { midCaps, startCaps, lower };
}

export function sentenceCaseTitle(title, source = '') {
  const t = String(title || '');
  const parts = t.split(/(\s+)/);
  const alpha = parts.filter((p) => /^[^A-Za-z]*[A-Za-z]/.test(p));
  if (alpha.length < 3) return t;
  const capped = alpha.filter((p) => /^[^A-Za-z]*[A-Z]/.test(p));
  if (capped.length < Math.ceil(alpha.length * 0.75)) return t;

  const { midCaps, startCaps, lower } = sourceCasing(source);
  let seenFirst = false;
  return parts.map((p) => {
    const m = /^([^A-Za-z]*)([A-Za-z][A-Za-z'’-]*)(.*)$/s.exec(p);
    if (!m) return p;
    if (!seenFirst) { seenFirst = true; return p; }
    const [, pre, core, post] = m;
    const key = norm(core);
    if (/^[A-Z0-9]{2,}(?:'s|’s)?$/.test(core) || /\d/.test(p)) return p;   // 缩写、带数字的
    if (ALWAYS_CAPITAL.has(key)) return p;
    if (!lower.has(key) && midCaps.has(key)) return p;                     // 原话里就是专有名词
    if (!lower.has(key) && startCaps.has(key) && !COMMON.has(key)) return p; // 句首的人名（Sato asked…）
    return pre + core.toLowerCase() + post;
  }).join('');
}

export default { sentenceCaseTitle };
