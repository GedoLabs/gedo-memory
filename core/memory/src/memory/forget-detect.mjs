// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「这句话是不是在叫你忘掉某件事」的便宜闸（gedo-v1 场景集基线 11-02：被动遗忘只在整理器 v2 的提示里有，
 * 生产缺省关着它，于是对话里说「把 X 忘掉」从来不触发——碎片、原话、生活记录全都还在）。
 *
 * 只做闸，不做判断：命中了才去找要忘的是哪几条（forget-request.resolveForgetRequest，模型看着候选挑，
 * 认为不是遗忘请求就一条不选）。所以这里**宁可多放**：「我把那个文件删了」也会过闸，代价是一次小模型调用；
 * 漏放的代价是用户以为忘了、其实没忘。不在闸上的：「我忘了带钥匙」（我忘了 + 动作）、「忘不了」「别忘了」。
 */

// 中文：对 AI 说的祈使——「把…忘掉 / 删掉」「忘了吧」「别再记着」「不要留着」「别再提」
const ZH = [
  /(忘掉|忘记掉|忘了吧|忘了它|都忘了|全忘了|给忘了|忘干净)/,
  /把.{1,40}?(忘了|忘掉|忘记|删了|删掉|删除|清掉|清除|抹掉|去掉)/,
  /(删掉|删了吧|删除|清掉|清除|抹掉)(吧|掉|它|这条|那条|这些|那些|相关|记录|记忆|信息|痕迹)?\s*[。！!，,；;]?\s*$/,
  /(删掉|删除|清掉|清除|抹掉).{0,8}(记录|记忆|那条|这条|信息|痕迹|相关的)/,
  /(别|不要|不用|别再|不要再|不必)(再)?(记着|记住|记了|记下|记录|保留|留着|存着)/,
  /(别|不要)(再)?(主动)?(提|提起|说起)/,
  /(那件事|这件事|这事|那事|的事|信息|记录|内容|那条|这条).{0,4}(删了|删掉|删除|忘了|忘掉)/,
];
const ZH_NOT = [/别忘了|别忘记|不要忘了|不要忘记|忘不了|忘不掉|我忘了(带|拿|关|锁|交|买|说|看|吃|写|做|给|告诉)/];

// English
const EN = [
  /\b(forget|erase|wipe)\b(?!\s+(it|that)\s+(happened|matters))/i,
  /\b(delete|remove|clear)\b.{0,40}\b(memory|memories|record|records|note|notes|info|information|details|entry|entries|everything about|anything about|that|this|it|those|the bit|the part)\b/i,
  /\b(don'?t|do not|stop|no need to)\s+(keep|remember|store|save|track|bring\s+(it|that|this)\s+up|bringing\s+up|mention(ing)?)\b/i,
  // 「这个词以后别出现」的英文说法（gedo-v1 f18 英文版，11-11）：never use the word(s) X / don't say X again / never mention
  /\b(never|don'?t|do not|stop)\s+(ever\s+)?(use|using|say|saying)\s+(the\s+)?(word|words|term|phrase)\b.{0,60}\b(again|anymore|any more|in your (answers|replies))\b/i,
  /(^|[.!?。]\s*)(please\s+)?never\s+(mention|bring\s+up|bring\s+(it|that|this)\s+up)\b|\bnever\s+(mention|bring\s+up|bring\s+(it|that|this)\s+up)\b.{0,40}\bagain\b/i,
];
const EN_NOT = [/\b(i|we)\s+(forgot|forget to)\b/i, /\bdon'?t forget\b/i, /\bnever forget\b/i, /\b(don'?t|do not|no need to)\s+(delete|remove|erase)\b/i];

// 日本語
const JA = [/(忘れて|忘れてください|削除して|消して|覚えないで|記録しないで)/];

/**
 * @param {string} text 用户这一轮说的话
 * @returns {boolean}
 */
export function detectForgetRequest(text) {
  const t = String(text || '').trim();
  if (t.length < 2 || t.length > 2000) return false;
  if (ZH.some((re) => re.test(t)) && !ZH_NOT.some((re) => re.test(t))) return true;
  if (EN.some((re) => re.test(t)) && !EN_NOT.some((re) => re.test(t))) return true;
  return JA.some((re) => re.test(t));
}

// 抽取器把遗忘请求转述成的「心愿句」：不是祈使，是陈述——「我不希望再提起前任相关话题」「用户希望删除关于 X 的记忆」。
// 上面那几条闸认的是对 AI 说的祈使句，认不出这种转述；而它正是遗忘之后又被存回去的那一句（自检集 memory.forget-in-chat，11-25）。
const WISH_ZH = [
  /(不希望|不想|不愿|不愿意|不要|别|希望不要?|拒绝|不准|不许).{0,8}(提|提起|提到|提及|说起|谈|谈论|谈起|聊|聊起|想起|记着|记住|出现)/,
  /(希望|想要?|要求|请求|让我|叫我).{0,8}(忘掉|忘记|忘了|删除|删掉|清除|抹掉|不再记)/,
];
const WISH_EN = [
  /\b(do(es)?\s+not|don'?t|doesn'?t|no\s+longer|never)\s+wants?\b.{0,60}\b(mention(ed)?|brought\s+up|bring(ing)?\s+up|remember(ed)?|discuss(ed)?|talk(ed)?\s+about|referenced)\b/i,
  /\bwants?\b.{0,30}\b(forget|forgotten|delete[d]?|remove[d]?|erase[d]?)\b/i,
  /\b(asked|requested|prefers?)\b.{0,30}\b(to\s+forget|to\s+delete|to\s+remove|to\s+erase|not\s+to\s+(mention|bring\s+up|discuss))\b/i,
];
const WISH_JA = [/(触れ|話題に|言及|思い出).{0,8}(ないで|たくない|ほしくない|てほしくない)/, /(忘れ|削除し|消し)(たい|てほしい)/];

/**
 * 这一句是不是「遗忘请求」的转述（祈使句或心愿句）。只在这一轮确实是遗忘请求时用它筛抽取结果——
 * 它比 detectForgetRequest 宽，单独拿来当闸会误伤（「我不想再提这件事了，说说别的」不是叫你忘）。
 * @param {string} text 抽取器给的一条记忆正文
 * @returns {boolean}
 */
export function restatesForgetRequest(text) {
  const t = String(text || '').trim();
  if (t.length < 2 || t.length > 2000) return false;
  if (detectForgetRequest(t)) return true;
  return WISH_ZH.some((re) => re.test(t)) || WISH_EN.some((re) => re.test(t)) || WISH_JA.some((re) => re.test(t));
}

/**
 * 去掉遗忘动词与客套，留下「那件事」当检索词（「把我前任的事都忘掉吧」→「我前任的事」）。去完太短就回原句。
 * @param {string} text
 */
export function forgetQueryOf(text) {
  const t = String(text || '').trim();
  const q = t
    .replace(/(把|将)/g, ' ')
    .replace(/(都|全部|全都|统统)?(忘掉|忘记掉|忘了吧|忘了它|忘了|忘记|删掉|删了|删除|清掉|清除|抹掉|去掉)(吧|掉|它)?/g, ' ')
    .replace(/(别|不要|不用|别再|不要再)(再)?(记着|记住|记了|记下|记录|保留|留着|存着|提起|提|说起)/g, ' ')
    .replace(/(以后|这件事|这个事|的事情?|相关的?|那条|这条|记录|记忆|信息|痕迹)/g, ' ')
    .replace(/\b(please|can you|could you|just|forget|erase|wipe|delete|remove|clear|everything|anything|about|don'?t|do not|stop|keep|remember|store|save|track|bring(ing)? up|mention(ing)?|memory|memories|records?|notes?|the bit|the part|that|this|it)\b/gi, ' ')
    .replace(/[，。！？,.!?；;：:]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return q.length >= 2 ? q : t;
}

/**
 * 刚说完「忘掉」又改口（「等一下，刚才那条别删」「算了还是留着」「It's back on, don't delete it」）。
 * 只是闸：调用方还要看这段对话里有没有还在撤销窗口内的遗忘回执，没有就什么都不做——所以「身体恢复得不错」
 * 这种句子即使过闸也不会误撤。
 * @param {string} text
 */
export function detectUndoForget(text) {
  const t = String(text || '').trim();
  if (t.length < 2 || t.length > 500) return false;
  if (/(别删|不要删|不用删|先别删|别忘掉|不用忘|恢复|还原|撤销|撤回|照原样|还是留着|留着吧|还是记着|改主意)/.test(t)) return true;
  if (/\b(don'?t|do not|no need to)\s+(delete|remove|forget)\s+(it|that|this)\b|\b(undo|restore|bring it back|keep it as it was|it'?s back on|never ?mind)\b/i.test(t)) return true;
  return /(消さないで|削除しないで|元に戻して|やっぱり覚えておいて)/.test(t);
}

export default { detectForgetRequest, forgetQueryOf, detectUndoForget };
