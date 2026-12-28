// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 进程内限流桶（v2 B2 从 server.mjs 沉淀到 src/http/）。语义一字不改：
 *   personaRateAllow   公开分身聊天，按 (ip + slug)，burst 20 / 3s 回充 1
 *   emailCodeRateAllow 验证码发送，按 ip / 账号，burst 8 / 5min 回充 1
 *   watchCodeRateAllow / watchPollRateAllow  手表配对出码与轮询，按 ip
 *   widgetTokenRateAllow  桌面小组件 token 签发，按账号，burst 10 / 2.4h 回充 1（≈ 一天 10 次）
 *   memoryWriteAllow   手动写入记忆（记一句 / 记一笔），按账号，burst 120 / 1min 回充 1
 * 10 分钟清扫一次已回满的桶（P0-B1 内存耗尽向量）。多实例部署时这里要换 Redis（v2 Phase D-3）。
 */
// Simple in-memory token bucket per (ip + slug) to throttle public chat abuse.
const personaRate = new Map();
const PERSONA_RATE_CAP = 20;          // burst capacity
const PERSONA_RATE_REFILL_MS = 3000;  // refill 1 token / 3s
export function personaRateAllow(key) {
  const now = Date.now();
  let b = personaRate.get(key);
  if (!b) { b = { tokens: PERSONA_RATE_CAP, ts: now }; personaRate.set(key, b); }
  const refill = Math.floor((now - b.ts) / PERSONA_RATE_REFILL_MS);
  if (refill > 0) { b.tokens = Math.min(PERSONA_RATE_CAP, b.tokens + refill); b.ts = now; }
  if (b.tokens <= 0) return false;
  b.tokens -= 1;
  return true;
}

// 验证码发送限流。同一邮箱的 60s 冷却由 store.createEmailCode 负责，这里挡的是
// 同一 IP / 同一账号换着邮箱刷发信量。
const emailCodeRate = new Map();
const EMAIL_CODE_RATE_CAP = 8;                // burst
const EMAIL_CODE_RATE_REFILL_MS = 5 * 60_000; // 回充 1 个 / 5min
export function emailCodeRateAllow(key) {
  const now = Date.now();
  let b = emailCodeRate.get(key);
  if (!b) { b = { tokens: EMAIL_CODE_RATE_CAP, ts: now }; emailCodeRate.set(key, b); }
  const refill = Math.floor((now - b.ts) / EMAIL_CODE_RATE_REFILL_MS);
  if (refill > 0) { b.tokens = Math.min(EMAIL_CODE_RATE_CAP, b.tokens + refill); b.ts = now; }
  if (b.tokens <= 0) return false;
  b.tokens -= 1;
  return true;
}

// 语音转写：按用户限。**故意不扣额度**：一次转写的成本比一轮对话低两个数量级，
// 而转出来的字紧接着就会进一轮对话、由那一轮计费；为它单开一条计费口径只会让账变难读。
//
// 2026-09-20 放宽（12 burst / 回充 1 分钟 → 下面这组）：原来的桶是给「听写」定的，
// 那时的假设是「正常人不会连着刷」。web 的**语音对话**把这条假设推翻了——每说一句
// 就是一次转写，一通十分钟的对话轻松二三十轮，旧桶会在对话中途开始拒，而用户那头
// 只会觉得「这个更准的模式时灵时不灵」。新的一组按「持续对话」定：稳态 12 次/分钟
// （约合每 5 秒一轮，比人说话还快），burst 40 覆盖一整段密集来回。
// 上限成本：12 次/分钟 × 约 6 秒音频 ≈ $0.005/分钟，仍比它触发的那些对话轮次低两个数量级。
const voiceTranscribeRate = new Map();
const VOICE_RATE_CAP = 40;                 // burst
const VOICE_RATE_REFILL_MS = 5_000;        // 回充 1 个 / 5 秒
export function voiceTranscribeAllow(key) {
  const now = Date.now();
  let b = voiceTranscribeRate.get(key);
  if (!b) { b = { tokens: VOICE_RATE_CAP, ts: now }; voiceTranscribeRate.set(key, b); }
  const refill = Math.floor((now - b.ts) / VOICE_RATE_REFILL_MS);
  if (refill > 0) { b.tokens = Math.min(VOICE_RATE_CAP, b.tokens + refill); b.ts = now; }
  if (b.tokens <= 0) return false;
  b.tokens -= 1;
  return true;
}

// 语音合成（`POST /v1/voice/speak`）：按用户限。语音模式是**按句**来要的，一段回复三五句，
// 所以桶要按「一句一次」给而不是「一轮一次」。和转写同理**不单独扣额度**：一句话的合成费
// 比它所在的那轮对话低两个数量级。它挡的是拿我们的密钥当免费 TTS 刷的那种用法
// ——真要收紧，先把这个桶调小。
const ttsRate = new Map();
const TTS_RATE_CAP = 120;                  // burst：够一整段长回复连着合成
const TTS_RATE_REFILL_MS = 1_000;          // 回充 1 个 / 秒
export function ttsAllow(key) {
  const now = Date.now();
  let b = ttsRate.get(key);
  if (!b) { b = { tokens: TTS_RATE_CAP, ts: now }; ttsRate.set(key, b); }
  const refill = Math.floor((now - b.ts) / TTS_RATE_REFILL_MS);
  if (refill > 0) { b.tokens = Math.min(TTS_RATE_CAP, b.tokens + refill); b.ts = now; }
  if (b.tokens <= 0) return false;
  b.tokens -= 1;
  return true;
}

// Apple Watch 配对（APPLE_WATCH_EXECUTION_2026-09 §2.1）。两个公开端点按 IP 限：
//   出码 —— 正常人配一次表按一次，burst 5 / 2min 回充 1 足够重试几回；
//   轮询 —— 手表每 3s 问一次、最多问 5 分钟＝100 次，所以桶要给得宽（burst 200 /
//           1s 回充 1）。它挡的不是正常轮询，是**批量扫码**：state 对不上会烧掉
//           已认领的单，扫得动就等于能打断别人配对。
const watchCodeRate = new Map();
const WATCH_CODE_CAP = 5;
const WATCH_CODE_REFILL_MS = 2 * 60_000;
export function watchCodeRateAllow(key) {
  const now = Date.now();
  let b = watchCodeRate.get(key);
  if (!b) { b = { tokens: WATCH_CODE_CAP, ts: now }; watchCodeRate.set(key, b); }
  const refill = Math.floor((now - b.ts) / WATCH_CODE_REFILL_MS);
  if (refill > 0) { b.tokens = Math.min(WATCH_CODE_CAP, b.tokens + refill); b.ts = now; }
  if (b.tokens <= 0) return false;
  b.tokens -= 1;
  return true;
}

const watchPollRate = new Map();
const WATCH_POLL_CAP = 200;
const WATCH_POLL_REFILL_MS = 1000;
export function watchPollRateAllow(key) {
  const now = Date.now();
  let b = watchPollRate.get(key);
  if (!b) { b = { tokens: WATCH_POLL_CAP, ts: now }; watchPollRate.set(key, b); }
  const refill = Math.floor((now - b.ts) / WATCH_POLL_REFILL_MS);
  if (refill > 0) { b.tokens = Math.min(WATCH_POLL_CAP, b.tokens + refill); b.ts = now; }
  if (b.tokens <= 0) return false;
  b.tokens -= 1;
  return true;
}

// 桌面小组件 token：App 只在装了组件、手上没有一枚
// 没过期的 token 时才来要，正常人一个月一两次。桶给到一天 10 次，挡的是写错的客户端
// 每次回前台都签一枚（签出来的 token 在撤销前都有效，签得越多暴露面越大）。按账号限。
const widgetTokenRate = new Map();
const WIDGET_TOKEN_CAP = 10;
const WIDGET_TOKEN_REFILL_MS = 144 * 60_000;
export function widgetTokenRateAllow(key) {
  const now = Date.now();
  let b = widgetTokenRate.get(key);
  if (!b) { b = { tokens: WIDGET_TOKEN_CAP, ts: now }; widgetTokenRate.set(key, b); }
  const refill = Math.floor((now - b.ts) / WIDGET_TOKEN_REFILL_MS);
  if (refill > 0) { b.tokens = Math.min(WIDGET_TOKEN_CAP, b.tokens + refill); b.ts = now; }
  if (b.tokens <= 0) return false;
  b.tokens -= 1;
  return true;
}

// OAuth 授权服务器的公开端点。按 ip 限：
//   oauthRateAllow          authorize / token / revoke：burst 60，回充 1 个 / 秒——宿主刷新令牌、
//                           用户重试授权都在这个量级之内，脚本刷码不在
//   oauthRegisterRateAllow  动态注册：burst 10，回充 1 个 / 6 分钟（≈ 一小时 10 个）——Claude 每次
//                           新连接都注册一个客户端，正常人一小时连不了十次
const oauthRate = new Map();
const OAUTH_RATE_CAP = 60;
const OAUTH_RATE_REFILL_MS = 1000;
export function oauthRateAllow(key) {
  const now = Date.now();
  let b = oauthRate.get(key);
  if (!b) { b = { tokens: OAUTH_RATE_CAP, ts: now }; oauthRate.set(key, b); }
  const refill = Math.floor((now - b.ts) / OAUTH_RATE_REFILL_MS);
  if (refill > 0) { b.tokens = Math.min(OAUTH_RATE_CAP, b.tokens + refill); b.ts = now; }
  if (b.tokens <= 0) return false;
  b.tokens -= 1;
  return true;
}
const oauthRegisterRate = new Map();
const OAUTH_REGISTER_CAP = 10;
const OAUTH_REGISTER_REFILL_MS = 6 * 60_000;
export function oauthRegisterRateAllow(key) {
  const now = Date.now();
  let b = oauthRegisterRate.get(key);
  if (!b) { b = { tokens: OAUTH_REGISTER_CAP, ts: now }; oauthRegisterRate.set(key, b); }
  const refill = Math.floor((now - b.ts) / OAUTH_REGISTER_REFILL_MS);
  if (refill > 0) { b.tokens = Math.min(OAUTH_REGISTER_CAP, b.tokens + refill); b.ts = now; }
  if (b.tokens <= 0) return false;
  b.tokens -= 1;
  return true;
}

// 外派回程推送（A2A-0，`POST /public/v1/a2a/push/:token`）：按 ip，burst 120、回充 2 个 / 秒。
// 推送方是执行方的服务器，一个任务一次状态变化推一条；这个量级只拦得住刷接口的，拦不住正常回调。
const a2aPushRate = new Map();
const A2A_PUSH_CAP = 120;
const A2A_PUSH_REFILL_MS = 500;
export function a2aPushRateAllow(key) {
  const now = Date.now();
  let b = a2aPushRate.get(key);
  if (!b) { b = { tokens: A2A_PUSH_CAP, ts: now }; a2aPushRate.set(key, b); }
  const refill = Math.floor((now - b.ts) / A2A_PUSH_REFILL_MS);
  if (refill > 0) { b.tokens = Math.min(A2A_PUSH_CAP, b.tokens + refill); b.ts = now; }
  if (b.tokens <= 0) return false;
  b.tokens -= 1;
  return true;
}

// 公司站 gedolabs.com 的投递 / 联系表单。
// 两个桶，都在 Turnstile 之前判（挡住的请求连 Cloudflare 都不问）：
//   inboundFormIpAllow     按 ip：burst 5，回充 1 个 / 12 分钟（≈ 一小时 5 次）
//   inboundFormEmailAllow  按投递人邮箱：burst 3，回充 1 个 / 8 小时（≈ 一天 3 次）
// 一份投递一封信、带一份简历：正常人一天投不了几个岗位，刷的人每一封都落进我们的收件箱。
const inboundFormIpRate = new Map();
const INBOUND_FORM_IP_CAP = 5;
const INBOUND_FORM_IP_REFILL_MS = 12 * 60_000;
export function inboundFormIpAllow(key) {
  const now = Date.now();
  let b = inboundFormIpRate.get(key);
  if (!b) { b = { tokens: INBOUND_FORM_IP_CAP, ts: now }; inboundFormIpRate.set(key, b); }
  const refill = Math.floor((now - b.ts) / INBOUND_FORM_IP_REFILL_MS);
  if (refill > 0) { b.tokens = Math.min(INBOUND_FORM_IP_CAP, b.tokens + refill); b.ts = now; }
  if (b.tokens <= 0) return false;
  b.tokens -= 1;
  return true;
}
const inboundFormEmailRate = new Map();
const INBOUND_FORM_EMAIL_CAP = 3;
const INBOUND_FORM_EMAIL_REFILL_MS = 8 * 60 * 60_000;
export function inboundFormEmailAllow(key) {
  const now = Date.now();
  let b = inboundFormEmailRate.get(key);
  if (!b) { b = { tokens: INBOUND_FORM_EMAIL_CAP, ts: now }; inboundFormEmailRate.set(key, b); }
  const refill = Math.floor((now - b.ts) / INBOUND_FORM_EMAIL_REFILL_MS);
  if (refill > 0) { b.tokens = Math.min(INBOUND_FORM_EMAIL_CAP, b.tokens + refill); b.ts = now; }
  if (b.tokens <= 0) return false;
  b.tokens -= 1;
  return true;
}

// P0-B1（架构文档 H16）：限流桶 Map 原先只 get/set 不清扫——配合可伪造的 XFF，
// 手动写入记忆（App「记一句」`POST /v1/memory/episodes`、网页「记一笔」`POST /v1/memory/capture`），两条路由共用一个桶，按账号：
// burst 120，回充 1 个 / 分钟（≈ 一天 1,500 条）。Free 的记忆条数 12-22 起不设上限，挡脚本灌库改由这里管
// 放得宽是有意的：离线攒下的几十条一次补发
// 也要过得去——已装的 App 与手表把 4xx 当最终失败出队，挡错一次那句话就丢了。
const memoryWriteRate = new Map();
const MEMORY_WRITE_CAP = 120;
const MEMORY_WRITE_REFILL_MS = 60_000;
export function memoryWriteAllow(key) {
  const now = Date.now();
  let b = memoryWriteRate.get(key);
  if (!b) { b = { tokens: MEMORY_WRITE_CAP, ts: now }; memoryWriteRate.set(key, b); }
  const refill = Math.floor((now - b.ts) / MEMORY_WRITE_REFILL_MS);
  if (refill > 0) { b.tokens = Math.min(MEMORY_WRITE_CAP, b.tokens + refill); b.ts = now; }
  if (b.tokens <= 0) return false;
  b.tokens -= 1;
  return true;
}

// 每个请求都能造一个新 key，是 512m 容器里的廉价内存耗尽向量（XFF 覆盖语义已在
// nginx 层修复，这里兜进程侧）。已完全回满的桶等价于不存在，定期清掉。
const RATE_SWEEP_MS = 10 * 60_000;
const rateSweepTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, b] of personaRate) {
    if (now - b.ts > PERSONA_RATE_CAP * PERSONA_RATE_REFILL_MS) personaRate.delete(key);
  }
  for (const [key, b] of emailCodeRate) {
    if (now - b.ts > EMAIL_CODE_RATE_CAP * EMAIL_CODE_RATE_REFILL_MS) emailCodeRate.delete(key);
  }
  for (const [key, b] of voiceTranscribeRate) {
    if (now - b.ts > VOICE_RATE_CAP * VOICE_RATE_REFILL_MS) voiceTranscribeRate.delete(key);
  }
  for (const [key, b] of watchCodeRate) {
    if (now - b.ts > WATCH_CODE_CAP * WATCH_CODE_REFILL_MS) watchCodeRate.delete(key);
  }
  for (const [key, b] of watchPollRate) {
    if (now - b.ts > WATCH_POLL_CAP * WATCH_POLL_REFILL_MS) watchPollRate.delete(key);
  }
  for (const [key, b] of widgetTokenRate) {
    if (now - b.ts > WIDGET_TOKEN_CAP * WIDGET_TOKEN_REFILL_MS) widgetTokenRate.delete(key);
  }
  for (const [key, b] of oauthRate) {
    if (now - b.ts > OAUTH_RATE_CAP * OAUTH_RATE_REFILL_MS) oauthRate.delete(key);
  }
  for (const [key, b] of oauthRegisterRate) {
    if (now - b.ts > OAUTH_REGISTER_CAP * OAUTH_REGISTER_REFILL_MS) oauthRegisterRate.delete(key);
  }
  for (const [key, b] of a2aPushRate) {
    if (now - b.ts > A2A_PUSH_CAP * A2A_PUSH_REFILL_MS) a2aPushRate.delete(key);
  }
  for (const [key, b] of inboundFormIpRate) {
    if (now - b.ts > INBOUND_FORM_IP_CAP * INBOUND_FORM_IP_REFILL_MS) inboundFormIpRate.delete(key);
  }
  for (const [key, b] of inboundFormEmailRate) {
    if (now - b.ts > INBOUND_FORM_EMAIL_CAP * INBOUND_FORM_EMAIL_REFILL_MS) inboundFormEmailRate.delete(key);
  }
  for (const [key, b] of memoryWriteRate) {
    if (now - b.ts > MEMORY_WRITE_CAP * MEMORY_WRITE_REFILL_MS) memoryWriteRate.delete(key);
  }
}, RATE_SWEEP_MS);
rateSweepTimer.unref?.();
