// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * X（Twitter）数据档案 → 一份按月分节的文档。初见「导入一份记忆」里 X 那一格走这里
 *
 * 为什么走档案而不是 API：X 的开发者 API 没有动态注册、按条计费（读一条帖子 $0.005），条款禁止用
 * 拿到的内容训练或微调模型，用户在 X 上删帖我们要 24 小时内跟着删。档案是用户自己从 X 导出的
 * 自己的数据，不经 API，这些约束都不沾；代价是要等 X 把档案做好（24–48 小时）。
 *
 * 档案的形状（设置 → 你的账号 → 下载数据档案）：一个 zip，`data/` 下是一堆 `.js`，
 * 每个文件是一行 JS 赋值包着的 JSON：
 *     window.YTD.tweets.part0 = [ { "tweet": { "id_str", "full_text", "created_at", … } }, … ]
 * 帖子多的账号分片成 `tweets-part1.js`、`tweets-part2.js`…；老档案叫 `tweet.js`。
 * 整包常有几个 GB（图片视频都在里面），所以客户端会教用户只传 `data/tweets.js`——两种都认。
 *
 * 只读帖子，**不读** account.js / direct-messages.js / 其余文件：账号文件里有邮箱和手机号，
 * 私信是别人的话。转推（`RT @`）跳过：那是别人写的。回复保留：那是用户自己说的话。
 */

/** 一个 YTD 文件头：`window.YTD.<kind>.part<N> = `。 */
const YTD_HEAD = /^\s*window\.YTD\.([A-Za-z_]+)\.part(\d+)\s*=\s*/;
/** 档案里帖子文件的路径（新档案 tweets.js，老档案 tweet.js；大账号分片 -partN）。 */
export const X_TWEETS_ENTRY = /(^|\/)data\/tweets?(-part\d+)?\.js$/i;
/** 单独上传的那一个文件（不在 data/ 下也认）。 */
const X_TWEETS_FILENAME = /(^|\/)tweets?(-part\d+)?\.js$/i;

/** 最多收多少条（新→旧）：单来源正文有上限，再多也会被管线截掉。 */
export const X_MAX_POSTS = 3000;

const HTML_ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };

/** 这段文本是不是一个 YTD 帖子文件。 */
export function looksLikeXTweetsJs(text) {
  const m = YTD_HEAD.exec(String(text || '').slice(0, 200));
  return Boolean(m && /^tweets?$/i.test(m[1]));
}

/** 文件名像不像档案里的帖子文件（给上传入口做提示用）。 */
export function isXTweetsFilename(name) {
  return X_TWEETS_FILENAME.test(String(name || ''));
}

/** YTD 文件 → 数组。不是 YTD 或 JSON 坏了返回 null。 */
export function parseYtd(text) {
  const s = String(text || '');
  const m = YTD_HEAD.exec(s);
  if (!m) return null;
  try {
    const json = JSON.parse(s.slice(m[0].length).trim().replace(/;\s*$/, ''));
    return Array.isArray(json) ? json : null;
  } catch {
    return null;
  }
}

/** X 的 created_at（`Wed Sep 25 10:00:00 +0000 2024`）→ `YYYY-MM-DD`；读不懂返回 null。 */
function dayOf(createdAt) {
  const t = Date.parse(String(createdAt || ''));
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
}

/** 一条帖子的正文：短链换回原链接，媒体短链去掉，HTML 实体解开。 */
function cleanText(tweet) {
  let text = String(tweet?.full_text ?? tweet?.text ?? '');
  for (const u of tweet?.entities?.urls || []) {
    if (u?.url) text = text.split(u.url).join(u?.expanded_url || '');
  }
  for (const m of [...(tweet?.entities?.media || []), ...(tweet?.extended_entities?.media || [])]) {
    if (m?.url) text = text.split(m.url).join('');
  }
  text = text.replace(/&(amp|lt|gt|quot|#39);/g, (e) => HTML_ENTITIES[e] || e);
  return text.replace(/[ \t]+\n/g, '\n').replace(/\s+$/g, '').trim();
}

/**
 * 若干个 YTD 帖子文件的数组 → 帖子（新→旧，去重、去转推、去空）。
 * @param {Array<Array<object>>} parts
 * @returns {{ id: string, date: string, text: string }[]}
 */
export function postsFromParts(parts) {
  const seen = new Set();
  const out = [];
  for (const arr of parts) {
    for (const row of arr || []) {
      const tweet = row?.tweet || row;
      const id = String(tweet?.id_str ?? tweet?.id ?? '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const raw = String(tweet?.full_text ?? tweet?.text ?? '');
      if (/^RT @/.test(raw)) continue;
      const text = cleanText(tweet);
      const date = dayOf(tweet?.created_at);
      if (!text || !date) continue;
      out.push({ id, date, text });
    }
  }
  return out.sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
}

/**
 * 帖子 → 文档正文。按月分节（`# 2026-09`）：分块器认 `#` 标题，块的 meta.heading 就是月份，
 * 提取出来的记忆说得出「那是哪个月发的」；每条带日期，事件时间能落到天。新的在前：
 * 正文超过单来源上限时管线截的是尾巴，留下的该是最近的。
 */
export function renderPosts(posts) {
  const lines = [];
  let month = null;
  for (const p of posts.slice(0, X_MAX_POSTS)) {
    const m = p.date.slice(0, 7);
    if (m !== month) {
      if (lines.length) lines.push('');
      lines.push(`# X ${m}`, '');
      month = m;
    }
    lines.push(`[${p.date}] ${p.text.replace(/\n+/g, ' / ')}`);
  }
  return lines.join('\n');
}

/**
 * 一个或几个帖子文件的正文 → 解析产物（与 source-parsers 的 `doc` 同形）。
 * 一条能用的帖子都没有时抛 NO_CONTENT（全是转推、或档案是空的）。
 */
export function parseXTweets(texts) {
  const parts = [];
  for (const t of texts) {
    const arr = parseYtd(t);
    if (!arr) {
      const e = new Error('X 档案里的帖子文件读不出来');
      e.code = 'PARSE_FAILED';
      throw e;
    }
    parts.push(arr);
  }
  const posts = postsFromParts(parts);
  if (!posts.length) {
    const e = new Error('X 档案里没有可用的帖子（转推不算）');
    e.code = 'NO_CONTENT';
    throw e;
  }
  const warnings = posts.length > X_MAX_POSTS ? ['text_truncated'] : [];
  return { kind: 'doc', text: renderPosts(posts), title: null, warnings, x: { posts: posts.length } };
}
