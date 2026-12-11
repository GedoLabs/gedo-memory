// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * GEDO Memory Pack v0.1 importer.
 *
 * Reads a .gmp ZIP buffer, validates each layer against the v0.1
 * schemas, dedupes episodes by id (cosine-merge is deferred to Phase 1
 * conflict-resolver work), surfaces identity conflicts via
 * memory-file.service.addConflict(), and persists the result through
 * the existing PCP write path so downstream code keeps working.
 *
 * Returns a summary object the frontend can show in a confirmation
 * modal:
 *   {
 *     ok, imported_at, episodes_added, episodes_skipped, episodes_invalid,
 *     identity_changed, semantic_changed, procedural_changed,
 *     conflicts_detected, manifest, warnings
 *   }
 */

import crypto from 'node:crypto';
import JSZip from 'jszip';

// ── zip 炸弹防护的三个阈值（见 assertNotZipBomb）──────────────────────────
/** 条目数：正常包是十来个文件，会话分片最多再加几个。 */
const ZIP_MAX_ENTRIES = 500;
/** 单条目解压上限：最大的那个是 episodes.jsonl 或一片会话。 */
const ZIP_MAX_ENTRY_BYTES = 256 * 1024 * 1024;
/** 解压总量相对包体的倍数上限（文本实测 4–6 倍，留到 10 倍）。 */
const ZIP_MAX_EXPANSION = 10;
/** 小包也要有个地板，否则 1 KB 的包连 manifest 都装不下。 */
const ZIP_MIN_TOTAL_BYTES = 64 * 1024 * 1024;
import fs from 'node:fs';
import path from 'node:path';

import { GMP_SCHEMA_ID, GMP_SUPPORTED_VERSIONS, validate, assertValid, versionOfSchemaId } from './schemas.mjs';
import { gmpToPcpProfile } from './pcp-mapping.mjs';
import { replaceProcedural } from './procedural-store.mjs';
import { getMemoryStore } from '../memory/store/index.mjs';
import { Store } from '../lib/store.mjs';
const {
  getProfile,
  replaceProfile,
  getLifePreferences,
  addEpisode,
  listEpisodes,
  addConflict,
  setEpisodeFlag,
} = getMemoryStore();
const libStore = Store();
/**
 * dryRun 可勾清单的条数上限，同时也是取消勾选（`excludeIds`）的条数上限。
 *
 * 200 不是拍的。它同时被三件事卡住：
 *   ① 传输 —— 取消项顺 `x-gmp-exclude` 头回来（包走 octet-stream，body 已经是包本身），
 *      200 × 36 字的 uuid ≈ 7.4 KB，在 Node 默认 16 KB 的 header 预算里留足余量；
 *   ② 人 —— 逐条看过 200 条已经是极限，再多的「勾选」是摆设；
 *   ③ 响应体 —— 包可以有几万条，整包正文回给浏览器是另一种拒绝服务。
 *
 * **取消勾选刻意做成黑名单而不是白名单**，就是为了让「只列得下前 200 条」这件事
 * 不成为正确性问题：没列出来的那些保持默认（照导，与改动前一字不差），用户在列出的
 * 这些里取消谁就是谁。反过来做成白名单的话，一张不完整的清单会替用户扔掉他根本没
 * 看见的东西 —— 那是数据导入这种场合最不能犯的错。
 */
const GMP_PREVIEW_MAX = 200;
/** 一次导入收多少张人物卡、多少条生活记录（超过的不收，但会在 reconciliation 与 warnings 里说出来）。 */
const ENTITY_IMPORT_MAX = 500;
const RECORD_IMPORT_MAX = 5000;
import { detectConflicts } from '../memory/conflict-resolver.mjs';
import {
  PREFERENCE_VOCAB, normalizePreference, findNeverEntry, pickLifePreferences, preferenceSuggestPayload,
} from '../memory/life-preferences.mjs';
import { normalizeRecordInput } from '../records/types.mjs';

/**
 * Import a .gmp pack into a user's PCP store.
 *
 * @param {string} userId
 * @param {Buffer} buffer  raw .gmp bytes (ZIP)
 * @param {{
 *   allowOverwriteProfile?: boolean,
 *   dryRun?: boolean,
 *   excludeIds?: string[] | null,
 * }} [opts]
 *   `excludeIds` = 逐条勾选：这几条 episode
 *   （按包内 `id`）**不要**导。缺省/空 = 全导，与改动前一字不差 —— 加在既有端点上
 *   的参数就该有这个性质：不传它，行为不变。dryRun 回的 `episodes_preview` 就是那
 *   张可勾的清单。
 */
export async function importPack(userId, buffer, opts = {}) {
  if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
    throw makeError('GMP_BAD_INPUT', 'Expected a Buffer or Uint8Array');
  }
  if (!buffer.length) {
    throw makeError('GMP_EMPTY', 'Empty upload');
  }

  let zip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch (e) {
    throw makeError('GMP_NOT_ZIP', `Not a valid ZIP: ${e?.message || 'unknown'}`);
  }
  assertNotZipBomb(zip, buffer.length);

  // ── Manifest ────────────────────────────────────────────────────
  const manifestText = await readEntry(zip, 'manifest.json', { required: true });
  const manifest = parseJson(manifestText, 'manifest.json');
  // manifest 的形状在 v0.1/v0.2 之间没变，先用当前版校验拿到 schema 字段，
  // 再按它声明的版本去校验其余各层 —— 「用包自己声明的版本验包」是向后兼容的
  // 全部要点：v0.1 的包不该被 v0.2 的 required 字段拒掉，反之亦然。
  assertValid('manifest', manifest);
  if (!String(manifest.schema || '').startsWith('gedo-memory-pack/v')) {
    throw makeError('GMP_BAD_SCHEMA', `Unknown schema: ${manifest.schema}`);
  }
  const packVersion = versionOfSchemaId(manifest.schema);
  if (!packVersion) {
    const major = parseInt(String(manifest.schema).replace('gedo-memory-pack/v', '').split('.')[0], 10);
    if (Number.isNaN(major) || major > 0) {
      throw makeError('GMP_VERSION_TOO_NEW', `Unsupported major version in ${manifest.schema} (importer knows ${GMP_SUPPORTED_VERSIONS.map(v => `v${v}`).join(', ')})`);
    }
    // 同一大版本里的未知小版本（比如别家写了 v0.3）：按最新已知版本尽力导入。
    // 小版本差异按纪律只会是加法字段，验不过的那几条会落进 invalid 明细。
    throw makeError('GMP_VERSION_TOO_NEW', `Unknown minor version in ${manifest.schema} (importer knows ${GMP_SUPPORTED_VERSIONS.map(v => `v${v}`).join(', ')}, exports ${GMP_SCHEMA_ID})`);
  }
  if (manifest.encryption && manifest.encryption !== 'none') {
    throw makeError('GMP_ENCRYPTED', `Encrypted packs not yet supported (${manifest.encryption})`);
  }

  // ── 完整性（第 1 批，可校验导出）：manifest.extra.integrity 列了每个文件的 SHA-256 ─────────
  // 对得上＝这几个文件就是导出时那几份；对不上、缺了、多了都照实回给界面，不默默吞。
  // 对不上**不拒收**：包是你的，手改过也是你的权利；导进来的记忆照旧是未确认 + 外来（见下面写入循环），
  // 这一项只决定界面上那句话怎么说。没有清单的包（旧包、别家导出的）是 unverified，不是失败。
  const integrity = await checkIntegrity(zip, manifest);

  // ── Identity / Semantic / Procedural ────────────────────────────
  const identity = parseJson(await readEntry(zip, 'identity.json', { required: false }) || '{}', 'identity.json');
  if (Object.keys(identity).length) assertValid('identity', identity, packVersion);

  const semantic = parseJson(await readEntry(zip, 'semantic.json', { required: false }) || '{"version":"0.1.0","dimensions":{}}', 'semantic.json');
  assertValid('semantic', semantic, packVersion);

  const procedural = parseJson(await readEntry(zip, 'procedural.json', { required: false }) || '{"version":"0.1.0","rules":[]}', 'procedural.json');
  assertValid('procedural', procedural, packVersion);

  // ── Episodes (NDJSON) ───────────────────────────────────────────
  const episodesText = await readEntry(zip, 'episodes.jsonl', { required: false });
  const incomingEpisodes = [];
  const invalidEpisodes = [];
  let episodeLines = 0;
  if (episodesText) {
    const lines = episodesText.split(/\r?\n/).filter(l => l.trim());
    episodeLines = lines.length;
    for (let i = 0; i < lines.length; i++) {
      let doc;
      try {
        doc = JSON.parse(lines[i]);
      } catch (e) {
        invalidEpisodes.push({ line: i + 1, reason: `parse error: ${e.message}` });
        continue;
      }
      const r = validate('episode', doc, packVersion);
      if (!r.valid) {
        invalidEpisodes.push({ line: i + 1, reason: r.errors.map(e => `${e.path} ${e.message}`).join(', ') });
        continue;
      }
      incomingEpisodes.push(doc);
    }
  }

  // ── Detect identity conflicts BEFORE writing ────────────────────
  const existingProfile = getProfile(userId);
  const newProfile = gmpToPcpProfile(identity, semantic);

  const conflicts = detectConflicts(existingProfile, newProfile);

  // ── Dedup episodes by id ────────────────────────────────────────
  // 认「已经有了」要认三种 id：本地 id（导回自己刚导出的包）、本地记着的来源 id（同一个包导两次，
  // 哪怕导进的是另一个账号：导入时包里的 id 记在 content_struct.gmp_source_id），以及包里这一条自己记着的
  // 来源 id（extra.origin_id：转了一圈的包）。被取代的、「不让 AI 碰」的也算有——此前只看活着的那些，
  // 同一个包导第二次就整份再来一遍。
  const existingIds = new Set();
  for (const e of listEpisodes(userId, { limit: 50000, includeSuperseded: true, includeExcluded: true })) {
    existingIds.add(e.id);
    if (e.content_struct?.gmp_source_id) existingIds.add(String(e.content_struct.gmp_source_id));
  }
  const candidates = [];
  let skipped = 0;
  for (const ep of incomingEpisodes) {
    const originId = ep.extra?.origin_id ? String(ep.extra.origin_id) : null;
    if (existingIds.has(ep.id) || (originId && existingIds.has(originId))) {
      skipped++;
      continue;
    }
    candidates.push(ep);
    existingIds.add(ep.id);
  }
  // 逐条勾选（D2-2）。过滤放在 id 去重**之后**：「你库里已经有这条」和「我不想要
  // 这条」是两件事，混成一个数字用户就看不出自己勾掉了什么。
  const excluded = new Set((Array.isArray(opts.excludeIds) ? opts.excludeIds : []).map(String));
  const toAdd = excluded.size ? candidates.filter((ep) => !excluded.has(String(ep.id))) : candidates;
  const deselected = candidates.length - toAdd.length;

  // ── Entity cards (图鉴, optional sidecar) ───────────────────────
  const entitiesText = await readEntry(zip, 'entities.json', { required: false });
  let entityItems = [];
  let entitiesInFile = 0;
  let entitiesWarning = null;
  if (entitiesText) {
    try {
      const parsed = JSON.parse(entitiesText);
      const all = Array.isArray(parsed?.items) ? parsed.items : [];
      entitiesInFile = all.length;
      entityItems = all.slice(0, ENTITY_IMPORT_MAX);
    } catch (e) {
      entitiesWarning = `entities.json parse error — skipped (${e.message})`;
    }
  }

  // ── 生活记录（records，可选 sidecar）─────────────────────────────
  const recordsText = await readEntry(zip, 'records.json', { required: false });
  let recordItems = [];
  let recordsInFile = 0;
  let recordsWarning = null;
  if (recordsText) {
    try {
      const parsed = JSON.parse(recordsText);
      const all = Array.isArray(parsed?.items) ? parsed.items : [];
      recordsInFile = all.length;
      recordItems = all.slice(0, RECORD_IMPORT_MAX);
    } catch (e) {
      recordsWarning = `records.json parse error — skipped (${e.message})`;
    }
  }

  // ── 对话原文（conversations.jsonl，可选 sidecar；可能分片）─────────────
  // 它**不**走 episodes 那条直落路：包里的 episodes 是对方账号已经确认过的事实，
  // 会话原文是原料，一半还是助手在说话。它当作一份来源进既有导入管线（§4.2）。
  const { convs: conversationItems, warning: conversationsWarning } = await readConversations(zip);

  const summary = {
    ok: true,
    imported_at: new Date().toISOString(),
    manifest,
    episodes_added: 0,
    // 拿不到自己那条 provisional capture、于是退回 active 的条数（见下面写入循环）。
    // 通常是 0；不是 0 就说明包里有措辞极近的重复条目。
    episodes_without_review: 0,
    // 其中作为历史版本收下的（包里本就是 superseded 的旧说法）：不出待确认卡、不进检索
    episodes_history: 0,
    episodes_skipped_duplicate: skipped,
    // 用户自己取消掉的条数（D2-2）。与 skipped_duplicate 分开：一个是「你已经有了」，
    // 一个是「你不要」。
    episodes_deselected: deselected,
    // 可勾清单（只在 dryRun 时填）。正文截断到 200 字：这是用来**认出**一条记忆的，
    // 不是用来读它的。
    episodes_preview: null,
    episodes_preview_truncated: false,
    episodes_invalid: invalidEpisodes,
    entities_added: 0,
    records_added: 0,
    // 包里的生活偏好**不直写**，变成这么多条待确认（见下面「生活偏好 → 待确认」）。
    preferences_suggested: 0,
    // 会话不是「导进来了多少条记忆」，而是「排了多少条会话等着抽」——
    // 它们要先过分块、提取、确认，才可能变成碎片。分开计数，别让用户以为已经入库。
    conversations_queued: 0,
    conversations_source_id: null,
    identity_changed: false,
    semantic_changed: false,
    procedural_changed: false,
    conflicts_detected: conflicts,
    // 可校验导出：文件有没有被改过、缺没缺（status: verified / mismatch / unverified）
    integrity,
    // 对账：包里说有多少 → 文件里实际有多少 → 这次收得下多少。哪一行对不上、哪里被上限截了，都在这里，
    // 不再只是一句 warning（「宁可说出来，也不默默少导」）。
    reconciliation: reconcile({
      manifest, integrity, episodeLines, validEpisodes: incomingEpisodes.length, invalidEpisodes: invalidEpisodes.length,
      entitiesInFile, entitiesTaken: entityItems.length, recordsInFile, recordsTaken: recordItems.length,
      conversations: conversationItems.length,
    }),
    warnings: [],
  };
  if (entitiesInFile > entityItems.length) summary.warnings.push(`entities over the import limit: ${entitiesInFile - entityItems.length} of ${entitiesInFile} not imported (limit ${ENTITY_IMPORT_MAX})`);
  if (recordsInFile > recordItems.length) summary.warnings.push(`records over the import limit: ${recordsInFile - recordItems.length} of ${recordsInFile} not imported (limit ${RECORD_IMPORT_MAX})`);
  if (integrity.status === 'mismatch') summary.warnings.push(`integrity: ${[...integrity.mismatched, ...integrity.missing].join(', ') || 'unlisted files'} do not match the manifest`);
  if (entitiesWarning) summary.warnings.push(entitiesWarning);
  if (recordsWarning) summary.warnings.push(recordsWarning);
  if (conversationsWarning) summary.warnings.push(conversationsWarning);
  // 「一生」sidecar（基础事实、确认过的时期、几章）这一版只导出、不导入：两样都没有「待确认」的落法，直写等于让一份
  // 谁都能手写的包改掉画像（与 identity.extra.life_preferences 只进待确认同一个顾虑）。说出来，不悄悄丢。
  if (await readEntry(zip, 'life.json', { required: false })) {
    summary.warnings.push('life.json (basic facts, periods and chapters) is not imported yet; the episodes it describes are.');
  }
  // 推测（P1b）：Gedo 自己猜的、没经本人确认，不导回去（导进来就成了别人替你写的推测）
  if (await readEntry(zip, 'guesses.json', { required: false })) {
    summary.warnings.push('guesses.json (unconfirmed guesses) is not imported.');
  }

  if (opts.dryRun) {
    summary.episodes_added = toAdd.length;
    summary.episodes_history = toAdd.filter((ep) => ep.extra?.status === 'superseded' || Boolean(ep.superseded_by)).length;
    // 清单给的是**去重后的候选全集**（candidates）而不是 toAdd：dryRun 的用途就是
    // 让用户在这张清单上勾选，先按 excludeIds 滤一遍等于让他只能在自己上次的
    // 选择里再选一次，而且取消不掉。
    summary.episodes_preview = candidates.slice(0, GMP_PREVIEW_MAX).map((ep) => ({
      id: ep.id,
      type: ep.type,
      excerpt: String(ep.content_raw || '').trim().slice(0, 200),
      created_at: ep.created_at || null,
      // 历史版本（被后来的说法取代了）：清单上标出来，免得看着像两条互相矛盾的现况
      ...(ep.extra?.status === 'superseded' || ep.superseded_by ? { history: true } : {}),
      event_time: ep.event_time || ep.extra?.event_time || null,
    }));
    summary.episodes_preview_truncated = candidates.length > GMP_PREVIEW_MAX;
    summary.entities_added = entityItems.length;
    summary.records_added = recordItems.length;
    summary.preferences_suggested = lifePreferenceSuggestions(userId, identity)
      .filter(payload => !isPreferenceQueued(userId, payload)).length;
    summary.conversations_queued = conversationItems.length;
    summary.identity_changed = Boolean(identity && Object.keys(identity).length);
    summary.semantic_changed = Boolean(semantic && Object.keys(semantic.dimensions || {}).length);
    summary.procedural_changed = Boolean(procedural?.rules?.length);
    return summary;
  }

  // ── Write profile ───────────────────────────────────────────────
  if (Object.keys(identity).length || Object.keys(semantic.dimensions || {}).length) {
    // Preserve existing conflict_log + last_consolidated when overwriting.
    newProfile.conflict_log = existingProfile.conflict_log || [];
    newProfile.last_consolidated = existingProfile.last_consolidated || null;
    newProfile.created_at = existingProfile.created_at || newProfile.created_at;
    // 生活偏好（G18）也带过去：它只在用户点「收下」时写入；包里带的那份不直写（见下面
    // 「生活偏好 → 待确认」），而整份替换会把本账号的清空 —— 导回自己刚导出的包也一样。
    // 现读而不用上面那份 existingProfile：中间隔着几次 await，这期间刚收下的一条也要算数。
    // 旧的两个自由文本字段不在其列，照旧由包决定。
    Object.assign(newProfile.core_identity.preferences, getLifePreferences(userId));
    replaceProfile(userId, newProfile);
    summary.identity_changed = true;
    summary.semantic_changed = true;
  }

  // Surface conflicts via the existing log so the UI can prompt the user.
  for (const c of conflicts) {
    addConflict(userId, {
      field: c.field,
      old_value: c.old_value,
      new_value: c.new_value,
      old_evidence: { source: 'existing-pcp' },
      new_evidence: {
        source: 'gmp-import',
        manifest: { exporter: manifest.exporter, created_at: manifest.created_at },
      },
    });
  }

  // ── 生活偏好 → 待确认 ───────────────────────────────────────────
  // 包里的偏好（identity.extra.life_preferences）只能变成待确认候选，不直写画像：偏好是
  // 确认制回写（life-preferences.mjs 红线②），而包是可以手写的 —— 直写等于让任何人替
  // 用户改掉预算带与底线（与 episode 不收 authority 同一个道理）。候选逐条现查是否已在
  // 待确认里：同一个包里措辞极近的两条，后一条要能看见前一条。
  for (const payload of lifePreferenceSuggestions(userId, identity)) {
    if (isPreferenceQueued(userId, payload)) continue;
    libStore.createCapture(userId, {
      kind: 'preference_suggest', status: 'pending', payload, importance: 'normal', source: 'gmp_import',
    });
    summary.preferences_suggested++;
  }

  // ── Write procedural ────────────────────────────────────────────
  if (procedural?.rules?.length || procedural?.preferences) {
    replaceProcedural(userId, procedural);
    summary.procedural_changed = true;
  }

  // ── Write episodes ──────────────────────────────────────────────
  // Use addEpisode() to keep the existing JSONL path; it will assign a
  // fresh id, so we preserve the source id under content_struct so a
  // re-export keeps stable identity.
  //
  // 往返要守的两件事（第 1 批「往返全等」用例查出来的）：
  //   ① 记下的时刻跟着走——此前一律落成导入那一刻，搬一次家，所有记忆都像是今天才记的；
  //   ② 被取代的旧版本照旧是**历史**（superseded，不出卡、不进检索），不是一条新的待确认记忆——
  //      此前它与新版本一起以 provisional 落库，「住大巴窑」与「住武吉知马」同时又成了现况。
  //      取代关系里的 id 是包里的，落库后要换成本账号的新 id（第二遍）；指向包外的那些在这里本就不存在，丢掉。
  const idMap = new Map();
  const written = [];
  for (const ep of toAdd) {
    const isHistory = ep.extra?.status === 'superseded' || Boolean(ep.superseded_by);
    const episode = addEpisode(userId, {
      type: ep.type,
      contentRaw: ep.content_raw,
      tags: ep.tags || [],
      source: ep.source || 'consolidation',
      writeOrigin: 'gmp_import',   // 记忆包导入：外来数据（信任面 V1 §3.1）
      contentStruct: { ...(ep.content_struct || {}), gmp_source_id: ep.id },
      reminderDate: ep.reminder_date || null,
      confidence: ep.confidence ?? 1,
      impactScore: ep.impact_score ?? 0.5,
      // Prefer top-level event_time; tolerate packs that stashed it under extra。
      // 终点在 extra.event_end（v0.2 顶层 event_time 不收 end，见 pcp-mapping lifeExtraOf）
      eventTime: withEventEnd(ep.event_time || ep.extra?.event_time || null, ep.extra?.event_end),
      // 人生节点（extra.life_event）：包里自称「user」判的不认——包是可以手写的，与不收 authority 同理
      lifeEvent: importedLifeEvent(ep.extra?.life_event),
      // v0.2 的 R1/R2 字段。v0.1 的包这里全是 undefined，createEpisode 会落成
      // null / {kind:'extracted'} —— 「没标过」而不是「标成了别的」。
      validAt: ep.valid_at || null,
      invalidAt: ep.invalid_at || null,
      expiredAt: ep.expired_at || null,
      // 导入的来源标注：包里给了就沿用，没给就记成「从这个 .gmp 包来的」，
      // 免得三个月后回头看不出这批是导进来的还是本地长出来的。
      provenance: ep.provenance || { kind: 'extracted', source: `gmp:${manifest.exporter || 'unknown'}` },
      // ── 信任面字段回收（V4 §3.3）─────────────────────────────────────
      // 包里带的证据与取代关系要收下来，否则「凭什么」这条线在导入之后就断了。
      // **但 `authority` 不收**：`writeOrigin: 'gmp_import'` 已经把这批定成
      // external，而包是可以手写的——认包里那个字段等于让任何人给自己的数据
      // 盖一个「用户亲笔」的章。权威只能由**本系统观察到的写入路径**决定。
      evidence: Array.isArray(ep.extra?.evidence) ? ep.extra.evidence : [],
      // 取代关系第二遍再接（包里的 id 在本账号不存在）
      supersedes: [],
      createdAt: ep.created_at || null,
      // ── 未确认入库（信任面 V2 §4.4 / D2-2）────────────────────────────────
      // 此前这里不传 status，`createEpisode` 落默认的 `active`：一份谁都能手写的
      // .gmp 包，导进来就与用户亲口确认过的记忆平起平坐，注入时不带任何标注。
      // `provisional` 才是它该有的位置——**已经在库里、已经能被检索、注入时带
      // 「未经确认」**，但用户还没点过头。信任面 V2 §4.1 的迁入清单里白纸黑字
      // 写着这一条（「GMP 导入非冲突条以 provisional 而非 active 入库」），只是
      // 一直没落。authority 仍是 `external`（由 writeOrigin 派生，包里自称的不认）
      // —— status 与 authority 是两根轴：「外来的」且「还没过审」。
      status: isHistory ? 'superseded' : 'provisional',
    });
    idMap.set(String(ep.id), episode.id);
    written.push([ep, episode]);
    const lifeFlags = importedLifeFlags(ep.extra);
    if (lifeFlags) setEpisodeFlag(userId, episode.id, lifeFlags, { actor: 'import' });
    summary.episodes_added++;
    if (isHistory) { summary.episodes_history++; continue; }
    // 配一条 provisional capture，否则这批记忆会**永远**停在未确认：待确认页的
    // 未确认组读的是 capture 不是 episode（inbox.service 的 buildInboxSnapshot），
    // 转正 / 驳回两条通路也都以 capture 为入口。没有它就只剩一个删不掉也确认不了
    // 的「未经确认」标注。
    const capture = libStore.createCapture(userId, {
      kind: 'memory',
      status: 'provisional',
      payload: { type: ep.type, content: ep.content_raw, tags: ep.tags || [] },
      episode_id: episode.id,
      source: 'gmp_import',
      // 包里的 confidence 原样收，但 confidence_explicit 不给：那是导出方的自我
      // 评级，不是我们的判断。给了它就能进「建议采纳」档并被一键全收——等于让
      // 任何人给自己的数据盖一个「我们推荐你收下」的章（与不收 authority 同理）。
      confidence: typeof ep.confidence === 'number' ? ep.confidence : undefined,
      evidence: Array.isArray(ep.extra?.evidence) ? ep.extra.evidence : [],
    });
    // createCapture 自带近似去重：同一个包里两条措辞极近的记忆，第二条拿回的是
    // 第一条的 capture。那会留下一个无主的 provisional episode（没有自己的 capture
    // 就既转不了正也驳不回）。这种时候退回老行为 `active`——它与改动前完全一致，
    // 不制造任何新的「卡住」状态。
    if (capture?.episode_id !== episode.id) {
      setEpisodeFlag(userId, episode.id, { status: 'active' }, { actor: 'import' });
      summary.episodes_without_review++;
    }
  }
  // 第二遍：取代关系换成本账号的 id
  for (const [ep, episode] of written) {
    const sup = (Array.isArray(ep.extra?.supersedes) ? ep.extra.supersedes : [])
      .map((id) => idMap.get(String(id))).filter(Boolean);
    const by = ep.superseded_by ? idMap.get(String(ep.superseded_by)) || null : null;
    if (sup.length || by) {
      setEpisodeFlag(userId, episode.id, { ...(sup.length ? { supersedes: sup } : {}), ...(by ? { superseded_by: by } : {}) });
    }
  }

  // ── Write entity cards ──────────────────────────────────────────
  // Dedup by id-or-name; avatar_visible is forced OFF on import so a pack
  // can never silently re-publish card facts to the public persona.
  for (const ent of entityItems) {
    if (!ent || !String(ent.name || '').trim()) continue;
    try {
      const dup = (ent.id && libStore.getEntity(userId, ent.id))
        || libStore.matchEntityByName(userId, ent.name, { type: ent.entity_type });
      if (dup) continue;
      libStore.upsertEntity(userId, {
        entity_type: ent.entity_type,
        name: ent.name,
        aliases: Array.isArray(ent.aliases) ? ent.aliases : [],
        emoji: ent.emoji || '',
        image_url: ent.image_url || null,
        relation: ent.relation || '',
        facts: Array.isArray(ent.facts) ? ent.facts : [],
        note: ent.note || '',
        dimensions: Array.isArray(ent.dimensions) ? ent.dimensions : [],
        tags: Array.isArray(ent.tags) ? ent.tags : [],
        ai_excluded: ent.ai_excluded === true,
        avatar_visible: false,
        source: ent.source || 'manual',
        role: ent.role || '',
        trust: ent.trust || 'med',
      });
      summary.entities_added++;
    } catch (e) {
      summary.warnings.push(`entity "${ent.name}" skipped: ${e.message}`);
    }
  }

  // ── 写生活记录 ──────────────────────────────────────────────────
  // 按 kind+title 去重（同一份包导两次不该出双份订阅）。字段过 records 词表
  // 校验：包可能来自更新的版本，非法条目跳过并留 warning，不整体失败。
  for (const rec of recordItems) {
    if (!rec || typeof rec !== 'object') continue;
    try {
      // 出处一律改写成 gmp：**不透传包里那份**。
      // 包是别人（或自己旧账号）导出的，里面的 conversation_id / message_id /
      // episode_ids 在本账号一个都不存在 —— 透传等于凭空造一批死链，界面上的
      // 「来自这条对话」会点开 404，「结晶自这条碎片」指向别人的碎片。
      // 诚实的答案就一句：这条记录来自一个记忆包。
      const norm = normalizeRecordInput(rec.kind, { ...rec, origin: { channel: 'gmp' } });
      if (!norm.ok) {
        summary.warnings.push(`record "${rec.title || rec.kind}" skipped: ${norm.details || norm.error}`);
        continue;
      }
      if (await libStore.findDuplicateRecord(userId, norm.value.kind, norm.value.title)) continue;
      await libStore.createRecord(userId, norm.value);
      summary.records_added++;
    } catch (e) {
      summary.warnings.push(`record "${rec.title || rec.kind}" skipped: ${e.message}`);
    }
  }

  // ── 会话原文 → 一个来源（一包一来源，§4.2）────────────────────────────
  //
  // **不写回对话记录**（Q12 拍板）：它们是原料与可检索档案，不是用户在本账号的
  // 对话历史。写回去的话「其他对话」列表里会多出几十条他从没在这里聊过的对话，
  // 而且删号、导出、分段这些逻辑全要跟着处理一批没有主人的会话。
  if (conversationItems.length) {
    try {
      const { conversationsToSource } = await import('../services/conversations-source.service.mjs');
      const out = conversationsToSource(userId, conversationItems, {
        platform: 'gedo',
        title: `记忆包会话 · ${(manifest.exporter || 'gmp')}`,
        origin: {
          channel: 'gmp',
          pack_created_at: manifest.created_at || null,
          pack_exporter: manifest.exporter || null,
        },
      });
      if (out) {
        summary.conversations_queued = out.conv_count;
        summary.conversations_source_id = out.source.id;
        for (const w of out.warnings) summary.warnings.push(w);
      }
    } catch (e) {
      // 会话没排上队不该让整个导入失败：碎片、图鉴、记录都已经落库了。
      summary.warnings.push(`conversations skipped: ${e.message}`);
    }
  }

  return summary;
}

// ════════════════════════════════════════════════════════════════════
//  helpers
// ════════════════════════════════════════════════════════════════════

/**
 * 包里的生活偏好 → 要问用户的那几条（待确认候选的 payload）。
 *
 * 认不出的整条丢（与对话里的 suggest_preference 过同一道词表）；与本账号现值相同的不问；
 * 底线清单里同一条（findNeverEntry 的口径）只问一次。来源记录 id 不带：在本账号是死链
 * （与生活记录导入改写出处同理）。
 */
function lifePreferenceSuggestions(userId, identity) {
  const incoming = pickLifePreferences(identity?.extra?.life_preferences);
  const current = getLifePreferences(userId);
  const entries = [
    ...Object.keys(PREFERENCE_VOCAB).filter(k => incoming[k]).map(k => [k, incoming[k]]),
    ...(incoming.never || []).map(e => ['never', e]),
  ];
  const neverSeen = [...(current.never || [])];
  const out = [];
  for (const [key, e] of entries) {
    const accepted = normalizePreference(key, e.value, { quote: e.quote });
    if (!accepted.ok) continue;
    if (key === 'never') {
      if (findNeverEntry(neverSeen, accepted.entry.value)) continue;
      neverSeen.push(accepted.entry);
    } else if (current[key]?.value === accepted.entry.value) {
      continue;
    }
    out.push(preferenceSuggestPayload(accepted));
  }
  return out;
}

/** 这条已经问过了：还在待确认里、收下过同一条、或 7 天内刚被拒过 —— 与 suggest_preference 同一个去重口。 */
function isPreferenceQueued(userId, payload) {
  return Boolean(libStore.findDuplicateCapture(userId, { kind: 'preference_suggest', payload }));
}

/** 会话 sidecar 的文件名：单片 conversations.jsonl，多片 conversations.NNN.jsonl。 */
function conversationEntryNames(zip) {
  const names = Object.keys(zip.files || {})
    .filter(n => /^conversations(\.\d{3})?\.jsonl$/.test(n))
    .sort();
  // 两种都在时只认分片那组：导出端多片时不会再写不带编号的那个，
  // 同时出现说明包被手工拼过，读两遍会把同一批会话排两次。
  const sharded = names.filter(n => n !== 'conversations.jsonl');
  return sharded.length ? sharded : names;
}

/**
 * 读会话 sidecar（NDJSON，可能分片）。坏行跳过不报错 —— 一行 JSON 写坏了不该
 * 让整包导入失败，但**要在 warnings 里说清楚跳了几行**，不做静默丢弃。
 */
async function readConversations(zip) {
  const names = conversationEntryNames(zip);
  if (!names.length) return { convs: [], warning: null };
  const convs = [];
  let bad = 0;
  for (const name of names) {
    let text = null;
    try {
      text = await readEntry(zip, name, { required: false });
    } catch (e) {
      return { convs, warning: `${name} unreadable — skipped (${e.message})` };
    }
    for (const line of String(text || '').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const doc = JSON.parse(line);
        if (doc && typeof doc === 'object' && Array.isArray(doc.messages)) convs.push(doc);
        else bad += 1;
      } catch { bad += 1; }
    }
  }
  return { convs, warning: bad ? `conversations.jsonl: ${bad} unreadable line(s) skipped` : null };
}

/**
 * zip 炸弹三道防护（Q14：包体上限提到 200 MB 之后必须有）。
 *
 * 包体上限管的是**进来多少字节**，管不住「42 KB 解压成 4.5 PB」那种东西。三道都
 * 在**解压之前**判：JSZip 的条目头里带着 uncompressedSize，所以这几个判断本身
 * 不需要先把内容展开 —— 等展开了再判就已经晚了。
 *
 * 阈值按「文本压缩比」定：会话与碎片都是文本，实测 zip 压缩比 4–6 倍，取 10 倍
 * 留足余量；真正的炸弹是 1000 倍起步的，这条线两边都不擦边。
 */
function assertNotZipBomb(zip, packBytes) {
  const entries = Object.values(zip.files || {}).filter(f => !f.dir);
  if (entries.length > ZIP_MAX_ENTRIES) {
    throw makeError('GMP_ZIP_GUARD', `too many entries (${entries.length} > ${ZIP_MAX_ENTRIES})`);
  }
  const totalLimit = Math.max(ZIP_MIN_TOTAL_BYTES, packBytes * ZIP_MAX_EXPANSION);
  let total = 0;
  for (const e of entries) {
    const size = Number(e?._data?.uncompressedSize ?? 0);
    if (size > ZIP_MAX_ENTRY_BYTES) {
      throw makeError('GMP_ZIP_GUARD', `entry "${e.name}" too large when unpacked (${size} bytes)`);
    }
    total += Math.max(0, size);
    if (total > totalLimit) {
      throw makeError('GMP_ZIP_GUARD', `unpacked size exceeds ${totalLimit} bytes`);
    }
  }
}

/**
 * 按 manifest.extra.integrity 逐个核文件。返回：
 *   { status: 'verified'|'mismatch'|'unverified', checked, mismatched: [], missing: [], unlisted: [] }
 * unlisted＝包里有、清单里没有的文件（manifest.json 与目录除外）。
 */
async function checkIntegrity(zip, manifest) {
  const list = manifest?.extra?.integrity?.files;
  if (!Array.isArray(list) || !list.length || manifest.extra.integrity.algorithm !== 'sha256') {
    return { status: 'unverified', checked: 0, mismatched: [], missing: [], unlisted: [] };
  }
  const mismatched = [];
  const missing = [];
  const listed = new Set();
  for (const f of list) {
    const p = String(f?.path || '');
    if (!p) continue;
    listed.add(p);
    const entry = zip.file(p);
    if (!entry) { missing.push(p); continue; }
    const bytes = await entry.async('uint8array');
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    if (hash !== String(f.sha256 || '').toLowerCase()) mismatched.push(p);
  }
  const unlisted = Object.keys(zip.files).filter((p) => !zip.files[p].dir && p !== 'manifest.json' && !listed.has(p));
  const bad = mismatched.length || missing.length || unlisted.length;
  return { status: bad ? 'mismatch' : 'verified', checked: listed.size, mismatched, missing, unlisted };
}

/** 对账：声明的（manifest.stats / extra.integrity.counts）→ 文件里的 → 这次收的。null＝包里没声明。 */
function reconcile({ manifest, integrity, episodeLines, validEpisodes, invalidEpisodes, entitiesInFile, entitiesTaken, recordsInFile, recordsTaken, conversations }) {
  const declared = manifest?.extra?.integrity?.counts || {};
  const num = (v) => (Number.isInteger(v) ? v : null);
  const row = (decl, inFile, extra = {}) => ({ declared: decl, in_file: inFile, matches: decl === null ? null : decl === inFile, ...extra });
  return {
    episodes: row(num(manifest?.stats?.episodes), episodeLines, { valid: validEpisodes, invalid: invalidEpisodes }),
    entities: row(num(declared.entities), entitiesInFile, { over_limit: Math.max(0, entitiesInFile - entitiesTaken) }),
    records: row(num(declared.records), recordsInFile, { over_limit: Math.max(0, recordsInFile - recordsTaken) }),
    conversations: row(num(manifest?.stats?.conversations), conversations),
    // 导出方说它没放进包里的那些（不让 AI 碰的、不合格式的、超上限的）——原样转给界面
    omitted_by_exporter: manifest?.extra?.integrity?.omitted || null,
    files_checked: integrity?.checked || 0,
  };
}

/** 包里的人生节点 → addEpisode 的 lifeEvent。「user」改记成「extracted」：本系统没观察到你亲手标过。 */
function importedLifeEvent(le) {
  if (!le || typeof le !== 'object' || !le.kind) return null;
  return { ...le, provenance: le.provenance === 'user' ? 'extracted' : le.provenance };
}
/** 顶层 event_time 加上 extra.event_end（终点）；没有终点原样返回。 */
function withEventEnd(et, end) {
  if (!et || !end || typeof end !== 'object' || !end.value) return et;
  return { ...et, end };
}
/** extra 里的性质 / 地点 / 主语 / 计划做了没有 → setEpisodeFlag 的 patch；一样都没有回 null。 */
function importedLifeFlags(extra) {
  if (!extra || typeof extra !== 'object') return null;
  const patch = {};
  if (extra.nature) patch.nature = extra.nature;
  if (extra.place) patch.place = extra.place;
  if (extra.subject) patch.subject = extra.subject;
  if (extra.plan_outcome === 'done' || extra.plan_outcome === 'missed') patch.plan_outcome = extra.plan_outcome;
  return Object.keys(patch).length ? patch : null;
}

async function readEntry(zip, name, { required = false } = {}) {
  const entry = zip.file(name);
  if (!entry) {
    if (required) throw makeError('GMP_MISSING_ENTRY', `${name} missing from pack`);
    return null;
  }
  return entry.async('string');
}

function parseJson(text, where) {
  try {
    return JSON.parse(text);
  } catch (e) {
    throw makeError('GMP_BAD_JSON', `${where}: ${e.message}`);
  }
}

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Convenience: read a buffer back from a .gmp file path. Used by tests.
 */
export async function importPackFromFile(userId, filePath, opts) {
  const buf = fs.readFileSync(path.resolve(filePath));
  return importPack(userId, buf, opts);
}

export default { importPack, importPackFromFile };
