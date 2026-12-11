// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * http 子模块测试的小工具（不是测试文件：`node --test` 的 glob 只认 *.test.mjs）。
 * fakeRes：够 respond / sse 用的最小 ServerResponse 替身——记状态、头、正文，支持 on('close') 与 req 回指。
 */
export function fakeRes(req) {
  const listeners = {};
  const res = {
    req,
    status: null,
    headers: null,
    body: '',
    writableEnded: false,
    destroyed: false,
    flushed: 0,
    writeHead(status, headers) { res.status = status; res.headers = { ...headers }; return res; },
    write(chunk) { res.body += String(chunk); return true; },
    end(chunk) { if (chunk != null) res.body += String(chunk); res.writableEnded = true; },
    flushHeaders() { res.flushed += 1; },
    on(event, fn) { (listeners[event] ??= []).push(fn); return res; },
    emit(event, ...args) { for (const fn of listeners[event] || []) fn(...args); },
  };
  return res;
}

/** 把 sendJson 写出的正文解回对象。 */
export const json = (res) => JSON.parse(res.body);
