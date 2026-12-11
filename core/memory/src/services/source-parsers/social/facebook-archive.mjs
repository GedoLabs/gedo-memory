// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Facebook「导出你的信息」→ 你自己发过的帖子。
 *
 * 为什么走导出而不是登录：Facebook 登录的 public_profile 只有名字和头像；读帖子要 user_posts，那项权限
 * 只批两种用途（把时间线做成书 / 相册与回顾，未成年人家长监护），还要过应用审核和企业认证——「把帖子
 * 读进个人 AI 的记忆」不在单子上。公开主页抓不了：未登录直接 302 去登录页，robots.txt 全站禁抓。
 * 当一个 Meta 数据转移的目的地（DTI 信任登记 + 自己的 OAuth 服务）能做，但那是后话。
 *
 * 导出的形状（Meta 没写文档，按社区样本）：一个 zip，帖子在
 *     your_facebook_activity/posts/your_posts__check_ins__photos_and_videos_1.json   （新版）
 *     posts/your_posts_1.json                                                        （旧版）
 * 是一个数组：`{ timestamp(秒), data: [{ post, update_timestamp }], attachments: [...], title }`。
 * 选了 HTML 格式时是同名的 .html。
 *
 * **只读帖子文件。** 包里还有私信（messages/）、好友（connections/friends/）、个人资料里的邮箱手机号——
 * 这些一律不碰：哪怕是认出了 Facebook 的包却没找到帖子，也宁可报「没找到」，不退回去乱读别的文件。
 *
 * 编码的老毛病（2025-12 仍有人报）：字符串是把 UTF-8 的字节逐个当 latin-1 转义的，「á」导出来是「Ã¡」，
 * 中文整段是乱码。每段字符串按 latin-1 编回字节、再按 UTF-8 解开，解得干净才换。
 */

/** 帖子文件（新旧两种路径、分片 _1 _2 …）。 */
const POSTS_JSON = /(^|\/)(your_facebook_activity\/)?posts\/your_posts(__check_ins__photos_and_videos)?_\d+\.json$/i;
const POSTS_HTML = /(^|\/)(your_facebook_activity\/)?posts\/your_posts(__check_ins__photos_and_videos)?_\d+\.html?$/i;
/**
 * 认得出是 Facebook 导出包的目录（有这些就按 Facebook 的规矩只读帖子）。只认 Facebook 独有的两个：
 * personal_information/ 之类 Instagram 的导出也有，认了会把 Instagram 包误判成「没找到帖子的 Facebook 包」。
 */
const FB_MARKERS = /(^|\/)(your_facebook_activity|connections\/friends)\//i;

/** 最多收多少条（新→旧）：与 X 档案同一个数。 */
export const FACEBOOK_MAX_POSTS = 3000;

export function isFacebookArchive(entryNames) {
  return entryNames.some((n) => POSTS_JSON.test(n) || POSTS_HTML.test(n) || FB_MARKERS.test(n));
}

/** 要读的帖子文件：先 JSON；导出时选了 HTML 才退到 HTML。 */
export function facebookPostEntries(entryNames) {
  const byName = (a, b) => a.localeCompare(b, 'en', { numeric: true });
  const json = entryNames.filter((n) => POSTS_JSON.test(n)).sort(byName);
  if (json.length) return { format: 'json', names: json };
  return { format: 'html', names: entryNames.filter((n) => POSTS_HTML.test(n)).sort(byName) };
}

/** 「Ã¡」→「á」：只在整段都落在 latin-1 范围、且解得干净时换。 */
export function fixMojibake(s) {
  const str = String(s ?? '');
  if (!/[\u0080-ÿ]/.test(str) || /[^\u0000-ÿ]/.test(str)) return str;
  const fixed = Buffer.from(str, 'latin1').toString('utf8');
  return fixed.includes('�') ? str : fixed;
}

/** 这个 JSON 像不像一份帖子文件（单独传 your_posts_1.json 时用）。 */
export function looksLikeFacebookPosts(json) {
  if (!Array.isArray(json) || !json.length) return false;
  const sample = json.slice(0, 5);
  return sample.every((p) => p && typeof p === 'object' && typeof p.timestamp === 'number')
    && sample.some((p) => Array.isArray(p.data) && p.data.some((d) => typeof d?.post === 'string'));
}

function postText(p) {
  const parts = (Array.isArray(p?.data) ? p.data : [])
    .map((d) => (typeof d?.post === 'string' ? fixMojibake(d.post).trim() : ''))
    .filter(Boolean);
  return [...new Set(parts)].join(' / ').replace(/\s*\n+\s*/g, ' / ');
}

/** 帖子数组们 → `[{ date, text }]`（新→旧，去空、去重）。只有链接或照片、没有一句话的跳过——那里没有他说的话。 */
export function postsFromJson(arrays) {
  const seen = new Set();
  const posts = [];
  for (const arr of arrays) {
    for (const p of Array.isArray(arr) ? arr : []) {
      const text = postText(p);
      if (!text) continue;
      const ts = Number(p?.timestamp);
      const date = Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000).toISOString().slice(0, 10) : null;
      const key = `${date}|${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      posts.push({ date, text });
    }
  }
  return posts.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

/** 按月分节（`# Facebook 2026-09`），每条带日期，新的在前——与 X 档案同一个样子。 */
export function renderPosts(posts) {
  const lines = [];
  let month = null;
  for (const p of posts.slice(0, FACEBOOK_MAX_POSTS)) {
    const m = p.date ? p.date.slice(0, 7) : 'undated';
    if (m !== month) {
      if (lines.length) lines.push('');
      lines.push(`# Facebook ${m}`, '');
      month = m;
    }
    lines.push(p.date ? `[${p.date}] ${p.text}` : p.text);
  }
  return lines.join('\n');
}

function noPosts() {
  const e = new Error('Facebook 导出里没有找到你发的帖子');
  e.code = 'NO_CONTENT';
  return e;
}

/**
 * 帖子 JSON（已解析的数组，一个或几个分片）→ 解析产物（与 source-parsers 的 `doc` 同形）。
 */
export function parseFacebookPosts(arrays) {
  const posts = postsFromJson(arrays);
  if (!posts.length) throw noPosts();
  const warnings = posts.length > FACEBOOK_MAX_POSTS ? ['text_truncated'] : [];
  return { kind: 'doc', text: renderPosts(posts), title: null, warnings, facebook: { posts: Math.min(posts.length, FACEBOOK_MAX_POSTS) } };
}

/** 选了 HTML 格式的导出：帖子文件去标签成文本（时间与正文的对应没了，但话还在）。 */
export function parseFacebookPostsHtml(texts, htmlToText) {
  const text = texts.map((t) => fixMojibake(htmlToText(t))).join('\n\n').trim();
  if (!text) throw noPosts();
  return { kind: 'doc', text: `# Facebook\n\n${text}`, title: null, warnings: [] };
}

export { noPosts as facebookNoPostsError };
