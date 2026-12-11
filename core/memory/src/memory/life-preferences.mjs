// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 生活偏好（R2 的家）—— / G18，Q8 拍板的五项受控词表。
 *
 * ── 它补的是哪个洞 ────────────────────────────────────────────────────────
 * 沉淀五类里 R2（偏好与约束）此前**没有家**：画像的 `preferences` 只有
 * `communication_style / motivation_type` 两个自由文本字段；而 `budget_band` 在 trip 与
 * event 各带一份、互不相通 —— 导游查住宿时读不到策划师上个月刚记下的预算带。
 *
 * 「跟了你十年的那一个」的护城河有一半押在 R2 上，而它今天是散文。
 *
 * ── 为什么是受控词表，不是自由文本 ────────────────────────────────────────
 * 自由文本的偏好只有模型读得懂，跨场景复用就只能靠它每次重新理解一遍；而且没法
 * 回答「这是他什么时候说的、凭哪一条」。受控值 + 一句原话 + 来源记录 id，三样一起存：
 *   · 受控值给**机器**用（导游按 `budget_band` 挑住宿档位，家厨按 `diet` 排除忌口）；
 *   · 原话给**人**看（画像页要能显示「你说过：不吃香菜」）；
 *   · 来源 id 给**信任面**用（用户要能追到这句话是从哪条记录来的，并且删得掉）。
 *
 * ── 三条红线 ──────────────────────────────────────────────────────────────
 * ① **只存词表值 + 一句原话，不存推断的人格**。「他是个节俭的人」不该出现在这里 ——
 *    那是评价不是偏好，而且错了没人能反驳。
 * ② **确认制回写**：偏好只在用户明说或点过确认卡时更新，模型不能在回访里顺手改掉。
 * ③ `never`（底线清单）**只增不改**：用户说过「再也不住青旅」，那句话不该被一次
 *    相反的推断覆盖掉。要去掉只能由用户自己删。
 */

/**
 * 五项受控词表（Q8 拍板）。`never` 是清单不是枚举，另行处理。
 * 加值要同批补界面标签：packages/i18n-messages 的 `memory.preference.*`（两端）与
 * preference-suggest-copy.mjs（服务端兜底）—— test/preference-suggest-copy.test.mjs 对拍。
 * 下面的 `LABELS` 只给系统提示词用，不是界面文案。
 */
export const PREFERENCE_VOCAB = {
  // 预算带：沿用 trip / event 已有的枚举，**这是把那两份合成一份的关键**。
  budget_band: ['lean', 'standard', 'comfort'],
  // 忌口与饮食取向：受控值 + 原话（「不吃香菜」这种具体项写进原话，不进枚举）。
  diet: ['none', 'vegetarian', 'vegan', 'halal', 'kosher', 'gluten_free', 'lactose_free', 'allergy', 'other'],
  // 节奏：排行程与排训练都要它。
  pace: ['relaxed', 'balanced', 'packed'],
  // 出行能力约束：带老人、带娃、轮椅、只走得动一点 —— 直接决定行程与场地怎么选。
  mobility: ['walks_a_lot', 'limited_walking', 'wheelchair', 'with_kids', 'with_elderly'],
};

export const PREFERENCE_KEYS = [...Object.keys(PREFERENCE_VOCAB), 'never'];

/** 一条偏好的形状：受控值 + 一句原话 + 来源 + 时间。 */
function entry(value, { quote = '', source_record_id = null, at = null } = {}) {
  return {
    value,
    // 原话封顶 120 字：它是给人看的一句，不是一段自述。
    quote: String(quote || '').trim().slice(0, 120),
    source_record_id: source_record_id ? String(source_record_id).slice(0, 100) : null,
    at: at || new Date().toISOString(),
  };
}

/**
 * 归一一次偏好回写。**认不出的值整条丢弃**（不是落个缺省）——
 * 一个猜错的偏好会被每个场景复用，比没有偏好糟得多。
 *
 * @param {string} key
 * @param {string} value
 * @param {{quote?: string, source_record_id?: string|null}} [meta]
 * @returns {{ok: true, key: string, entry: object} | {ok: false, reason: string}}
 */
export function normalizePreference(key, value, meta = {}) {
  const k = String(key || '').trim();
  if (!PREFERENCE_KEYS.includes(k)) return { ok: false, reason: `unknown preference "${k}"` };

  if (k === 'never') {
    const v = String(value || '').trim().slice(0, 60);
    if (!v) return { ok: false, reason: 'never needs a non-empty line' };
    return { ok: true, key: k, entry: entry(v, meta) };
  }

  const v = String(value || '').trim().toLowerCase();
  if (!PREFERENCE_VOCAB[k].includes(v)) {
    return { ok: false, reason: `"${v}" is not one of ${PREFERENCE_VOCAB[k].join('/')}` };
  }
  return { ok: true, key: k, entry: entry(v, meta) };
}

/** 底线清单封顶：再多就不是底线了。 */
const NEVER_MAX = 20;

/**
 * 底线清单里与 `value` 是同一条的那一项；没有返回 null。
 * 「同一条」的口径（忽略大小写）只在这里定义：合并去重、收下时记 prev、撤销时摘哪一条，
 * 三处认的必须是同一个。
 */
export function findNeverEntry(list, value) {
  const v = String(value || '').toLowerCase();
  return (Array.isArray(list) ? list : []).find(x => String(x?.value || '').toLowerCase() === v) || null;
}

/**
 * 把一次回写合并进画像的 `preferences`。
 *
 * 合并规则（红线③）：四项受控词表是**覆盖**（人的预算带会变）；
 * `never` 是**追加去重、只增不改**（说过的底线不该被一次相反的推断抹掉）。
 *
 * @param {object} preferences 画像上现有的 preferences（可为空）
 * @param {{key: string, entry: object}} accepted normalizePreference 的结果
 */
export function mergePreference(preferences = {}, accepted) {
  const next = { ...(preferences || {}) };
  if (!accepted?.key) return next;
  if (accepted.key === 'never') {
    const list = Array.isArray(next.never) ? next.never.slice() : [];
    if (!findNeverEntry(list, accepted.entry.value)) list.push(accepted.entry);
    next.never = list.slice(0, NEVER_MAX);
    return next;
  }
  next[accepted.key] = accepted.entry;
  return next;
}

/**
 * 从画像的 `preferences` 里拣出词表那几项 —— 旧的 `communication_style / motivation_type`
 * 同住这个对象，但不归这里管。
 *
 * 认不出的整条丢（与 normalizePreference 同一条纪律）；认得出的**原样保留**，不重算
 * `at` 与出处：撤销还原的就是当时那一条，重算一遍它就成了「刚刚说的」。
 */
export function pickLifePreferences(preferences) {
  const p = preferences && typeof preferences === 'object' && !Array.isArray(preferences) ? preferences : {};
  const out = {};
  for (const [k, vocab] of Object.entries(PREFERENCE_VOCAB)) {
    if (vocab.includes(p[k]?.value)) out[k] = p[k];
  }
  const never = Array.isArray(p.never) ? p.never.filter(x => typeof x?.value === 'string' && x.value.trim()) : [];
  if (never.length) out.never = never.slice(0, NEVER_MAX);
  return out;
}

/**
 * 待确认收件箱里一条生活偏好候选的 payload（`kind: 'preference_suggest'`）。
 *
 * 对话里的 `suggest_preference` 工具与 `.gmp` 导入共用这一个：`content` 既是收件箱里
 * 显示的那行字，也是候选去重的依据（lib/dedup.mjs 的 captureText）—— 两处各拼一份，
 * 同一条偏好从两条路进来就去不了重。
 *
 * @param {{key: string, entry: object}} accepted normalizePreference 的结果
 * @param {{source_record_id?: string|null}} [meta]
 */
export function preferenceSuggestPayload(accepted, { source_record_id = null } = {}) {
  return {
    pref_key: accepted.key,
    pref_value: accepted.entry.value,
    quote: accepted.entry.quote,
    source_record_id: source_record_id ? String(source_record_id).slice(0, 100) : null,
    content: `偏好：${accepted.key} = ${accepted.entry.value}（他说：「${accepted.entry.quote}」）`,
  };
}

const LABELS = {
  budget_band: { lean: '省着点', standard: '正常', comfort: '舒服为先' },
  pace: { relaxed: '松', balanced: '适中', packed: '紧凑' },
  mobility: {
    walks_a_lot: '能走', limited_walking: '走不了太多', wheelchair: '轮椅',
    with_kids: '带娃', with_elderly: '带老人',
  },
  diet: {
    none: '无忌口', vegetarian: '素', vegan: '纯素', halal: '清真', kosher: '洁食',
    gluten_free: '无麸质', lactose_free: '无乳糖', allergy: '过敏', other: '其他',
  },
};

/**
 * 注入用的一段（**volatile**）。所有角色都读同一份 —— 这正是 G18 的意义：
 * 导游读的是策划师上个月刚记下的预算带。
 *
 * 只写用户自己说过的，一条都不推断；空的就整段不出现（宁可没有，不要编）。
 */
export function renderPreferenceBlock(preferences = {}) {
  const p = preferences || {};
  const lines = [];
  for (const k of ['budget_band', 'pace', 'mobility', 'diet']) {
    const e = p[k];
    if (!e?.value) continue;
    const label = LABELS[k]?.[e.value] || e.value;
    lines.push(`- ${k}：${label}${e.quote ? `（他说：「${e.quote}」）` : ''}`);
  }
  const never = Array.isArray(p.never) ? p.never.filter(x => x?.value) : [];
  if (never.length) lines.push(`- 底线（不要再安排）：${never.map(x => x.value).join(' · ')}`);
  if (!lines.length) return '';
  return `\n\n### 他的偏好（他自己说过的，不是推断）\n${lines.join('\n')}\n**这几条跨场景复用**：排行程、选餐、定预算都按它来；与本轮请求冲突时听本轮的，但要说一句。`;
}

export default {
  PREFERENCE_VOCAB, PREFERENCE_KEYS, normalizePreference, findNeverEntry, mergePreference, pickLifePreferences,
  preferenceSuggestPayload, renderPreferenceBlock,
};
