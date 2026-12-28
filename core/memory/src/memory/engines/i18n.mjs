// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Localized labels + narrative templates for the memory engines
 * (state / identity / narrative). These engines are rule-based and used to hard-
 * code Chinese, so an English-language account saw Chinese leak into the Profile /
 * Growth-trajectory cards. Everything user-facing now routes through here.
 *
 * Language model is intentionally BINARY: `zh` keeps the original Chinese copy,
 * everything else (en/ja/…) renders English — matching the product's English-first
 * default. (ja gets English until dedicated ja copy is added; still far better than
 * Chinese.) `langOf(userId)` reads the account's settings.language.
 */

import { Store } from '../../lib/store.mjs';

const store = Store();

/** Resolve a user's engine language to the binary 'zh' | 'en'. Default 'en'. */
export function langOf(userId) {
  try {
    const l = store.getSettings(userId)?.language;
    if (l === 'zh') return 'zh';
    if (l === 'ja') return 'ja';
    return 'en';
  } catch {
    return 'en';
  }
}

const ZH = {
  dim: {
    health: '健康', career: '事业', family: '家庭', finance: '财务',
    growth: '学习', social: '社交', hobby: '兴趣', self_realization: '自我实现',
  },
  mode: { planning: '规划中', executing: '专注执行', reflecting: '复盘中', exploring: '探索中', idle: '暂歇' },
  energy: { high: '精力充沛', medium: '状态平稳', low: '精力偏低' },
  emotion: {
    very_positive: '状态很好', positive: '状态不错', neutral: '平稳',
    slightly_stressed: '略有压力', stressed: '压力较大', anxious: '比较焦虑',
  },
  trend: { up: '上升', flat: '平稳', down: '放缓' },
  stage: { exploring: '探索期', building: '建设期', consolidating: '沉淀期', plateau: '平台期', transition: '转折期' },
  style: { decisive: '果断', deliberate: '审慎', balanced: '均衡' },
  risk: { cautious: '稳健', balanced: '均衡', bold: '进取' },
};

const EN = {
  dim: {
    health: 'Health', career: 'Career', family: 'Family', finance: 'Finance',
    growth: 'Learning', social: 'Social', hobby: 'Hobby', self_realization: 'Self-realization',
  },
  mode: { planning: 'Planning', executing: 'Focused execution', reflecting: 'Reflecting', exploring: 'Exploring', idle: 'Idle' },
  energy: { high: 'Energized', medium: 'Steady', low: 'Low energy' },
  emotion: {
    very_positive: 'Great', positive: 'Good', neutral: 'Steady',
    slightly_stressed: 'A bit stressed', stressed: 'Stressed', anxious: 'Anxious',
  },
  trend: { up: 'rising', flat: 'steady', down: 'easing' },
  stage: { exploring: 'Exploring', building: 'Building', consolidating: 'Consolidating', plateau: 'Plateau', transition: 'Transition' },
  style: { decisive: 'Decisive', deliberate: 'Deliberate', balanced: 'Balanced' },
  risk: { cautious: 'Cautious', balanced: 'Balanced', bold: 'Bold' },
};

const JA = {
  dim: {
    health: '健康', career: 'キャリア', family: '家族', finance: 'お金',
    growth: '学び', social: '人づきあい', hobby: '趣味', self_realization: '自己実現',
  },
  mode: { planning: '計画中', executing: '集中して実行', reflecting: '振り返り中', exploring: '模索中', idle: '小休止' },
  energy: { high: '充実', medium: '安定', low: '低め' },
  emotion: {
    very_positive: 'とても良い', positive: '良い', neutral: '平常',
    slightly_stressed: '少し負荷', stressed: '負荷が高い', anxious: '不安気味',
  },
  trend: { up: '上昇', flat: '横ばい', down: '減速' },
  stage: { exploring: '模索期', building: '構築期', consolidating: '定着期', plateau: '停滞期', transition: '転換期' },
  style: { decisive: '決断型', deliberate: '熟慮型', balanced: 'バランス型' },
  risk: { cautious: '堅実', balanced: 'バランス', bold: '挑戦的' },
};

export const LABELS = { zh: ZH, en: EN, ja: JA };

/** 标签最长显示宽度。芯片是一行的一格，不是一行。 */
const MAX_LABEL = 28;

/** 超长就断，能断在词边界就不断在词中间（中日文没空格，按字数硬断）。 */
function truncate(str) {
  if (str.length <= MAX_LABEL) return str;
  const cut = str.slice(0, MAX_LABEL);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > MAX_LABEL * 0.6 ? cut.slice(0, sp) : cut).trimEnd()}\u2026`;
}

/**
 * 自由标签 → 人话。
 *
 * 引擎里的维度键有两种来源：八维词表里的那八个（有译文），和 LLM / 用户自己写的
 * 自由标签（没有、也不可能有译文）。后者从前直接 `|| key` 出门，于是
 * `entrepreneurship_career_transition` 这串**内部码**原样摆进了画像的「焦点」
 * 芯片和成长轨迹叙事里（用户 09-12 截图）——又长又不是人话，还把一行撑破。
 *
 * 这里只做「看得懂」这一件事：去掉命名空间前缀、下划线还原成空格、句首大写、
 * 超长截断。**不翻译** —— 标签本身就是内容（用户/模型写下的英文短语），
 * 硬塞一个中文近义词等于替用户改写他自己的记录。
 */
export function humanizeKey(key) {
  const raw = String(key ?? '').trim();
  if (!raw) return '';
  // `tag:foo` / `career/transition` 这类前缀是内部路径，不是标签的一部分。
  const tail = raw.split(/[:/]/).filter(Boolean).pop() || raw;
  const words = tail.replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!words) return '';
  // 只补句首大写：全大写缩写（EP、CEO）和中日文都原样留着。
  const shown = /^[a-z]/.test(words) ? words[0].toUpperCase() + words.slice(1) : words;
  return truncate(shown);
}

/**
 * 维度/标签的显示名。命中八维词表用译文，否则人话化。
 * 引擎里凡是要把维度键给用户看的地方都走这里 —— 六处各写一遍 `L.dim[k] || k`
 * 的下场就是漏一处、漏的那处把内部码送到屏幕上。
 */
export function dimLabel(L, key) {
  if (key == null) return '';
  return (L && L.dim && L.dim[key]) || humanizeKey(key);
}

/** Convenience: the label pack for a user. */
export function labelsFor(userId) {
  return LABELS[langOf(userId)];
}

/**
 * Narrative-engine sentence builders (rule-based path). Kept here so all engine
 * copy lives in one place. Pass the resolved lang ('zh' | 'en').
 */
export function narrativeText(lang) {
  const zh = lang === 'zh';
  const ja = lang === 'ja';
  /** 三语取值：t(中文, 英文, 日文)。缺 ja 实参时落回英文，不落回中文。 */
  const t = (z, e, j) => (zh ? z : ja ? (j ?? e) : e);
  const join = (arr) => arr.join(zh || ja ? '、' : ', ');
  return {
    join,
    stageDefault: t('正在积累', 'Building momentum', '積み上げ中'),
    stageJoiner: ' · ',
    momentum: (x) => t(`近期势头${x}`, `Recent momentum ${x}`, `最近の勢いは${x}`),
    recordsUp: (n, d) => t(`记录增多（本期 ${n} 条，较上期 +${d}）`, `More entries logged (${n} this period, +${d} vs. last)`, `記録が増加（今期 ${n} 件、前期比 +${d}）`),
    recordsDown: (n, d) => t(`记录减少（本期 ${n} 条，较上期 ${d}）`, `Fewer entries logged (${n} this period, ${d} vs. last)`, `記録が減少（今期 ${n} 件、前期比 ${d}）`),
    milestone: (e) => t(`里程碑：${e}`, `Milestone: ${e}`, `マイルストーン：${e}`),
    lowCompletion: (done, skipped) => t(`任务完成率偏低（完成 ${done}/跳过 ${skipped}）`, `Low task completion (${done} done / ${skipped} skipped)`, `タスク完了率が低め（完了 ${done}／スキップ ${skipped}）`),
    goalStalled: (title) => t(`目标"${title}"近期停滞`, `Goal "${title}" has stalled recently`, `目標「${title}」が停滞気味`),
    leverage: (label) => t(`发挥${label}`, `Lean into ${label}`, `${label}を活かす`),
    goalSprint: (title, p) => t(`目标"${title}"已推进 ${p}%，可冲刺`, `Goal "${title}" is ${p}% done — a final push can close it`, `目標「${title}」は ${p}% 完了。あと一押し`),
    advanceGoal: (title) => t(`推进目标：${title}`, `Advance goal: ${title}`, `目標を進める：${title}`),
    nextFallback: t('在对话里多记录，让智伴更懂你的方向', 'Log more in chat so your companion learns your direction', '会話でもっと記録すると、相棒があなたの方向をつかみやすくなります'),
    summary: (days, n, done, focus, stage) => {
      if (zh) {
        return `过去 ${days} 天，你记录了 ${n} 条记忆`
          + (done ? `、完成 ${done} 项任务` : '')
          + (focus ? `，关注集中在「${focus}」` : '')
          + `。当前处于${stage}。`;
      }
      if (ja) {
        return `過去 ${days} 日で、記憶を ${n} 件記録`
          + (done ? `、タスクを ${done} 件完了` : '')
          + (focus ? `。関心は「${focus}」に集中` : '')
          + `。現在は${stage}。`;
      }
      return `Over the last ${days} days you logged ${n} ${n === 1 ? 'memory' : 'memories'}`
        + (done ? `, completed ${done} ${done === 1 ? 'task' : 'tasks'}` : '')
        + (focus ? `, with focus on "${focus}"` : '')
        + `. Currently in a ${stage} phase.`;
    },
  };
}

// Identity-engine "changes[0]" sentinels. narrative-engine filters these out, so
// they must be recognizable across languages regardless of the account's language.
export const IDENTITY_SENTINELS = {
  zh: { firstModel: '首次建立人格模型', noChange: '无显著变化' },
  en: { firstModel: 'First identity model built', noChange: 'No significant change' },
  ja: { firstModel: '人格モデルを初めて構築', noChange: '大きな変化なし' },
};

/** True if a change string is a baseline/no-op sentinel in any language. */
export function isIdentityBaselineChange(str) {
  if (!str) return false;
  return Object.values(IDENTITY_SENTINELS).some((s) => s.firstModel === str || s.noChange === str);
}

/** 改过对外叫法的维度：旧名 → 键（growth 2026-12-23 由「成长」改叫「学习」）。只给 currentLabel 认旧标签用。 */
const FORMER_DIM_NAMES = { zh: { 成长: 'growth' }, en: { Growth: 'growth' }, ja: { 成長: 'growth' } };

/** Identity-engine copy (labels for strengths/weaknesses/changes). Pass 'zh' | 'en'. */
export function identityText(lang) {
  const zh = lang === 'zh';
  const ja = lang === 'ja';
  const t = (z, e, j) => (zh ? z : ja ? (j ?? e) : e);
  const join = (arr) => arr.join(zh || ja ? '、' : ', ');
  const S = IDENTITY_SENTINELS[lang] || IDENTITY_SENTINELS.en;
  const FIELD_ZH = { growth_stage: '成长阶段', decision_style: '决策风格', risk_tendency: '风险倾向', strengths: '优势', weaknesses: '待提升' };
  const FIELD_EN = { growth_stage: 'Growth stage', decision_style: 'Decision style', risk_tendency: 'Risk tendency', strengths: 'Strengths', weaknesses: 'Areas to grow' };
  const FIELD_JA = { growth_stage: '成長段階', decision_style: '意思決定スタイル', risk_tendency: 'リスク傾向', strengths: '強み', weaknesses: '伸びしろ' };
  const field = (f) => (zh ? (FIELD_ZH[f] || f) : ja ? (FIELD_JA[f] || f) : (FIELD_EN[f] || f));
  const needsWork = (dimLabel) => t(`${dimLabel}待加强`, `${dimLabel} needs work`, `${dimLabel}は要強化`);
  return {
    join,
    firstModel: S.firstModel,
    noChange: S.noChange,
    field,
    enumChange: (fieldLabel, from, to, conf) => t(
      `${fieldLabel}：${from} → ${to}（置信 ${conf}%）`,
      `${fieldLabel}: ${from} → ${to} (${conf}% confidence)`,
      `${fieldLabel}：${from} → ${to}（確信度 ${conf}%）`,
    ),
    listAdded: (f, items) => t(`${field(f)}新增：${join(items)}`, `New ${field(f).toLowerCase()}: ${join(items)}`, `${field(f)}に追加：${join(items)}`),
    listRemoved: (f, items) => t(`${field(f)}淡出：${join(items)}`, `Faded ${field(f).toLowerCase()}: ${join(items)}`, `${field(f)}が薄まる：${join(items)}`),
    goalPrefAdded: (items) => t(`目标偏好新增：${join(items)}`, `New goal preferences: ${join(items)}`, `目標の傾向に追加：${join(items)}`),
    // strength label: "Career (Figma, UX research)" / "事业（Figma、UX research）"
    skillParen: (skills) => (skills.length ? t(`（${skills.slice(0, 2).join('、')}）`, ` (${skills.slice(0, 2).join(', ')})`, `（${skills.slice(0, 2).join('、')}）`) : ''),
    needsWork,
    /**
     * 上一版身份模型里存着的标签 → 现在的叫法。合并按标签文字认同一条，维度改名后不先换过来，旧名那条会和新名那条并排留着。
     * 只认引擎自己拼的三种形状（「成长」「成长（写作）」「成长待加强」），用户和模型写的自由标签原样返回。
     */
    currentLabel: (label) => {
      if (typeof label !== 'string') return label;
      for (const [was, key] of Object.entries(FORMER_DIM_NAMES[lang] || FORMER_DIM_NAMES.en)) {
        const now = (LABELS[lang] || EN).dim[key];
        if (label === needsWork(was)) return needsWork(now);
        if (label === was || label.startsWith(t(`${was}（`, `${was} (`, `${was}（`))) return `${now}${label.slice(was.length)}`;
      }
      return label;
    },
  };
}

export default { langOf, LABELS, labelsFor, dimLabel, humanizeKey, narrativeText, identityText, IDENTITY_SENTINELS, isIdentityBaselineChange };
