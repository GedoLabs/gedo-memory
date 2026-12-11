// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 分发器的鉴权层（v2 D1′ 从 server.mjs 沉淀到 src/http/）。语义一字不改：
 *   getBearerToken          Authorization: Bearer <token>
 *   requireInternalCaller   ADMIN_INTERNAL_TOKEN 内部通道三重闸（未配置 503 / 带 X-Real-IP 403 / 常量时间比对）
 *   requireBillingWebhook   计费回调的共享令牌（未配置 503 / 常量时间比对；2026-09-30 新增）
 *   requireUser             JWT + **只认会话 token** + token_version 撤销 + 活跃度打点（需要 store / 密钥 → 工厂）
 *   requireUserOrPatScope   会话 token 或带 scope 的 PAT（先会话后 PAT）
 *   optionalUserId          公开接口上的可选身份（同样只认会话 token）
 */
import nodeCrypto from 'node:crypto';
import { verifyJwt, hashPatToken } from './crypto.mjs';
import { sendJson, corsHeaders } from '../http/respond.mjs';
import { rememberAccessCountry, setAccessCountrySeed, setRequestUser } from './request-user.mjs';
// 自带模型密钥的预热在 sovereignty（旧树 safe/own-keys.service.mjs 的 kickOwnKeys）：内核只认 vault 门面的
// llmKeys 组，**调用时**取 vaultPort()，import 期不碰——组合根起动时才有登记（VAULT_MODE=off 是 createOffVaultPort）。
import { vaultPort } from '../contract/vault-port.mjs';
import { widgetTokenAllows } from '../http/widget-scope.mjs';
import { isSessionPayload, nonSessionClaims } from './session.mjs';
import { isBanned, bannedBody } from './ban.mjs';
import { SESSION_TOUCH_EVERY_MS } from './rules.mjs';

export function getBearerToken(req) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/.exec(h);
  return m ? m[1] : null;
}

// P1-1.3（架构文档 D8/H5）：内部服务通道守卫。admin-console 的写操作经此收敛到
// backend 单进程，消灭「双进程无锁共写 store.json」的 last-writer-wins 丢写。
export function requireInternalCaller(req, res) {
  const token = process.env.ADMIN_INTERNAL_TOKEN || '';
  if (!token) {
    sendJson(res, 503, { error: 'internal_channel_disabled', detail: 'ADMIN_INTERNAL_TOKEN not configured' }, corsHeaders());
    return false;
  }
  if (req.headers['x-real-ip']) {
    // nginx 对所有代理请求无条件覆盖 X-Real-IP → 带此头 = 来自公网，拒绝
    sendJson(res, 403, { error: 'forbidden' }, corsHeaders());
    return false;
  }
  const given = String(req.headers['x-admin-internal-token'] || '');
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  if (a.length !== b.length || !nodeCrypto.timingSafeEqual(a, b)) {
    sendJson(res, 403, { error: 'forbidden' }, corsHeaders());
    return false;
  }
  return true;
}


/**
 * 通话内部通道的守卫。
 *
 * 与 requireInternalCaller 同形，但**是另一把密钥**：call-agent 握着五家厂商的密钥，
 * 它被攻破的后果与 admin-console 不同，两条通道不该共用一个 token——共用的话，
 * 轮换其中一边就得同时重启另一边，于是实际上谁都不会轮换。
 *
 * 四重闸：① 未配置整条通道关闭（503，绝不默认开放）；② 带 X-Real-IP ＝ 经过 nginx ＝
 * 公网来的，拒绝（call-agent 是容器间直连，不带此头）；③ 服务间密钥常量时间比对；
 * ④ **单通话令牌**——密钥万一泄露，也只能冒充签发过令牌的那一通电话。
 *
 * 令牌校验交给调用方（它要查 calls 文档），这里只负责把它取出来。
 */
/**
 * 通话通道的前两道闸：**未配置即关闭**、**公网来的一律拒**、**密钥常量时间比对**。
 * 两个守卫共用这一份 —— 抽出来是因为「只验密钥」与「密钥 + 单通话令牌」的区别只在第三道，
 * 各写一份的结果是有一天只在其中一份上补了闸。
 */
function callChannelOk(req, res) {
  const secret = process.env.CALL_INTERNAL_SECRET || '';
  if (!secret) {
    sendJson(res, 503, { error: 'call_channel_disabled', detail: 'CALL_INTERNAL_SECRET not configured' }, corsHeaders());
    return false;
  }
  // 带 X-Real-IP 的请求必然经过 nginx（它无条件覆盖这个头），即公网来的。
  if (req.headers['x-real-ip']) {
    sendJson(res, 403, { error: 'forbidden' }, corsHeaders());
    return false;
  }
  const given = String(req.headers['x-call-internal-secret'] || '');
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  if (a.length !== b.length || !nodeCrypto.timingSafeEqual(a, b)) {
    sendJson(res, 403, { error: 'forbidden' }, corsHeaders());
    return false;
  }
  return true;
}

export function requireCallCaller(req, res) {
  if (!callChannelOk(req, res)) return null;
  const callToken = String(req.headers['x-call-token'] || '');
  if (!callToken) {
    sendJson(res, 403, { error: 'forbidden', detail: 'missing call token' }, corsHeaders());
    return null;
  }
  return { callToken };
}

/**
 * call-agent **这个进程**（不是某一通电话）。派单流用它：订流的时候还没有哪一通电话，
 * 自然也没有单通话令牌。
 *
 * 与 `requireCallCaller` 的差别只有一条：不要求 `X-Call-Token`。所以它的面**必须小到
 * 能一眼看完**——server-smoke 里有一条断言逐条登记这条通道上的路由，加一条就要过那个门。
 */
export function requireCallAgent(req, res) {
  if (!callChannelOk(req, res)) return null;
  return { agent: true };
}


/**
 * 对话线（talk-agent，托管在 LiveKit Cloud）的通道守卫（CALL_V2_TALK_WORK_LINES §2、Q3）。
 *
 * 与 `requireCallCaller` 有三处不同，每一处都是有意的：
 *   ① **另一把密钥**（`CALL_TALK_SECRET`）：talk-agent 跑在别人的机器上，密钥存在 LiveKit 的密钥库里，
 *      泄露面与自家容器里的 call-agent 不同——两把分开，才能各自轮换；
 *   ② **不拒公网来的**（不看 `X-Real-IP`）：它本来就从公网经 nginx 进来，这是这条通道存在的理由；
 *   ③ 路由不在 `/internal/` 下，在 `/talk-agent/` 下——名字上就说清它对公网开放。
 * 不变的：未配置即整条关闭（503，绝不默认开放）、密钥常量时间比对、**单通话令牌必带**
 * （密钥泄露也只能冒充一通已存在的电话）；handler 还会再验这一通确实派给了对话线。
 */
export function requireTalkCaller(req, res) {
  const secret = process.env.CALL_TALK_SECRET || '';
  if (!secret) {
    sendJson(res, 503, { error: 'talk_channel_disabled', detail: 'CALL_TALK_SECRET not configured' }, corsHeaders());
    return null;
  }
  const given = String(req.headers['x-talk-secret'] || '');
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  if (a.length !== b.length || !nodeCrypto.timingSafeEqual(a, b)) {
    sendJson(res, 403, { error: 'forbidden' }, corsHeaders());
    return null;
  }
  const callToken = String(req.headers['x-call-token'] || '');
  if (!callToken) {
    sendJson(res, 403, { error: 'forbidden', detail: 'missing call token' }, corsHeaders());
    return null;
  }
  return { callToken };
}


/**
 * 来电进门：对话线接到一通电话、**还没有通话**的那一刻——
 * 所以只认对话线那把密钥（CALL_TALK_SECRET），没有单通话令牌可验。**光有密钥不够**：handler 还要去 LiveKit 反查，
 * 这个房间确实存在、里面确实有一个来电参与者、被叫号码对得上——密钥泄露也开不出凭空的通话。
 * 面只有两条（`/talk-agent/inbound/lookup`、`/open`），server-smoke 里逐条登记着。
 */
export function requireTalkInbound(req, res) {
  const secret = process.env.CALL_TALK_SECRET || '';
  if (!secret) {
    sendJson(res, 503, { error: 'talk_channel_disabled', detail: 'CALL_TALK_SECRET not configured' }, corsHeaders());
    return null;
  }
  const given = String(req.headers['x-talk-secret'] || '');
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  if (a.length !== b.length || !nodeCrypto.timingSafeEqual(a, b)) {
    sendJson(res, 403, { error: 'forbidden' }, corsHeaders());
    return null;
  }
  return { inbound: true };
}

/**
 * 计费回调各自的共享令牌放在哪个环境变量里。两条路由都是 auth:'public'，挡在前面的只有这枚令牌：
 *   stripe      web 容器验过 Stripe 签名后转发过来，带 `Authorization: Bearer <令牌>`（两边 .env 同一个值）
 *   revenuecat  RevenueCat 后台 Webhook 的 Authorization 头里填的那个值
 */
export const BILLING_WEBHOOK_TOKEN_ENV = Object.freeze({
  stripe: 'STRIPE_WEBHOOK_FORWARD_TOKEN',
  revenuecat: 'REVENUECAT_WEBHOOK_TOKEN',
});

const billingWebhookToken = (provider) => String(process.env[BILLING_WEBHOOK_TOKEN_ENV[provider]] || '').trim();

function sameSecret(given, expected) {
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && nodeCrypto.timingSafeEqual(a, b);
}

/**
 * 计费回调的令牌闸。与上面几条内部通道同一个方向：**未配置即关闭**（503，绝不默认开放）、常量时间比对。
 *
 * 此前两条路由里写的是 `if (token) { 比对 }`——令牌没配时整段比对被跳过，而 Stripe 那条会把请求体里的
 * userId / tier / status 原样写进 billing_customers：任何人都能给任何账号开通付费档（2026-09-30）。
 * 只有空白的令牌也算没配，否则裸 token 写法下「空串对空串」又是一扇开着的门。
 *
 * 不看 X-Real-IP：RevenueCat 本来就从公网来；Stripe 的转发在 compose 里是容器间直连，但 web 与后端
 * 分开托管时同样走公网。
 *
 * @param {'stripe'|'revenuecat'} provider
 * @param {{ allowBare?: boolean }} [opts] allowBare：除 `Bearer <令牌>` 外也收裸令牌——RevenueCat 后台的
 *   Authorization 头是原样填的，两种写法都有人用
 * @returns {boolean} 放行与否；false 时已经写过响应（503 的 detail 点名缺的是哪个变量）
 */
export function requireBillingWebhook(req, res, provider, { allowBare = false } = {}) {
  const token = billingWebhookToken(provider);
  if (!token) {
    sendJson(res, 503, { error: 'billing_webhook_disabled', detail: `${BILLING_WEBHOOK_TOKEN_ENV[provider]} not configured` }, corsHeaders());
    return false;
  }
  const given = String(req.headers.authorization || '');
  if (!sameSecret(given, `Bearer ${token}`) && !(allowBare && sameSecret(given, token))) {
    sendJson(res, 401, { error: 'unauthorized' }, corsHeaders());
    return false;
  }
  return true;
}

/** 两条计费回调各自配没配令牌（只回布尔）。没配＝那条回调关着；启动日志与 /healthz 据此点名。 */
export function billingWebhookHealth() {
  return Object.fromEntries(Object.keys(BILLING_WEBHOOK_TOKEN_ENV).map((p) => [p, Boolean(billingWebhookToken(p))]));
}

/** 同一个账号多久最多记一行「拿别的令牌当会话」。 */
const REFUSED_LOG_WINDOW_MS = 10 * 60 * 1000;
const REFUSED_LOG_MAX_KEYS = 500;

export function createAuthGuards({ store, jwtSecret, touchUser }) {
  // 批任务的所在地（request-user.mjs 文件头）：本进程没见过这个人时，看最近一次登录会话记下的国家。只读、一小时重读一次
  setAccessCountrySeed(() => (typeof store?.listAuthSessionCountries === 'function' ? store.listAuthSessionCountries() : []));
  // 签名验得过、却不是会话 token 的 JWT 被拿来当 Bearer：正常客户端不会这么做，值得留一行。
  // 只记账号 id 与多出来的 claim 名（不记 token），并按账号限频——一枚 token 刷不满日志。
  const refusedLoggedAt = new Map();
  function noteNonSessionToken(payload) {
    const sub = typeof payload?.sub === 'string' ? payload.sub : '?';
    const now = Date.now();
    if (now - (refusedLoggedAt.get(sub) || 0) < REFUSED_LOG_WINDOW_MS) return;
    if (refusedLoggedAt.size >= REFUSED_LOG_MAX_KEYS) refusedLoggedAt.clear();
    refusedLoggedAt.set(sub, now);
    console.warn(`[auth] non-session token refused as bearer: sub=${sub} extra_claims=${nonSessionClaims(payload).join(',') || '-'}`);
  }

  // 会话行的「最近使用」隔一阵才写一次（热路径上不能每个请求都写库）。
  const touchedAt = new Map();
  function liveSession(sid, userId) {
    const row = store.getAuthSession?.(sid);
    if (!row || row.user_id !== userId || row.revoked_at || !(Date.parse(row.expires_at) > Date.now())) return false;
    const now = Date.now();
    const last = touchedAt.get(sid) || Date.parse(row.last_used_at || '') || 0;
    if (now - last > SESSION_TOUCH_EVERY_MS) {
      touchedAt.set(sid, now);
      if (touchedAt.size > 50_000) touchedAt.clear();
      try { store.touchAuthSession(sid); } catch { /* 展示用，写不进去不拦请求 */ }
    }
    return true;
  }

  function requireUser(req, res) {
    const token = getBearerToken(req);
    if (!token) {
      sendJson(res, 401, { error: 'unauthorized' }, corsHeaders());
      return null;
    }
    const v = verifyJwt(token, jwtSecret);
    if (!v.ok) {
      sendJson(res, 401, { error: 'unauthorized', detail: v.error }, corsHeaders());
      return null;
    }
    // 只认会话 token（判据与起因见 session.mjs 的 SESSION_CLAIMS）。**必须排在查用户、比 v 之前**：
    // 退订链接里那枚没有 v，按 0 对齐，恰好等于一个没改过密码的账号。
    if (!isSessionPayload(v.payload)) {
      noteNonSessionToken(v.payload);
      sendJson(res, 401, { error: 'unauthorized', detail: 'wrong_token_type' }, corsHeaders());
      return null;
    }
    const user = store.getUserById(v.payload.sub);
    if (!user) {
      sendJson(res, 401, { error: 'unauthorized' }, corsHeaders());
      return null;
    }
    // 账号封禁（ACCOUNT_BAN_AND_APPEAL_2026-12 §5）：**排在比 token_version 之前**——封禁时同时 bump 了版本，
    // 先比版本客户端只会拿到 token_revoked、被踢回登录页又登不进去；先比封禁它才能显示停用页和申诉入口。
    // 能走到这里的令牌签名验过、是这个人的会话令牌，所以只有本人（或拿着他令牌的人）会看到这个码。
    if (isBanned(user)) {
      sendJson(res, 403, bannedBody(user), corsHeaders());
      return null;
    }
    // token_version 撤销：bump 后存量 token 全失效；未 bump 时旧格式（无 v）按 0 对齐，
    // 上线不炸既有会话。
    if ((v.payload.v || 0) !== (user.token_version || 0)) {
      sendJson(res, 401, { error: 'unauthorized', detail: 'token_revoked' }, corsHeaders());
      return null;
    }
    // 手表单独撤销（APPLE_WATCH_EXECUTION_2026-09 §2.1）：「断开 Apple Watch」bump
    // watch_token_version，只让 c='watch' 的 token 失效——手机与桌面不该被一次解绑踢掉。
    // 只对带 c='watch' 的 token 生效，所以对存量 token 是纯新增、不炸既有会话。
    if (v.payload.c === 'watch' && (v.payload.wv || 0) !== (user.watch_token_version || 0)) {
      sendJson(res, 401, { error: 'unauthorized', detail: 'watch_disconnected' }, corsHeaders());
      return null;
    }
    // 会话行：带 sid 的 token 必须对得上一行没撤、没过期的 authSessions。
    // 「移除这台设备」/「下线其他所有设备」靠这一条立即生效。存量 token 没有 sid，照旧只靠 token_version。
    if (v.payload.sid && !liveSession(v.payload.sid, user.id)) {
      sendJson(res, 401, { error: 'unauthorized', detail: 'session_revoked' }, corsHeaders());
      return null;
    }
    // 桌面小组件的 token 只认它那几条路由。
    // 403 而非 401：token 是真的，只是这把钥匙开不了这扇门 —— 401 会让扩展以为自己被登出了。
    if (v.payload.c === 'widget' && !widgetTokenAllows(req)) {
      sendJson(res, 403, { error: 'forbidden_scope', detail: 'widget_token' }, corsHeaders());
      return null;
    }
    // 验过的 claim 挂回 req：续期端点要看 `c` 才知道这是不是常驻设备端，
    // 聊天要看它才知道该不该走手表口径。**只读，不可作为鉴权依据的第二来源**
    // ——鉴权已经在上面做完了，这里放的是已经验过的那份。
    req.authClaim = v.payload;
    // 活跃度打点：这里是所有登录态接口的唯一
    // 收口，只写内存 Map，落盘由 15min 批量 flush 承担——热路径上不能碰磁盘。
    touchUser(user.id);
    // 出站口（模型 / 转写 / 合成）据此认出「这是替谁发的」，执行第三方 AI 的同意（lib/request-user.mjs）。
    setRequestUser(user.id);
    // 记下这个人这次在哪：之后替 TA 跑的批任务按它选模型（llm/regions.mjs）。只有会话这一条记，PAT 不记
    rememberAccessCountry(user.id);
    // 自带模型密钥（§15.14）：冷着就在后台先取好，不等（没有生效的密钥时只是一次查表）。
    // 经 vault 门面（llmKeys.kick ＝ 旧 kickOwnKeys(userId)，不抛、不等）；off 模式下是空操作。
    vaultPort().llmKeys.kick(user.id);
    return user;
  }

  /**
   * 会话 token **或**带指定 scope 的 PAT 都放行（归集方案 §3.3，M4）。
   *
   * 归集采集器（浏览器插件/桌面端）是无人值守的后台进程，它拿不到、也不该拿
   * 用户的会话 token —— 那玩意能干这个账号的一切。PAT 的意义就是「只给这一件事
   * 的钥匙」：勾了 `sources.write` 的 token 只能往档案层投递，读不了记忆、改不了
   * 目标。
   *
   * 顺序刻意是先会话后 PAT：网页与 App 走的是会话，占绝大多数请求，不必每次都
   * 先去查一遍 token 表。
   * @returns {object|null} 用户行；已写过 401 响应时返回 null
   */
  function requireUserOrPatScope(req, res, scope) {
    const token = getBearerToken(req);
    if (token && token.startsWith('gedo_pat_')) {
      const pat = store.getPatByHash(hashPatToken(token));
      if (!pat || pat.revoked_at) {
        sendJson(res, 401, { error: 'unauthorized', detail: 'unknown_or_revoked_token' }, corsHeaders());
        return null;
      }
      if (!(pat.scopes || []).includes(scope)) {
        // 403 而非 401：token 是真的，只是没这把钥匙——客户端该去加 scope 而不是重新登录。
        sendJson(res, 403, { error: 'forbidden_scope', detail: `token lacks the '${scope}' scope` }, corsHeaders());
        return null;
      }
      const user = store.getUserById(pat.user_id);
      if (!user) {
        sendJson(res, 401, { error: 'unauthorized' }, corsHeaders());
        return null;
      }
      // PAT 不带 token_version，封禁时 bump 版本挡不住它，这里单独判（封禁也会吊销 PAT，这是两道里的第一道）。
      if (isBanned(user)) {
        sendJson(res, 403, bannedBody(user), corsHeaders());
        return null;
      }
      try { store.touchPat(pat.id); } catch { /* 最后使用时间是展示用，写不进去不该挡住请求 */ }
      touchUser(user.id);
      setRequestUser(user.id);
      // 让 handler 知道这一请求是令牌打进来的（⟨09-30 I0-9⟩）：采集器（浏览器扩展、
      // 第三方脚本）用令牌投递的来源要盖 `collector` 渠道，对外分身的围栏按渠道判——
      // 此前它们一律记成 manual，围栏对它们形同虚设。
      req.gedoAuth = { via: 'pat', patId: pat.id };
      return user;
    }
    return requireUser(req, res);
  }
  /**
   * 公开接口上的**可选**身份：带了有效会话 token 就返回用户 id，否则 null，从不写响应。
   *
   * 只用来做「这是不是主人自己」这类判断（分身公开页的访问计数不算主人自己）。
   * 刻意不打活跃度、不挂请求用户：公开面上认出一个人，不等于他在以这个身份行事——
   * 登录不等于亮明身份，这里的结果不许落进任何访客记录。
   */
  function optionalUserId(req) {
    const token = getBearerToken(req);
    if (!token || token.startsWith('gedo_pat_')) return null;
    const v = verifyJwt(token, jwtSecret);
    // 同 requireUser：只认会话 token，退订链接里那枚认不出「主人自己」。
    if (!v.ok || !isSessionPayload(v.payload)) return null;
    // 小组件那枚不代表「本人在看」（它是桌面上的一块摆件，见 widget-scope.mjs）。
    if (v.payload.c === 'widget') return null;
    const user = store.getUserById(v.payload.sub);
    if (!user) return null;
    // 被封的主人在自己的公开页上也当没登录（公开页本身在主人被封时就是 404，这里是第二道）
    if (isBanned(user)) return null;
    if ((v.payload.v || 0) !== (user.token_version || 0)) return null;
    if (v.payload.sid && !liveSession(v.payload.sid, user.id)) return null;
    return user.id;
  }

  return { requireUser, requireUserOrPatScope, optionalUserId };
}
