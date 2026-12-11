// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：纯函数原样抄来（randomId、nowIso、deriveTokenSecret；根密钥由调用方传入，这里不读 env）。copied from kernel lib/crypto.mjs; switch to a re-export of @gedo/kernel/identity when that package has real exports.*/
import crypto from 'node:crypto';

export function nowIso() {
  return new Date().toISOString();
}

export function randomId() {
  return crypto.randomUUID();
}

/**
 * 给某一类令牌从根密钥派生它自己的签名密钥（HKDF-SHA256，32 字节）。
 *
 * 同根的 HS256 JWT 彼此验得过签名，区分它们就只剩「谁记得去看 claim」——退订 token 被会话守卫
 * 当成完整会话放行（2026-09-30）正是这么来的。派生密钥把签名空间分开：**默认失败的方向是拒绝**。
 * 新增一种 JWT 一律先派生再签，`label` 写清用途并带版本号；会话 token 是唯一直接用根密钥的。
 * （mcp/oauth-server.mjs 的 mcpTokenSecret 是同一做法，先于本函数存在，参数一致。）
 */
export function deriveTokenSecret(rootSecret, label) {
  return crypto.hkdfSync('sha256', Buffer.from(String(rootSecret)), Buffer.alloc(0), Buffer.from(String(label)), 32);
}
