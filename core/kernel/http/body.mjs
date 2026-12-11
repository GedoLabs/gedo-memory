// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 请求体读取（v2 B2 从 server.mjs 沉淀到 src/http/）。上限与错误约定一字不改：
 *   readJsonBody       JSON，缺省 1MB；超限/流错误一律不抛（{ __parse_error } / null）
 *   readFormOrJsonBody OAuth 令牌端点：form 与 JSON 都收，64KB
 *   readBodyBuffer     原始字节（来源上传），缺省 32MB，超限抛 PAYLOAD_TOO_LARGE
 *   readBodyToTempFile 原始字节落临时文件（记忆包导入，200MB），同样的超限约定
 */
// JSON body 缺省上限：与 readBodyBuffer 的 32MB（GMP 导入专用）对齐思路，但普通
// JSON 接口 1MB 足够。超限/流错误都不能把 rejection 漏给调用方——113 处调用点
// 都是裸 await，任何一处漏网在无全局兜底时代价是整个进程。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const MAX_JSON_BODY_BYTES = 1 * 1024 * 1024;

export async function readJsonBody(req, { limit = MAX_JSON_BODY_BYTES } = {}) {
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      total += chunk.length;
      if (total > limit) {
        req.destroy();
        // 复用既有的 __parse_error 约定：所有调用点已按 bad_json 400 处理
        return { __parse_error: true, __too_large: true };
      }
      chunks.push(chunk);
    }
  } catch {
    // 客户端中途 RST / aborted：按空 body 处理，绝不向上抛
    return null;
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return { __parse_error: true };
  }
}

/**
 * OAuth 令牌端点的入参读取：规范要求 `application/x-www-form-urlencoded`，
 * 但不少客户端发 JSON。两种都收——只认一种会让另一半客户端在换令牌那步静默失败。
 * 体积设小上限：这里的合法入参都是几百字节。
 */
export async function readFormOrJsonBody(req, { limit = 64 * 1024 } = {}) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) return {};
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  const ct = String(req.headers['content-type'] || '');
  if (ct.includes('application/json') || /^\s*[{[]/.test(raw)) {
    try { return JSON.parse(raw); } catch { return {}; }
  }
  return Object.fromEntries(new URLSearchParams(raw).entries());
}

export const MAX_GMP_BYTES = 32 * 1024 * 1024; // 32 MB

/**
 * 记忆包（.gmp）导入的包体上限（Q14 拍板：豁免档案字节配额，改设包体上限）。
 *
 * 200 MB 不是随手定的：加了会话原文 sidecar（E7）之后，包里最大的部分从碎片
 * 变成了对话 —— 几年的聊天记录压缩后上百兆是常态，32 MB 会把老用户挡在门外。
 * 可用 `GMP_PACK_MAX_BYTES` 覆盖（自建部署的机器小得多）。
 */
export const GMP_PACK_MAX_BYTES = (() => {
  const raw = Number(process.env.GMP_PACK_MAX_BYTES);
  return Number.isFinite(raw) && raw > 0 ? raw : 200 * 1024 * 1024;
})();

export async function readBodyBuffer(req, { limit = MAX_GMP_BYTES } = {}) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) {
      const err = new Error('payload_too_large');
      err.code = 'PAYLOAD_TOO_LARGE';
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * 原始字节 → 临时文件（大包专用）。
 *
 * 为什么不接着用 `readBodyBuffer`：它先攒一个 chunk 数组再 `Buffer.concat`，
 * 峰值是**两份**包体。200 MB 的包就是 400 MB，四个并发导入接近 1.6 GB ——
 * 而这四个请求彼此毫不知情。落盘之后峰值只剩下解包那一份。
 *
 * 调用方**必须**在 finally 里调 `cleanup()`：临时文件不会自己消失，而 200 MB
 * 一份的垃圾攒几天就能把盘塞满（那时坏掉的不只是导入）。
 *
 * @returns {Promise<{ path: string, bytes: number, cleanup: () => void }>}
 */
export async function readBodyToTempFile(req, { limit = GMP_PACK_MAX_BYTES, prefix = 'gmp-' } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  const file = path.join(dir, 'upload.bin');
  const cleanup = () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
  };
  const out = fs.createWriteStream(file);
  // **这一行是必须的**：createWriteStream 是惰性打开的。超限时我们销毁流、删目录，
  // 随后那次 open 失败会在流上发一个 'error' —— 没有监听者的话它就是一次
  // 进程级未捕获异常（一个超大上传能把整个 API 带下去）。
  out.on('error', () => { /* 失败走下面的 promise 分支，这里只负责别让它变成 uncaught */ });
  let total = 0;
  try {
    for await (const chunk of req) {
      total += chunk.length;
      if (total > limit) {
        const err = new Error('payload_too_large');
        err.code = 'PAYLOAD_TOO_LARGE';
        throw err;
      }
      if (!out.write(chunk)) {
        // 背压：不等 drain 的话，慢盘 + 快网会让整个包又攒回内存里，
        // 落盘这件事就白做了。
        await new Promise((resolve, reject) => {
          out.once('drain', resolve);
          out.once('error', reject);
        });
      }
    }
    await new Promise((resolve, reject) => {
      out.end(() => resolve());
      out.once('error', reject);
    });
  } catch (e) {
    // 先等流真的关上再删目录：反过来的话，删完目录那次 open 才失败，
    // 错误发生在一个已经没人在等的地方。
    if (!out.destroyed) out.destroy();
    await new Promise((resolve) => {
      if (out.closed) resolve();
      else out.once('close', resolve);
    });
    cleanup();
    throw e;
  }
  return { path: file, bytes: total, cleanup };
}
