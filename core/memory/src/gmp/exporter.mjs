// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * GEDO Memory Pack v0.1 exporter.
 *
 * Reads the user's PCP profile + episodes + procedural store, translates
 * to .gmp shapes, validates each layer against the v0.1 schemas, renders
 * platform adapter views, and assembles a single ZIP buffer suitable for
 * streaming as an HTTP attachment.
 *
 * Output layout (matches specs/gmp/v0.1/README.md):
 *   START-HERE.md    (读这个包的人/模型先看的一页)
 *   manifest.json
 *   identity.json
 *   semantic.json
 *   procedural.json
 *   episodes.jsonl
 *   entities.json    (可选 sidecar)
 *   records.json     (可选 sidecar — 生活记录，人生 OS 技能层)
 *   conversations.jsonl (可选 sidecar — 对话原文；>32MB 时分片 conversations.NNN.jsonl)
 *   adapters/
 *     system_prompt.md
 *     chatgpt_memory.txt
 *     claude_project.md
 *     gemini_gem.md
 *     agent-memory-repo/  (MEMORY.md + about.md + memories/*.md — Agent Memory Repo 规范，O6)
 */

import crypto from 'node:crypto';
import JSZip from 'jszip';

import { GMP_SCHEMA_ID, GMP_SCHEMA_VERSION, validate } from './schemas.mjs';
import {
  pcpProfileToGmpIdentity,
  pcpProfileToGmpSemantic,
  pcpEpisodeToGmpEpisode,
  pcpProfileToGmpLife,
} from './pcp-mapping.mjs';
import { getProcedural } from './procedural-store.mjs';
import { exportUserActivity } from '../lib/activity-ledger.mjs';
import * as systemPrompt   from './adapters/system_prompt.mjs';
import * as chatgptMemory  from './adapters/chatgpt_memory.mjs';
import * as claudeProject  from './adapters/claude_project.mjs';
import * as geminiGem      from './adapters/gemini_gem.mjs';
import * as agentMemoryRepo from './adapters/agent_memory_repo.mjs';
import { readProfile, recentMemories, closedFor, judgeClosed, openTurnsOf } from '../mcp/memory-reads.mjs';
import { fromPreset } from '../lib/share-scope.mjs';
import { getMemoryStore } from '../memory/store/index.mjs';
import { Store } from '../lib/store.mjs';
import { conversationToDoc } from '../services/conversations-source.service.mjs';
import { readStoredGuesses } from '../memory/guess-store.mjs';
import {
  closedCount, withoutClosedEvidence, withoutClosedInProfile, withoutClosedCards, withoutClosedRecords, withoutClosedRules, withoutClosedGuesses, withoutClosedLife,
} from '../memory/closed-outside.mjs';
const { getProfile, listEpisodes } = getMemoryStore();
const libStore = Store();

const EPISODE_LIMIT = 10000;

/**
 * 「带走」的直给版：四个适配器此前只躺在
 * .gmp 压缩包里——想把自己搬去 ChatGPT 的人得先下一个包、再解压、再找到那个 txt。
 * 这里按需渲染一份，护照页的「复制给 ChatGPT / Claude / Gemini」直接拿去粘。
 */
const ADAPTERS = Object.freeze({
  chatgpt: chatgptMemory,
  claude: claudeProject,
  gemini: geminiGem,
  system: systemPrompt,
});
export const ADAPTER_TARGETS = Object.freeze(Object.keys(ADAPTERS));

/**
 * @returns {{ target: string, text: string, max_chars: number|null, empty: boolean } | null}
 *   不认识的 target 回 null。`empty`：画像里还没有关于这个人的内容——四个适配器只从画像取材，
 *   这时 ChatGPT 那份是一片空白、其余几份只剩模板套话，复制过去毫无用处，界面要照实说。
 *   判据用 ChatGPT 那份：它只由画像内容拼成、不带任何固定段落，空就是真的空。
 */
export function renderAdapterFor(userId, target) {
  const adapter = ADAPTERS[target];
  if (!adapter) return null;
  const profile = getProfile(userId);
  const closed = closedFor(userId);
  const judge = judgeClosed(userId, closed);
  const ctx = {
    ...withoutClosedInProfile({ identity: pcpProfileToGmpIdentity(profile), semantic: pcpProfileToGmpSemantic(profile) }, closed, judge),
    procedural: ensureProcedural(withoutClosedRules(getProcedural(userId), closed, judge)),
  };
  const max = adapter.default?.TARGET_MAX ?? adapter.TARGET_MAX ?? null;
  const empty = !String(chatgptMemory.render(ctx) || '').trim();
  return { target, text: adapter.render(ctx), max_chars: Number.isFinite(max) ? max : null, empty };
}
/** Agent Memory Repo 那份最多带几条记忆：它是编程 agent 开场要读的东西，不是整包备份。 */
const AMR_EPISODE_LIMIT = 300;

/**
 * Agent Memory Repo 格式的单向导出。
 *
 * 与包里其余部分不同，这一份是**要放进别的仓库、给别的 agent 读的**，所以不走全量：
 * 画像与记忆都经 mcp/memory-reads.mjs 取——与外部 AI 走 MCP 拿到的同一道收窄与脱敏——
 * 范围按「工作」档（编程 agent 的场景），敏感类不出，PII 脱敏。
 */
export function renderAgentMemoryRepo(userId) {
  const share = fromPreset('work');
  const { identity } = readProfile(userId, { share, redactPii: true });
  const { items } = recentMemories(userId, { limit: AMR_EPISODE_LIMIT, share, redactPii: true });
  return agentMemoryRepo.renderFiles({ identity, episodes: items });
}

/** 会话 sidecar 的分片阈值：单个 jsonl 超过它就切下一片（§4.1）。 */
const CONV_SHARD_BYTES = 32 * 1024 * 1024;

/**
 * Build a complete .gmp pack for a user.
 *
 * @param {string} userId
 * @param {{ exporter?: string, displayName?: string, includeAdapters?: boolean, tz?: string, now?: Date }} [opts]
 *   `tz`：文件名里的日期按账号时区（与 OKF 导出同一个做法）；不给按 UTC。
 * @returns {Promise<{ buffer: Buffer, filename: string, asciiFilename: string, manifest: object, warnings: string[] }>}
 *   `filename` 保留各国文字（响应头走 `filename*=UTF-8''…`），`asciiFilename` 给只认 `filename="…"` 的老客户端。
 */
export async function buildPack(userId, opts = {}) {
  const exporter = opts.exporter || 'gedo.ai/0.1.0';
  const includeAdapters = opts.includeAdapters !== false;

  // Read PCP state.
  const profile = getProfile(userId);
  // 导出要**全量**，包括已退场的（superseded / 过了 invalid_at 的）。
  // 「失效不删除」在导出这一环的含义就是：包里查得到「你曾经在 Acme 工作，
  // 2024-06 离职」。只导当前有效的等于把用户的历史在换系统时抹掉一次——
  // 而导出恰恰是他要带走全部东西的那一刻。
  //
  // 「不让 AI 碰」的不进包（这个包常被整份交给另一个 AI；adapters/ 就是给它们的）——但不再**悄悄**不进：
  // 条数写进 manifest.extra.integrity.omitted，START-HERE 也说。超过 EPISODE_LIMIT 的同理（最旧的那些）。
  // 只对外面的 AI 关上的也不进（12-25）：连它的旧版本、它出自的那几轮原话，和别处可能带着它的几段（memory/closed-outside.mjs）。
  const scanned = listEpisodes(userId, { limit: EPISODE_LIMIT + 1, includeSuperseded: true, includeExcluded: true });
  const truncatedEpisodes = scanned.length > EPISODE_LIMIT;
  const kept = truncatedEpisodes ? scanned.slice(0, EPISODE_LIMIT) : scanned;
  const closed = closedFor(userId);
  const judge = judgeClosed(userId, closed);
  const allowed = kept.filter((ep) => ep.ai_excluded !== true);
  const excludedByOwner = kept.length - allowed.length;
  const episodes = allowed.filter((ep) => !closed.ids.has(ep.id));
  const procedural = withoutClosedRules(getProcedural(userId), closed, judge);

  // Translate to .gmp shapes.
  const { identity, semantic } = withoutClosedInProfile({ identity: pcpProfileToGmpIdentity(profile), semantic: pcpProfileToGmpSemantic(profile) }, closed, judge);
  const proceduralOut = ensureProcedural(procedural);
  // life: true＝带上一生那几样（extra.life_event 等，见 pcp-mapping lifeExtraOf）；只有导出要，连接器那条读口不要
  const episodeDocs = episodes.map((ep) => pcpEpisodeToGmpEpisode(withoutClosedEvidence(ep, closed), { life: true }));

  // Validate against v0.1 schemas — fail fast so we never ship a broken pack.
  const warnings = [];
  assertOrWarn('identity', identity, warnings);
  assertOrWarn('semantic', semantic, warnings);
  assertOrWarn('procedural', proceduralOut, warnings);

  const validEpisodes = [];
  const droppedEpisodes = [];
  for (let i = 0; i < episodeDocs.length; i++) {
    const r = validate('episode', episodeDocs[i]);
    if (r.valid) {
      validEpisodes.push(episodeDocs[i]);
    } else {
      const reason = r.errors.map(e => `${e.path} ${e.message}`).join(', ');
      droppedEpisodes.push({ id: episodeDocs[i]?.id || null, reason: reason.slice(0, 200) });
      warnings.push(`episode[${i}] dropped: ${reason}`);
    }
  }
  if (truncatedEpisodes) warnings.push(`episodes truncated: only the newest ${EPISODE_LIMIT} were exported`);

  const filledDimensions = Object.values(semantic.dimensions || {})
    .filter(d => d && (d.summary || (Array.isArray(d.skills) && d.skills.length))).length;

  // 对话原文 sidecar。
  // 在 manifest 之前算：它的条数与分片数要记进 stats。
  const conversationParts = opts.conversations === false
    ? []
    : buildConversationParts(userId, warnings, opts.shardBytes, { closed, judge });
  const conversationCount = conversationParts.reduce((n, p) => n + p.count, 0);

  // 先把除 manifest 以外的每个文件按**最终写进包的那串文字**备好，再逐个算 SHA-256（第 1 批，可校验导出）：
  // 收到包的人（或三年后的自己）能一个个核对「这份是不是导出时那份、有没有少、有没有被改」。
  // 清单放在 manifest.extra.integrity——v0.2 的 manifest 不收新的顶层字段，`extra` 是规范留给扩展的位置；
  // 形状写进了 specs/gmp/v0.2/README.md，下一个小版本升成正式字段。
  const createdAt = new Date().toISOString();
  /** @type {Array<[string, string, number|null]>} [包内路径, 文字, 条数（不适用为 null）] */
  const files = [];
  files.push(['START-HERE.md', null, null]);   // 占位：它要引用下面算出的条数，最后再渲染
  files.push(['identity.json', JSON.stringify(identity, null, 2), null]);
  files.push(['semantic.json', JSON.stringify(semantic, null, 2), null]);
  files.push(['procedural.json', JSON.stringify(proceduralOut, null, 2), (proceduralOut.rules || []).length]);
  files.push(['episodes.jsonl', validEpisodes.map(e => JSON.stringify(e)).join('\n') + (validEpisodes.length ? '\n' : ''), validEpisodes.length]);

  // Entity cards (图鉴) — optional sidecar since v0.1; importers that don't
  // know it simply ignore the entry (readEntry required:false convention).
  let entityCount = null;
  try {
    const entities = withoutClosedCards(libStore.listEntities(userId), closed, judge);
    entityCount = entities.length;
    files.push(['entities.json', JSON.stringify({ version: '0.1.0', items: entities }, null, 2), entityCount]);
  } catch (e) {
    warnings.push(`entities.json skipped: ${e.message}`);
  }

  // 生活记录（人生 OS 技能层）—— 同 entities.json 的可选 sidecar 约定：
  // 不认识这个条目的旧 importer 直接忽略（readEntry required:false）。
  // 数据可携带是信任底线（Dot 关停只给 30 天导出窗的教训）。
  let recordCount = null;
  try {
    const records = withoutClosedRecords(await libStore.listRecords(userId, { limit: 100000 }), closed);
    recordCount = records.length;
    files.push(['records.json', JSON.stringify({ version: '0.1.0', items: records }, null, 2), recordCount]);
  } catch (e) {
    warnings.push(`records.json skipped: ${e.message}`);
  }

  // 「一生」（MEMORY_LIFE_REDESIGN_2026-11 §6.3）：基础事实、你确认过的时期与你分的几章——同 entities.json 的可选 sidecar 约定，
  // 旧 importer 不认识就忽略。草稿不导：它是每次从碎片现算的（碎片在 episodes.jsonl 里，带着 extra.life_event）。
  let periodCount = null;
  try {
    const life = withoutClosedLife(pcpProfileToGmpLife(profile), profile?.semantic_memory?.life?.periods, closed, judge);
    if (life) {
      periodCount = life.periods.length;
      files.push(['life.json', JSON.stringify(life, null, 2), periodCount]);
    }
  } catch (e) {
    warnings.push(`life.json skipped: ${e.message}`);
  }

  // 推测（MEMORY_UNDERSTANDING_LOOP_2026-11 §4.4，P1b）：Gedo 自己的、没经你确认的猜测，单独一份、标明是推测；
  // 「让 Gedo 推测」关了不导。START-HERE 告诉读包的 AI：不是事实、别当真、别主动提。重新导入 Gedo 时不导回去（importer）。
  let guessCount = null;
  try {
    const settings = Store().getSettings(userId) || {};
    if (settings?.privacy_settings?.allow_guess !== false) {
      const items = withoutClosedGuesses(readStoredGuesses(userId), closed).map((g) => ({
        target: g.target, status: g.status, method: g.method, updated_at: g.updated_at,
        options: g.options.map((o) => ({ display: o.display, p: o.p })),
        evidence: g.evidence.map((e) => ({ kind: e.kind, id: e.id })),
      }));
      if (items.length) {
        guessCount = items.length;
        files.push(['guesses.json', JSON.stringify({ version: '0.1.0', kind: 'guesses', note: "Gedo's own guesses about this person that they have not confirmed. Not facts.", items }, null, 2), guessCount]);
      }
    }
  } catch (e) {
    warnings.push(`guesses.json skipped: ${e.message}`);
  }

  // 主产品活跃账（AVATAR_WORLD_PRD §10.14.6）：按人、按天、按类的整数计数，没有内容。它按人带着
  // 账号，所以导出与访问请求都要带上（同一可选 sidecar 约定，旧 importer 忽略）；只有逐日行与月汇总。
  let activityDays = null;
  try {
    const activity = exportUserActivity(userId);
    if (activity.days.length || activity.months.length) {
      activityDays = activity.days.length;
      files.push(['activity.json', JSON.stringify({ version: '0.1.0', ...activity }, null, 2), activityDays]);
    }
  } catch (e) {
    warnings.push(`activity.json skipped: ${e.message}`);
  }

  // 会话原文。单片就叫 conversations.jsonl（绝大多数账号走这条），多片才编号 ——
  // 让常见情况保持最简的文件名，不认识 sidecar 的旧 importer 也照旧忽略。
  if (conversationParts.length === 1) {
    files.push(['conversations.jsonl', conversationParts[0].text, conversationParts[0].count]);
  } else {
    conversationParts.forEach((part, i) => {
      files.push([`conversations.${String(i + 1).padStart(3, '0')}.jsonl`, part.text, part.count]);
    });
  }

  if (includeAdapters) {
    const adapterCtx = { identity, semantic, procedural: proceduralOut };
    files.push(['adapters/system_prompt.md', systemPrompt.render(adapterCtx), null]);
    files.push(['adapters/chatgpt_memory.txt', chatgptMemory.render(adapterCtx), null]);
    files.push(['adapters/claude_project.md', claudeProject.render(adapterCtx), null]);
    files.push(['adapters/gemini_gem.md', geminiGem.render(adapterCtx), null]);
    for (const [rel, text] of Object.entries(renderAgentMemoryRepo(userId))) {
      files.push([`adapters/agent-memory-repo/${rel}`, text, null]);
    }
  }

  const omitted = {
    ...(excludedByOwner ? { episodes_excluded_by_owner: excludedByOwner } : {}),
    ...(closed.eps.length ? { episodes_closed_to_outside_ai: closedCount(closed) } : {}),
    ...(droppedEpisodes.length ? { episodes_failed_validation: droppedEpisodes.length } : {}),
    ...(truncatedEpisodes ? { episodes_over_limit: true, episode_limit: EPISODE_LIMIT } : {}),
  };
  const counts = {
    episodes: validEpisodes.length,
    ...(entityCount !== null ? { entities: entityCount } : {}),
    ...(recordCount !== null ? { records: recordCount } : {}),
    ...(periodCount !== null ? { periods: periodCount } : {}),
    ...(guessCount !== null ? { guesses: guessCount } : {}),
    ...(activityDays !== null ? { activity_days: activityDays } : {}),
    ...(conversationParts.length ? { conversations: conversationCount } : {}),
    rules: (proceduralOut.rules || []).length,
  };
  const startHere = renderStartHere({ schema: GMP_SCHEMA_ID, created_at: createdAt }, validEpisodes.length, { counts, omitted });
  files[0] = ['START-HERE.md', startHere, null];

  const integrity = {
    algorithm: 'sha256',
    // 每个文件：包内路径、SHA-256（对包里那串 UTF-8 字节）、字节数，能数的再给条数。manifest.json 自己不在里面。
    files: files.map(([p, text, items]) => ({
      path: p,
      sha256: crypto.createHash('sha256').update(text, 'utf8').digest('hex'),
      bytes: Buffer.byteLength(text, 'utf8'),
      ...(items !== null ? { items } : {}),
    })),
    counts,
    ...(Object.keys(omitted).length ? { omitted } : {}),
  };

  // 盐是真的随机盐、哈希按规范是 SHA-256(uid ‖ uid_salt)。此前写 32 个 0、哈希也没把盐算进去——
  // 同一个人每次导出的 uid_hash 都一样，等于在每个包上印了同一个可关联的号。
  const uidSalt = crypto.randomBytes(16).toString('hex');
  const manifest = {
    schema: GMP_SCHEMA_ID,
    exporter,
    owner: {
      uid_hash: hashUid(userId, uidSalt),
      uid_salt: uidSalt,
      ...(opts.displayName ? { display_name: String(opts.displayName).slice(0, 128) } : {}),
    },
    created_at: createdAt,
    stats: {
      episodes: validEpisodes.length,
      skills: countSkills(semantic),
      // goals_active 不写：包里没有目标这一层（PCP 不建模目标），写 0 等于告诉对方「这个人没有在推进的目标」。
      rules: (proceduralOut.rules || []).length,
      dimensions_filled: filledDimensions,
      ...(conversationParts.length
        ? { conversations: conversationCount, conversation_parts: conversationParts.length }
        : {}),
    },
    encryption: 'none',
    extra: { integrity },
  };
  assertOrWarn('manifest', manifest, warnings);

  // Assemble the ZIP.
  const zip = new JSZip();
  // 包里第一页（信任面 V4 §9）：解开这个 zip 的可能是另一个模型，也可能是三年后
  // 的用户自己。没有这一页，他们看到的是一堆 JSON——读得懂格式，读不懂**这些东西
  // 各自有多可信**。而那正是这套记忆与「一堆句子」的全部差别。
  zip.file('START-HERE.md', startHere);
  zip.file('manifest.json', JSON.stringify(manifest, null, 2));
  for (const [p, text] of files.slice(1)) zip.file(p, text);

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  const dateTag = packDateTag(opts.now || new Date(), opts.tz);
  // 画像里还没有名字时用账号的显示名（路由传进来的 displayName），都没有才是 gedo。
  const filename = `${packFileBase(identity.name || opts.displayName)}-${dateTag}.gmp`;
  const asciiFilename = /^[\x21-\x7e]+$/.test(filename) ? filename : `gedo-${dateTag}.gmp`;

  return { buffer, filename, asciiFilename, manifest, warnings, integrity };
}

/**
 * 文件名里的人名（12-08 回归 F1）：原来只留 `a-z0-9`，中文 / 日文显示名整个被滤成 `--2026-12-07.gmp`。
 * 现在留各国文字的字母与数字，其余（空格、标点）并成一个 `-`，最多 32 个字；一个字都不剩时用 `gedo`。
 * @param {string | null | undefined} name
 */
export function packFileBase(name) {
  const s = String(name || '').normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');
  return [...s].slice(0, 32).join('').replace(/-+$/, '') || 'gedo';
}

/**
 * 文件名里的日期：按账号时区的那一天（新加坡凌晨导出不再写成前一天）；时区不认识时退回 UTC。
 * @param {Date} now
 * @param {string} [tz]
 */
export function packDateTag(now, tz) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/**
 * 对话原文 sidecar。
 *
 * 为什么要把会话原文也带走：包里今天有的是**已经被抽取过的结论**（episodes）。
 * 换一套系统时，用户带走的应该还有那些结论是从哪些话里来的 —— 否则对方只能
 * 接受我们抽取器当时的判断，连重抽一次的机会都没有。这也是 Q11 拍板「自家会话
 * 回扫由 GMP 导入解决」的前提：没有这个文件，那条路根本没有原料。
 *
 * 四条不导（§4.1）：
 *   · 无痕会话（`memory_mode:'temporary'`）—— 它当初的承诺就是「不留」；
 *   · 临时产物消息（草稿 / 拆解 / 卡片中间态）—— 与抽取侧同一条判据；
 *   · 段标记等空正文消息 —— 是排版不是内容；
 *   · 附件二进制 —— 只留 `{name, mime}` 名录，包不该变成网盘。
 *
 * 只对外面的 AI 关上的那几条，出自的那几轮也不导（memory/closed-outside withoutClosedTurns）；少了几轮的那一段，标题也不带。
 *
 * @param {number} [shardBytes] 分片阈值。**只有测试会传** —— 真跑一个 32 MB 的包
 *   来验分片要几秒钟和几十兆内存，而分片逻辑本身与阈值大小无关。
 * @param {{ closed: object, judge: object }} outside closedFor 与 judgeClosed 的结果
 * @returns {Array<{ text: string, count: number }>} 分片后的 jsonl 文本
 */
function buildConversationParts(userId, warnings, shardBytes = CONV_SHARD_BYTES, { closed, judge }) {
  let convs = [];
  try {
    // 外部会话（别的 AI 写进来的对话）也是你的数据：一起导出
    convs = libStore.listConversations(userId, { archived: 'all', includeExternal: true }) || [];
  } catch (e) {
    warnings.push(`conversations.jsonl skipped: ${e.message}`);
    return [];
  }

  const parts = [];
  let lines = [];
  let bytes = 0;
  let count = 0;
  const flush = () => {
    if (!lines.length) return;
    parts.push({ text: `${lines.join('\n')}\n`, count });
    lines = []; bytes = 0; count = 0;
  };

  const openTurns = openTurnsOf(userId, closed, judge);

  for (const conv of convs) {
    if (conv.memory_mode === 'temporary') continue;
    let messages = [];
    try {
      messages = libStore.getConversationMessages(conv.id) || [];
    } catch (e) {
      warnings.push(`conversation ${conv.id} skipped: ${e.message}`);
      continue;
    }
    // 渲染器与「回顾这段对话」共用一个（conversations-source.service）：
    // 两处各写一遍的话，那几条「不导」的规则迟早只在一处成立。
    const shown = openTurns(conv.id, messages);
    const titleOk = !closed.eps.length || (shown.length === messages.length && judge.nameOk(conv.title));
    const doc = conversationToDoc(titleOk ? conv : { ...conv, title: null }, shown);
    if (!doc) continue;
    const line = JSON.stringify(doc);
    // 一条会话不拆开：分片是为了别让单个文件过大，不是为了均匀。
    if (bytes && bytes + line.length > shardBytes) flush();
    lines.push(line);
    bytes += line.length + 1;
    count += 1;
  }
  flush();
  return parts;
}

/**
 * 包内首页。刻意用中英双语最小集：解包的可能是人也可能是模型，而两者共同需要的
 * 只有三件事——这是什么、怎么读、什么不能当成真。
 */
function renderStartHere(manifest, episodeCount, { counts = {}, omitted = {} } = {}) {
  const left = [];
  if (omitted.episodes_excluded_by_owner) left.push(`- ${omitted.episodes_excluded_by_owner} memories the owner marked "don't let AI bring this up". They stay in their Gedo account and are deliberately not in this pack.`);
  if (omitted.episodes_closed_to_outside_ai != null) left.push(`- Memories the owner closed to AIs outside Gedo: ${omitted.episodes_closed_to_outside_ai}, not counting older or expired versions. The conversation turns they came from, and any part of the files here that may repeat them, are left out too.`);
  if (omitted.episodes_failed_validation) left.push(`- ${omitted.episodes_failed_validation} memories that did not fit the v0.2 schema. The exporter left them out instead of writing a broken pack.`);
  if (omitted.episodes_over_limit) left.push(`- Memories older than the newest ${omitted.episode_limit}. This pack is capped at that many.`);
  const countLine = Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(' · ');
  return `# START HERE

This is a **GEDO Memory Pack** (\`${manifest.schema}\`), exported ${manifest.created_at}.
It holds one person's long-term memory: ${episodeCount} episodes, plus their identity,
semantic profile and procedural rules.

## Read it in this order

1. \`identity.json\` — who they are (values, personality, long-term goals). Read it first: it calibrates everything else.
2. \`semantic.json\` — their skills and situation per life dimension.
3. \`episodes.jsonl\` — one memory per line. The bulk of the pack.
4. \`procedural.json\` — rules they want followed.
5. \`adapters/\` — the same content pre-rendered for ChatGPT / Claude / Gemini. Use these if you just want to paste something in.
   \`adapters/agent-memory-repo/\` is a narrower copy laid out as an Agent Memory Repo (\`MEMORY.md\` + linked files) for coding agents such as Devin or Claude Code: work-related memories only, sensitive categories left out, personal details redacted. Put it in a private repo.

## \`conversations.jsonl\` is raw material, not memory

If the pack has one, it holds the **original conversations** — one per line, so you can
re-read what the memories above were extracted from instead of having to trust one
extractor's judgement. Incognito chats, drafts and attachment binaries are not in it.

Treat it as input to your own extraction and review flow. **Do not load those lines as
facts about the person**: nobody confirmed them, and half of them are the assistant talking.

Each episode may carry \`extra.authority\`. From most to least trustworthy:

| value | means |
|---|---|
| \`user_authored\` | they wrote it themselves |
| \`user_confirmed\` | proposed by an AI, they approved it |
| \`auto_saved\` | recorded automatically, still revocable by them |
| \`provisional\` | stored but **not yet confirmed** |
| \`external\` | imported from elsewhere, never confirmed |

Missing \`authority\` means the record predates this field. Treat it as \`auto_saved\`.

\`extra.status\` of \`superseded\` (a newer statement replaced it) or \`expired\`
(it passed its \`invalid_at\`) means **do not quote it as current**. It is kept
on purpose: history is part of the record, and deleting it would erase the
correction along with the mistake.

\`extra.evidence\` holds the person's own words behind a memory. When something
matters, check it there rather than taking the summary at face value.

## Preferences

\`identity.json\` may carry \`extra.life_preferences\`: budget, diet, pace, mobility and a
\`never\` list, each with the person's own words (\`quote\`) and when they said it (\`at\`).
They confirmed every entry one by one; none of it is inferred. Apply them when you plan or
recommend. If you import them, ask the person to confirm them again instead of writing them
straight into your own profile: whoever holds this file could have edited it.

## Their life over time

If the pack has \`life.json\`, it holds their **basic facts** (\`basics\`: born, where they grew up,
what to call them, family, and so on, each with \`basics.source\` saying who filled it in) and the
**periods** of their life they confirmed (\`periods\`: where they lived, worked, studied, who they were with,
each with a start and, if it ended, an end). Use the periods to place memories in time. If it has
\`chapters\`, those are the chapters they divided their own life into, in their own words (\`name\`, with
\`from\` / \`to\` years when they gave them; \`from\` without \`to\` means it is still going). Use their names
when you talk about those years.

${counts.guesses ? `If the pack has \`guesses.json\`, it holds **Gedo's own guesses** about them (the year they were born, where they
grew up or live now, what they do now) that they have **not confirmed**. They are not facts: don't treat them as
true and don't bring them up on your own. If one matters, ask them.

` : ''}Episodes that mark a life event carry \`extra.life_event\` (\`kind\`, \`level\` — \`major\` is a turning point,
\`status\` — \`happened\` or \`upcoming\`, \`transition\`, \`place\`). Some also carry \`extra.event_end\` (when
it ended), \`extra.place\`, \`extra.subject\` (set only when the memory is about someone else, not them) and
\`extra.plan_outcome\` (\`done\` / \`missed\` for a plan whose date has passed). \`extra.entity_ids\` point to
cards in \`entities.json\`. Episodes of type \`decision\` are decisions they made.

## Check this pack

\`manifest.json\` → \`extra.integrity\` lists every other file in this pack with its SHA-256,
its size in bytes and, where it applies, how many items it holds (${countLine || 'see the manifest'}).
To check a file, compare \`shasum -a 256 <file>\` (or \`sha256sum\`) with the listed value. A mismatch
means the file changed after export — edited by hand, or damaged on the way.
${left.length ? `\nNot in this pack, on purpose:\n\n${left.join('\n')}\n` : '\nNothing was left out: every memory in the account at export time is in this pack.\n'}
## What this pack is not

- It is **not** a permission to act on their behalf.
- It is **not** fact-checked. A memory is what this person recorded, not established fact. (The checksums above
  only show the files are the ones that were exported.)
- \`extra.authority\` in this file is **self-declared by the exporting system**.
  If you import it, do not carry those values over as your own trust labels —
  re-derive trust from how the data enters *your* system.

---

这是一份 **GEDO 记忆包**。读取顺序：identity → semantic → episodes → procedural。
每条记忆的 \`extra.authority\` 标明可信度（用户亲笔 > 用户确认 > 自动收下 > 未确认 > 外部导入）；
\`extra.status\` 是 \`superseded\` 或 \`expired\` 的**不要当作现况引用**——它们留在包里是
因为历史本身就是记录的一部分。\`identity.json\` 的 \`extra.life_preferences\` 是他一条条确认过的
生活偏好（预算、饮食、节奏、出行、底线），附原话与时间；导入时请让本人再确认一次，不要直接写进画像。
\`adapters/agent-memory-repo/\` 是给编程 agent（Devin、Claude Code 等）的窄版：只含工作相关的记忆、不含敏感类、个人信息已脱敏，
按 Agent Memory Repo 的格式排好（\`MEMORY.md\` 加链接文件）；请只放进私有仓库。
这份包记录的是这个人说过什么，不是已核实的事实。manifest.json 的 extra.integrity 列了其余每个文件的 SHA-256、
字节数与条数，用 \`shasum -a 256\` 对一下就知道导出之后有没有被改过、有没有缺；没放进包的（标了「不让 AI 碰」的、
${omitted.episodes_closed_to_outside_ai != null ? '只对外面的 AI 关上的、' : ''}不合格式的、超出条数上限的）也写在那里和上面的「Not in this pack」里。
`;
}

function ensureProcedural(doc) {
  return {
    version: doc?.version || `${GMP_SCHEMA_VERSION}.0`,
    rules: Array.isArray(doc?.rules) ? doc.rules : [],
    ...(doc?.preferences ? { preferences: doc.preferences } : {}),
  };
}

function assertOrWarn(kind, doc, warnings) {
  const r = validate(kind, doc);
  if (!r.valid) {
    // 版本号取实际校验用的那个：写死 v0.1 会把排障直接引到错的 schema 目录上
    // （导出早就写 v0.2 了）。
    const err = new Error(`Cannot export — ${kind} fails v${GMP_SCHEMA_VERSION} schema: ${r.errors.map(e => `${e.path} ${e.message}`).join('; ')}`);
    err.code = 'GMP_EXPORT_INVALID';
    err.details = r.errors;
    throw err;
  }
  return warnings;
}

function countSkills(semantic) {
  const set = new Set();
  for (const dim of Object.values(semantic.dimensions || {})) {
    for (const s of dim.skills || []) set.add(s);
  }
  return set.size;
}

function hashUid(userId, salt) {
  return crypto.createHash('sha256').update(`${String(userId)}${salt}`).digest('hex');
}

export default { buildPack };
