// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 来源解析注册表：任意来源输入 → 统一转化产物。
 *
 *   parseSourceInput({ buffer?|text?, type, platform?, mime?, filename? })
 *     → { kind:'conversations', convs:[{title,updated_at,text}], title?, warnings? }
 *     | { kind:'memories', items:[{content,tags,created_at}], truncated, title?, warnings? }
 *     | { kind:'doc', text, title?, warnings? }
 *
 * 路由顺序：平台提示（用户选的入口）→ JSON 形状自动探测 → 文件扩展/魔数 → 纯文本兜底。
 * 所有错误带 e.code，路由层据此回 4xx/5xx 与 i18n 错误键。
 *
 * `warnings[]`（信任面 V3 §7 K-3）：解析**成功了，但打了折扣**的那些情况——
 * 扫描件走 OCR、PDF 只抽到零星文字、DOCX 表格被拉平、压缩包里只读了一个文件。
 * 此前这些只在服务端日志里，用户看到的是一份「好像少了点什么」的资料，却没有
 * 任何线索知道少在哪。它们不是错误（不该拦），但**必须让用户看得见**，
 * 因为核对原件这件事只有他能做。见 `WARNINGS`。
 */

import JSZip from 'jszip';
import { parseChatGPTConversations, looksLikeChatGPT } from './chat/chatgpt.mjs';
import { parseClaudeConversations, looksLikeClaude } from './chat/claude.mjs';
import { parseGeminiActivity, looksLikeGemini } from './chat/gemini.mjs';
import { parseGedoConversations, looksLikeGedo } from './chat/gedo.mjs';
import { detectConversations } from './chat/generic.mjs';
import { parseDeepSeekConversations, looksLikeDeepSeek } from './chat/deepseek.mjs';
import { parseGrokExport, looksLikeGrok, GROK_BACKEND_ENTRY } from './chat/grok.mjs';
import { parsePerplexityExport, looksLikePerplexity, PERPLEXITY_ENTRY } from './chat/perplexity.mjs';
import { parseMistralChats, looksLikeMistral, MISTRAL_CHAT_ENTRY } from './chat/mistral.mjs';
import { parseCopilotCsv, looksLikeCopilotCsv } from './chat/copilot.mjs';
import { parseDayOne, looksLikeDayOne } from './notes/dayone.mjs';
import { parseKeepNotes, KEEP_ENTRY } from './notes/keep.mjs';
import { parseKindleClippings, looksLikeKindleClippings } from './reading/kindle.mjs';
import { parseGoodreadsCsv, looksLikeGoodreadsCsv } from './reading/goodreads.mjs';
import { parseTelegramExport, looksLikeTelegramExport } from './social/telegram.mjs';
import { parseWhatsAppText, looksLikeWhatsAppText } from './social/whatsapp.mjs';
import { parseLineText, looksLikeLineText } from './social/line.mjs';
import { looksLikeMemoryList, parseMemoryList } from './memories/generic.mjs';
import { parsePdf } from './doc/pdf.mjs';
import { parseDocx } from './doc/docx.mjs';
import { parsePptx, parseXlsx } from './doc/ooxml.mjs';
import { parseHtml, htmlToText } from './doc/html.mjs';
import { parseMoveList } from './memories/move-list.mjs';
import { parseImage, detectImageMime, isUnreadableImage } from './doc/image.mjs';
import { parseXTweets, looksLikeXTweetsJs, X_TWEETS_ENTRY } from './social/x-archive.mjs';
import { isLinkedInArchive, linkedInEntries, parseLinkedInArchive } from './social/linkedin-archive.mjs';
import {
  isFacebookArchive, facebookPostEntries, looksLikeFacebookPosts, parseFacebookPosts, parseFacebookPostsHtml,
  facebookNoPostsError,
} from './social/facebook-archive.mjs';

/**
 * 识别警告码（前端按码取三语文案；只增不改，改码等于把已入库来源上的旧警告变成未知词）。
 */
export const WARNINGS = Object.freeze({
  /** 正文来自图片文字识别：错字、漏行、顺序错乱都可能。 */
  OCR_FALLBACK: 'ocr_fallback',
  /** PDF 抽出的文字相对体积异常少——多半是扫描件，只有零星页带文字层。 */
  PDF_SPARSE_TEXT: 'pdf_sparse_text',
  /** DOCX 的表格被拉平成文本：行列对应关系没了。 */
  DOCX_TABLES_FLATTENED: 'docx_tables_flattened',
  /** XLSX 某张表行数超过上限，后面的行没有读（ooxml.mjs XLSX_MAX_ROWS_PER_SHEET）。 */
  XLSX_ROWS_TRUNCATED: 'xlsx_rows_truncated',
  /** 压缩包里没认出已知的导出结构，挑了一个文件解析，其余文本没读。 */
  ZIP_PICKED_ONE: 'zip_picked_one',
  /** 压缩包里的文档太多或太大，只读了前面一部分。 */
  ZIP_PARTIAL: 'zip_partial',
  /** JSON 没认出结构，只把里面的字符串拼了起来。 */
  JSON_FLATTENED: 'json_flattened',
  /** 会话太多，这一次只处理了最近的一部分（由管线写入：解析层不知道处理上限）。 */
  CONVERSATIONS_TRUNCATED: 'conversations_truncated',
  /** 正文超过单来源上限，后面的部分没有保存（同上，由管线写入）。 */
  TEXT_TRUNCATED: 'text_truncated',
  /** 「一分钟搬家」提交的文本不是约定格式：改走普通提取（慢一些、要调模型）。 */
  MOVE_FORMAT_FALLBACK: 'move_format_fallback',
});

/** OLE2 复合文档魔数：旧版 .doc/.xls/.ppt 都是这个头。 */
const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

/** PDF「文字层稀薄」判据：每 KB 原文少于这么多字符就认为多半是扫描件。 */
const PDF_MIN_CHARS_PER_KB = 2;

// ── zip 炸弹防护 ─────────────────────────────────────────────────────────────
// ⟨09-30 I0-2⟩ 只数、只量「可能要读的」条目。ChatGPT 的导出包里每张上传或生成的
// 图片都是一个条目，重度用户动辄几百上千张——原来按全部条目计数（上限 200），这类
// 包在门口就整包失败，而我们从来不读图片。媒体条目只躺在中央目录里、从不解压，
// 不构成炸弹风险；真正要防的是被解压的那几个文本文件。
const ZIP_MAX_ENTRIES = 50_000;                 // 中央目录条目总数（含媒体）：只挡病态包
const ZIP_MAX_CANDIDATES = 2_000;               // 可读条目（json / txt / md / html…）
const ZIP_MAX_ENTRY_BYTES = 64 * 1024 * 1024;   // 单个可读条目解压后
const ZIP_MAX_TOTAL_BYTES = 128 * 1024 * 1024;  // 可读条目解压后合计
/** 多文档压缩包（笔记导出）最多读多少份、攒到多少字就停：单来源正文上限是 50 万字。 */
const ZIP_MAX_DOCS = 500;
const ZIP_DOCS_CHAR_BUDGET = 600_000;

/** 解压后可能要读的条目。xml 给 docx 的 word/document.xml 用。 */
const TEXT_ENTRY = /\.(json|jsonl|ndjson|txt|md|markdown|html?|csv|xml)$/i;
const DOC_ENTRY = /\.(txt|md|markdown|html?)$/i;
const JSON_ENTRY = /\.(json|jsonl|ndjson)$/i;
/**
 * 会话文件：`conversations.json` 与大账号的分片 `conversations-000.json`、
 * `-001.json`…（ChatGPT），以及自家 `.gmp` 的 `conversations[.NNN].jsonl`。
 * 分片的内部结构与单文件完全一样，按文件名顺序拼起来就是全量。
 */
const CONVERSATION_ENTRY = /(^|\/)conversations(?:[-_.]?\d+)?\.(json|jsonl|ndjson)$/i;
/** 各家导出里附带的索引页，不是用户的内容。 */
const NOT_CONTENT = /(^|\/)(archive_browser\.html|index\.html?)$/i;

function err(message, code) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function entrySize(f) {
  return Math.max(0, Number(f?._data?.uncompressedSize ?? 0));
}

/** `.obsidian/` 之类的配置目录、macOS 打包时塞进去的 `__MACOSX/` 都不是内容。 */
function isHiddenEntry(name) {
  return String(name).split('/').some((seg) => seg.startsWith('.') || seg === '__MACOSX');
}

/**
 * 读一个条目的正文，解压出来的字节一旦超过上限就停。
 *
 * 为什么不直接 `file.async('string')`：中央目录里的「解压后大小」是包自己报的，
 * 一个恶意包可以报一个小数字、实际解出几个 GB。流式读 + 计数，超了就不再消费——
 * JSZip 的流在消费方不读时会停下（背压），解压随之停止。
 */
function readEntryCapped(file, maxBytes = ZIP_MAX_ENTRY_BYTES) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let total = 0;
    let done = false;
    const s = file.nodeStream('nodebuffer');
    s.on('data', (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        s.pause();
        s.removeAllListeners('data');
        reject(err('zip 内单文件解压后过大', 'ZIP_GUARD'));
        return;
      }
      parts.push(chunk);
    });
    s.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(parts).toString('utf8')); } });
    s.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

/** 带解压体积防护的 zip 加载（只量可读条目，见上）。 */
export async function loadZipSafely(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const entries = Object.values(zip.files).filter((f) => !f.dir);
  if (entries.length > ZIP_MAX_ENTRIES) throw err(`zip 条目过多（>${ZIP_MAX_ENTRIES}）`, 'ZIP_GUARD');
  const readable = entries.filter((f) => TEXT_ENTRY.test(f.name) && !isHiddenEntry(f.name));
  if (readable.length > ZIP_MAX_CANDIDATES) throw err(`zip 里的文本文件过多（>${ZIP_MAX_CANDIDATES}）`, 'ZIP_GUARD');
  for (const f of readable) {
    if (entrySize(f) > ZIP_MAX_ENTRY_BYTES) throw err('zip 内单文件解压后过大', 'ZIP_GUARD');
  }
  return zip;
}

/** 一个会话文件（json 数组或 NDJSON）→ 会话数组。认不出返回 null。 */
function parseConversationEntry(name, content) {
  const s = String(content || '').trim();
  if (!s) return [];
  let json = null;
  try { json = JSON.parse(s); } catch { json = ndjsonToArray(s); }
  if (json === null) return null;
  return Array.isArray(json) ? json : [json];
}

/**
 * zip → 要解析的东西。按这个顺序认：
 *   ① 会话文件（含分片）——已知的 AI 导出结构，全部读、按文件名顺序拼接；
 *   ② 多份文档（笔记导出：Notion / Obsidian / 一个装满 markdown 的文件夹）——逐份读；
 *   ③ 最大的一个 JSON（Takeout 之类，里面常混着说明文件）；
 *   ④ 唯一的一份文档。
 * 只有走到 ③ 这种「猜」的路径、且包里还有别的文本没读时，才带 `zip_picked_one`：
 * 认出了导出结构时，其余文件（chat.html、user.json、图片）本来就不是要读的东西，
 * 这时警告只会吓人。
 */
/**
 * 一个压缩包如果是 LinkedIn 的数据导出，取出要读的那几张表的正文（{ key → CSV }）；不是就回 null。
 * 分身页的直读用它把职位、教育等行直接映射成履历条目（persona-page-ingest.service），不经模型。
 */
export async function linkedInTextsFromZip(buffer) {
  if (!buffer || buffer.subarray(0, 2).toString('latin1') !== 'PK') return null;
  let inner;
  try { inner = await extractFromZip(buffer); } catch { return null; }
  return inner?.kind === 'linkedin_archive' ? inner.texts : null;
}

async function extractFromZip(buffer) {
  const zip = await loadZipSafely(buffer);
  const files = Object.values(zip.files).filter((f) => !f.dir && !isHiddenEntry(f.name));
  const byName = (a, b) => a.name.localeCompare(b.name, 'en', { numeric: true });

  // ⓪ X 数据档案：只读 data/ 下的帖子文件（含分片），别的一概不碰——account.js 里有邮箱和手机号，
  //    私信是别人的话（social/x-archive.mjs 模块头）。`.js` 不在 TEXT_ENTRY 里，体积闸在这里自己守。
  const xParts = files.filter((f) => X_TWEETS_ENTRY.test(f.name)).sort(byName);
  if (xParts.length) {
    let total = 0;
    const texts = [];
    for (const f of xParts) {
      total += entrySize(f);
      if (total > ZIP_MAX_TOTAL_BYTES) throw err('zip 解压后总体积过大', 'ZIP_GUARD');
      texts.push(await readEntryCapped(f));
    }
    return { kind: 'x_archive', texts };
  }

  // ⓪' LinkedIn / Facebook 的数据导出（初见「社交平台」，10-18）：同样只读认得出的那几个文件——
  //    LinkedIn 的人脉与私信、Facebook 的私信与好友都在同一个包里（social/*-archive.mjs 模块头）。
  //    认出是它们的包、却没有要读的文件时宁可报错，也不往下落到「挑一个最大的 JSON」去乱读。
  const names = files.map((f) => f.name);
  if (isLinkedInArchive(names)) {
    const picked = linkedInEntries(names);
    const texts = {};
    let total = 0;
    for (const [key, name] of Object.entries(picked)) {
      const f = zip.files[name];
      total += entrySize(f);
      if (total > ZIP_MAX_TOTAL_BYTES) throw err('zip 解压后总体积过大', 'ZIP_GUARD');
      texts[key] = await readEntryCapped(f);
    }
    return { kind: 'linkedin_archive', texts };
  }
  if (isFacebookArchive(names)) {
    const { format, names: postNames } = facebookPostEntries(names);
    if (!postNames.length) throw facebookNoPostsError();
    let total = 0;
    const texts = [];
    for (const name of postNames) {
      const f = zip.files[name];
      total += entrySize(f);
      if (total > ZIP_MAX_TOTAL_BYTES) throw err('zip 解压后总体积过大', 'ZIP_GUARD');
      texts.push(await readEntryCapped(f));
    }
    return { kind: 'facebook_archive', format, texts };
  }

  // ① 会话文件
  const shards = files.filter((f) => CONVERSATION_ENTRY.test(f.name)).sort(byName);
  if (shards.length) {
    let total = 0;
    const merged = [];
    for (const f of shards) {
      total += entrySize(f);
      if (total > ZIP_MAX_TOTAL_BYTES) throw err('zip 解压后总体积过大', 'ZIP_GUARD');
      const arr = parseConversationEntry(f.name, await readEntryCapped(f));
      if (arr === null) throw err(`${f.name} 不是可读的 JSON`, 'PARSE_FAILED');
      for (const c of arr) merged.push(c);
    }
    return { kind: 'json', name: shards[0].name, json: merged, shards: shards.length };
  }

  // ①' 别家 AI 的导出包（10-27）：认得出文件名就只读那几个，别的（账号、账单、附件）一概不碰。
  //    Grok：整份在 prod-grok-backend.json；同包的 prod-mc-auth-mgmt-api.json / prod-mc-billing.json 是账号与账单。
  const grok = files.find((f) => GROK_BACKEND_ENTRY.test(f.name));
  if (grok) return { kind: 'json', name: grok.name, content: await readEntryCapped(grok) };
  //    Perplexity：conversations-<日期>_<时间>-<哈希>.json（同包的 xlsx 不读）。
  const pplx = files.find((f) => PERPLEXITY_ENTRY.test(f.name));
  if (pplx) return { kind: 'json', name: pplx.name, content: await readEntryCapped(pplx) };
  //    Mistral Vibe（原 Le Chat）：一段会话一个 chat-<id>.json，全部读、拼成数组的数组；一个都不像就当没认出，往下走。
  const chatFiles = files.filter((f) => MISTRAL_CHAT_ENTRY.test(f.name)).sort(byName);
  if (chatFiles.length) {
    let total = 0;
    const chats = [];
    for (const f of chatFiles) {
      total += entrySize(f);
      if (total > ZIP_MAX_TOTAL_BYTES) throw err('zip 解压后总体积过大', 'ZIP_GUARD');
      let arr = null;
      try { arr = JSON.parse(await readEntryCapped(f)); } catch { arr = null; }
      if (looksLikeMistral(arr)) chats.push(arr);
    }
    if (chats.length) return { kind: 'json', name: chatFiles[0].name, json: chats };
  }

  // ①'' 个人笔记的导出（10-27）。Google Keep（Takeout）：Keep/ 下每条笔记一个 json（旁边的 html 不读）。
  const keepFiles = files.filter((f) => KEEP_ENTRY.test(f.name)).sort(byName);
  if (keepFiles.length) {
    let total = 0;
    const notes = [];
    for (const f of keepFiles) {
      total += entrySize(f);
      if (total > ZIP_MAX_TOTAL_BYTES) throw err('zip 解压后总体积过大', 'ZIP_GUARD');
      try { notes.push(JSON.parse(await readEntryCapped(f))); } catch { /* 坏一条不连累整包 */ }
    }
    return { kind: 'keep', notes };
  }

  const docs = files.filter((f) => DOC_ENTRY.test(f.name) && !NOT_CONTENT.test(f.name)).sort(byName);
  const jsons = files.filter((f) => JSON_ENTRY.test(f.name));
  const sum = (list) => list.reduce((n, f) => n + entrySize(f), 0);

  // ② 多份文档：文档是主体（数量 ≥2，且体积不输给 JSON——Obsidian 的配置 JSON 已被
  //    隐藏目录规则挡掉，Notion 导出里的 JSON 通常是零星几个）
  if (docs.length >= 2 && sum(docs) >= sum(jsons)) {
    const picked = [];
    let chars = 0;
    let bytes = 0;
    for (const f of docs) {
      if (picked.length >= ZIP_MAX_DOCS || chars >= ZIP_DOCS_CHAR_BUDGET) break;
      bytes += entrySize(f);
      if (bytes > ZIP_MAX_TOTAL_BYTES) break;
      const content = await readEntryCapped(f);
      chars += content.length;
      picked.push({ name: f.name, content, html: /\.html?$/i.test(f.name) });
    }
    return { kind: 'docs', files: picked, skipped: docs.length - picked.length };
  }

  // ②' Day One：每本日记一个 json（旁边是 photos/ 等附件目录）。几本都读，不是只挑最大的那本。
  if (jsons.length && jsons.length <= 20) {
    const books = [];
    let total = 0;
    for (const f of jsons) {
      total += entrySize(f);
      if (total > ZIP_MAX_TOTAL_BYTES) break;
      let json = null;
      try { json = JSON.parse(await readEntryCapped(f)); } catch { json = null; }
      if (looksLikeDayOne(json)) books.push(json);
    }
    if (books.length) return { kind: 'dayone', books };
  }

  // ③ 最大的 JSON
  if (jsons.length) {
    const best = [...jsons].sort((a, b) => entrySize(b) - entrySize(a))[0];
    const unread = files.filter((f) => f !== best && TEXT_ENTRY.test(f.name) && !NOT_CONTENT.test(f.name)).length;
    return { kind: 'json', name: best.name, content: await readEntryCapped(best), ...(unread ? { skipped: unread } : {}) };
  }

  // ④ 唯一的文档
  if (docs.length === 1) {
    const f = docs[0];
    return { kind: /\.html?$/i.test(f.name) ? 'html' : 'text', name: f.name, content: await readEntryCapped(f) };
  }
  throw err('zip 里没找到可解析的数据文件', 'NO_DATA_IN_ZIP');
}

/**
 * 多份文档 → 一份正文。每份以 `# 路径` 开头：分块器认 `#` 标题，块的 meta.heading
 * 就是它来自哪个文件——检索命中、候选证据都能说出「那是哪一篇笔记」。
 */
async function docFromFiles(files) {
  const parts = [];
  for (const f of files) {
    let text = f.content;
    if (f.html) {
      // 长页面走正文抽取；短笔记抽不出东西、parseHtml 还会嫌短抛错 → 只去标签
      try { text = (await parseHtml(f.content)).text; } catch { text = htmlToText(f.content); }
    }
    const body = String(text || '').trim();
    if (!body) continue;
    const title = f.name.replace(/\.(md|markdown|txt|html?)$/i, '');
    parts.push(`# ${title}\n\n${body}`);
  }
  if (!parts.length) throw err('压缩包里的文档都是空的', 'NO_CONTENT');
  return parts.join('\n\n');
}

/** DOCX 里有没有表格（拉平会丢行列关系，值得提醒）。读不出就当没有——警告不该自己变成故障。 */
async function docxHasTables(buffer) {
  try {
    const zip = await loadZipSafely(buffer);
    const doc = zip.file('word/document.xml');
    if (!doc) return false;
    return /<w:tbl[ >]/.test(await doc.async('string'));
  } catch {
    return false;
  }
}

/**
 * JSON → A 类结构化记忆（T3）。别家工具整理好的记忆清单直接映射，**不过提取漏斗**。
 *
 * 必须排在 convsFromJson 之前判：记忆条目无 role，会话消息有 role，两个探测器
 * 互斥；但先判记忆能让「记忆清单」这个更具体的形状优先命中，而不是被通用会话
 * 探测的兜底逻辑先摸走。
 */
function memoriesFromJson(json) {
  if (!looksLikeMemoryList(json)) return null;
  const { items, truncated } = parseMemoryList(json);
  return items.length ? { items, truncated } : null;
}

/** JSON → 会话（平台提示优先，其次形状探测；全不中返回 null）。 */
function convsFromJson(json, platform) {
  const byPlatform = {
    chatgpt: parseChatGPTConversations,
    claude: parseClaudeConversations,
    gemini: parseGeminiActivity,
    gedo: parseGedoConversations,
    deepseek: parseDeepSeekConversations,
    grok: parseGrokExport,
    perplexity: parsePerplexityExport,
    mistral: parseMistralChats,
  };
  if (byPlatform[platform]) {
    const convs = byPlatform[platform](json);
    if (convs.length) return convs;
  }
  // 自家的形状排在最前：它最具体（kind + messages[].role 两个条件同时成立），
  // 而后面几个探测器越靠后越松，最后那个 detectConversations 是纯启发式兜底。
  if (looksLikeGedo(json)) { const c = parseGedoConversations(json); if (c.length) return c; }
  // DeepSeek 也是 mapping 树，排在 ChatGPT 之前：它更具体（节点消息带 fragments）。
  if (looksLikeDeepSeek(json)) { const c = parseDeepSeekConversations(json); if (c.length) return c; }
  if (looksLikeChatGPT(json)) { const c = parseChatGPTConversations(json); if (c.length) return c; }
  if (looksLikeClaude(json)) { const c = parseClaudeConversations(json); if (c.length) return c; }
  if (looksLikeGemini(json)) { const c = parseGeminiActivity(json); if (c.length) return c; }
  if (looksLikeGrok(json)) { const c = parseGrokExport(json); if (c.length) return c; }
  if (looksLikePerplexity(json)) { const c = parsePerplexityExport(json); if (c.length) return c; }
  // Mistral 的单段会话本身就是消息数组，通用探测器也认得——但会丢掉标题与编辑版本，所以先认。
  if (looksLikeMistral(json)) { const c = parseMistralChats(json); if (c.length) return c; }
  return detectConversations(json); // Kimi / 豆包插件导出 / 未知平台
}

/**
 * NDJSON（一行一个 JSON 对象）→ 数组。任一行解不开就返回 null ——
 * 半份能解的 NDJSON 多半根本不是 NDJSON，猜着解会悄悄丢掉后半截。
 */
function ndjsonToArray(text) {
  const lines = String(text || '').split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length < 2 || !lines.every(l => l.startsWith('{'))) return null;
  const out = [];
  for (const line of lines) {
    try { out.push(JSON.parse(line)); } catch { return null; }
  }
  return out;
}

/** JSON 兜底：收集所有字符串值拼成文档文本（宁可粗糙不丢信息）。 */
function flattenJsonToText(json, depth = 0, out = []) {
  if (out.length > 5000 || depth > 6) return out;
  if (typeof json === 'string') {
    const s = json.trim();
    if (s.length >= 4) out.push(s);
  } else if (Array.isArray(json)) {
    for (const v of json) flattenJsonToText(v, depth + 1, out);
  } else if (json && typeof json === 'object') {
    for (const v of Object.values(json)) flattenJsonToText(v, depth + 1, out);
  }
  return out;
}

function extOf(filename) {
  const m = /\.([a-z0-9]+)$/i.exec(String(filename || ''));
  return m ? m[1].toLowerCase() : '';
}

/**
 * 主入口。
 *
 * `ocr` 是**注入的**图片文字识别函数（T5）：本模块保持零 LLM 依赖，真正调模型的是
 * services/ocr.service.mjs。不注入时图片会报 OCR_UNAVAILABLE，而不是被当 UTF-8
 * 乱码塞进文档漏斗。
 * @param {{ buffer?: Buffer, text?: string, type: string, platform?: string|null,
 *           mime?: string, filename?: string,
 *           ocr?: (buffer: Buffer, opts: { mime: string }) => Promise<string> }} input
 */
export async function parseSourceInput(input) {
  const { buffer, text, platform = null, mime = '', filename = '', ocr = null, format = null } = input;

  // 纯文本（粘贴）：平台提示了对话平台也先试 JSON（用户可能贴的是导出内容）
  if (typeof text === 'string' && !buffer) {
    return routeString(text, { platform, hint: 'text', format });
  }
  if (!buffer || !buffer.length) throw err('空内容', 'EMPTY_INPUT');

  const ext = extOf(filename);
  const head = buffer.subarray(0, 4).toString('latin1');

  // docx 本质是 zip（PK 魔数），必须先于 zip 分支用扩展名/mime 判断
  if (ext === 'docx' || mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    const text = await parseDocx(buffer);
    const warnings = (await docxHasTables(buffer)) ? [WARNINGS.DOCX_TABLES_FLATTENED] : [];
    return { kind: 'doc', text, title: null, warnings };
  }
  // pptx / xlsx 同样是 zip：按扩展名 / mime 先认（10-13，此前它们会掉进下面的 zip 分支、报 NO_DATA_IN_ZIP）
  if (ext === 'pptx' || mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') {
    return { kind: 'doc', text: await parsePptx(buffer), title: null, warnings: [] };
  }
  if (ext === 'xlsx' || mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
    const { text, warnings } = await parseXlsx(buffer);
    return { kind: 'doc', text, title: null, warnings };
  }
  if (head.startsWith('PK')) { // zip（ChatGPT/Claude/Kimi/Takeout 导出、笔记导出）
    const inner = await extractFromZip(buffer);
    if (inner.kind === 'x_archive') return parseXTweets(inner.texts);
    if (inner.kind === 'linkedin_archive') return parseLinkedInArchive(inner.texts);
    if (inner.kind === 'facebook_archive') {
      if (inner.format === 'html') return parseFacebookPostsHtml(inner.texts, htmlToText);
      const arrays = inner.texts.map((t) => { try { return JSON.parse(t); } catch { return null; } });
      if (arrays.some((a) => a === null)) throw err('Facebook 导出里的帖子文件读不出来', 'PARSE_FAILED');
      return parseFacebookPosts(arrays);
    }
    if (inner.kind === 'keep') return parseKeepNotes(inner.notes);
    if (inner.kind === 'dayone') return parseDayOne(inner.books);
    if (inner.kind === 'docs') {
      const text = await docFromFiles(inner.files);
      return { kind: 'doc', text, title: null, warnings: inner.skipped ? [WARNINGS.ZIP_PARTIAL] : [] };
    }
    const zipWarn = inner.skipped ? [WARNINGS.ZIP_PICKED_ONE] : [];
    if (inner.kind === 'json' && inner.json !== undefined) return routeJson(inner.json, { platform });
    if (inner.kind === 'json') return withWarnings(routeString(inner.content, { platform, hint: 'json', filename: inner.name }), zipWarn);
    if (inner.kind === 'html') return withWarnings(await docFromHtml(inner.content), zipWarn);
    // WhatsApp iOS 的导出包里正文叫 `_chat.txt`，对方是谁只在外层包名上（`WhatsApp Chat - Alice.zip`）
    const innerName = /(^|\/)_chat\.txt$/i.test(inner.name) ? filename : inner.name;
    return withWarnings(routeString(inner.content, { platform, hint: 'text', filename: innerName }), zipWarn);
  }
  if (head.startsWith('%PDF') || ext === 'pdf' || mime === 'application/pdf') {
    const text = await parsePdf(buffer);
    // 抽出来的字与文件体积严重不成比例 → 多半是扫描件里只有零星页带文字层。
    // 这不该拦（那几页是真的），但用户得知道自己拿到的只是一部分。
    const perKb = text.length / Math.max(1, buffer.length / 1024);
    const warnings = perKb < PDF_MIN_CHARS_PER_KB ? [WARNINGS.PDF_SPARSE_TEXT] : [];
    return { kind: 'doc', text, title: null, warnings };
  }
  // 旧版 Office（.doc/.xls/.ppt，OLE2 复合文档）必须在 utf8 兜底之前拦下。
  // 不拦的下场不是「解析失败」，是**解析成功**：二进制被 toString('utf8') 出一堆
  // 乱码，一路进分块、进提取、进向量——用户得到一份读不懂的"资料"，而且没有报错。
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(OLE2_MAGIC)) {
    throw err('旧版 Office 格式（.doc/.xls/.ppt）暂不支持，请另存为 .docx 或 PDF', 'LEGACY_OFFICE_FORMAT');
  }
  // 图片必须先于 utf8 兜底判：二进制 toString('utf8') 出来的乱码也能"当文档过"，
  // 那就成了给提取喂垃圾。魔数优先，扩展名/mime 兜底。
  if (isUnreadableImage(buffer, { ext, mime })) {
    throw err('读不了这种图片格式，请用 JPG、PNG、WebP 或 GIF', 'UNSUPPORTED_IMAGE');
  }
  const imageMime = detectImageMime(buffer, { ext, mime });
  if (imageMime) {
    const text = await parseImage(buffer, { mime: imageMime, ocr });
    // OCR 出来的正文一律带警告：它是**识别**不是读取，错字和漏行是常态。
    return { kind: 'doc', text, title: null, warnings: [WARNINGS.OCR_FALLBACK] };
  }
  const utf8 = buffer.toString('utf8');
  // 从 X 档案里单独挑出来传的 tweets.js（整包常有几个 GB，客户端教用户只传这一个）。
  if (looksLikeXTweetsJs(utf8)) return parseXTweets([utf8]);
  if (ext === 'html' || ext === 'htm' || /text\/html/.test(mime) || /^\s*<(!doctype|html)/i.test(utf8)) {
    return docFromHtml(utf8);
  }
  return routeString(utf8, { platform, hint: ext === 'json' ? 'json' : 'text', filename, format });
}

/** 把外层（压缩包）的警告并进内层解析结果，去重。 */
function withWarnings(parsed, extra) {
  if (!extra?.length) return parsed;
  return { ...parsed, warnings: [...new Set([...(parsed.warnings || []), ...extra])] };
}

async function docFromHtml(html) {
  const { text, title } = await parseHtml(html);
  return { kind: 'doc', text, title };
}

/** 已解析的 JSON 路由：记忆清单 → 会话 → 拍平兜底。 */
function routeJson(json, { platform }) {
  // 单独传上来的 Facebook 帖子文件（your_posts_1.json）：按帖子读，不当成「记忆清单」或拍平。
  if (looksLikeFacebookPosts(json)) return parseFacebookPosts([json]);
  // Day One 的单本日记、Telegram 的 result.json（10-27）：短日记会被「成品记忆清单」探测认走，先认。
  if (looksLikeDayOne(json)) return parseDayOne(json);
  if (looksLikeTelegramExport(json)) return parseTelegramExport(json);
  // 平台提示了具体对话平台时不试记忆清单——用户明说了这是 ChatGPT 导出，
  // 就别让形状探测反过来把它判成记忆直接入库。
  // 认得出的别家 AI 导出同理：Grok 的包里还有 projects / tasks 两个数组，形状没人公布过，
  // 不能让记忆清单的探测从那里摸出一份「成品记忆」直接入库。
  const knownExport = looksLikeDeepSeek(json) || looksLikeGrok(json) || looksLikePerplexity(json) || looksLikeMistral(json);
  if (!knownExport && (!platform || platform === 'other' || platform === 'generic')) {
    const mem = memoriesFromJson(json);
    if (mem) return { kind: 'memories', items: mem.items, truncated: mem.truncated, title: null };
  }
  const convs = convsFromJson(json, platform);
  if (convs?.length) return { kind: 'conversations', convs, title: null };
  const flat = flattenJsonToText(json).join('\n');
  // 结构没认出来，只把字符串拼了起来：条目边界、字段名、时间全丢了。
  if (flat.trim()) return { kind: 'doc', text: flat, title: null, warnings: [WARNINGS.JSON_FLATTENED] };
  throw err('JSON 里没有可提取的文本', 'NO_CONTENT');
}

/** 字符串内容路由：JSON 试对话解析 → 兜底文档。 */
function routeString(content, { platform, hint, format = null, filename = '' }) {
  const s = String(content || '').trim();
  if (!s) throw err('空内容', 'EMPTY_INPUT');
  // WhatsApp / LINE 的聊天导出（12-06，1.0 收口 B2）：纯文本，上传、zip 里的 `_chat.txt`、粘贴都走这里。
  // 用户选了平台就照平台读；没选的按形状认。读出来是一份带 personal_chat 标的文档，管线据此默认判私密。
  if (format !== 'memory_move') {
    if (platform === 'whatsapp' || (platform !== 'line' && looksLikeWhatsAppText(s))) return parseWhatsAppText(s, { filename });
    if (platform === 'line' || looksLikeLineText(s)) return parseLineText(s, { filename });
  }
  // Copilot 的活动记录导出是 CSV（表头 Conversation,Time,Author,Message），上传与粘贴都走这里。
  if (looksLikeCopilotCsv(s)) {
    const convs = parseCopilotCsv(s);
    if (convs.length) return { kind: 'conversations', convs, title: null };
  }
  // Kindle 的 My Clippings.txt、Goodreads 的书单 CSV（10-27）：上传与粘贴都走这里。
  if (looksLikeKindleClippings(s)) return parseKindleClippings(s);
  if (looksLikeGoodreadsCsv(s)) return parseGoodreadsCsv(s);
  const looksJson = hint === 'json' || /^[[{]/.test(s);
  if (looksJson) {
    let json = null;
    // 第二次机会给 NDJSON：`.gmp` 的会话 sidecar 与很多平台的导出都是一行一个
    // 对象，整体 JSON.parse 必然失败 —— 没有这一步它们会被当成纯文本，
    // 于是「一份会话档案」变成一大坨没有边界的字符。
    try { json = JSON.parse(s); } catch { json = ndjsonToArray(s); }
    if (json !== null) return routeJson(json, { platform });
  }
  // 「一分钟搬家」清单（I1）：别家 AI 按我们的提示词吐出来的「- [日期] [类别] 陈述」。
  // 显式提交（搬家流程带 format）认出一行算一行；没带标记的粘贴要严格合格才认，
  // 见 memories/move-list.mjs 的模块头。
  const explicitMove = format === 'memory_move';
  const move = parseMoveList(s, { explicit: explicitMove });
  if (move) return { kind: 'memories', items: move.items, truncated: move.truncated, title: null, move: move.stats };
  if (explicitMove) return { kind: 'doc', text: s, title: null, warnings: [WARNINGS.MOVE_FORMAT_FALLBACK] };
  return { kind: 'doc', text: s, title: null };
}
