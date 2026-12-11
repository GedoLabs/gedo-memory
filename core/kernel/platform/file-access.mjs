// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 上传件的可见性与短时效签名 URL。
 *
 * ── 为什么要有这个文件 ────────────────────────────────────────────────────
 * `GET /public/v1/uploads/:file` 起初只服务头像（公开页要用），后来陆续接进了
 * **聊天附件**与**沙箱产物**——两类彻头彻尾的私人内容，却仍挂在 `auth:'public'`
 * 上。实测：不带任何 token 直接拉别人的截图与 PDF，200，原样出货。
 *
 * 挡在私人截图前面的只有文件名：`chat_<属主前8位>_<毫秒>`。知道 id 前缀后，一天
 * 的候选只有 8640 万个，而这条路没有任何限流。这不是「安全」，是「还没人试」。
 *
 * ── 方案：签名 URL，而不是鉴权路由 ────────────────────────────────────────
 * `<img src>` 发不了 Authorization 头。要么双端改成 fetch→blob（改动大，且以后
 * 换 R2 还得再改一次），要么走**签名 URL**——和 S3/R2 presigned GET 同一套契约：
 * 服务端在下发消息时把 url 签好，客户端原样用。以后存储换到 R2，这条路由从
 * 「校验签名后流式回发」变成「校验签名后 302 到 presigned URL」，双端零改动。
 *
 * ── 三条决定 ──────────────────────────────────────────────────────────────
 * ① **签名不绑用户**。取图这一跳是匿名的（img 标签），拿不到请求者身份；把 userId
 *    写进 URL 只会泄露 id 而不增加任何强度。能力就是签名本身，边界是有效期
 *    —— presigned URL 的标准语义，别自己发明一套。
 * ② **落库存裸路径，出口才签名**。签名会过期，存进 metadata 就成了定时炸弹；
 *    所以持久化的一律是 `/public/v1/uploads/<name>`，每次读出来现签。
 * ③ **私有件的判据是文件名前缀**，不是白名单表。前缀由写入端决定（chat_/sbx_），
 *    新增一类私人产物时**必须**在这里登记，否则它会默认公开 —— 这正是这次的病根，
 *    所以宁可把判据放在一个显眼的常量上。
 */

import crypto from 'node:crypto';

/**
 * 私有前缀：只有这些需要签名。其余（头像 me_/分身立绘 sheet_/分身头像）公开页要用。
 *
 * `board_`（反馈板截图）与 `sup_`（客服工单附件）是 09-27 加的：截图里常带着邮箱、聊天内容，
 * 用户拍板「默认只给作者本人和运营看，运营审过再逐张公开」。所以板上的图也走签名 —— 公开与否
 * 不再由文件名决定，而由留言上那张图的 `public` 标记决定：公开的，板面接口给所有人现签一个
 * 链接；没公开的，只给作者本人签（domains/feedback/routes.mjs 的 mediaOf）。
 */
export const PRIVATE_UPLOAD_PREFIXES = ['chat_', 'sbx_', 'board_', 'sup_', 'dlv_'];

/** 默认有效期 6 小时：够看完一整段对话，又让流出的链接不至于长期有效。 */
const DEFAULT_TTL_MS = Number(process.env.FILE_URL_TTL_MS) || 6 * 60 * 60 * 1000;

export const UPLOAD_PREFIX = '/public/v1/uploads/';

function secret() {
  // 复用 JWT_SECRET（轮换即让所有旧链接失效，而它们本来就是短时效的）；
  // 想让文件链接独立轮换就配 FILE_URL_SECRET。
  return process.env.FILE_URL_SECRET || process.env.JWT_SECRET || 'dev-insecure-file-secret';
}

export function isPrivateUploadName(name) {
  const n = String(name || '');
  return PRIVATE_UPLOAD_PREFIXES.some(p => n.startsWith(p));
}

/** '/public/v1/uploads/x.png?exp=1&sig=2' → 'x.png'；不是上传路径返回 null。 */
export function uploadNameFromPath(value) {
  if (typeof value !== 'string' || !value) return null;
  let pathname = value;
  if (/^https?:\/\//i.test(value)) {
    try { pathname = new URL(value).pathname; } catch { return null; }
  }
  const q = pathname.indexOf('?');
  if (q >= 0) pathname = pathname.slice(0, q);
  if (!pathname.startsWith(UPLOAD_PREFIX)) return null;
  const name = pathname.slice(UPLOAD_PREFIX.length);
  return name && !name.includes('/') ? name : null;
}

/** 去掉签名参数，还原成可落库的裸路径（幂等）。 */
export function stripUploadSignature(value) {
  const name = uploadNameFromPath(value);
  return name ? `${UPLOAD_PREFIX}${name}` : value;
}

/**
 * 正文里**内嵌**的上传路径。
 *
 * 为什么非要有这一条：沙箱产物的下载地址会被模型**写进回复正文**（"报告在这里：
 * /public/v1/uploads/sbx_xxx.docx"）。只签结构化字段的话，签名一上线，正文里那些
 * 链接当场全部 404 —— 而那正是用户最常点的地方。
 * 第二个分支是模型把 "public" 当成了 host 拼出来的畸形绝对地址
 * （`https://public/v1/uploads/x`，web 端 normalizeMessageLink 早就在兜这个），
 * 顺手一并归一，否则它同样签不上。
 */
const EMBEDDED_RE = /(?:https?:\/\/public)?\/public\/v1\/uploads\/([A-Za-z0-9._-]+)(\?[A-Za-z0-9=&_.-]*)?|https?:\/\/public\/v1\/uploads\/([A-Za-z0-9._-]+)(\?[A-Za-z0-9=&_.-]*)?/g;

function signEmbedded(str, opts) {
  if (!str.includes('/v1/uploads/')) return str;   // 热路径：绝大多数字符串直接返回
  return str.replace(EMBEDDED_RE, (_m, n1, _q1, n2) => {
    const name = n1 || n2;
    const bare = `${UPLOAD_PREFIX}${name}`;
    // 已有的 ?exp&sig 会被整段替换掉 —— 落库那份过期了也能在读出来时自愈。
    return isPrivateUploadName(name) ? signUploadUrl(bare, opts) : bare;
  });
}

function computeSig(name, exp) {
  return crypto.createHmac('sha256', secret()).update(`${name}\n${exp}`).digest('base64url').slice(0, 43);
}

/**
 * 给一个上传路径签名。公开件原样返回（签了也是白签，还会把 CDN 缓存打散）。
 * @param {string} value 裸路径或已签名的路径（后者会先剥再签）
 */
export function signUploadUrl(value, { ttlMs = DEFAULT_TTL_MS, now = Date.now() } = {}) {
  const name = uploadNameFromPath(value);
  if (!name || !isPrivateUploadName(name)) return typeof value === 'string' ? stripUploadSignature(value) : value;
  const exp = now + Math.max(60_000, ttlMs);
  return `${UPLOAD_PREFIX}${name}?exp=${exp}&sig=${computeSig(name, exp)}`;
}

/**
 * 校验。返回 false 的三种情况分开判是为了让调用方能给不同的状态码/日志，
 * 但对外一律 404 —— 「这个文件存在但你没权限」本身就是一条信息。
 */
export function verifyUploadSignature(name, { exp, sig, now = Date.now() } = {}) {
  if (!name || !exp || !sig) return false;
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum < now) return false;
  const expected = computeSig(name, String(exp));
  const a = Buffer.from(String(sig));
  const b = Buffer.from(expected);
  // 长度不等时 timingSafeEqual 会抛，先挡一道（长度本身不是秘密）。
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * 「拿出 App」用的短链（10-17 用户实测：App 里点开一份行程单 PDF，落进 Safari 的是那条 6 小时的链接）。
 *
 * 6 小时是给**应用内渲染**定的：一段对话里的图要一直显示得出来。可一旦交给系统浏览器——
 * SFSafariViewController / Custom Tabs，或者用户再点一下「在 Safari 中打开」——链接就离开了我们：
 * 分享单一键拷走、进 Safari / Chrome 历史、随 iCloud 标签页 / Chrome 同步到别的设备，
 * 剩下那几个小时里谁拿到谁就能免登录打开（签名不绑用户，见决定①）。
 *
 * 所以出 App 那一跳换一条短的：客户端拿着手上那条**仍然有效**的签名链接来换（持有有效签名本身
 * 就是能力，换短不是提权，所以不另查归属），服务端签一条 10 分钟的回去——够系统浏览器把文件取完，
 * 被拷走、被同步走的那一份很快作废。公开件原样回裸路径（本来就不需要签名）。
 */
export const OPEN_LINK_TTL_MS = Number(process.env.FILE_OPEN_URL_TTL_MS) || 10 * 60 * 1000;

/**
 * 换短链。接受相对路径或绝对地址（`https://gedo.ai/api/public/v1/uploads/…`：生产 API 挂在 /api 之下，
 * 客户端手上的绝对地址带着它，所以按子串找前缀）。换不了（不是上传路径 / 签名无效或已过期）返回 null。
 */
export function exchangeForOpenLink(value, { ttlMs = OPEN_LINK_TTL_MS, now = Date.now() } = {}) {
  const held = heldUploadName(value, { now });
  if (!held) return null;
  if (!held.private) return `${UPLOAD_PREFIX}${held.name}`;
  return signUploadUrl(`${UPLOAD_PREFIX}${held.name}`, { ttlMs, now });
}

/**
 * 客户端手上这条上传链接**此刻**是否有效：公开件只要是上传路径就算；私有件要带着有效的签名。
 * 有效返回 `{ name, private }`，否则 null。换短链与建分享链接都先过这一道——持有有效签名就是能力。
 * 接受相对路径或绝对地址（生产 API 挂在 /api 之下，按子串找前缀）。
 */
export function heldUploadName(value, { now = Date.now() } = {}) {
  if (typeof value !== 'string') return null;
  const at = value.indexOf(UPLOAD_PREFIX);
  if (at < 0) return null;
  const rel = value.slice(at).split('#')[0];
  const name = uploadNameFromPath(rel);
  if (!name) return null;
  if (!isPrivateUploadName(name)) return { name, private: false };
  const q = rel.indexOf('?');
  const params = new URLSearchParams(q >= 0 ? rel.slice(q + 1) : '');
  if (!verifyUploadSignature(name, { exp: params.get('exp'), sig: params.get('sig'), now })) return null;
  return { name, private: true };
}

/**
 * 深度改写：把一坨响应 JSON 里所有私有上传路径就地换成签名 URL。
 *
 * 为什么是深度遍历而不是逐个字段接线：附件 url 现在挂在
 * `metadata.attachments[].url`，沙箱产物挂在 `metadata.tools[].result.files[].url`，
 * 交付物还会再长出新的位置。逐处接线的做法漏一处就是漏一处**静默**的
 * 403（或者更糟：漏签＝那处继续裸奔）。一个纯函数走一遍，新增的载体自动覆盖。
 *
 * 返回新对象，不改入参 —— 落库用的仍是那份裸路径（决定②）。
 */
export function signUploadsDeep(value, opts = {}) {
  if (typeof value === 'string') return signEmbedded(value, opts);
  if (Array.isArray(value)) return value.map(v => signUploadsDeep(v, opts));
  if (value && typeof value === 'object') {
    if (value instanceof Date || Buffer.isBuffer(value)) return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = signUploadsDeep(v, opts);
    return out;
  }
  return value;
}

export default {
  PRIVATE_UPLOAD_PREFIXES,
  isPrivateUploadName,
  uploadNameFromPath,
  stripUploadSignature,
  signUploadUrl,
  verifyUploadSignature,
  exchangeForOpenLink,
  heldUploadName,
  signUploadsDeep,
};
