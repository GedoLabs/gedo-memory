// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 来源库（Source Store）— 记忆导入中心的"原始数据层"。
 *
 * 每个来源 = 用户提供的一份外部资料（文件 / 网页链接 / 粘贴文本 / AI 平台导出），
 * 管线：收集 → 保存原始数据 → 转化（清洗+分块+本地嵌入）→ 提取候选 → 用户确认。
 * 本模块只负责持久化与状态流转；解析/提取在 source-pipeline.service，
 * 配额检查在路由层（memory/ 不得依赖 billing，见 GEDO_KERNEL_ARCHITECTURE 边界）。
 *
 * 磁盘布局（与 canonical 记忆文件存储同构，随用户隔离，GMP 导出可整体打包）：
 *   data/memories/{user_id}/sources/{source_id}/
 *     meta.json    – 下方 schema（可变状态：status/progress/stats/error）
 *     raw.bin      – 原始字节（上传文件/导出 zip；url、text 类型无此文件）
 *     text.txt     – 清洗后正文（转化产物，供再提取与人工核查）
 *     chunks.jsonl – 每行 { i, text, embedding?, meta? }（RAG 原始层，二期接检索）
 */

// 文件轨读写经密封垫片（lib/vault-fs.mjs，与 node:fs 同签名；不在登记表里的路径原样透传）
import fs from '../lib/vault-fs.mjs';
import { noticeChanged } from '../lib/live-bus.mjs';
import path from 'node:path';
import { writeJsonAtomic, writeFileAtomic } from '../lib/vault-fs.mjs';
import { randomId, nowIso } from '../lib/crypto.mjs';
import { dataPath } from '../lib/data-dir.mjs';
import { mayProcessWithAI, normalizePrivacyLevel } from './source-privacy.mjs';
import { removeRawForSource } from './raw-layer.mjs';

const DATA_DIR = dataPath('memories');

export const SOURCE_TYPES = ['file', 'url', 'text', 'chat_export'];
// other = 列表以外的 AI 应用（无官方导出走粘贴）；doubao 已并入 other，仍留在白名单里只为已导入来源的
// meta.json 能继续读出平台名（它也是「一分钟搬家」的一家）。
// deepseek / grok / perplexity / mistral / copilot：10-27 各有官方导出与专门的解析（source-parsers/chat/*）；
// meta_ai 只走「一分钟搬家」（没有能读的导出）。
// gedo = 自家会话（`.gmp` 的 conversations.jsonl，或用户单独上传同一个文件）。
// 它有自己的解析分支，不走通用猜测 —— 见 source-parsers/chat/gedo.mjs。
// linkedin / facebook / blog：初见「社交平台」那一格（10-18）——LinkedIn 主页 PDF 或数据导出、Facebook「下载你的信息」、
// 博客 / 主页链接（URL 来源里只认这一个平台标，后端据此顺着订阅源读文章）。
// claude_code / codex / cursor：编程会话导入（AI_CODING_SESSIONS_IMPORT_SPEC_2026-10 B 期）——会话文件在浏览器里洗成纯对话
// 再传（services/coding-sessions-upload.service.mjs）；cursor 先占位（D 期）。这三类见下面 isCodingSessionSource。
// whatsapp / line：聊天软件的官方文本导出（12-06，1.0 收口 B2，source-parsers/social/{whatsapp,line}.mjs）。
// 读出来的是带 personal_chat 标的文档，管线据此默认判私密、不自动收下（见下面 isPersonalChatSource）。
export const SOURCE_PLATFORMS = ['chatgpt', 'claude', 'gemini', 'kimi', 'other', 'generic', 'doubao', 'deepseek', 'gedo', 'grok', 'copilot', 'x', 'linkedin', 'facebook', 'blog', 'claude_code', 'codex', 'cursor', 'perplexity', 'mistral', 'meta_ai', 'whatsapp', 'line'];
/** 编程会话的平台标。 */
export const CODING_PLATFORMS = Object.freeze(['claude_code', 'codex', 'cursor']);
// `preview` = 抽取前预览停点（D2-1）：解析分块都做完了，等用户勾块再继续。它与
// `review` 同性质——都是「管线停在这儿等人」，所以同样**不**进 ACTIVE_SOURCE_STATUSES
// （启动恢复不该把一个等人的来源重新推进队列，那会绕过用户的勾选直接全提取）。
export const SOURCE_STATUSES = ['queued', 'fetching', 'parsing', 'extracting', 'preview', 'review', 'done', 'failed', 'canceled'];
/** 处理尚未终结的状态（列表轮询、启动恢复都以此判断）。 */
export const ACTIVE_SOURCE_STATUSES = new Set(['queued', 'fetching', 'parsing', 'extracting']);

/**
 * 档案层索引（块向量）进度，与 `status` **正交**（T4 提取/嵌入解耦）。
 *
 * 刻意不做成 SOURCE_STATUSES 的新成员：那会牵动 ACTIVE_SOURCE_STATUSES、启动恢复
 * 与前端那条管线时间线，而嵌入根本不在管线主路径上了。null = 还没分块（无索引可谈）。
 *   pending     已分块待补嵌      indexing 正在补
 *   ready       全部块都有向量    partial  有块没补上（夜间 vector-janitor 会续）
 *   unavailable 没配嵌入 provider（自托管常态；不能显示成永不完成的「索引中」），或者这份不发给模型
 */
export const INDEX_STATES = ['pending', 'indexing', 'ready', 'partial', 'unavailable'];

/**
 * 来源渠道。
 *
 * 这不是一个分类标签，它承重两件事：
 *   ① **对外分身红线**：`sync`/`collector`/`forward` 三个渠道的档案与记忆一律不进
 *      对外分身，且不受 AS 开关控制（§2.3）。判据就是这个枚举，写错=红线失效。
 *   ② **去重锚**：`(user_id, connection_id, external.id)` 是幂等 upsert 的键 ——
 *      同一封邮件同步两次不该变成两条档案。
 */
// 'gedo' = **Gedo 自己写的东西**（交付物：行程、周报、体检解读…）。它刻意不在
// INGESTED_CHANNELS 里：那组是「从外部持续同步进来的」，而这份是本地生成的产物。
// 分开标注不是洁癖 —— 「我的资料」里混进用户从没上传过的文件，是会被当成事故的。
// `chat` = 用户在聊天里随手发的附件（⟨09-07 D5⟩）。它**不进 INGESTED_CHANNELS**：
// 围栏挡的是「别人写的东西」（同步来的邮件、转发进来的文件），而聊天附件是用户
// 自己动手发的，与 manual 同性质；何况它要进对外分身还得先经「提取到记忆」+ 确认。
// `gmp` = 从一个记忆包导进来的。与 manual
// 同性质（是用户自己把包传进来的），**不**进 INGESTED_CHANNELS；单列是因为它另有
// 两条待遇：不计档案字节配额（Q14），以及自动收下上限按包内会话数放宽（Q13）。
// 注意别与 `gedo` 混：那个是「Gedo 自己写的产物」（deliverable.service）。
export const SOURCE_CHANNELS = ['manual', 'chat', 'sync', 'collector', 'forward', 'gedo', 'gmp'];

/** 归集渠道：进来的东西不是用户在本产品里亲手放进来的。对外分身一律不吃这三类。 */
export const INGESTED_CHANNELS = new Set(['sync', 'collector', 'forward']);

const EXTERNAL_KINDS = ['email', 'note', 'highlight', 'bookmark', 'file', 'chat_export', 'web_clip'];

/**
 * origin 归一化。**认不出的 channel 一律落回 manual**，而不是原样存下去 ——
 * 围栏是按枚举判的，一个拼错的 'Sync' 会安静地绕过对外分身红线。
 */
export function normalizeOrigin(origin = {}) {
  const o = origin && typeof origin === 'object' ? origin : {};
  const channel = SOURCE_CHANNELS.includes(o.channel) ? o.channel : 'manual';
  const ext = o.external && typeof o.external === 'object' ? o.external : null;
  const out = { ...o, channel };
  if (o.connection_id) out.connection_id = String(o.connection_id);
  if (o.device) out.device = String(o.device);
  if (ext) {
    out.external = {
      ...ext,
      kind: EXTERNAL_KINDS.includes(ext.kind) ? ext.kind : 'file',
      id: ext.id != null ? String(ext.id) : null,
    };
  }
  return out;
}

/** 这条来源是不是归集进来的（对外分身围栏与视图过滤的唯一判据）。 */
export function isIngestedSource(meta) {
  return INGESTED_CHANNELS.has(meta?.origin?.channel);
}

/**
 * 这条来源是不是主人**对外发布过**的内容（分身页 v2，AVATAR_PAGE_CURATION_SKILL_2026-11 §2.5）。只认两种、都由服务端的事实判：
 *   · 博客 / 个人主页：我们自己匿名抓回来的公开网页或订阅源（platform='blog'，抓取时记了 final_url），不是归集渠道进来的；
 *   · X：授权同步的本人原创帖子（转推在读的时候就排除了），且连接时明确拿到了「不是受保护账号」。
 * 别的一律不算：上传的文件、聊天导出、采集与转发、受保护或不知道是否受保护的 X 账号。
 * 它只回答「是不是公开发布过」；能不能上分身页还要过隐私档与主人的发布（persona-page-sources.service）。
 */
export function isPublishedOrigin(meta) {
  const o = meta?.origin;
  if (!o) return false;
  if (meta.platform === 'blog') return !INGESTED_CHANNELS.has(o.channel) && typeof o.final_url === 'string' && /^https?:\/\//i.test(o.final_url);
  if (o.channel === 'sync' && o.x && typeof o.x === 'object') return o.x.protected === false;
  return false;
}

/**
 * 这条来源是不是导入的编程会话（AI_CODING_SESSIONS_IMPORT_SPEC §7 第 2 条，用户 10-21 定）。
 *
 * 编程会话**只出记忆候选**：抽出来、你确认过的记忆照常进对话；会话原文不进任何「替你翻原文」的路——
 * 档案检索（archive-search）、按 id 展开正文（get_source_excerpt）、简报的议程素材、档案综述都跳过它，
 * 上传时也不许入资料集。它们是另一个产品里的工作对话，体量大、多是技术细节。判据只此一处。
 */
export function isCodingSessionSource(meta) {
  return meta?.type === 'chat_export' && CODING_PLATFORMS.includes(meta?.platform);
}

/**
 * 这份资料里写的字现在能不能拿给模型参考。能＝null；不能时回为什么：
 *   coding     导入的编程会话（见上）
 *   sensitive  标了敏感，他没有放行
 *   off        他关掉了「发给模型」
 * 凡是把资料里的字交给模型的（正文、分块、从它抄来的那段原文），都问这一句；他自己在界面上看不问。
 * 提取和算向量另说：编程会话照样提取，那两步只看 mayProcessWithAI。
 */
export function closedToAi(meta) {
  if (isCodingSessionSource(meta)) return 'coding';
  if (mayProcessWithAI(meta)) return null;
  return meta.privacy_level === 'sensitive' ? 'sensitive' : 'off';
}

const NOT_SENT = '这份资料不发给模型（标了敏感，或者用户关掉了），用户指着它问也不给你。照实说你看不到里面写的；要让你看，得用户自己在这份资料里允许。';
/** 关着的，回给模型的那句话。 */
export const CLOSED_TO_AI_SAY = Object.freeze({ coding: '这是导入的编程会话，原文不作参考；用你已有的记忆回答。', sensitive: NOT_SENT, off: NOT_SENT });

/** 一次里每份资料只看一眼：回 (source_id) => 关没关。没写来源的、来源已经删了的，不算关。 */
export function closedSourcesOf(userId) {
  const seen = new Map();
  return (id) => {
    if (!id) return false;
    if (!seen.has(id)) seen.set(id, closedToAi(getSource(userId, id)) !== null);
    return seen.get(id);
  };
}

/**
 * 这条来源是不是和别人的聊天记录（WhatsApp / LINE 的导出，12-06 B2）。判据是解析时落下的 personal_chat 标，
 * 不看平台标：没选平台、直接拖进来的导出也是按形状认出来的。
 *
 * 聊天记录一半以上是别人说的：隐私档至少「私密」（不进分身）、候选按「别人写的」对待（不自动收下、
 * 不进「建议采纳」），提取换一版提示词（source-pipeline 的 chatSystemPrompt）。
 */
export function isPersonalChatSource(meta) {
  return !!(meta?.personal_chat && typeof meta.personal_chat === 'object');
}

function sourcesDir(userId) {
  return path.join(DATA_DIR, userId, 'sources');
}

function sourceDir(userId, sourceId) {
  return path.join(sourcesDir(userId), sourceId);
}

function metaPath(userId, sourceId) {
  return path.join(sourceDir(userId, sourceId), 'meta.json');
}

export function rawPath(userId, sourceId) {
  return path.join(sourceDir(userId, sourceId), 'raw.bin');
}

function textPath(userId, sourceId) {
  return path.join(sourceDir(userId, sourceId), 'text.txt');
}

function chunksPath(userId, sourceId) {
  return path.join(sourceDir(userId, sourceId), 'chunks.jsonl');
}

function readMeta(userId, sourceId) {
  try {
    return JSON.parse(fs.readFileSync(metaPath(userId, sourceId), 'utf8'));
  } catch {
    return null;
  }
}

function writeMeta(userId, sourceId, meta) {
  writeJsonAtomic(metaPath(userId, sourceId), meta);
}

/**
 * @param {string} userId
 * @param {{ type: string, platform?: string|null, title?: string, origin?: object,
 *           collection_id?: string|null, purposes?: { archive?: boolean, extract?: boolean } }} fields
 * @param {Buffer|null} [rawBuffer] 原始字节（file / chat_export）
 *
 * collection_id / purposes 是档案层加法扩展：
 * 入资料集的来源 purposes.extract=false → 管线只做解析+分块+嵌入，不进提取漏斗。
 * 既有调用方不传时行为不变（extract 默认 true）。
 */
export function createSource(userId, fields, rawBuffer = null) {
  const id = `src_${randomId()}`;
  const dir = sourceDir(userId, id);
  fs.mkdirSync(dir, { recursive: true });
  const meta = {
    id,
    user_id: userId,
    type: SOURCE_TYPES.includes(fields.type) ? fields.type : 'file',
    platform: SOURCE_PLATFORMS.includes(fields.platform) ? fields.platform : null,
    title: String(fields.title || '').slice(0, 160) || null,
    origin: normalizeOrigin(fields.origin),
    collection_id: fields.collection_id || null,
    // archive=false 是「只抽取，不留档案」（R3 的「回顾这段对话」走这条：用户要的是
    // 收件箱里的候选，不是「我的资料」里多一份自己的聊天记录）。此前这里硬写死
    // true —— 调用方传什么都没用，是个静默失效的参数。
    purposes: {
      archive: fields.purposes?.archive !== false,
      extract: fields.purposes?.extract !== false,
    },
    status: 'queued',
    // 抽取前预览（D2-1）。只在调用方明确要求时才有这个键：没有它 = 老路，
    // 分块完直接进提取。**必须显式列在这里** —— 这个 meta 是白名单式组装的，
    // 漏一个键就是一个静默失效的参数（purposes.archive 就这么失效过，见上）。
    ...(fields.preview?.state === 'requested' ? { preview: { state: 'requested' } } : {}),
    index_state: null,   // 分块后由管线置 pending，再由带外补嵌通道推进（见 INDEX_STATES）
    progress: { chunks_done: 0, chunks_total: 0, candidates_created: 0, entities_suggested: 0, embedded: 0 },
    stats: { char_count: 0, chunk_count: 0, conv_count: 0, accepted: 0, rejected: 0 },
    // ── 来源级隐私（信任面 V3 §7 K-1）─────────────────────────────────────
    // 我们的隐私控制此前全在单条层（ai_excluded / avatar_visible），缺的是
    // 「这份东西该不该给模型看」——而那个判断要在切块、提取、向量化之前做。
    // 初值由规则给（stageTransform 拿到正文后写回），用户可改。
    privacy_level: normalizePrivacyLevel(fields.privacy_level),
    privacy_reasons: Array.isArray(fields.privacy_reasons) ? fields.privacy_reasons.slice(0, 6) : [],
    // 显式设置压过规则判定：null = 还没人表过态，按档位算（sensitive 默认不发）。
    ai_processing_allowed: typeof fields.ai_processing_allowed === 'boolean' ? fields.ai_processing_allowed : null,
    // 原文指纹（§7 K-2）：同一份东西传两次要认得出来。两个指纹各管一段：
    //   raw_hash     上传字节的哈希，**入库前**就知道，所以三选一对话框靠它；
    //   content_hash 清洗后正文的哈希，解析完才有，用来认「同一份文档的两次导出」
    //                （字节不同、正文一样），也与 K0 KnowledgeNote 的同名字段对齐。
    raw_hash: fields.raw_hash || null,
    content_hash: fields.content_hash || null,
    duplicate_of: fields.duplicate_of || null,
    // 识别警告（§7 K-3）：扫描件走了 OCR 兜底、DOCX 没有正文、表格丢了……
    // 用户核对原件的理由，不该只活在日志里。
    warnings: Array.isArray(fields.warnings) ? fields.warnings.slice(0, 12) : [],
    error: null,
    job_id: null,
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  if (rawBuffer && rawBuffer.length) fs.writeFileSync(rawPath(userId, id), rawBuffer);
  writeMeta(userId, id, meta);
  return meta;
}

export function getSource(userId, sourceId) {
  if (!/^src_[\w-]+$/.test(String(sourceId || ''))) return null;
  return readMeta(userId, sourceId);
}

/** 按创建时间倒序返回全部来源 meta（内测规模：readdir + 逐个读 meta 足够）。 */
export function listSources(userId) {
  const dir = sourcesDir(userId);
  let entries = [];
  try {
    entries = fs.readdirSync(dir).filter((n) => n.startsWith('src_'));
  } catch {
    return [];
  }
  const items = [];
  for (const name of entries) {
    const meta = readMeta(userId, name);
    if (meta) items.push(meta);
  }
  return items.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
}

/**
 * 按 provenance 稳定 ID 反查（§3.2 去重锚）。同一封邮件、同一条高亮同步两次时，
 * 调用方先问这一句再决定 create 还是 update —— 幂等在这一层，不在 provider 那一层，
 * 否则每接一个 provider 就要重写一遍去重。
 */
export function findSourceByExternalId(userId, connectionId, externalId) {
  if (!connectionId || !externalId) return null;
  const cid = String(connectionId);
  const eid = String(externalId);
  return listSources(userId).find(m =>
    m.origin?.connection_id === cid && m.origin?.external?.id === eid) || null;
}

/**
 * 浅合并更新；progress / stats / error 单独深一层合并，避免调用方每次都要带全量。
 */
export function updateSource(userId, sourceId, patch = {}) {
  const meta = readMeta(userId, sourceId);
  if (!meta) return null;
  const { progress, stats, ...rest } = patch;
  // 隐私档只接受白名单值（信任面 V3 §7 K-1）：脏值落 normal 会让一份本该
  // 不发模型的资料静默恢复全链路——这类错误不报警、只泄露。
  if ('privacy_level' in rest) rest.privacy_level = normalizePrivacyLevel(rest.privacy_level);
  if ('ai_processing_allowed' in rest && typeof rest.ai_processing_allowed !== 'boolean') {
    rest.ai_processing_allowed = null;   // 只有 true/false 算「用户表过态」
  }
  Object.assign(meta, rest);
  if (progress && typeof progress === 'object') Object.assign(meta.progress, progress);
  if (stats && typeof stats === 'object') Object.assign(meta.stats, stats);
  meta.updated_at = nowIso();
  // 第一次导完（到 done / review）那一刻：夜里读懂认「上一次以后新导入的这几包」（MEMORY_UNDERSTANDING_LOOP §4.5，P1b）
  if ((rest.status === 'done' || rest.status === 'review') && !meta.ingested_at) meta.ingested_at = meta.updated_at;
  writeMeta(userId, sourceId, meta);
  // 这条来源的状态、进度或里面的待办变了（导入在跑、办完了、在别处答了）：开着事件流的记忆页据此刷新，
  // 不用再每 2.5 秒问一遍。
  if ('status' in rest || 'todos' in rest || progress || stats) noticeChanged(userId, 'sources');
  return meta;
}

// PKM 加工状态（PHASE_2026-08 §4）：知识的「消化」进度。缺失 → 视为 unread。
export const PKM_STATES = ['unread', 'processing', 'distilled'];

/**
 * 设置知识的加工态 / 提炼笔记（个人知识管理闭环）。仅白名单字段，纯加法扩展。
 * @param {{ state?: string, note?: string }} patch
 */
export function setSourcePkm(userId, sourceId, patch = {}) {
  const meta = readMeta(userId, sourceId);
  if (!meta) return null;
  if (patch.state !== undefined && PKM_STATES.includes(patch.state)) meta.pkm_state = patch.state;
  if (patch.note !== undefined) meta.pkm_note = String(patch.note || '').slice(0, 4000);
  meta.updated_at = nowIso();
  writeMeta(userId, sourceId, meta);
  return meta;
}

/** 删除来源目录（raw/text/chunks/meta 一并清除）。候选 captures 由路由层负责清理。 */
export function deleteSource(userId, sourceId) {
  const meta = readMeta(userId, sourceId);
  if (!meta) return false;
  fs.rmSync(sourceDir(userId, sourceId), { recursive: true, force: true });
  // 导入的聊天写进原文层的那份一起删（B4）：来源删了，原话不该还能被检索、被引用。所有删来源的路都经过这里
  try { removeRawForSource(userId, sourceId); } catch (e) { console.warn('[source-store] raw cleanup failed:', e?.message || e); }
  return true;
}

export function readRaw(userId, sourceId) {
  try {
    return fs.readFileSync(rawPath(userId, sourceId));
  } catch {
    return null;
  }
}

export function saveText(userId, sourceId, text) {
  fs.writeFileSync(textPath(userId, sourceId), String(text || ''), 'utf8');
}

export function readText(userId, sourceId) {
  try {
    return fs.readFileSync(textPath(userId, sourceId), 'utf8');
  } catch {
    return null;
  }
}

/**
 * 整文件重写（逐块写会放大 IO）。**必须原子**：带外补嵌通道会对同一个来源反复
 * 重写这个文件，写到一半被 kill 掉的话丢的不只是向量，是块正文本身。
 * @param {Array<{i:number,text:string,embedding?:number[]|null,meta?:object}>} chunks
 */
export function saveChunks(userId, sourceId, chunks) {
  const lines = chunks.map((c) => JSON.stringify(c)).join('\n');
  writeFileAtomic(chunksPath(userId, sourceId), lines ? `${lines}\n` : '');
}

export function readChunks(userId, sourceId) {
  try {
    return fs.readFileSync(chunksPath(userId, sourceId), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** 对外 API 形状（meta 即公开形状，这里留一层以便裁剪内部字段）。里面的待办（todos）不随它出去：还要问的那几件由详情接口单独给。 */
export function toPublicSource(meta) {
  if (!meta) return null;
  const { user_id: _uid, todos: _todos, ...pub } = meta;
  return pub;
}
