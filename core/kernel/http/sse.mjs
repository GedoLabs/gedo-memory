// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * SSE 出口与连接账本（v2 B2 从 server.mjs 沉淀到 src/http/）：beginSSE 注册连接、15s 心跳注释帧、
 * SIGTERM 排空与 /healthz 计数都读 activeSseConns。语义一字不改。
 */
import { sseHeaders } from './respond.mjs';

/**
 * v2 C1 / 9.1 D10：对象载荷末尾追加 `type` 判别字段（= event 行），客户端（@gedo/api-contract 的
 * sse-parser）按 type 分派、不再嗅探字段。放**末尾**是为了不动既有 `data: {"thinking":…` 前缀契约；
 * event 名是唯一判别源，载荷自带的 type 会被覆盖（契约：载荷别自带 type）。非对象载荷原样写出。
 */
export function sendSSE(res, event, data) {
  if (res.writableEnded || res.destroyed) return;
  const payload = data && typeof data === 'object' && !Array.isArray(data) ? { ...data, type: event } : data;
  try { res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`); } catch {}
}

// ── SSE 连接账本（P0-A4/D5，架构文档 H17/H18）──────────────────────────────
// 所有 SSE 响应经 beginSSE 注册：① 空闲心跳注释帧覆盖「慢模型 TTFT/沙箱冷启动/
// 慢工具」等长时间无字节窗口，防代理读超时掐断长流；② SIGTERM 时广播终止事件
// 统一收尾；③ /healthz 暴露活跃计数。
export const activeSseConns = new Set();
const SSE_PING_MS = 15_000;
export function beginSSE(req, res) {
  res.writeHead(200, sseHeaders(req));
  // **立刻把响应头刷出去**。`writeHead` 只是把头排好，Node 要等到第一次 `write()`
  // 才真的发上线 —— 于是一条「订上之后暂时没事发生」的流，客户端的 `fetch()` 会一直
  // 挂着不 resolve，直到下面那帧 15 秒的全局 ping 把头带出去。
  //
  // 对聊天那种一订上就有字节的流看不出来；对**派单流**这种「平时安静、有事才响」的流，
  // 表现是 call-agent 启动后十几秒才算真的在线 —— 这十几秒里开的电话没人接。
  // 冒号开头是 SSE 的注释帧，所有解析器都忽略它（全局 ping 用的也是这个形式）。
  try { res.write(': open\n\n'); } catch { /* 客户端已经走了 */ }
  res.flushHeaders?.();
  activeSseConns.add(res);
  res.on('close', () => activeSseConns.delete(res));
}
const ssePingTimer = setInterval(() => {
  for (const res of activeSseConns) {
    if (res.writableEnded || res.destroyed) { activeSseConns.delete(res); continue; }
    try { res.write(': ping\n\n'); } catch { activeSseConns.delete(res); }
  }
}, SSE_PING_MS);
ssePingTimer.unref?.();
