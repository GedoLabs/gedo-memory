// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 回复偏好。
 *
 * 别家 AI 里存着的「自定义指令」——「回答简短些」「别用表情」「叫我 Sam」——是
 * **怎么回复我**，不是**我是谁**。它们不进记忆（记忆会被检索、注入给所有角色、出现在
 * 画像里，而一句「别寒暄」不是关于这个人的事实）。搬家清单里的 `instruction` 行先作为
 * 候选进确认队列，收下才写进这里；对话在默认角色下把它们带上（定界、按不可信文本
 * 处理，见 records/roles.mjs 的 renderCustomInstructionBlock）。
 *
 * 存在设置里（`settings.reply_preferences`），随删号带走（settings 在删号归属表里）。
 * **不走 PUT /v1/settings**：客户端整份写回设置时会把读到的旧列表原样带回来，盖掉
 * 刚收下的那条。增删只走这里的函数（确认队列 / 专门的删除路由）。
 */
import { Store } from '../lib/store.mjs';
import { randomId, nowIso } from '../lib/crypto.mjs';

const store = Store();

/** 最多留几条：再多就不是「偏好」而是一份提示词了，也会把每一轮的上下文撑大。 */
export const MAX_REPLY_PREFERENCES = 20;
/** 单条上限：与搬家清单的一行同一量级。 */
export const MAX_REPLY_PREFERENCE_CHARS = 300;

function normalizeList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p) => p && typeof p === 'object' && typeof p.text === 'string' && p.text.trim())
    .map((p) => ({
      id: String(p.id || ''),
      text: p.text.trim().slice(0, MAX_REPLY_PREFERENCE_CHARS),
      platform: p.platform || null,
      source: p.source || 'import',
      at: p.at || null,
    }));
}

/** @returns {Array<{id:string,text:string,platform:string|null,source:string,at:string|null}>} */
export function listReplyPreferences(userId) {
  if (!userId) return [];
  try {
    return normalizeList(store.getSettingsRow(userId)?.reply_preferences);
  } catch {
    return [];
  }
}

/**
 * 加一条（同文不重复加）。超出上限时丢最早的——新收下的更可能是用户此刻的想法。
 * @returns {{ entry: object, created: boolean } | null}
 */
export function addReplyPreference(userId, { text, platform = null, source = 'import' } = {}) {
  const t = String(text || '').trim().slice(0, MAX_REPLY_PREFERENCE_CHARS);
  if (!userId || !t) return null;
  const list = listReplyPreferences(userId);
  const same = list.find((p) => p.text.toLowerCase() === t.toLowerCase());
  if (same) return { entry: same, created: false };
  const entry = { id: `rp_${randomId()}`, text: t, platform: platform || null, source, at: nowIso() };
  store.updateSettings(userId, { reply_preferences: [...list, entry].slice(-MAX_REPLY_PREFERENCES) });
  return { entry, created: true };
}

/** 删一条；不存在也算成功（撤销与删除都可能被点两次）。 */
export function removeReplyPreference(userId, id) {
  if (!userId || !id) return false;
  const list = listReplyPreferences(userId);
  const next = list.filter((p) => p.id !== id);
  if (next.length === list.length) return false;
  store.updateSettings(userId, { reply_preferences: next });
  return true;
}

/** 给对话用的纯文本清单（只要正文）。 */
export function replyPreferenceLines(userId) {
  return listReplyPreferences(userId).map((p) => p.text);
}
