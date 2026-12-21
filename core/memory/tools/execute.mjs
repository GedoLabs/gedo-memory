// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 记忆 9 个对话工具的执行体（旧 services/conversation.service.mjs executeTool 里那几支，逐字移植；行号是旧文件的）。
 * 只换了依赖：
 *   · userId / opts.conversationId / opts.turnId → 运行时的 ctx；
 *     opts.userText（forget_memory 让说「忘掉」的那句原话也退场）ctx 里没有，读 ctx.hints.memory.userText，没给就只按 turnId 对原文层
 *   · store.* → 引擎的 Store() 适配器（src/lib/store.mjs）；旧树的 memory/* → 引擎 src/memory/ 下的同名文件
 *   · store.getInsightStats（show_snapshot 的周 / 月）→ context 端口的 insightStats（11-03 进了端口表，提供方是 tasks；没给时 snapshotStats 抛、点名端口）
 *   · console.* → host.kernel.log
 * 返回值的形状与旧的一字不差：客户端按它画卡（memory_list / memory_forget / source_card / snapshot），
 * 回合后钩子按它收 capture_memory 存下的原文与 forget_memory 忘掉的内容（../after-turn.mjs 的 toolFacts）。
 */
import { Store } from '../src/lib/store.mjs';
import { port, hasPort } from '../src/_host/binding.mjs';
import { captureMemory, findExistingMemory } from '../src/memory/capture.mjs';
import { routeCount } from '../src/memory/provisional-write.mjs';
import { normalizeTags } from '../src/memory/types.mjs';
import { recallOwnEpisodes } from '../src/memory/recall.mjs';
import { isMemoryPaused } from '../src/memory/context-builder.mjs';
import { applyForget } from '../src/memory/forget-request.mjs';
import { numericDualWriteEnabled, recordLinesFor } from '../src/memory/record-link.mjs';
import { normalizePreference, preferenceSuggestPayload } from '../src/memory/life-preferences.mjs';
import { suggestProcedure } from '../src/memory/procedures.mjs';

const store = Store();

/** 档案检索工具（O1）的注入预算：单片段 / 总量 / 条数上限（旧 1180–1183，原样）。 */
export const ARCHIVE_TOOL_EXCERPT_CHARS = 600;
export const ARCHIVE_TOOL_TOTAL_CHARS = 2400;
export const ARCHIVE_TOOL_DEFAULT_ITEMS = 5;
export const ARCHIVE_TOOL_MAX_ITEMS = 8;

/** 档案块的位置 → 一个短标记（给模型引用用，语言中立）：p. 3 / pp. 3–5 / slide 4 / sheet: Budget（旧 5243–5250，原样）。 */
export function locLabel(loc) {
  if (!loc || !loc.kind) return null;
  if (loc.kind === 'sheet') return `sheet: ${loc.from}${loc.to ? ` – ${loc.to}` : ''}`;
  const span = loc.to && loc.to !== loc.from ? `${loc.from}–${loc.to}` : `${loc.from}`;
  if (loc.kind === 'slide') return `slide${loc.to && loc.to !== loc.from ? 's' : ''} ${span}`;
  return `${loc.to && loc.to !== loc.from ? 'pp.' : 'p.'} ${span}`;
}

/**
 * 暂停长期记忆时两个记忆工具的回法：说明白是暂停，不是没有。`success` 照各自「空结果」时的口径
 * （search_memory 空也算 true、show_memory_list 空算 false）——深度任务按它决定记不记这一步的证据（旧 4944–4956，原样）。
 */
export function memoryPausedResult({ success }) {
  return {
    success,
    empty: true,
    paused: true,
    message: '长期记忆暂停中，这一轮不读记忆。',
    next_hint: '用户暂停了长期记忆。别说「没找到」或「不记得」，告诉用户记忆暂停中，要用就去设置里打开。',
  };
}

/** 暂停长期记忆时写记忆的工具的回法：如实说没记，别让模型说「记住了」。 */
export function memoryPausedWriteResult() {
  return {
    success: false,
    paused: true,
    message: '长期记忆暂停中，这条没有保存。',
    next_hint: '用户暂停了长期记忆，这期间不记新的。照实说这条没记下，要记就去设置里打开；不要说「我记住了」。',
  };
}

/**
 * 用真实数据构建一张 memory_list 卡（tool-driven，供 show_memory_list 用）：条目及其
 * 真实 memory_id（episode id）由后端检索，彻底避免模型编造 memory_id。检索走情节层，
 * 「AI 不可见」与已被改正的旧版本不进卡。（旧 4958–4971，原样）
 */
export async function buildMemoryListCard(userId, query) {
  const items = (await recallOwnEpisodes(userId, query, { limit: 6 })).map(m => ({
    memory_id: m.id,
    content: m.content_raw || '',
    ...(m.tags?.length ? { tags: m.tags } : {}),
    ...(m.created_at ? { created_at: m.created_at } : {}),
  }));
  return { card_type: 'memory_list', variant: 'inline', ...(query ? { query } : {}), items };
}

/**
 * 周 / 月快照的统计：旧 store.getInsightStats（lib/store.mjs:6920，tasks 的数据：待办落期、完成率、活跃目标，外加新增记忆数）。
 * 引擎不认识待办，这一份由宿主的 context 端口给（tasks 的 insights.stats）；端口表还没有这个方法——缺了就抛，点名缺的是哪个，
 * 运行时把它收成一次失败的工具调用（tool_failed），不编数字。
 */
async function snapshotStats(userId, opts) {
  const ctxPort = hasPort('context') ? port('context') : null;
  if (typeof ctxPort?.insightStats !== 'function') {
    throw new Error('@gedo/memory: host.ports.context.insightStats is not provided (show_snapshot week / month needs the old store.getInsightStats shape)');
  }
  return ctxPort.insightStats(userId, opts);
}

/**
 * 用真实数据构建一张 snapshot 卡（tool-driven，供 show_snapshot 用）：统计口径与
 * 复盘/洞察一致（getInsightStats），today 走当日任务；数字由后端算，不让模型估。（旧 4915–4942；三处读数换成 await，端口可能是异步的）
 */
export async function buildSnapshotCard(userId, period) {
  const p = period === 'today' ? 'today' : period === 'month' ? 'month' : 'week';
  const stats = [];
  let summary = '';

  if (p === 'today') {
    const today = (await store.listTodayTasks(userId)) || [];
    const done = today.filter(t => t.status === 'done').length;
    const activeGoals = ((await store.listGoals(userId)) || [])
      .filter(g => g.status === 'active' && (g.level ?? 'objective') === 'objective').length;
    stats.push({ label: '今日完成', value: `${done}/${today.length}` });
    stats.push({ label: '进行中目标', value: activeGoals });
    summary = today.length ? `今天完成了 ${done}/${today.length} 个任务。` : '今天还没有安排任务。';
  } else {
    const s = await snapshotStats(userId, { periodType: p === 'month' ? 'monthly' : 'weekly' });
    stats.push({ label: '完成任务', value: `${s.completedTasks}/${s.totalTasks}` });
    stats.push({ label: '完成率', value: s.completionRate, unit: '%' });
    stats.push({ label: '活跃目标', value: s.activeGoals });
    if (s.newMemories) stats.push({ label: '新增记忆', value: s.newMemories });
    summary = `本${p === 'month' ? '月' : '周'}完成 ${s.completedTasks} 项任务（完成率 ${s.completionRate}%），${s.activeGoals} 个目标进行中。`;
  }

  return { card_type: 'snapshot', variant: 'inline', period: p, stats, summary };
}

// ── 九个执行体：(args, ctx, env) → 结果；env = { log } ─────────────────────────

/** 旧 2613–2664。 */
export function captureMemoryTool(args, ctx, { log }) {
  const userId = ctx.userId;
  if (isMemoryPaused(userId)) return memoryPausedWriteResult();
  // v2 B5：旧层 item + 四层 episode 双写走 captureMemory 单入口（互链 id，embed-on-write）
  const type = args.type || 'important_info';
  // 模型交来的 tags 不保证是数组（schema 不被强制）—— 这里钳一次，
  // 下面撤销凭据的 payload 才和落库的那份一致。
  const tags = normalizeTags(args.tags);
  // 去重 B1：已经有一模一样的就不再写——
  // 此前先写碎片、后建候选，候选判重只拦得住候选，同一句调两次就是两条碎片。如实回「记过了」，模型据此跟用户说。
  const existing = findExistingMemory({ store, userId, contentRaw: args.content, type });
  if (existing) {
    routeCount('memory', 'dropped_dup_tool');
    const ep = existing.episode || null;
    return {
      success: true,
      duplicate: true,
      memoryId: ep?.legacy_item_id || ep?.id || existing.capture?.memory_item_id || null,
      captureId: existing.capture?.id || null,
      // 撞上的是不让 AI 提起的那条：不把它的正文交回模型
          memory: ep && !ep.ai_excluded ? { id: ep.legacy_item_id || ep.id, content_raw: ep.content_raw, tags: ep.tags, type: ep.type } : null,
      message: '这条之前已经记过了，没有再存一遍。',
    };
  }
  const { item, episode } = captureMemory({
    store, userId,
    type,
    contentRaw: args.content,
    tags,
    source: 'chat',
    writeOrigin: 'chat_tool',    // 模型主动调工具写的：可撤销但没经用户确认
    contentStruct: { summary: args.content?.slice(0, 80) },
    reminderDate: args.reminder_date || null,
    onEpisodeError: (e) => log.error('[ConversationService] addEpisode error:', e),
  });
  // 被「以后也别再记这个」拦下（信任面 V2 §2.3）：如实回，别假装记下了——
  // 模型据此可以跟用户说一句「这条你之前让我别记了」，而不是编一个成功回执。
  if (!item) {
    return {
      success: false,
      skipped: 'forgotten',
      message: '这条你之前让我不要再记了，所以没有保存。',
    };
  }
  // 撤销凭据（信任面 V1 §4.2）：这条路此前**只写不留凭据**——模型自己决定
  // 记下来，用户既看不到也撤不回，而它与「对话高重要度直落」在语义上完全同级
  // （都是没经确认的自动收下），后者一直有 saved capture 可撤销。补上这条，
  // 「保存记忆 → 可撤销」在画板上才成立（COMPANION_SURFACE P3）。
  let captureId = null;
  try {
    const capture = store.createCapture(userId, {
      kind: 'memory', status: 'saved',
      payload: { type, content: args.content, tags },
      confidence: 0.9, confidence_explicit: false,
      importance: 'high',
      episode_id: episode?.id || null,
      memory_item_id: item.id,
    });
    captureId = capture?.id || null;
  } catch (e) {
    log.error('[ConversationService] capture_memory undo-token error:', e);
  }
  return {
    success: true,
    memoryId: item.id,
    captureId,
    memory: { id: item.id, content_raw: item.content_raw, tags: item.tags, type: item.type },
    message: '已记进记忆',
  };
}

/** 旧 3116–3186。档案层 O1：模型主动检索资料原文。零 LLM（archiveSearch 是嵌入+关键词的确定性打分），因此不耗智能点，与 chips 路径同口径。 */
export async function personalArchiveSearchTool(args, ctx, { log }) {
  const userId = ctx.userId;
  const q = String(args.query || '').trim();
  if (!q) return { success: false, message: '检索词是空的。' };
  const { archiveSearch } = await import('../src/memory/archive-search.mjs');
  const limit = Math.max(1, Math.min(ARCHIVE_TOOL_MAX_ITEMS, Number(args.limit) || ARCHIVE_TOOL_DEFAULT_ITEMS));
  let hits;
  try {
    hits = await archiveSearch(userId, { q, limit });
  } catch (e) {
    log.warn('[archive-tool] search failed:', e?.message || e);
    return { success: false, message: '档案检索这会儿没能跑起来，先按你已有的信息回答。' };
  }
  if (!hits.length) {
    return {
      success: false,
      // 这一支才是「查了但没有」；上面两支（检索词为空、检索没跑起来）是真失败，
      // 不带 empty —— 客户端据此把它们画成失败而不是「没找到」。
      empty: true,
      // 空结果要说清「是档案里没有」而不是「查不了」——否则模型会转去编。
      message: `资料里没有和「${q}」相关的内容（可能是还没导入，或者用词不同）。`,
      next_hint: '如实说资料里没找到，不要凭印象补内容；可以建议用户换个说法或把相关文件导进来。',
    };
  }
  // 预算截断：单片段与总量双封顶。片段是原文，不截断会一次吃掉几千 token。
  // （LLM 压缩再注入是后续优化项，v1 先用确定性截断——零延迟、零成本、可预期。）
  let budget = ARCHIVE_TOOL_TOTAL_CHARS;
  const excerpts = [];
  for (const h of hits) {
    if (budget <= 0) break;
    const text = String(h.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const room = Math.min(ARCHIVE_TOOL_EXCERPT_CHARS, budget);
    const clipped = text.length > room ? `${text.slice(0, room)}…` : text;
    budget -= clipped.length;
    excerpts.push({
      source: h.title || '未命名资料',
      source_id: h.source_id,
      // 深链：用户点它直接在知识库里打开那份文件（原件、预览、提取到记忆都在那儿）。
      // 给现成的链接而不是让模型自己拼——拼错的链接比没有链接更糟。
      open_url: `/app/memory?view=knowledge&src=${h.source_id}`,
      // 第几页 / 第几张幻灯片 / 哪张表（10-13，按页引用；老来源没有）
      ...(h.loc ? { where: locLabel(h.loc) } : {}),
      text: clipped,
    });
  }
  return {
    success: true,
    query: q,
    excerpts,
    // 资料卡（⟨09-07 D13⟩）：命中的是**文件这个对象**时，用户要的是打开它。
    // 后端按检索结果拼好（含深链），模型只负责决定说不说——它编不出一个
    // 能打开的 source_id。
    card: {
      card_type: 'source_card',
      query: q,
      items: excerpts.slice(0, 4).map((e) => ({
        source_id: e.source_id,
        title: e.source,
        snippet: String(e.text || '').slice(0, 120),
        open_url: e.open_url,
      })),
    },
    // archiveSearch 命中预算护栏时挂 truncated（不可枚举，显式取）。
    ...(hits.truncated ? { partial_scan: true } : {}),
    next_hint: hits.truncated
      ? '这些片段只扫了最近一批资料，不是全库。回答时带上出处（哪份资料），并说明可能还有更早的资料没覆盖到。'
      : '回答时带上出处（哪份资料；片段带 where 的连页码 / 幻灯片号 / 表名一起说，例如「体检报告第 3 页」）。片段是原文摘录，不要当成用户本人说过的话。用户可能想打开原件——把 open_url 原样写成 Markdown 链接（如 [体检报告2025](/app/memory?view=knowledge&src=src_xxx)），**不要自己拼链接**。',
  };
}

/** 旧 3188–3249。档案层 O2：拿着 source_id 展开正文。与 O1 是同一条链的两步——索引之后才是正文。 */
export async function getSourceExcerptTool(args, ctx) {
  const userId = ctx.userId;
  const sid = String(args.source_id || '').trim();
  if (!/^src_[\w-]+$/.test(sid)) return { success: false, message: '资料 id 不对。' };
  const SourceStore = await import('../src/memory/source-store.mjs');
  const meta = SourceStore.getSource(userId, sid);
  // 归属由 getSource 保证（它只在这个用户的目录里找）——拿别人的 id 来只会是 null
  if (!meta) return { success: false, message: '找不到这份资料（可能已被删除）。' };
  // 与档案检索同一道闸（信任面 V3 §7 K-1）：这是模型主动读档，敏感资料只在用户
  // 自己圈定时才进上下文。此前检索那一步挡住了，这一步没挡——模型只要拿到（或猜到）
  // source_id 就能把整份敏感资料展开出来。
  const { mayProcessWithAI } = await import('../src/memory/source-privacy.mjs');
  if (!mayProcessWithAI(meta)) {
    return { success: false, message: '这份资料被标为敏感，不能由你主动读取；用户在对话里圈定它时才会给你。' };
  }
  // 导入的编程会话：只出记忆候选，原文不展开给模型（AI_CODING_SESSIONS_IMPORT_SPEC §7 第 2 条）
  if (SourceStore.isCodingSessionSource(meta)) {
    return { success: false, message: '这是导入的编程会话，原文不作参考；用你已有的记忆回答。' };
  }
  const limit = Math.max(1, Math.min(6, Number(args.limit) || 3));
  const q = String(args.query || '').trim().toLowerCase();
  let chunks = [];
  try {
    for (const c of SourceStore.readChunks(userId, sid)) {
      chunks.push({ text: String(c?.text || ''), loc: c?.meta?.loc || null });
      if (chunks.length >= 400) break; // 与 archiveSearch 同款线扫封顶
    }
  } catch { chunks = []; }
  if (chunks.length === 0) {
    return { success: false, empty: true, message: '这份资料还没有可读的正文（可能仍在解析）。' };
  }
  // 给了 query 就按命中词数粗排（确定性、零 LLM、零嵌入）；没给就从头给。
  let picked = chunks;
  if (q) {
    const terms = q.split(/\s+/).filter(Boolean);
    picked = chunks
      .map((c, i) => ({ c, i, score: terms.reduce((n, t) => n + (c.text.toLowerCase().includes(t) ? 1 : 0), 0) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.i - b.i)
      .map((x) => x.c);
    if (picked.length === 0) picked = chunks;
  }
  let budget = ARCHIVE_TOOL_TOTAL_CHARS;
  const excerpts = [];
  for (const { text, loc } of picked.slice(0, limit)) {
    if (budget <= 0) break;
    const flat = text.replace(/\s+/g, ' ').trim();
    if (!flat) continue;
    const room = Math.min(ARCHIVE_TOOL_EXCERPT_CHARS, budget);
    const clipped = flat.length > room ? `${flat.slice(0, room)}…` : flat;
    budget -= clipped.length;
    excerpts.push({ ...(loc ? { where: locLabel(loc) } : {}), text: clipped });
  }
  return {
    success: true,
    source_id: sid,
    source: meta.title || meta.origin?.filename || '未命名资料',
    total_chunks: chunks.length,
    excerpts,
    next_hint: '回答时带上出处（哪份资料）。片段是原文摘录，不要当成用户本人说过的话。',
  };
}

/** 旧 3757–3786。 */
export async function searchMemoryTool(args, ctx) {
  const userId = ctx.userId;
  // 走情节层（memory/recall.mjs），不走旧层 store.searchMemory：后者不认「AI 不可见」与
  // 已被改正的旧版本。
  if (isMemoryPaused(userId)) return { ...memoryPausedResult({ success: true }), query: args.query, results: [], count: 0, total: 0 };
  const items = await recallOwnEpisodes(userId, args.query, { limit: 5 });
  // 数值双写：链着记录的碎片带上记录现值（现读现取——改了价只改记录，这一行跟着变）
  const recLines = numericDualWriteEnabled() ? await recordLinesFor(userId, items).catch(() => new Map()) : null;
  return {
    success: true,
    query: args.query,
    results: items.map(m => ({
      id: m.id,
      type: m.type,
      content: m.content_raw?.slice(0, 200),
      ...(recLines?.get(m.id) ? { record: recLines.get(m.id) } : {}),
      // 分级存储（§4.4）：冷藏 / 未确认要让模型看得见；整理器照抄的原话补回改写丢掉的细节（只在有时带）
      ...(m.tier ? { tier: m.tier } : {}),
      ...(typeof m.content_struct?.quote === 'string' && m.content_struct.quote ? { quote: m.content_struct.quote.slice(0, 120) } : {}),
      tags: m.tags || [],
      created_at: m.created_at,
      // Provenance — let the model attribute/hedge recalled facts.
      source: m.source,
      confidence: m.confidence,
      ...(m.authority ? { authority: m.authority } : {}),
    })),
    count: items.length,
    total: items.length,
    empty: items.length === 0,
  };
}

/** 旧 3788–3812。 */
export function forgetMemoryTool(args, ctx) {
  const userId = ctx.userId;
  // B5：立刻对 AI 不可见 + 遗忘指纹 + 说「忘掉」的那句原话退场，回执可撤销（memory/forget-request.mjs）
  if (isMemoryPaused(userId)) return memoryPausedResult({ success: false });
  const ids = (Array.isArray(args.memory_ids) ? args.memory_ids : []).map(String).filter(Boolean);
  if (!ids.length) {
    return { success: false, error: 'no_memory_ids', message: '先用 search_memory 找到要忘的那几条，再把它们的 id 传进来。' };
  }
  // 旧 opts.userText（这一轮用户的原话）：运行时的 ctx 不带消息正文，调用方经 hints.memory.userText 递；没递就只按 turnId 对原文层
  const userText = typeof ctx.hints?.memory?.userText === 'string' ? ctx.hints.memory.userText : null;
  const { capture, items } = applyForget({ id: userId }, {
    episodeIds: ids, conversationId: ctx.conversationId || null, turnId: ctx.turnId || null,
    requestText: userText || null, origin: 'chat_tool',
  });
  if (!capture) {
    return { success: false, empty: true, message: '没有找到这几条记忆（可能已经忘掉或删掉了）。' };
  }
  return {
    success: true,
    forgotten: items.length,
    forgotten_contents: items.map((it) => it.content.slice(0, 200)),
    card: {
      card_type: 'memory_forget', variant: 'inline', capture_id: capture.id, undo_until: capture.payload.undo_until,
      items: items.map((it) => ({ memory_id: it.id, content: it.content.slice(0, 200) })),
    },
    message: `已忘掉 ${items.length} 条`,
  };
}

/** 旧 2838–2847。 */
export async function showSnapshotTool(args, ctx) {
  // 路线 B：快照数字由后端按真实数据算，不再靠模型手写 snapshot 围栏（那会编数字）。
  const card = await buildSnapshotCard(ctx.userId, args.period);
  return {
    success: true,
    card,
    message: '已展示真实状态快照',
    next_hint: '快照卡片已用真实数据渲染给用户。回复保持 1-2 句点评，不要把卡片里的数字再抄一遍。',
  };
}

/** 旧 2390–2418。生活偏好（G18）：进确认收件箱，不直接写画像。 */
export function suggestPreferenceTool(args, ctx) {
  const userId = ctx.userId;
  if (isMemoryPaused(userId)) return memoryPausedWriteResult();
  const accepted = normalizePreference(args?.key, args?.value, { quote: args?.quote });
  if (!accepted.ok) {
    return { success: false, message: `这条偏好没记下：${accepted.reason}`,
      next_hint: '受控值写错了就别硬记 —— 照实说这条没记下，或者换一个词表里的值。' };
  }
  const quote = String(args?.quote || '').trim();
  if (!quote) return { success: false, message: 'suggest_preference 需要他自己说的那一句原话。' };
  const payload = preferenceSuggestPayload(accepted, { source_record_id: args?.source_record_id });
  try {
    // 同一条不重复堆进收件箱（与 record_suggest 同款去重）。
    if (store.findDuplicateCapture?.(userId, { kind: 'preference_suggest', payload })) {
      return { success: true, message: '这条偏好之前已经在待确认里了，没有重复记。' };
    }
    store.createCapture(userId, {
      kind: 'preference_suggest', status: 'pending', payload,
      confidence: 0.6, importance: 'normal', source: 'chat',
    });
  } catch (e) {
    return { success: false, message: `偏好没记下：${e?.message || e}` };
  }
  return {
    success: true,
    message: '已放进待确认',
    next_hint: '**还没有写进画像**——它在「待确认」里等他点。回复里最多一句带过（「顺手记下了，'
      + '你在待确认里能看到」），**不要**说「我记住了」，也不要为这件事单独写一段。',
  };
}

/** 旧 2420–2437。做法（O4）：只在他明说或反复纠正时提，进确认收件箱，不直接写。 */
export function suggestProcedureTool(args, ctx) {
  const r = suggestProcedure(ctx.userId, args || {}, { conversationId: ctx.conversationId || null });
  if (!r.ok) {
    const why = {
      no_title: '缺了这是哪件事的做法', no_steps: '缺了具体怎么做', no_basis: 'basis 只能是 explicit 或 repeated_correction',
      needs_quote: '明说的做法至少要一句他的原话', needs_two_quotes: '反复纠正至少要两句他的原话',
      quote_not_found: '原话在这段对话里找不到——要用他自己说的那几句，不是转述', same_message: '两句原话出自同一条消息，算不上反复纠正',
      memory_paused: '他暂停了长期记忆',
    }[r.reason] || r.reason;
    return { success: false, message: `这个做法没记下：${why}`, next_hint: '照实说没记下就好，不要说「我记住了」。' };
  }
  return {
    success: true,
    message: r.duplicate ? '这个做法之前已经在待确认里了，没有重复记。' : '已放进待确认',
    next_hint: '**还没有生效**——它在「待确认」里等他点。回复里最多一句带过，**不要**说「我记住了」。',
  };
}

/** 旧 3281–3299。 */
export async function showMemoryListTool(args, ctx) {
  const userId = ctx.userId;
  // 路线 B：记忆条目及其真实 ID 由后端检索，不再靠模型编 memory_id。
  // 暂停记忆时 recallOwnEpisodes 回空集——那不是「没有」，别让模型说「没找到相关记忆」。
  if (isMemoryPaused(userId)) return memoryPausedResult({ success: false });
  const card = await buildMemoryListCard(userId, args.query);
  if (!card.items.length) {
    return {
      success: false,
      empty: true,
      message: args.query ? `没有找到和"${args.query}"相关的记忆。` : '目前还没有记录任何记忆。',
    };
  }
  return {
    success: true,
    card,
    message: `已展示 ${card.items.length} 条相关记忆`,
    next_hint: '记忆卡片已渲染给用户。回复保持简短，不要逐条复述记忆内容。',
  };
}

export const EXECUTORS = Object.freeze({
  capture_memory: captureMemoryTool,
  personal_archive_search: personalArchiveSearchTool,
  get_source_excerpt: getSourceExcerptTool,
  search_memory: searchMemoryTool,
  forget_memory: forgetMemoryTool,
  show_snapshot: showSnapshotTool,
  suggest_preference: suggestPreferenceTool,
  suggest_procedure: suggestProcedureTool,
  show_memory_list: showMemoryListTool,
});
