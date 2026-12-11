// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 生活偏好候选（`preference_suggest`，G18）在待确认里那一行的**服务端兜底**。
 *
 * 新客户端按 `pref_key / pref_value / pref_quote` 自己拼（@gedo/shared-utils 的
 * preference-suggest，文案是 packages/i18n-messages 的 `memory.preference.*`）。这一句
 * 只给两种情形：还没更新的客户端（旧版 App 直接渲染 candidate.content），以及这一版
 * 客户端还不认识的新受控值。
 *
 * 由 captureToCandidate 在**读出时**按账号语言拼 —— 此前 candidate.content 照搬落库那句
 * 硬编码中文 `偏好：budget_band = lean（他说：「…」）`：英文 / 日文账号看到中文外壳加裸键名，
 * 中文账号看到的是「他」。落库那句不再直接上屏，去重也不再读它（见 lib/dedup.mjs）。
 *
 * 标签与客户端文案**字节相同**（app.json、mobile.json 两处都钉；`original` 钉 web 的
 * `memory.review.evidencePrefix`），由 test/preference-suggest-copy.test.mjs 对拍 ——
 * 改措辞先改 JSON 再改这里。后端镜像里没有 packages/（Dockerfile 只拷 services/ 与
 * specs/），所以只能是一份副本加一道闸。
 *
 * ⚠ life-preferences.mjs 的 `LABELS` 是给系统提示词用的中文口语，不是界面文案，别混用。
 */

export const PREFERENCE_COPY = {
  en: {
    kind: 'Preference',
    line: '{field}: {value}',
    original: 'Original: ',
    quoted: '{line} ({original}“{quote}”)',
    fields: { budget_band: 'Budget band', diet: 'Diet', pace: 'Pace', mobility: 'Getting around', never: 'Limits' },
    values: {
      budget_band: { lean: 'Lean', standard: 'Standard', comfort: 'Comfort' },
      diet: {
        none: 'No restrictions', vegetarian: 'Vegetarian', vegan: 'Vegan', halal: 'Halal', kosher: 'Kosher',
        gluten_free: 'Gluten-free', lactose_free: 'Lactose-free', allergy: 'Food allergies', other: 'Other',
      },
      pace: { relaxed: 'Relaxed', balanced: 'Balanced', packed: 'Packed' },
      mobility: {
        walks_a_lot: 'Can walk a lot', limited_walking: "Can't walk far", wheelchair: 'Uses a wheelchair',
        with_kids: 'With kids', with_elderly: 'With older relatives',
      },
    },
  },
  zh: {
    kind: '偏好',
    line: '{field}：{value}',
    original: '原话：',
    quoted: '{line}（{original}「{quote}」）',
    fields: { budget_band: '预算档', diet: '饮食', pace: '节奏', mobility: '出行', never: '底线' },
    values: {
      budget_band: { lean: '经济', standard: '标准', comfort: '舒适' },
      diet: {
        none: '无忌口', vegetarian: '素食', vegan: '纯素', halal: '清真', kosher: '犹太洁食',
        gluten_free: '无麸质', lactose_free: '无乳糖', allergy: '有过敏', other: '其他',
      },
      pace: { relaxed: '宽松', balanced: '适中', packed: '紧凑' },
      mobility: {
        walks_a_lot: '能走很多路', limited_walking: '走不了太远', wheelchair: '坐轮椅',
        with_kids: '带孩子', with_elderly: '带老人',
      },
    },
  },
  ja: {
    kind: '好み',
    line: '{field}：{value}',
    original: '元の言葉：',
    quoted: '{line}（{original}「{quote}」）',
    fields: { budget_band: '予算帯', diet: '食事', pace: 'ペース', mobility: '移動', never: '譲れない' },
    values: {
      budget_band: { lean: '節約', standard: '標準', comfort: 'ゆったり' },
      diet: {
        none: '制限なし', vegetarian: 'ベジタリアン', vegan: 'ヴィーガン', halal: 'ハラール', kosher: 'コーシャ',
        gluten_free: 'グルテンフリー', lactose_free: 'ラクトースフリー', allergy: '食物アレルギーあり', other: 'その他',
      },
      pace: { relaxed: 'ゆっくり', balanced: 'ほどほど', packed: 'ぎっしり' },
      mobility: {
        walks_a_lot: 'たくさん歩ける', limited_walking: '長くは歩けない', wheelchair: '車いす利用',
        with_kids: '子ども連れ', with_elderly: '高齢の家族連れ',
      },
    },
  },
};

const own = (obj, k) => (obj && Object.prototype.hasOwnProperty.call(obj, k) ? obj[k] : undefined);

/** 单趟替换：代进去的原话里就算有 `{x}` 也不会再被当成占位符。 */
const fill = (tpl, vars) => tpl.replace(/\{(\w+)\}/g, (m, k) => (own(vars, k) != null ? String(vars[k]) : m));

/**
 * 「偏好 · 预算档：经济（原话：「我想省着点」）」—— 按账号语言。
 *
 * @param {{pref_key?: string, pref_value?: string, quote?: string}} payload capture.payload
 * @param {'en'|'zh'|'ja'} [lang]
 */
export function preferenceSuggestContent(payload, lang = 'en') {
  const c = own(PREFERENCE_COPY, lang) || PREFERENCE_COPY.en;
  const key = String(payload?.pref_key || '');
  const raw = String(payload?.pref_value || '');
  // 底线清单的值是他的原话；其余四项是受控值，换成标签。认不出的（只可能是词表
  // 改过之后留下的旧候选）原样给 —— 兜底文案宁可露一个词，也不能整行空掉。
  const value = key === 'never' ? raw : own(own(c.values, key), raw) || raw;
  const line = `${c.kind} · ${fill(c.line, { field: own(c.fields, key) || key, value })}`;
  const quote = String(payload?.quote || '').trim();
  return quote ? fill(c.quoted, { line, original: c.original, quote }) : line;
}

export default { PREFERENCE_COPY, preferenceSuggestContent };
