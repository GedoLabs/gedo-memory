// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter sink + plugin:ingest-hooks — 旧树：captureToCandidate（候选行 → 上屏形状）与 _postProcessTurn（回合后抽记忆、出候选，旧 6352–7034 行）连同它用的 createRecordSuggestions（旧 7036–7126 行）都是记忆的逻辑，原样搬进来；之后再依次叫别的模块登记的 host.ports.plugins.ingestHooks[].afterTurn(turn)，它们交回的候选接在后面*/
/**
 * 旧文件是运行时的对话编排器（7k 行），引擎与记忆的回合后钩子从它拿这几样（migration/adapters.json）：
 *   captureToCandidate   memory/inbox.service.mjs 拼收件箱条目时用；纯函数，依赖的两个文案函数都在引擎里
 *   _postProcessTurn     after-turn.mjs（runtime 的回合后钩子）与 services/session-ingest.service.mjs（外部会话每个用户轮）调；
 *                        正文是旧函数原样（改名 postProcessOwn，只这一处），store 方法经 Store 适配器、记录草稿查重经 records 插件点
 *
 * 搬来以后唯一多出来的一步：记忆自己的处理跑完，再交给别的模块登记的 ingestHooks.afterTurn（同一组闸），它们交回的候选接在后面。
 * turn 的键名对齐，旧函数的第 4 个参数原样放在 opts：
 *   { userId, user, turnId, conversationId, sourceKey, message: { text }, history, opts }
 * 一个钩子抛错只记日志、接着叫下一个——旧编排器里 _postProcessTurn 出错同样只是 console.error，不打断这一轮。
 */
import { port, plugins, kernel } from '../_host/binding.mjs';
import { Store, withStoreBatch } from '../lib/store.mjs';
import * as Metrics from '../lib/metrics.mjs';
import { normalizeForDedup, isNearDuplicate } from '../lib/dedup.mjs';
import { resolveNow, toWallClock, accountTimezone } from '../lib/timezone.mjs';
import { captureMemory, buildKnownItems, dedupMode, classifyAgainstMemory, markRestated, noveltyGateMode, assessNovelty } from '../memory/capture.mjs';
import { slotLabel, getUnfilledSlots, getSlot, buildSlotPatches } from '../memory/core-slots.mjs';
import { normalizeCounterpart, aboutCounterpart, exactPersonCard } from '../memory/counterpart.mjs';
import { embedEpisodesBatch } from '../memory/embedding.mjs';
import { langOf } from '../memory/engines/i18n.mjs';
import { getEntityFillGaps, detectEntityMentions } from '../memory/entity-registry.mjs';
import { entityFactValue } from '../memory/entity-relation.mjs';
import { markDirty as markEntitySummaryDirty } from '../memory/entity-summary.service.mjs';
import { stripEphemeralContext } from '../memory/ephemeral.mjs';
import { parseEventTimeFromText } from '../memory/event-time.mjs';
import { detectForgetRequest, detectUndoForget, restatesForgetRequest } from '../memory/forget-detect.mjs';
import { resolveForgetRequest, applyForget, coversForgotten, mentionsTerm, forgetUndoable } from '../memory/forget-request.mjs';
import { resolveExtractedLifeEvent, classifyLifeEventByRules } from '../memory/life-event.mjs';
import { organizerEnabled } from '../memory/organizer.mjs';
import { coldBudgetFor, writeProvisionalFragment, routeCount } from '../memory/provisional-write.mjs';
import { ingestTurnRaw } from '../memory/raw-layer.mjs';
import { numericDualWriteEnabled, matchDraftToUnits, unitIdFor } from '../memory/record-link.mjs';
import { scrubFields } from '../memory/secret-scrub.mjs';
import { getMemoryStore } from '../memory/store/index.mjs';
import { findSupersedeTargets, findValueConflicts } from '../memory/supersede.mjs';
import { tierSweepEnabled } from '../memory/tier-maintenance.mjs';
import { tieredWriteEnabled, tierThresholds, decideRoute, specificityOf, IMPACT_BY_IMPORTANCE, tierOf, salienceOf } from '../memory/tiering.mjs';
import { episodeFingerprint, episodeAnnotations } from '../memory/types.mjs';
import { preferenceSuggestContent } from '../memory/preference-suggest-copy.mjs';
import { recordSuggestContent } from '../records/suggest-copy.mjs';
import { analyzeRecordDrafts, analyzeMessage, extractionPayloadFields } from './extract.service.mjs';
import { RecordService } from './record.service.mjs';

// 旧文件第 165 行（Store 适配器是惰性的：装载期不碰宿主）
const store = Store();
// 旧文件第 70 行在装载期解构 getMemoryStore()；这里改成调用时现取（适配器装载期不碰宿主），用法不变
const getProfile = (...a) => getMemoryStore().getProfile(...a);
const updateProfile = (...a) => getMemoryStore().updateProfile(...a);
const getWorkingMemory = (...a) => getMemoryStore().getWorkingMemory(...a);
const updateWorkingMemory = (...a) => getMemoryStore().updateWorkingMemory(...a);

/**
 * Public, serialisable view of a capture row (for SSE / API responses).
 * `lang` localizes the core-slot label shown in the capture chip ('en' default,
 * 'zh' keeps Chinese) — pass `langOf(userId)` so it follows the account language.
 */
export function captureToCandidate(capture, lang = 'en') {
  // 生活偏好候选：界面按 pref_* 自己拼（键名与受控值不上屏）。content 在读出时按账号语言
  // **重拼**，不照搬落库那句 —— 那句是写死的中文外壳加裸键名，而旧客户端只会渲染 content。
  const pref = capture.kind === 'preference_suggest' ? (capture.payload || {}) : null;
  return {
    id: capture.id,
    kind: capture.kind,
    status: capture.status,
    importance: capture.importance,
    confidence: capture.confidence,
    slot_id: capture.slot_id,
    slot_label: capture.slot_id ? slotLabel(capture.slot_id, lang) : null,
    type: capture.payload?.type || null,
    content: pref ? preferenceSuggestContent(pref, lang) : capture.payload?.content || '',
    title: capture.payload?.title || null,
    due_date: capture.payload?.due_date || null,
    tags: capture.payload?.tags || [],
    // entity_fact / entity_suggest chips (图鉴)
    entity_id: capture.payload?.entity_id || null,
    entity_name: capture.payload?.entity_name || capture.payload?.name || null,
    entity_type: capture.payload?.entity_type || null,
    fact_key: capture.payload?.k || null,
    fact_value: capture.payload?.v || null,
    pref_key: pref?.pref_key || null,
    pref_value: pref?.pref_value || null,
    pref_quote: pref?.quote || null,
    source_id: capture.source_id || null, // 来源中心：归属来源（导入候选按来源分组确认）
    source: capture.source || null,       // 候选来路：auto_extract / import / mcp（外部 AI 写入，E4）
    // 一分钟搬家（I1）：别家 AI 给的类别（确认页按它分组）、它记下这条的日期、人物行的名字、
    // 来自哪家（分组抬头写「这是 ChatGPT 对你的理解」）。别的来路都没有这几个键。
    category: capture.payload?.category || null,
    said_at: capture.payload?.said_at || null,
    person_name: capture.payload?.person?.name || null,
    platform: capture.payload?.platform || null,
    // 「凭什么」（信任面 V1 §6.4）：确认前就该看得到原话——确认卡上只有结论而
    // 没有来路时，用户唯一能做的判断是「看起来对不对」，那不是核对。
    evidence: Array.isArray(capture.evidence) ? capture.evidence : [],
    // 整理批次（O2）：同一批共用 run_id；合并给两条（留哪条、并掉哪条），归档给那一条。
    // 只有 organize_* 才有这个键——界面靠它把整理提议画成「两条并一条 / 这条不再提起」。
    ...((capture.kind === 'organize_merge' || capture.kind === 'organize_archive') ? {
      organize: {
        run_id: capture.payload?.run_id || capture.turn_id || null,
        ...(capture.payload?.keep ? { keep: capture.payload.keep } : {}),
        ...(capture.payload?.drop ? { drop: capture.payload.drop } : {}),
        // 去重 B4：一张卡合一组（drops 是要并掉的那几条；旧卡只有 drop）
        ...(Array.isArray(capture.payload?.drops) && capture.payload.drops.length ? { drops: capture.payload.drops } : {}),
        ...(capture.payload?.episode ? { episode: capture.payload.episode } : {}),
      },
    } : {}),
    created_at: capture.created_at,
  };
}

/** 钩子失败记一笔：有宿主用 host.kernel.log，没有就落回 console（与旧编排器的 console.error 同一个意思）。 */
function warn(...args) {
  let log = null;
  try { log = kernel()?.log ?? null; } catch { /* 没绑宿主 */ }
  if (typeof log?.warn === 'function') log.warn(...args);
  else console.warn(...args);
}

// ── 旧 conversation.service.mjs:6352–7034（原样；只把函数名改成 postProcessOwn）──
async function postProcessOwn(user, newMessage, conversationMessages, opts = {}) {
  // Privacy kill switch: when long-term memory is paused, don't learn —
  // skip auto-extraction and working-memory continuity writes entirely.
  if (store.getSettings(user.id)?.privacy_settings?.pause_memory === true) return [];
  // 无痕对话（信任面 V2 §4.7）：与全局暂停同一条出口——不抽取、不产候选、
  // 不刷工作记忆。区别只在作用域：那个是账号级开关，这个是这条对话的属性。
  if (opts.memoryMode === 'temporary') return [];

  // 这一轮发生的时刻（B3）：处理旧消息（导入的聊天、晚处理的转写、评测回放）时由调用方给，抽取的「今天是」、
  // 原文 / 碎片的记下时间、相对时间换算、显著度与近况转冷藏的起点都按它；不给就是此刻（线上对话照旧）。
  // 候选的 created_at、冷藏日额度、去重窗口仍按真实时钟——它们记的是「什么时候进的收件箱」，回填了会一进来就过期。
  const now = resolveNow(opts.now);
  // 这一轮的对方是个真人（B6，memory/counterpart.mjs）：调用方确知时才给
  const cp = normalizeCounterpart(opts.counterpart);
  // 外部会话写进来的（记忆即服务 §3.4，「当成我自己的对话」）：哪条连接写的。原文条目带它的键；候选带它的来源
  //（收件箱按它分组成「来自 X」，与 MCP 写回同一组）。Gedo 自己的对话两样都没有，与此前逐字节相同
  const sourceKey = typeof opts.sourceKey === 'string' && opts.sourceKey ? opts.sourceKey : null;
  const captureGate = opts.captureGate && typeof opts.captureGate === 'object' ? opts.captureGate : null;
  const createCapture = captureGate
    ? (uid, row) => store.createCapture(uid, { ...row, gate: captureGate })
    : (uid, row) => store.createCapture(uid, row);

  // 原文兜底层（evals/memory-bench/ASSESSMENT.md P1，开关 MEMORY_RAW_LAYER）：与抽取**同一个出口**
  // （上面两道闸之后），与抽取并行跑，回合收尾前等它落完——这一轮的原文在函数返回时已经可检索。
  // 助手那一半的消息 id 与「是不是临时产物」由 orchestrator 落库后挂在 context 上，经调用方传进来。
  const rawWrite = ingestTurnRaw(user.id, {
    conversationId: opts.conversationId || null,
    turnId: opts.turnId || null,
    userText: newMessage,
    userMessageId: opts.userMessageId || null,
    assistantText: typeof opts.assistantText === 'string' ? opts.assistantText : '',
    assistantMessageId: opts.assistantMessageId || null,
    assistantEphemeral: opts.assistantEphemeral || null,
    createdAt: now.toISOString(),
    sourceKey,
    // 回话的是个真人（B6 的对方）：原文里标他的名字
    assistantSpeaker: cp?.name || null,
  }).catch(() => null);

  // Normalized titles of goals/tasks the model already created via tools this
  // turn — the passive extractor must not re-capture them as todo candidates.
  const toolCreatedTitles = opts.toolCreatedTitles instanceof Set ? opts.toolCreatedTitles : new Set();
  // capture_memory 本轮存下的原文：排在「已记录在案」最前面（knownItems 只取前 25 条）。
  const toolCapturedMemories = Array.isArray(opts.toolCapturedMemories) ? opts.toolCapturedMemories.filter(Boolean) : [];

  // Account language for user-facing capture chips (slot label follows account).
  const lang = langOf(user.id);
  const candidates = [];
  // 整理器 v2（MEMORY_ORGANIZER）：抽出物带 evidence_span / layer / durability / record_hint，下面按它们走；关着时这些键不存在
  const organizer = organizerEnabled();

  // 证据（信任面 V1 §3.2）：本轮用户的原话。必须在**这一刻**采集——确认可能发生在
  // 几天后，那时上下文早没了，「凭什么记的」就永远补不回来。只留摘录不留全文：
  // 证据是给人一眼核对的，不是第二份内容库。
  const evidenceOfTurn = (ext = null) => {
    const said = String(newMessage || '').trim();
    if (!said) return [];
    // 整理器 v2：模型照抄的原话（normalizeExtraction 已核过是本轮的子串）当摘录——它正是支撑这一条的那几句，
    // 比「本轮前 300 字」准；hash 仍按整轮算（raw-hidden 据此找原文）。关着时 ext 没有这个键，照旧。
    const excerpt = organizer && ext?.evidence_span ? ext.evidence_span : said.slice(0, 300);
    return [{
      kind: 'turn',
      excerpt,
      hash: episodeFingerprint('turn', said),
      conversation_id: opts.conversationId || null,
      // 本轮链路号：原文层同一轮的两条条目也带着它——记忆被删 / 标 AI 不可见时据此找到原话（raw-hidden.mjs）
      turn_id: opts.turnId || null,
      captured_at: new Date().toISOString(),
    }];
  };

  // ── 分级存储（记忆模块优化方案 2026-10 §4.3）────────────────────────────────
  // `MEMORY_TIERED_WRITE=on` 时按路由表分层：normal 档以 provisional 态落活跃层、低分件落冷藏层、高价值但没把握的
  // 进待确认——没有一条被无声丢掉。关着时下面每个 `continue` 逐字节照旧（只多计数）。
  // 落 provisional 碎片的写法只有一份（memory/provisional-write.mjs），复盘路（review-extract.service）用同一份。
  const tiered = tieredWriteEnabled();
  const thresholds = tiered ? tierThresholds() : null;
  const coldBudget = tiered ? coldBudgetFor(store, user.id, { perDay: thresholds.coldPerDay }) : null;
  // 本轮新落的碎片：路由走完后一次嵌入、一次落盘（见下方批写处）。直落与 provisional 两条路都往这里收
  const turnEpisodes = [];
  const keepEpisode = ({ capture, episode }) => { if (episode) turnEpisodes.push(episode); return capture; };
  // 批写进行中时＝批前 candidates 的长度。批末落盘失败的话，批里推进去的候选一条也没存下，外层 catch 据此撤掉
  let batchFrom = null;
  const writeProvisional = ({ kind, type, content, tier, reason, importance, confidence, confidenceExplicit, tags = [], entityIds = [], dimensions = [], eventTime = null, lifeEvent = null, payload = null, ext = null, decayClass = undefined, invalidAt = null, coldAt = null, contentStruct = {}, annotations = null }) =>
    keepEpisode(writeProvisionalFragment({
      store, userId: user.id, kind, type, content, tier, reason, importance, confidence, confidenceExplicit,
      tags, entityIds, dimensions, eventTime, lifeEvent, payload, evidence: evidenceOfTurn(ext), annotations,
      conversationId: opts.conversationId || null, turnId: opts.turnId || null, coldBudget,
      ...(decayClass ? { decayClass } : {}), invalidAt, coldAt, contentStruct, now, embed: false,
      onEpisodeError: (e) => console.error('[ConversationService] addEpisode provisional error:', e),
    }));

  try {
    // Steer the extractor toward unfilled core memory slots.
    let unfilledSlots = [];
    let profile = null;
    let working = null;
    try {
      profile = getProfile(user.id);
      working = getWorkingMemory(user.id);
      unfilledSlots = getUnfilledSlots(profile, working)
        .map(s => ({ id: s.id, label: s.label, hint: s.hint }));
    } catch (e) {
      console.error('[ConversationService] slot status error:', e);
    }
    // 图鉴待补齐事实走同一条 slot 引导通道（id 形如 entity:<id>:<key>）。
    try {
      unfilledSlots = [...unfilledSlots, ...getEntityFillGaps(store, user.id)];
    } catch { /* non-fatal */ }

    // Tell the extractor what the user already has on record so it stops
    // re-emitting the same goal/todo/memory turn after turn.
    // 去重 B1：清单里补上已经存下的记忆（此前只有目标 / 待办 / 待确认，
    // 目标待办一多记忆一条都进不去），按和这一轮的相近程度挑；配额与总长见 memory/capture.mjs buildKnownItems。
    let knownItems = [];
    try {
      knownItems = buildKnownItems({ store, userId: user.id, message: newMessage, toolCaptured: toolCapturedMemories, toolCreated: toolCreatedTitles });
    } catch (e) {
      console.error('[ConversationService] knownItems gather error:', e);
    }

    // 临时产物不进记忆（§7.6 决策 8）：助手上一轮代写的简历 / 拆解出来的里程碑 /
    // 卡片载荷都还在这个窗口里，抽取器会把它们当成用户自述。这里在拼 prompt 前摘掉
    // ——只影响抽取，不影响回复上下文（模型照常看得见自己写过什么）。
    const { messages: extractionContext, dropped: droppedEphemeral } = stripEphemeralContext(conversationMessages);
    if (droppedEphemeral.length) {
      console.info('[ConversationService] ephemeral context dropped before extraction:',
        droppedEphemeral.map(d => d.reason).join(','));
    }
    const extractSettings = store.getSettings(user.id);
    // 被动记录抽取（ASSESSMENT P12，开关 MEMORY_RECORDS_EXTRACT）：与 memory.extract 同一次触发、
    // 同一段上下文、同一把钟（两条都在这一刻同步算「今天」），并行跑，下面记忆分支走完再收。
    // 去重 B3：新颖度闸。
    // on：纯应答 / 和前面一句几乎一样 / 复述已经存下的那一轮，两条抽取都不调；shadow：照常抽，只记会不会跳、跳错没有（回合末）。
    const ngMode = noveltyGateMode();
    let novelty = null;
    if (ngMode !== 'off') {
      try { novelty = await assessNovelty({ userId: user.id, message: newMessage, history: extractionContext, hasCounterpart: !!cp }); } catch { novelty = null; }
      if (novelty) routeCount('extract', `novelty_${ngMode}_${novelty.skip ? `skip_${novelty.reason}` : 'pass'}`);
    }
    const skipExtract = ngMode === 'on' && novelty?.skip === true;
    const recordDraftsP = skipExtract ? Promise.resolve([]) : analyzeRecordDrafts(newMessage, extractionContext, {
      timezone: extractSettings?.timezone, language: extractSettings?.language, now,
    }).catch(() => []);
    const extraction = skipExtract ? { should_extract: false, extractions: [] } : await analyzeMessage(newMessage, extractionContext, {
      unfilledSlots, knownItems, timezone: extractSettings?.timezone, language: extractSettings?.language, now,
      ...(cp ? { counterpart: cp } : {}),
    });

    // 入站凭据清洗。抽取产物是**要长期
    // 留存**的东西：会被检索、注入模型、随 .gmp 导出、经 MCP 出站给外部 AI。用户
    // 随手贴进对话的一个 api key 不该跟着走完这四条路。
    // 清在这一处而不是三个分支里：todo / entity_fact / memory 都从这同一份
    // extractions 取值，逐分支加等于给自己留三次各漏一处的机会。V2 收进
    // captureMemory 策略入口后这里可以撤，在那之前它是唯一一道。
    if (extraction?.extractions?.length) {
      let scrubbed = 0;
      for (const ext of extraction.extractions) {
        scrubbed += scrubFields(ext, ['content', 'title', 'fact_value']);
      }
      if (scrubbed) Metrics.incr('memory_secret_scrubbed', scrubbed);
    }

    // 遗忘请求（B5）：用户这一轮要你忘掉 / 以后别提某件事。对话工具 forget_memory 已经忘过（opts.forgottenContents）就不再找；
    // 没走工具（被动抽取、评测回放）时：句式闸（forget-detect）或整理器 v2 的 intent 'forget' 过了，就让模型看着候选
    // （碎片 / 原话 / 记录）挑出要忘的那件事（resolveForgetRequest；模型不可用时退回 resolveForgetTargets 的保守匹配）。
    // 句式闸不依赖整理器开关——此前只有 intent 一条闸，而它只在 MEMORY_ORGANIZER 的提示里，生产缺省关着。
    // 两条路都一样：那件事不能被当成新记忆再存一遍，「用户要我忘掉 X」这句本身也不存——同一句话里顺带说的别的事照常抽。
    const toolForgotten = Array.isArray(opts.forgottenContents) ? opts.forgottenContents.filter(Boolean) : [];
    const forgetHints = (extraction?.extractions || [])
      .filter((ext) => ext.kind === 'memory' && ext.intent === 'forget')
      .map((ext) => String(ext.corrects_hint || ext.content || '').trim()).filter(Boolean);
    const forgetSaid = !toolForgotten.length && detectForgetRequest(newMessage);
    let keepAfterForget = [];
    // 那件事里不能再出现的词（resolver 的 terms）：这一轮抽出来的条目带着它就不存——「我被裁了，正在换工作」这类复述
    // 与被忘条目字面不像、coversForgotten 认不出（gedo-v1 f18 / f08 / f07，11-11）
    let forgetTerms = [];
    if (forgetHints.length || toolForgotten.length || forgetSaid) {
      const gone = [...forgetHints, ...toolForgotten];
      if (!toolForgotten.length) {
        const t = await resolveForgetRequest(user.id, newMessage, { hints: forgetHints, turnId: opts.turnId || null });
        if (t.episodeIds.length || t.rawItems.length || t.recordIds.length || t.entityIds?.length || t.entityFacts?.length) {
          const r = applyForget(user, {
            episodeIds: t.episodeIds, rawItems: t.rawItems, recordIds: t.recordIds, entityIds: t.entityIds, entityFacts: t.entityFacts, mode: t.mode,
            conversationId: opts.conversationId || null, turnId: opts.turnId || null, requestText: newMessage, origin: 'extract', terms: t.terms || [],
          });
          await r.settled;
          gone.push(...r.items.map((it) => it.content).filter(Boolean));
          keepAfterForget = r.capture ? t.keep : [];
          forgetTerms = r.capture ? (t.terms || []) : [];
          routeCount('memory', 'forget_applied');
        } else if (forgetHints.length || t.via !== 'none') {
          routeCount('memory', 'forget_unmatched');
        }
      }
      if (Array.isArray(extraction?.extractions)) {
        extraction.extractions = extraction.extractions.filter((ext) => !(
          // 这一轮是遗忘请求（工具忘过，或句式闸过了）：把请求本身转述成的那一句也不存——「我不希望再提起 X」「用户希望删除 X」。
          // 11-25 之前这里只在没走工具时才筛（forgetSaid 在工具路上恒为假），而且只认祈使句，
          // 于是对话里当面说「忘掉」、智伴用工具忘了以后，后台抽取又把这句心愿存成一条新记忆（与旧树同一处改动）
          (ext.kind === 'memory' && (ext.intent === 'forget' || ((forgetSaid || toolForgotten.length > 0) && restatesForgetRequest(ext.content))
            || gone.some((h) => coversForgotten(h, String(ext.content || ''))) || mentionsTerm(ext.content, forgetTerms)))
          || (ext.kind === 'entity_fact' && mentionsTerm(`${ext.entity_name || ''} ${ext.fact_value || ''}`, forgetTerms))));
        // 挡掉的原话 / 卡片里夹着、用户没让忘的事：重新当成本轮的记忆走下面的路由。它们原本就在记忆里（已收下 / 已落卡），
        // 不是新猜的事实——按 high 档直落，不让用户为「本来就记着的事」再点一次确认
        for (const k of keepAfterForget) {
          extraction.extractions.push({
            kind: 'memory', type: 'important_info', content: k, title: null, due_date: null, entity_names: [], dimensions: [], tags: [],
            confidence: 0.9, confidence_explicit: true, importance: 'high', slot_id: null, reminder_date: null,
            life_event: null, event_time: null, intent: 'statement', corrects_hint: null, evidence_span: null,
          });
        }
        if (keepAfterForget.length) extraction.should_extract = true;
      }
    } else if (!toolForgotten.length && detectUndoForget(newMessage) && opts.conversationId) {
      // 刚说完「忘掉」又改口（「等一下，刚才那条别删」）：撤这段对话里最近一张还在撤销窗口内的遗忘回执——
      // 与回执卡上的「撤销」同一条路（undoCapturesBatch）。没有这样的回执就什么都不做，所以「身体恢复得不错」不会误撤
      try {
        const recent = store.listCaptures(user.id, { status: 'saved', kind: 'memory_forget', limit: 50, maxAgeDays: 1 })
          .filter((c) => c.conversation_id === opts.conversationId && forgetUndoable(c))
          .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))[0];
        if (recent) {
          const { undoCapturesBatch } = await import('../memory/inbox.service.mjs'); // 动态 import：inbox.service 反过来 import 本文件
          const r = await undoCapturesBatch(user, { ids: [recent.id] });
          if (r?.undone?.length) routeCount('memory', 'forget_undone');
          // 这句话本身是在说「别删」，不是新事实：抽出来的「用户改主意、不想删了」一类不存
          if (Array.isArray(extraction?.extractions)) {
            const aboutUndo = (t) => detectUndoForget(t) || /(delet|forget|forgott|remov|删|忘|恢复|留着|撤销|undo|restor)/i.test(String(t || ''));
            extraction.extractions = extraction.extractions.filter((ext) => !(ext.kind === 'memory' && aboutUndo(ext.content)));
          }
        }
      } catch (e) { console.warn('[ConversationService] spoken forget undo failed:', e?.message || e); }
    }

    // 去重 B2：路由前一次批量判每条记忆是新事、复述，
    // 还是同一件事改了值。路由那一段是同步的，所以在这里先算好；shadow 只计数，on 才改去向（见下面 memory 分支）。
    const dmode = dedupMode();
    const dedupVerdicts = new Map();
    if (dmode !== 'off' && extraction?.should_extract) {
      const mems = (extraction.extractions || []).filter((e) => e && e.kind === 'memory' && e.content);
      if (mems.length) {
        try {
          const verdicts = await classifyAgainstMemory({
            userId: user.id,
            items: mems.map((e) => ({
              content: e.content, type: e.type, nature: e.nature, event_time: e.event_time,
              ...(e.subject ? { subject: { name: e.subject } } : {}), ...(e.place ? { place: { name: e.place } } : {}),
            })),
          });
          mems.forEach((e, i) => dedupVerdicts.set(e, verdicts[i]));
          for (const v of verdicts) routeCount('memory', `dedup_${dmode}_${v.verdict}${v.by ? `_${v.by}` : ''}`);
        } catch (e) { console.warn('[ConversationService] dedup classify failed:', e?.message || e); }
      }
    }

    // 路由整段同步（这一段里没有 await）：一轮抽出几条，每条的 item / 候选 / 卡片各写一次 store，原先每次都是
    // 整库 stringify + fsync，事件循环跟着停。套进 withStoreBatch 合成一次落盘。批内抛错会整批回滚，可碎片文件
    // 已经写下了，所以异常在批里接住、先把已写的落盘，再照原样抛给外层（与此前「抛错前写下的都在」一致）。
    let routeError = null;
    batchFrom = candidates.length;
    if (extraction?.should_extract) withStoreBatch(() => { try {
      for (const ext of extraction.extractions || []) {
        const confidence = ext.confidence ?? 1;

        // ── Todo candidates → always pending confirmation ────────────────
        if (ext.kind === 'todo') {
          if (confidence < 0.5 || !ext.title) {
            // 分级存储：有标题的低置信待办不丢，落冷藏碎片（它可能是一件悬着的事，用则确认再升格）
            if (tiered && ext.title) {
              writeProvisional({
                kind: 'task', type: 'important_info', content: ext.content || ext.title, tier: 'cold',
                reason: ext.confidence_explicit === true ? 'low_confidence' : 'no_confidence',
                importance: ext.importance || 'normal', confidence, confidenceExplicit: ext.confidence_explicit === true, tags: ext.tags || [],
                ext, decayClass: organizer ? 'week' : undefined,
              });
              continue;
            }
            routeCount('task', !ext.title ? 'dropped_untitled' : 'dropped_low'); continue;
          }
          const title = ext.title;
          // Cross-path / cross-turn dedup: skip if the model already created
          // this via a tool this turn, if a live task/goal already covers it,
          // or if an equivalent candidate already exists.
          const norm = normalizeForDedup(title);
          if (toolCreatedTitles.has(norm)
            || [...toolCreatedTitles].some(t => isNearDuplicate(t, title))) { routeCount('task', 'dropped_tool_dup'); continue; }
          if (store.findActiveTaskByTitle(user.id, title)
            || store.findDuplicateGoal(user.id, title)) { routeCount('task', 'dropped_live_dup'); continue; }
          const todoPayload = { title, due_date: ext.due_date || null, content: ext.content, tags: ext.tags || [] };
          if (store.findDuplicateCapture(user.id, { kind: 'task', payload: todoPayload })) { routeCount('task', 'dropped_dup'); continue; }
          try {
            const capture = createCapture(user.id, {
              kind: 'task',
              status: 'pending',
              payload: todoPayload,
              confidence,
              confidence_explicit: ext.confidence_explicit === true,
              importance: ext.importance || 'normal',
              turn_id: opts.turnId || null,
            });
            routeCount('task', 'pending');
            candidates.push(captureToCandidate(capture, lang));
          } catch (e) {
            console.error('[ConversationService] createCapture(todo) error:', e);
          }
          continue;
        }

        // ── Entity fact candidates (图鉴卡片事实) ────────────────────────
        if (ext.kind === 'entity_fact') {
          if (confidence < 0.6) {
            // 分级存储：低置信的图鉴事实不丢，落冷藏碎片「X：k = v」并挂上卡（有卡的话）
            if (tiered && ext.content) {
              let ent = null;
              try { ent = store.matchEntityByName(user.id, ext.entity_name); } catch { /* 查不到就不挂 */ }
              writeProvisional({
                kind: 'entity_fact', type: 'important_info', content: ext.content, tier: 'cold',
                reason: ext.confidence_explicit === true ? 'low_confidence' : 'no_confidence',
                importance: ext.importance || 'normal', confidence, confidenceExplicit: ext.confidence_explicit === true,
                entityIds: ent ? [ent.id] : [],
                ext, decayClass: organizer ? ext.durability : undefined,
              });
              continue;
            }
            routeCount('entity_fact', ext.confidence_explicit === true ? 'dropped_low' : 'dropped_no_confidence'); continue;
          }
          // Slot-steered gaps carry the target card in the slot id.
          let entity = null;
          const slotMatch = /^entity:([^:]+):(.+)$/.exec(ext.slot_id || '');
          if (slotMatch) {
            entity = store.getEntity(user.id, slotMatch[1]);
            if (entity && !ext.fact_key) ext.fact_key = slotMatch[2];
          }
          if (!entity) entity = store.matchEntityByName(user.id, ext.entity_name);
          // relation 读卡片字段（它不在 facts 里，见 memory/entity-relation.mjs）。
          const prev = entityFactValue(entity, ext.fact_key);
          // Same value re-stated → nothing to learn.
          if (prev !== null && String(prev) === String(ext.fact_value)) { routeCount('entity_fact', 'dropped_same_value'); continue; }
          const factPayload = {
            entity_id: entity?.id || null,
            entity_name: entity?.name || ext.entity_name,
            entity_type: entity?.entity_type || ext.entity_type || 'person',
            k: ext.fact_key,
            v: ext.fact_value,
            prev,
            content: ext.content,
          };
          if (store.findDuplicateCapture(user.id, { kind: 'entity_fact', payload: factPayload })) { routeCount('entity_fact', 'dropped_dup'); continue; }
          try {
            // 已有卡 + 新键 + 高置信 → 直接落卡（可撤销）；键冲突或没建卡 → 待确认。
            if (entity && prev === null && confidence >= 0.8) {
              const applied = store.upsertEntityFact(user.id, entity.id, { k: factPayload.k, v: factPayload.v });
              if (applied) {
                markEntitySummaryDirty(user.id, entity.id);
                const capture = createCapture(user.id, {
                  kind: 'entity_fact', status: 'saved', payload: factPayload,
                  confidence, confidence_explicit: ext.confidence_explicit === true,
                  importance: ext.importance || 'high',
                  conversation_id: opts.conversationId || null,
                  turn_id: opts.turnId || null,
                  evidence: evidenceOfTurn(ext),
                });
                routeCount('entity_fact', 'saved');
                candidates.push(captureToCandidate(capture, lang));
                continue;
              }
            }
            const capture = createCapture(user.id, {
              kind: 'entity_fact', status: 'pending', payload: factPayload,
              confidence, confidence_explicit: ext.confidence_explicit === true,
              importance: ext.importance || 'normal',
              conversation_id: opts.conversationId || null,
              turn_id: opts.turnId || null,
              evidence: evidenceOfTurn(ext),
            });
            routeCount('entity_fact', prev !== null ? 'pending_conflict' : 'pending');
            candidates.push(captureToCandidate(capture, lang));
          } catch (e) {
            console.error('[ConversationService] createCapture(entity_fact) error:', e);
          }
          continue;
        }

        // ── Memory candidates ────────────────────────────────────────────
        // 整理器 v2：ephemeral 层（闲聊、临时情绪、一次性提问）不落碎片——原文层已有它，只计数
        if (organizer && ext.layer === 'ephemeral') { routeCount('memory', 'ephemeral'); continue; }
        // 抽取 v2（MEMORY_EXTRACT_V2）：性质 / 主语 / 地点进候选 payload；sim 带上虚构标签走现有隔离。关着时三样都空
        const v2x = extractionPayloadFields(ext, { matchPerson: (n) => store.matchEntityByName(user.id, n) });
        // 去重 B2（on）：复述——不新建（低分件也不再落冷藏副本），在原碎片上记一笔：次数、最后一次提起、这一轮原话进证据
        const dv = dmode === 'on' ? dedupVerdicts.get(ext) : null;
        if (dv?.verdict === 'restate' && dv.match?.id) {
          markRestated(user.id, dv.match.id, { at: now.toISOString(), evidence: evidenceOfTurn(ext) });
          routeCount('memory', 'dup_restated');
          continue;
        }
        if (confidence < 0.6 || ext.importance === 'low') {
          const reason = ext.importance === 'low' ? 'low_importance'
            : (ext.confidence_explicit === true ? 'low_confidence' : 'no_confidence');
          if (tiered) {
            // 分级存储：低分件不丢，落冷藏层（只在明确查询时拿出来；被引用 N 次可升格）
            let lowEntityIds = [];
            try { lowEntityIds = detectEntityMentions(store, user.id, ext.content).map((e) => e.id); } catch { /* non-fatal */ }
            writeProvisional({
              kind: 'memory', type: ext.type, content: ext.content, tier: 'cold', reason,
              importance: ext.importance || 'normal', confidence, confidenceExplicit: ext.confidence_explicit === true,
              tags: ext.tags || [], entityIds: lowEntityIds,
              dimensions: Array.isArray(ext.dimensions) ? ext.dimensions : [],
              eventTime: ext.event_time || parseEventTimeFromText(ext.content, { now }), lifeEvent: null,
              ext, decayClass: organizer ? ext.durability : undefined, annotations: episodeAnnotations(v2x.fields),
            });
            continue;
          }
          routeCount('memory', `dropped_${reason}`);
          continue;
        }
        // 用户这一轮采纳的助手方案（整理器 v2，记忆即服务 §3.8）：话是 AI 的、决定是用户的——权威记 ai_adopted、
        // 不填核心记忆点（身份级的东西不从 AI 的话里来）。外部会话的连接设了「助手那一半不抽」（assistant none）就不收
        const adopted = organizer && ext.origin === 'adopted';
        if (adopted && opts.adoptAssistant === false) { routeCount('memory', 'dropped_assistant_off'); continue; }
        const slot = ext.slot_id && !adopted ? getSlot(ext.slot_id) : null;
        const tags = [...(ext.tags || [])];
        if (slot && !tags.includes(`slot:${slot.id}`)) tags.push(`slot:${slot.id}`);
        for (const t of v2x.extraTags) if (!tags.includes(t)) tags.push(t);
        // 图鉴关联：提及检测 + 抽取器点名的 entity_names 双通道解析成卡片 id。
        let entityIds = [];
        try {
          const mentioned = detectEntityMentions(store, user.id, ext.content);
          const byName = (ext.entity_names || [])
            .map((n) => store.matchEntityByName(user.id, n))
            .filter(Boolean);
          entityIds = [...new Set([...mentioned, ...byName].map((e) => e.id))];
          for (const eid of entityIds) store.touchEntity(user.id, eid);
        } catch { /* non-fatal */ }
        // 人生节点：抽取器给了就复核补全，
        // 没给就走关键词兜底。resolveExtractedLifeEvent 内含门① 与所有钳制。
        const lifeEvent = resolveExtractedLifeEvent(ext.life_event, ext.content, { tags })
          || classifyLifeEventByRules(ext.content, { tags });
        // 事件发生时间：抽取器显式给的优先，否则从文本保守解析显式年份/日期。
        // **这条此前是断的** —— 只有手动补录路径在跑 parseEventTimeFromText，
        // 对话抽取从不传 eventTime，所以线上 event_time 全库为零、时间轴排的
        // 其实是记录时间（§1.3）。
        const eventTime = ext.event_time || parseEventTimeFromText(ext.content, { now });

        const payload = {
          type: ext.type,
          content: ext.content,
          tags,
          entity_ids: entityIds,
          dimensions: Array.isArray(ext.dimensions) ? ext.dimensions : [],
          reminder_date: ext.reminder_date || null,
          // 待确认队列物化时要用（inbox 直接读 payload）
          life_event: lifeEvent,
          event_time: eventTime,
          ...v2x.fields,
        };
        // 主语对上了人物卡：这条也挂到那张卡上
        if (v2x.fields.subject?.entity_id && !entityIds.includes(v2x.fields.subject.entity_id)) {
          entityIds.push(v2x.fields.subject.entity_id);
          payload.entity_ids = entityIds;
        }

        // 去重 B2（on）：同一件事改了值——当纠正进待确认（不自动取代）
        if (dv?.verdict === 'conflict' && dv.match?.id && ext.intent !== 'correction') ext.intent = 'correction';

        // Cross-turn dedup BEFORE any persistence — prevents duplicate episodes
        // / memory items when the same fact resurfaces across turns.
        {
          const dup = store.findDuplicateCapture(user.id, { kind: 'memory', payload });
          if (dup) {
            // 分级存储：再提起不是噪声，是信号——在既有候选上记一笔（夜间升格读 seen_count）
            if (tiered) { try { store.touchCapture(user.id, dup.id); } catch { /* 计数失败不影响主流程 */ } routeCount('memory', 'dup_touched'); }
            else routeCount('memory', 'dropped_dup');
            continue;
          }
        }

        // 对方的事（B6）：这条说的是这一轮的对方。他已经有人物卡（名字 / 别名逐字对上）：挂上，下面照常分级；
        // 还没有：一律进待确认、带人物行——收下那一刻才建卡（新建人物卡要用户点头，inbox.service 的 person 分支）
        if (cp && aboutCounterpart(ext, cp)) {
          const card = exactPersonCard(user.id, cp.name);
          if (card) {
            if (!entityIds.includes(card.id)) { entityIds.push(card.id); payload.entity_ids = entityIds; }
          } else {
            try {
              const capture = createCapture(user.id, {
                kind: 'memory', status: 'pending', payload: { ...payload, person: { name: cp.name } },
                confidence, confidence_explicit: ext.confidence_explicit === true, importance: ext.importance,
                conversation_id: opts.conversationId || null, turn_id: opts.turnId || null,
                evidence: evidenceOfTurn(ext), intent: 'statement',
              });
              routeCount('memory', 'pending_counterpart');
              candidates.push(captureToCandidate(capture, lang));
            } catch (e) {
              console.error('[ConversationService] createCapture(counterpart) error:', e);
            }
            continue;
          }
        }

        // 纠正（信任面 V2 §4.3）：找出它推翻了哪几条，随候选一起交给用户看。
        // **永不自动收下**——收下等于让旧记忆退场，这种有破坏性的事不该由模型的
        // 一次判断独自决定，哪怕它把 importance 判成了 core。
        const isCorrection = ext.intent === 'correction';
        let supersedeTargets = [];
        if (isCorrection) {
          try {
            supersedeTargets = findSupersedeTargets(user.id, {
              content: ext.content, dimensions: payload.dimensions, entityIds,
              // 整理器 v2：模型概括的「被纠正的旧说法」当第二段查询词（此前抽出来从没人读）
              hint: organizer ? ext.corrects_hint : null,
            });
          } catch (e) {
            console.error('[ConversationService] findSupersedeTargets error:', e);
          }
          // 去重 B2 判出来的那条（同一件事、值变了）一定在被取代的候选里
          if (dv?.verdict === 'conflict' && dv.match?.id && !supersedeTargets.some((t) => t.id === dv.match.id)) {
            supersedeTargets = [{ id: dv.match.id, content: String(dv.match.content_raw || '').slice(0, 120), created_at: dv.match.created_at }, ...supersedeTargets];
          }
        }
        // 整理器 v2：原话 / 层 / 记录提示随碎片走（content_struct），M3 互链与 M4 注入原话都读它；关着时是空对象
        const struct = organizer
          ? {
            layer: ext.layer || null, ...(ext.evidence_span ? { quote: ext.evidence_span } : {}), ...(ext.record_hint ? { record_hint: ext.record_hint } : {}),
            // 采纳的助手方案：随碎片走（用则确认转正时据此记 ai_adopted，不记 auto_saved）
            ...(adopted ? { origin: 'adopted' } : {}),
          }
          : {};
        if (adopted) payload.origin = 'adopted';
        if (organizer && ext.record_hint) payload.record_hint = ext.record_hint;
        // state 层（悬着的事 / open_loop）：不该变成永久记忆——活跃层 provisional、week 衰减、30 天到期；同时推进近期状态。
        // 此前 open_loop 被折成 statement 走 pending（§3 D2）。要分级存储开着才有 provisional 态可落。
        if (organizer && tiered && !isCorrection && (ext.layer === 'state' || ext.intent === 'open_loop')) {
          writeProvisional({
            kind: 'memory', type: ext.type, content: ext.content, tier: 'active', reason: 'state',
            importance: ext.importance, confidence, confidenceExplicit: ext.confidence_explicit === true,
            tags, entityIds, dimensions: payload.dimensions, eventTime, lifeEvent, payload, ext,
            // 30 天后转冷藏，不是到期排除（10-22 拍板）：开发集 LoCoMo 里「买了去多伦多的机票、后天走」被归为近况，
            // 半年后问「哪天出发」就检索不到（dev-1022 §5）。冷藏层查东西时照样取得到，只是不再进常驻与活跃注入。
            decayClass: 'week', coldAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString(), contentStruct: struct,
          });
          try { updateWorkingMemory(user.id, { add_pending_item: ext.content.slice(0, 80) }); working = getWorkingMemory(user.id); }
          catch (e) { console.error('[ConversationService] pending_items error:', e); }
          continue;
        }

        // 分级存储的路由表（§4.3）：决定这条进哪一层、要不要问。'saved' 落到下面的直落路径（与此前同一条）。
        let tierFields = null;
        if (tiered) {
          let conflicts = [];
          if (!isCorrection) {
            try { conflicts = findValueConflicts(user.id, { content: ext.content, dimensions: payload.dimensions, entityIds }); }
            catch (e) { console.error('[ConversationService] findValueConflicts error:', e); }
          }
          const route = decideRoute(
            { kind: 'memory', importance: ext.importance, confidence, confidence_explicit: ext.confidence_explicit === true, intent: ext.intent },
            { slotHit: !!slot, hasConflict: conflicts.length > 0 },
          );
          if (route.target === 'provisional') {
            writeProvisional({
              kind: 'memory', type: ext.type, content: ext.content, tier: route.tier, reason: route.reason,
              importance: ext.importance, confidence, confidenceExplicit: ext.confidence_explicit === true,
              tags, entityIds, dimensions: payload.dimensions, eventTime, lifeEvent, payload,
              ext, decayClass: organizer ? ext.durability : undefined, contentStruct: struct,
            });
            continue;
          }
          if (route.target === 'pending') {
            try {
              const capture = createCapture(user.id, {
                kind: 'memory', status: 'pending', payload,
                confidence, confidence_explicit: ext.confidence_explicit === true, importance: ext.importance,
                slot_id: slot?.id || null,
                conversation_id: opts.conversationId || null,
                turn_id: opts.turnId || null,
                evidence: evidenceOfTurn(ext),
                intent: isCorrection ? 'correction' : 'statement',
                // 纠正带「将取代哪几条」；值冲突带「与哪几条对不上」——确认卡都按 supersede_targets 并排摆原话
                supersede_targets: isCorrection ? supersedeTargets : conflicts,
                route_reason: route.reason,
              });
              routeCount('memory', `pending_${route.reason}`);
              candidates.push(captureToCandidate(capture, lang));
              // 用则确认（§4.5）：被这句话纠正 / 对不上的那几条，此前攒的引用作废——它的说法正在被质疑
              if (tierSweepEnabled()) {
                for (const t of (isCorrection ? supersedeTargets : conflicts)) {
                  try { getMemoryStore().setEpisodeFlag(user.id, t.id, { cited_count: 0 }, { actor: 'system' }); } catch { /* 清不掉不阻断 */ }
                }
              }
            } catch (e) {
              console.error('[ConversationService] createCapture(memory) error:', e);
            }
            continue;
          }
          // 直落：带层与显著度（specificity 由正文算）
          const specificity = specificityOf(ext.content, { entityNames: [...(ext.entity_names || []), ...(entityIds.length ? ['_'] : [])] });
          const unit = {
            importance: ext.importance, confidence, confidence_explicit: ext.confidence_explicit === true, authority: adopted ? 'ai_adopted' : 'auto_saved',
            decay_class: (organizer && ext.durability) || (slot ? 'permanent' : 'year'), impact_score: IMPACT_BY_IMPORTANCE[ext.importance] ?? 0.75,
            content_struct: { specificity }, created_at: now.toISOString(),
          };
          tierFields = {
            tier: tierOf(unit, { thresholds, slotHit: !!slot, now }), salience: salienceOf(unit, { now }),
            decayClass: unit.decay_class, contentStruct: { summary: ext.content.slice(0, 80), ...struct, specificity },
          };
        }

        const autoSave = !isCorrection
          && (ext.importance === 'core' || ext.importance === 'high' || !!slot);
        if (!autoSave) {
          // Medium importance → pending confirmation; not persisted as memory yet.
          try {
            const capture = createCapture(user.id, {
              kind: 'memory', status: 'pending', payload,
              confidence, confidence_explicit: ext.confidence_explicit === true,
              importance: ext.importance,
              conversation_id: opts.conversationId || null,
              turn_id: opts.turnId || null,
              evidence: evidenceOfTurn(ext),
              intent: isCorrection ? 'correction' : 'statement',
              supersede_targets: supersedeTargets,
            });
            routeCount('memory', isCorrection ? 'pending_correction' : 'pending');
            candidates.push(captureToCandidate(capture, lang));
          } catch (e) {
            console.error('[ConversationService] createCapture(memory) error:', e);
          }
          continue;
        }

        // High importance / slot hit → persist immediately (undoable).
        let memoryItemId = null;
        let episodeId = null;
        // v2 B5：双写走 captureMemory 单入口。失败语义与原先一致——item 失败两边都空；
        // episode 失败只记日志、item 保留。
        try {
          const { item, episode: ep } = captureMemory({
            store, userId: user.id,
            type: ext.type,
            contentRaw: ext.content,
            tags,
            source: 'auto_extract',
            embed: false, // 回合末合批嵌入（turnEpisodes）
            contentStruct: tierFields?.contentStruct || { summary: ext.content.slice(0, 80), ...struct },
            reminderDate: ext.reminder_date || null,
            confidence,
            impactScore: ext.importance === 'core' ? 0.9 : 0.75,
            // 分级存储（§4.3）：四档重要度与「置信是否显式」随碎片走，显著度重算要用；此前到碎片就丢了。
            // 开关开着时再带层 / 显著度 / 衰减类（关着时这三项是 undefined，不落键）。
            importance: ext.importance,
            confidenceExplicit: ext.confidence_explicit === true,
            tier: tierFields?.tier, salience: tierFields?.salience, decayClass: tierFields?.decayClass ?? (organizer ? ext.durability : undefined),
            entityIds,
            dimensions: payload.dimensions,
            eventTime,
            lifeEvent,
            annotations: episodeAnnotations(payload),
            createdAt: now.toISOString(),
            writeOrigin: adopted ? 'chat_ai_adopted' : 'chat_auto',
            evidence: evidenceOfTurn(ext),
            onEpisodeError: (e) => console.error('[ConversationService] addEpisode auto-extract error:', e),
          });
          // 被遗忘指纹拦下（V2 §2.3）：这一条到此为止，不建凭据也不发候选。
          if (!item) { routeCount('memory', 'dropped_forgotten'); continue; }
          routeCount('memory', 'saved');
          memoryItemId = item.id;
          if (ep) {
            episodeId = ep.id;
            turnEpisodes.push(ep);
            for (const eid of entityIds) markEntitySummaryDirty(user.id, eid); // 新碎片挂卡 → 总结置脏
          }
        } catch (e) {
          console.error('[ConversationService] createMemoryItem auto-extract error:', e);
        }

        // Slot hit → best-effort profile/working backfill (append-only).
        if (slot && profile) {
          try {
            const { profilePatch, workingPatch } = buildSlotPatches(slot.id, ext.content, profile, working);
            if (profilePatch) { updateProfile(user.id, profilePatch); profile = getProfile(user.id); }
            if (workingPatch) { updateWorkingMemory(user.id, workingPatch); working = getWorkingMemory(user.id); }
          } catch (e) {
            console.error('[ConversationService] slot backfill error:', e);
          }
        }

        try {
          const capture = createCapture(user.id, {
            kind: 'memory', status: 'saved', payload,
            confidence, confidence_explicit: ext.confidence_explicit === true,
            importance: ext.importance,
            slot_id: slot?.id || null,
            episode_id: episodeId, memory_item_id: memoryItemId,
            conversation_id: opts.conversationId || null,
            turn_id: opts.turnId || null,
            evidence: evidenceOfTurn(ext),
          });
          candidates.push(captureToCandidate(capture, lang));
        } catch (e) {
          console.error('[ConversationService] createCapture(saved) error:', e);
        }
      }
    } catch (e) { routeError = e; } });
    batchFrom = null;
    // 嵌入按回合合批：一次 embedBatch、embeddings 文件一次重写（原先每条一次整文件读写）。不 await，与此前一样
    // 新颖度闸的影子账：本来会跳过的这一轮，到底抽出了新东西没有（有＝跳错，计 missed）——影子一周看这个比例再开
    if (ngMode === 'shadow' && novelty?.skip) routeCount('extract', `novelty_shadow_skip_${candidates.length || turnEpisodes.length ? 'missed' : 'ok'}`);
    if (turnEpisodes.length) void embedEpisodesBatch(user.id, turnEpisodes).catch(() => {});
    if (routeError) throw routeError;
    // ── 记录草稿 → record_suggest 候选（ASSESSMENT P12）────────────────────────
    // 一律待确认：记录比碎片更该让人看一眼（收下才建记录，approve 路径在 inbox.service）。
    // 不进本轮的 memory_candidate 流——客户端的捕获 chip 不认这种卡，它在收件箱里出现。
    try {
      await createRecordSuggestions(user, await recordDraftsP, {
        lang, toolCreatedTitles, turnId: opts.turnId || null, conversationId: opts.conversationId || null,
        evidence: evidenceOfTurn(), now, gate: captureGate,
      });
    } catch (e) {
      console.error('[ConversationService] record drafts error:', e);
    }
  } catch (err) {
    if (batchFrom !== null) candidates.length = batchFrom;
    console.error('[ConversationService] auto-extract error:', err);
  }

  try {
    updateWorkingMemory(user.id, {
      conversation_continuity: {
        // 「把 X 忘掉」这句本身带着 X：不当「上次话题」挂进常驻层（gedo-v1 基线：被忘的内容从这里漏回上下文）
        last_topic: detectForgetRequest(newMessage) ? null : newMessage.slice(0, 100),
        unresolved: null,
      },
    });
  } catch (e) {
    console.error('[ConversationService] updateWorkingMemory error:', e);
  }

  await rawWrite;
  return candidates;
}

// ── 旧 conversation.service.mjs:7036–7126（原样）──
/**
 * 被动抽出的记录草稿落成 record_suggest 候选（pending）。三道去重：
 *   · 本轮对话模型已经出过同名的记录卡（record_upsert 的 draft_titles 进了 toolCreatedTitles）→ 不重复出；
 *   · 对象型 kind（订阅 / 账单 / 保单…，词表 dedupeByTitle）已有同名记录 → 不出（与夜间 suggestRecords 同口径）；
 *   · 同一条草稿已经在收件箱里（findDuplicateCapture 按 kind + 标题 + 字段值判）→ 不出。
 * @returns {Promise<number>} 新建的候选数
 */
/**
 * 数值草稿没写日期时补成当天（数值双写 §4.2「去重带日期」）：一次称重、一顿饭的身份里得有「哪天」，
 * 否则同一个数隔天再说一遍会被当重复吞掉，而同一天说两遍又该算重复。只补这两类——它们的日期
 * 就是「说的那天」；行程、纪念日这类日期是另一件事，猜成今天是编。
 */
const RECORD_DATE_DEFAULT_FIELD = Object.freeze({ health_metric: 'measured_at', expense: 'when' });
function withDefaultDate(kind, fields, today) {
  const key = RECORD_DATE_DEFAULT_FIELD[kind];
  if (!key || !today || (fields && fields[key])) return fields;
  return { ...(fields || {}), [key]: today };
}

async function createRecordSuggestions(user, drafts, { lang, toolCreatedTitles, turnId, conversationId, evidence, now = new Date(), gate = null }) {
  if (!Array.isArray(drafts) || !drafts.length) return 0;
  // 数值双写（记忆模块优化方案 2026-10 §4.2，MEMORY_NUMERIC_DUAL_WRITE）：本轮的碎片候选是配对池——
  // 「午饭花了 42 块」那条碎片与「午饭 42」那张草稿共用一个 unit_id，收下草稿时碎片链上记录。关着时 pool 为空、照旧。
  const dual = numericDualWriteEnabled();
  const pool = dual && turnId
    ? store.listCapturesOfTurn(user.id, turnId)
      .filter((c) => c.kind === 'memory' && ['pending', 'provisional', 'saved'].includes(c.status))
      .map((c) => ({ id: c.id, content: String(c.payload?.content || ''), hint: c.payload?.record_hint || null, episode_id: c.episode_id || null, unit_id: c.unit_id || null }))
    : [];
  const today = dual ? toWallClock(accountTimezone(store.getSettings(user.id) || {}), now).slice(0, 10) : null;
  let created = 0;
  let i = 0;
  for (const d of drafts) {
    const norm = normalizeForDedup(d.title);
    if (toolCreatedTitles?.has(norm) || [...(toolCreatedTitles || [])].some((t) => isNearDuplicate(t, d.title))) { routeCount('record_suggest', 'dropped_tool_dup'); continue; }
    if (await RecordService.findDuplicate(user.id, d.kind, d.title)) { routeCount('record_suggest', 'dropped_existing_record'); continue; }
    const fields = dual ? withDefaultDate(d.kind, d.fields, today) : d.fields;
    const payload = {
      record_kind: d.kind,
      title: d.title,
      fields,
      content: recordSuggestContent(lang, d.title),
    };
    let unit = null;
    if (dual) {
      unit = matchDraftToUnits({ ...d, fields }, pool);
      if (unit?.episode_id) payload.episode_ids = [unit.episode_id];
      // 「球球今天称了 12 公斤」：替谁量的（G16 subject_id）。只认图鉴里的人 / 宠物，认不出就只留 for_whom 名字
      const who = String(fields?.for_whom || '').trim();
      if (who) {
        try {
          const ent = store.matchEntityByName(user.id, who);
          if (ent && (ent.entity_type === 'person' || ent.entity_type === 'pet')) payload.links = { subject_id: ent.id };
        } catch { /* 认不出就不挂 */ }
      }
    }
    if (store.findDuplicateCapture(user.id, { kind: 'record_suggest', payload })) { routeCount('record_suggest', 'dropped_dup'); continue; }
    const unitId = unit ? (unit.unit_id || unitIdFor(turnId, i)) : null;
    i += 1;
    store.createCapture(user.id, {
      kind: 'record_suggest',
      status: 'pending',
      payload,
      confidence: 0.6,
      importance: 'normal',
      source: 'auto_extract',
      conversation_id: conversationId,
      turn_id: turnId,
      evidence,
      ...(unitId ? { unit_id: unitId } : {}),
      ...(gate ? { gate } : {}),
    });
    if (unit) {
      pool.splice(pool.indexOf(unit), 1);
      try {
        if (!unit.unit_id) store.updateCapture(user.id, unit.id, { unit_id: unitId });
        if (unit.episode_id) {
          getMemoryStore().setEpisodeFlag(user.id, unit.episode_id, {
            content_struct_merge: { record_draft: { kind: d.kind, title: d.title, fields } },
          }, { actor: 'system' });
        }
      } catch (e) {
        console.error('[ConversationService] pair record draft error:', e?.message || e);
      }
      routeCount('record_suggest', 'paired');
    }
    routeCount('record_suggest', 'pending');
    created += 1;
  }
  return created;
}

/**
 * 别的模块登记的回合后钩子（记忆自己的处理之后）。
 * 入口两道闸与旧函数相同：账号暂停记忆、无痕对话——这一轮什么都不学，钩子一个都不叫。
 * 没人登记钩子时先返回 []（这项能力不在，什么都不学，也就不用问设置）；有钩子时暂停开关**必须**问到：
 * 读的是 identity 端口（旧树 store.getSettings，cuts.mjs 切成 port:identity.settings），端口没给就照 binding 抛
 * MemoryPortMissing——绝不因为问不到就当「没暂停」放钩子去学（隐私开关只许关着失败）。
 * @returns {Promise<object[]>} 钩子交回的候选（旧函数的返回值形状）；没人登记时是 []
 */
async function runIngestHooks(user, newMessage, conversationMessages, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  // 旧函数第一行就读 user.id：没给 user 照旧抛 TypeError，不拿 null 用户去叫钩子
  const userId = user.id;
  const hooks = plugins('ingestHooks').filter((h) => typeof h?.afterTurn === 'function');
  if (!hooks.length) return [];
  // Privacy kill switch（旧函数第一行）：长期记忆暂停时不学。
  const settings = await port('identity').settings(userId);
  if (settings?.privacy_settings?.pause_memory === true) return [];
  // 无痕对话（信任面 V2 §4.7）：与全局暂停同一条出口，作用域是这条对话。
  if (o.memoryMode === 'temporary') return [];

  const turn = {
    userId,
    user,
    turnId: o.turnId || null,
    conversationId: o.conversationId || null,
    sourceKey: typeof o.sourceKey === 'string' && o.sourceKey ? o.sourceKey : null,
    message: { text: typeof newMessage === 'string' ? newMessage : String(newMessage ?? '') },
    history: Array.isArray(conversationMessages) ? conversationMessages : [],
    opts: o,
  };
  const candidates = [];
  for (const [i, hook] of hooks.entries()) {
    try {
      const out = await hook.afterTurn(turn);
      if (Array.isArray(out)) candidates.push(...out);
    } catch (e) {
      warn(`[memory] ingestHooks.afterTurn ${hook.name || `#${i}`} failed:`, e?.message || e);
    }
  }
  return candidates;
}

/**
 * 回合后处理（旧签名不变）：记忆自己的抽取 / 候选 / 原文层（旧函数原样），然后别的模块登记的 ingestHooks.afterTurn。
 * @returns {Promise<object[]>} 候选（旧函数的返回值形状：流给前端的 memory_candidate）
 */
export async function _postProcessTurn(user, newMessage, conversationMessages, opts = {}) {
  const own = await postProcessOwn(user, newMessage, conversationMessages, opts);
  const extra = await runIngestHooks(user, newMessage, conversationMessages, opts);
  return extra.length ? [...own, ...extra] : own;
}
