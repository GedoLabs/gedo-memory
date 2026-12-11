// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Expo Push HTTP 客户端（PUSH plan §6.6）。
 *
 * 有意不用 expo-server-sdk：它基于 node-fetch v2，走代理需另装
 * https-proxy-agent；而仓库已有 undici，直调 Expo Push HTTP API
 * （https://docs.expo.dev/push-notifications/sending-notifications/#http2-api）
 * 只需 ~60 行，且 ProxyAgent 原生支持显式代理。SDK 提供的 token 校验 /
 * 分片（≤100/请求）/ receipts 查询在此等价实现。
 *
 * 环境变量：
 *   EXPO_PUSH_PROXY_URL  — 显式出站代理（国内开发机连不上 exp.host 时用；
 *                          勿兜底 HTTPS_PROXY——既定原则，SG 生产直连）
 *   EXPO_ACCESS_TOKEN    — Expo push security 访问令牌（可选，启用了
 *                          enhanced push security 的项目需要）
 */

import { fetch as undiciFetch } from 'undici';
import { makeProxyAgent } from '../llm/proxy.mjs';

const PUSH_SEND_URL     = 'https://exp.host/--/api/v2/push/send';
const PUSH_RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
export const CHUNK_SIZE = 100;   // Expo 上限：100 消息/请求，1000 receipt id/请求
export const RECEIPT_CHUNK_SIZE = 1000;

let _dispatcher; // lazy：仅显式配置 EXPO_PUSH_PROXY_URL 时创建
function getDispatcher() {
  if (_dispatcher !== undefined) return _dispatcher;
  const proxy = process.env.EXPO_PUSH_PROXY_URL;
  _dispatcher = proxy ? makeProxyAgent(proxy) : null;
  if (proxy) console.log('[expo-push] using explicit proxy EXPO_PUSH_PROXY_URL');
  return _dispatcher;
}

export function isExpoPushToken(token) {
  return typeof token === 'string' && /^Expo(nent)?PushToken\[.+\]$/.test(token);
}

export function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** 一次 Expo push HTTP 请求的构造（纯函数，导出供测试）：JSON 体；设了 EXPO_ACCESS_TOKEN 才带 Bearer。 */
export function buildPushRequest(body, env = process.env) {
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  if (env.EXPO_ACCESS_TOKEN) headers.authorization = `Bearer ${env.EXPO_ACCESS_TOKEN}`;
  return { method: 'POST', headers, body: JSON.stringify(body) };
}

// fetchImpl 可注入（测试用假实现，零网络）；缺省 undici，代理只在显式配置 EXPO_PUSH_PROXY_URL 时才建。
async function postJson(url, body, { retries = 2, fetchImpl = undiciFetch } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchImpl(url, { ...buildPushRequest(body), dispatcher: getDispatcher() || undefined });
      // 429/5xx 重试（指数退避）；4xx 其余直接抛（请求本身有问题，重试无益）
      if (res.status === 429 || res.status >= 500) throw new Error(`expo push HTTP ${res.status}`);
      const json = await res.json();
      if (!res.ok) throw new Error(`expo push HTTP ${res.status}: ${JSON.stringify(json?.errors || json).slice(0, 200)}`);
      return json;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await new Promise(r => setTimeout(r, 250 * 4 ** attempt));
    }
  }
  throw lastErr;
}

/**
 * 批量发送推送。
 * @param {Array<object>} messages — Expo push message（{ to, title, body, data, sound, badge, channelId }）
 * @returns {Promise<Array<{status:'ok',id:string}|{status:'error',message:string,details?:{error?:string}}>>}
 *          与 messages 等长、顺序一致的 ticket 数组。
 */
export async function sendPushMessages(messages, { fetchImpl } = {}) {
  const tickets = [];
  for (const part of chunk(messages, CHUNK_SIZE)) {
    const json = await postJson(PUSH_SEND_URL, part, { fetchImpl });
    tickets.push(...(json?.data || []));
  }
  return tickets;
}

/**
 * 查询投递回执。发送成功（ticket ok）≠ 送达，APNs/FCM 层的失败（如
 * DeviceNotRegistered）只出现在 receipt 里——不查会被视为滥发限流（坑#1）。
 * @param {string[]} ticketIds
 * @returns {Promise<Record<string, {status:'ok'}|{status:'error',message:string,details?:{error?:string}}>>}
 */
export async function getPushReceipts(ticketIds, { fetchImpl } = {}) {
  const receipts = {};
  for (const part of chunk(ticketIds, RECEIPT_CHUNK_SIZE)) {
    const json = await postJson(PUSH_RECEIPTS_URL, { ids: part }, { fetchImpl });
    Object.assign(receipts, json?.data || {});
  }
  return receipts;
}

export default { isExpoPushToken, sendPushMessages, getPushReceipts, chunk, buildPushRequest };
