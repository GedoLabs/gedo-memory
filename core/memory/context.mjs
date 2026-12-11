// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆登记进运行时的上下文提供者（contract/index.mjs REGISTRATIONS 'runtime.context'；manifest 的 context 装载器 → createContextProvider(host)）。
 * 今天旧 services/conversation.service.mjs buildSystemBlocks（4334+）里读记忆引擎的那几段，逐段搬过来；文本一字不改（原文在 ./context/sections.mjs）。
 *
 *   块                          层       旧位置
 *   memory.profile … lookup     turn    memorySection（4596–4603，旧默认路径 volatile 第 3 段，4642）＝buildMemoryContext 的 contextText，按层拆成 12 块：
 *                                         画像 · 常驻事实 · 当前状态 · 成长阶段 · 做法 · 工作记忆 · 长期语义 · 图鉴人物卡 · 记录卡 ·
 *                                         相关记忆（[M#]，带记录链接）· 过往对话原文 · 可查索引（见 sections.mjs MEMORY_LAYERS）
 *   memory.recent               turn    同一个位置的兜底：记忆上下文没建成时最近 5 条（4601–4603）
 *   memory.daily_probe          turn    每日一问（4606–4615 + _dailyProbe 4239）：待补的核心槽，其次图鉴补缺；MEMORY_ASK_V2=on 时换成顺带一问（chatAskV2）
 *   memory.life_preferences     session 生活偏好（4491–4501，tailSections 里的 preferenceBlock，4537）
 *   memory.reference_material   turn    资料集片段（tailSections 第一段 buildKbRefsBlock，4515）：数据是 chat 预取的 hints.memory.knowledgeBase
 *
 * 数据：turn.hints.memory 是 chat 编排器递的 { context, knowledgeBase, memoryMode }（context＝它预取的 context.build 结果，null＝它建过但失败了）。
 * 有就用，没有（别的调用方）才照旧编排器的 prefetch（旧 domains/chat/orchestrator.mjs:191–231）自己建一份。
 *
 * 不在这里的：回复偏好由 chat 预取（preferences.replyLines）后放进它自己的 chat.custom_instruction（旧 customRoleBlock 本来就是那一块）；
 * 「分身即模式」支路（FEATURE_PERSONA_AS_MODE，4546–4594）不注入 memorySection、改走人格块，那条支路归 avatar，且 l1 从没被填过、实际走不到；
 * stable 段的工具准则（_toolUsageRules，含「诚实与拒答（记忆可追溯原则）」）不读引擎，归拼工具准则的那一方。
 */
import { bindHost } from './src/_host/binding.mjs';
import * as Metrics from './src/lib/metrics.mjs';
import { Store } from './src/lib/store.mjs';
import { buildMemoryContext, isMemoryPaused } from './src/memory/context-builder.mjs';
import { embedQuery } from './src/memory/embedding.mjs';
import { recentOwnEpisodes } from './src/memory/recall.mjs';
import { getMemoryStore } from './src/memory/store/index.mjs';
import { getUnfilledSlots } from './src/memory/core-slots.mjs';
import { getEntityFillGaps } from './src/memory/entity-registry.mjs';
import { renderPreferenceBlock } from './src/memory/life-preferences.mjs';
import { computeState, renderStateContext } from './src/memory/engines/state-engine.mjs';
import { renderNarrativeContext } from './src/memory/engines/narrative-engine.mjs';
import {
  MEMORY_LAYERS, layerBudget, neutralizeCardFences, langKey, truncateToTokens, STATE_MAX_TOKENS, NARRATIVE_MAX_TOKENS,
  recentMemoriesSection, RECENT_MAX_CHARS, dailyProbeSection, DAILY_PROBE_MAX_CHARS, buildKbRefsBlock, KB_REFS_MAX_CHARS,
} from './context/sections.mjs';
import { askV2Enabled, chatAskProbe } from './src/memory/asks.service.mjs';

const store = Store();

/**
 * 排位，对着 chat 的 PRIORITY与 tasks 的建议排位，按旧 volatile 的顺序摆：
 *   section            turn 段：旧顺序是「用户状态」「当前时间」之后、显式关联（chat.references 30）之前（旧 4640–4643）。
 *                      tasks 的「用户状态」今天排 60（TASKS_CONTEXT_PRIORITY.status），要回到旧顺序得它调到 20 以下——已交给 tasks 车道。
 *                      段内 12 块按 contextText 的层序 +0.01，接起来与旧整段一样；兜底那块占「相关记忆」的位子。
 *   dailyProbe         turn 段：显式关联（30）之后、技能亮灯 / 外部圈定 / 说明书之前（4644–4648）
 *   lifePreferences    session 段：自定义指令（42）、线段摘要（44）、无痕（46）之后，手表口径（48）之前（4537–4540）
 *   referenceMaterial  turn 段：tailSections 第一段——「之后的待办」（tasks.later 9_010）之后、当日背景（chat.today_activity 9_100）之前
 */
export const PRIORITY = Object.freeze({ section: 20, dailyProbe: 32, lifePreferences: 47, referenceMaterial: 9_050 });

/**
 * 自己建记忆上下文的时限（毫秒）。运行时给一个提供者 1.5s（CONTEXT_TIMEOUT_MS），超了丢的是记忆的**全部**块（每日一问、偏好也没了）；
 * 旧树的 prefetch 不限时。这里给 1s，到点当没建成，退回最近 5 条——与旧树建失败时同一条路。chat 预取了的轮次不走这里。
 */
export const MEMORY_BUILD_BUDGET_MS = 1_000;
function withinBudget(promise, ms) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); timer.unref?.(); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** 旧树不截生活偏好：4 项各带一句 ≤120 字的原话 + 底线 ≤20 条 × 60 字 + 标题与收尾（life-preferences.mjs），合起来不到 2.5k。 */
const LIFE_PREFERENCES_MAX_CHARS = 2_500;

const block = (name, text, priority, budget, tier) => (text && String(text).trim() ? { block: name, text: String(text).trim(), priority, budget, tier } : null);

// ── 每日一问的守卫（settings.daily_probe）─────────────────────────────────────
// 旧树：_dailyProbe 只读不写，守卫经 context._pendingDailyProbe 交给 streamChatResponse，本轮完整走完（没出错）才
// store.updateSettings(user.id, { daily_probe })（6197–6205）。流中断 / 报错 / abort 不消耗当天机会，预览与测试也没有写盘副作用。
// 这里同样只读：守卫按 turnId 记下，回合后由记忆的回合后钩子 takePendingDailyProbe(turn) 取走、在 outcome 成功时落盘。
// 没人取（这一轮没跑完）的留着也无害，超过上限从最旧的丢。
const PENDING_PROBES_MAX = 1_000;
const pendingProbes = new Map();
const probeKey = (turn) => `${turn?.userId ?? ''}\u0000${turn?.turnId ?? ''}`;
function rememberProbe(turn, guard) {
  const key = probeKey(turn);
  pendingProbes.delete(key);
  pendingProbes.set(key, guard);
  while (pendingProbes.size > PENDING_PROBES_MAX) pendingProbes.delete(pendingProbes.keys().next().value);
}
/** 这一轮出过每日一问就回它的守卫 { date, id }（并清掉），没有回 null。落盘：settings.daily_probe = 守卫。 */
export function takePendingDailyProbe(turn) {
  const key = probeKey(turn);
  const guard = pendingProbes.get(key) ?? null;
  pendingProbes.delete(key);
  return guard;
}

/**
 * 旧 conversation.service.mjs:4239 _dailyProbe（原样，只把 new Date() 换成可注入的 now）。
 * 每日一问：一天最多引导一次（settings.daily_probe 守卫），优先未填核心槽位、其次图鉴补缺。
 * 答案回流走既有链路（抽取器槽位引导 + buildSlotPatches 回填 / entity_fact 落卡）。pause_memory 打开时不学习也不探询。
 */
function dailyProbe(userId, nowDate) {
  try {
    const settings = store.getSettings(userId);
    if (settings?.privacy_settings?.pause_memory === true) return null;
    const today = nowDate.toISOString().slice(0, 10);
    if (settings?.daily_probe?.date === today) return null;
    let probe = null;
    try {
      const mem = getMemoryStore();
      const profile = mem.getProfile(userId);
      const working = mem.getWorkingMemory(userId);
      const slotGap = getUnfilledSlots(profile, working)[0];
      if (slotGap) probe = { id: `slot:${slotGap.id}`, label: slotGap.label, hint: slotGap.hint };
    } catch { /* non-fatal */ }
    if (!probe) {
      const gap = getEntityFillGaps(store, userId, { limit: 1 })[0];
      if (gap) probe = { id: gap.id, label: gap.label, hint: gap.hint };
    }
    if (!probe) return null;
    return { section: dailyProbeSection(probe), guard: { date: today, id: probe.id } };
  } catch {
    return null;
  }
}

/**
 * 顺带一问（MEMORY_UNDERSTANDING_LOOP_2026-11 §5.5、§9 P0 ⑤；开关 MEMORY_ASK_V2=on）。和旧的每日一问三处不同：
 *   · 额度按账号时区的日子算（旧的按 UTC），另有每段对话 ≤ 1、每周 ≤ 3；
 *   · 选题按优先级（ask-bank.mjs pickAsk：价值 × 好答 × 话题相关 × 退让），不再取第一个空槽位——深一层的槽位（价值观、底线、愿景）
 *     对话里不顺带问（§5.2），题库里没有合适的才退回图鉴补缺；
 *   · 只放进上下文不算问过：守卫带着题号交给回合后，回复里真问了才记一笔（after-turn.mjs）。
 * 回 { section, guard } 或 null。
 */
function chatAskV2(turn, nowDate) {
  // 判法在引擎里（src/memory/asks.service.mjs chatAskProbe）：生产的文字回合走旧 conversation.service，用的是同一个
  return chatAskProbe(turn.userId, {
    conv: turn.conversationId || null, text: turn.message?.text ?? '', lang: turn.lang || null, mode: turn.mode ?? null, now: nowDate,
  });
}

/**
 * 召回健康度与预算诊断的计数（旧 domains/chat/orchestrator.mjs:219–228 与 recordRecallMetrics 280–286，原样）。
 * 旧树在编排器 prefetch 里记；chat 的新编排器预取时没带它们，这里在用到那份上下文的地方记一次（一轮一次）。
 */
function recordContextMetrics(memoryCtx) {
  for (const t of memoryCtx?.diagnostics?.truncated || []) {
    Metrics.incr(`memory_ctx_truncated{layer="${t.layer}"}`);
  }
  for (const w of memoryCtx?.diagnostics?.warnings || []) {
    Metrics.incr(`memory_ctx_warning{code="${w.code}"}`);
  }
  const trace = memoryCtx?.retrieval_trace;
  if (!trace) return;
  Metrics.incr(`memory_recall_path{path="${trace.path}"}`);
  for (const [route, n] of Object.entries(trace.candidates || {})) {
    if (n > 0) Metrics.incr(`memory_recall_candidates_total{route="${route}"}`, n);
  }
}

/**
 * chat 递的那份上下文：undefined＝没递（自己建）；null＝递了但它建失败了（旧 memoryCtx 为 null → 兜底）；对象＝用它。
 * 认两种形状：chat 的 { context, knowledgeBase, memoryMode }，或直接一份 context.build 的结果。
 */
function hintedContext(turn) {
  const h = turn?.hints?.memory;
  if (!h || typeof h !== 'object') return undefined;
  if ('context' in h) return h.context;
  if ('contextText' in h || 'layers' in h) return h;
  return undefined;
}

/** 当前状态 / 成长阶段的原文（旧 orchestrator.mjs:207–208）；截法同 buildMemoryContext 的 fitToBudget（不超原样返回）。 */
const stateTextOf = (userId) => renderStateContext(computeState(userId));
const narrativeTextOf = (userId) => renderNarrativeContext(getMemoryStore().getNarrative(userId, 30));

/** provideContext(turn) 的工厂。runtime 用 host 建一次，之后每轮调。now 只给测试换「今天」。 */
export function createContextProvider(host, { now = () => new Date(), buildBudgetMs = MEMORY_BUILD_BUDGET_MS } = {}) {
  bindHost(host);
  const log = host?.kernel?.log ?? console;

  /** 照旧编排器 prefetch 自己建（旧 orchestrator.mjs:191–231）：任何一步抛了都当没建成（null），由调用处退回最近 5 条。 */
  async function buildOwn(turn, memoryMode) {
    const userId = turn.userId;
    const query = turn.message?.text ?? '';
    const run = (async () => {
      const embeddingPromise = embedQuery(query).catch(() => null);
      try {
        const stateText = stateTextOf(userId); // P2: inject computed state
        const narrativeText = narrativeTextOf(userId); // P4: stored trajectory hint
        const queryEmbedding = await embeddingPromise;
        return await buildMemoryContext(userId, {
          query, maxEpisodes: 5, queryEmbedding, stateText, narrativeText,
          // 无痕对话（信任面 V2 §4.7）：不读也不写。这一行是「不读」那半边。
          memoryMode,
          // 过往对话原文那一层不把这段对话本身找回来（它已经在上下文里）
          conversationId: turn.conversationId || null,
        });
      } catch (e) {
        log.error?.('[memory] buildMemoryContext error:', e?.message || e);
        return null;
      }
    })();
    return withinBudget(run, buildBudgetMs);
  }

  /** 记忆那一整段：按层出块。没有 layers 的（只给了整串）原样出一块「相关记忆」。 */
  function sectionBlocks(userId, memoryCtx, { fromHint }) {
    const layers = memoryCtx?.layers && typeof memoryCtx.layers === 'object' ? memoryCtx.layers : null;
    if (!layers) {
      // 只有整串：它就是旧 memorySection 本身，预算是各层之和
      const recall = MEMORY_LAYERS.find((l) => l.layer === 'episodic');
      const whole = MEMORY_LAYERS.reduce((n, spec) => n + layerBudget(spec), 0);
      return [block(recall.block, neutralizeCardFences(memoryCtx?.contextText || ''), PRIORITY.section + MEMORY_LAYERS.indexOf(recall) / 100, whole, 'turn')];
    }
    // chat 预取时没给 stateText / narrativeText（旧 prefetch 给了）：这两层缺就在这里补上，截法与上限同 buildMemoryContext Step 2.5 / 2.6
    const extra = {};
    if (fromHint && !layers.current_state?.text) {
      try { extra.current_state = truncateToTokens(stateTextOf(userId), STATE_MAX_TOKENS); } catch { /* 算不出就少这一层 */ }
    }
    if (fromHint && !layers.narrative?.text) {
      try { extra.narrative = truncateToTokens(narrativeTextOf(userId), NARRATIVE_MAX_TOKENS); } catch { /* 同上 */ }
    }
    return MEMORY_LAYERS.map((spec, i) => block(
      spec.block,
      neutralizeCardFences(layers[spec.layer]?.text || extra[spec.layer] || ''),
      PRIORITY.section + i / 100,
      layerBudget(spec),
      'turn',
    ));
  }

  return async function provideContext(turn) {
    // 通话（语音回合）旧树不经 buildSystemBlocks：call-dialogue 自组轻上下文（call/call-context.mjs 只带状态摘要，标题与预算在 call/prompt.mjs），归语音回合那一方
    if (!turn?.userId || turn.channel === 'voice') return null;
    const userId = turn.userId;
    const memoryMode = turn.mode?.memory ?? turn.hints?.memory?.memoryMode ?? 'standard';
    const temporary = memoryMode === 'temporary';
    // 只有有人在看的文字回合会建记忆上下文（旧树只有 chat 编排器建；后台工作单 / 无人值守的自营委托从没给过 memoryContext）
    const attended = turn.channel === 'text' && turn.mode?.unattended !== true;
    const out = [];

    // ① 记忆那一整段（旧 4597–4603）
    let memoryCtx = hintedContext(turn);
    const fromHint = memoryCtx !== undefined;
    if (!fromHint && attended) memoryCtx = await buildOwn(turn, memoryMode);
    if (memoryCtx) recordContextMetrics(memoryCtx);
    let paused = false;
    try { paused = isMemoryPaused(userId); } catch { paused = false; }
    // 旧树以 contextText 非空为闸；chat 递的那份里没有状态 / 成长阶段两层（下面补），所以这里看的是「有这份上下文」，空层各自不出
    // 建它的那一刻是暂停 / 无痕（EMPTY_CONTEXT 带 paused: true）的也不出，免得这里再补出状态 / 成长阶段两层
    const builtEmpty = memoryCtx?.retrieval_trace?.paused === true || memoryCtx?.intent?.paused === true;
    if (memoryCtx && typeof memoryCtx === 'object' && !builtEmpty && !temporary && !paused) {
      out.push(...sectionBlocks(userId, memoryCtx, { fromHint }));
    } else if (memoryCtx === null && attended && !temporary) {
      // 记忆上下文装配失败时的兜底：最近 5 条，走情节层（不出「AI 不可见」与旧版本，暂停记忆时为空）。无痕对话不读记忆，兜底也一样。
      let memories = [];
      try { memories = recentOwnEpisodes(userId, { limit: 5 }); } catch { memories = []; }
      out.push(block('memory.recent', recentMemoriesSection(memories), PRIORITY.section + MEMORY_LAYERS.findIndex((l) => l.layer === 'episodic') / 100, RECENT_MAX_CHARS, 'turn'));
    }

    // ② 每日一问：是在**往画像里补东西**，无痕对话里问了也记不下，不问（信任面 V2 §4.7）；暂停记忆由 dailyProbe 自己拦
    if (!temporary) {
      const probe = askV2Enabled() ? chatAskV2(turn, now()) : dailyProbe(userId, now());
      if (probe) {
        out.push(block('memory.daily_probe', probe.section, PRIORITY.dailyProbe, DAILY_PROBE_MAX_CHARS, 'turn'));
        rememberProbe(turn, probe.guard);
      }
    }

    // ③ 生活偏好（G18 / R2 的家）：所有角色读**同一份**。它住在画像上，所以无痕对话与暂停记忆时不读——与 buildMemoryContext 的隐私出口同一口径
    if (!temporary && !paused) {
      let lifePreferences = {};
      try { lifePreferences = getMemoryStore().getLifePreferences(userId); } catch { lifePreferences = {}; }
      out.push(block('memory.life_preferences', renderPreferenceBlock(lifePreferences), PRIORITY.lifePreferences, LIFE_PREFERENCES_MAX_CHARS, 'session'));
    }

    // ④ 资料集片段：用户这一句圈定的资料集里检索到的原文（chat 预取）。旧树这一段不看无痕 / 暂停，照旧
    const kb = turn.hints?.memory?.knowledgeBase;
    if (kb?.length) {
      let lang = turn.lang;
      if (!lang) { try { lang = store.getSettings(userId)?.language; } catch { lang = undefined; } }
      out.push(block('memory.reference_material', buildKbRefsBlock(langKey(lang), kb), PRIORITY.referenceMaterial, KB_REFS_MAX_CHARS, 'turn'));
    }

    const blocks = out.filter(Boolean);
    return blocks.length ? blocks : null;
  };
}

export default { createContextProvider, takePendingDailyProbe, PRIORITY, MEMORY_BUILD_BUDGET_MS };
