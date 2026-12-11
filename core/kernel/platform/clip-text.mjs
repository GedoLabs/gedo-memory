// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 给人看的短文本收短：有空格就退到词边界（不砍掉一半以上），中日文没有空格按字截；
 * 截了就补「…」，并去掉截口处的标点。
 *
 * 此前各处都是 `.slice(0, N)`：英文断在词中间、还常常不带省略号——首页 chip 上的
 * 「Continue "Mom's birthday is next S"」、抽屉里的会话标题「My checkup results are in. Can」（09-28 发布片实拍）、
 * 简报模板版的「"Draft portfolio case study A — outcome s" is the one to start with」（10-10 审核账号实拍）。
 */

// 中日文字（含假名、全角标点）：它们之间本来就能断行，截口挨着它们就按字截，不必退到空格。
const CJK = /[\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/;
// 截口处不该留下的：空白、句读、破折号 / 连字符、间隔号、&、开括号与开引号（「A —…」「Q3 &…」「(…」）
const DANGLING_TAIL = /[\s,.;:!?、，。：；！？—–\-·&(（[「『《“‘]+$/;

export function clipAtWord(raw, max) {
  const t = String(raw || '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  // 不把代理对（emoji、扩展区汉字）劈成两半
  const end = /[\uD800-\uDBFF]/.test(t[max - 1]) ? max - 1 : max;
  let head = t.slice(0, end);
  if (!CJK.test(t[end - 1]) && !CJK.test(t[end])) {
    const sp = head.lastIndexOf(' ');
    if (sp >= max * 0.5) head = head.slice(0, sp);
  }
  return `${head.replace(DANGLING_TAIL, '') || head}…`;
}

export default { clipAtWord };
