// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 灰度名单的统一判定（BETA_PROGRAM_2026-10）。
 *
 * `SHELL_V3_USERS` / `CALL_V2_USERS` / `TWIN_V2_USERS` / `BROWSE_PILOT_USERS` / `MCP_DIRECTORY_PREVIEW_USERS`
 * 都是同一种写法：逗号分隔的用户 id 或邮箱，`*`＝所有人，空＝谁都不在。另认一个词 **`beta`**：
 * 灰度测试计划里已通过的人（设置里自己申请的）都算在内。新灰度的名单写上 `beta`，测试者就先拿到它。
 *
 * 名单每次调用现读（调用方传 env 的值进来），改名单不用改代码。只有名单里写了 `beta`、
 * 且这个人没被 id / 邮箱直接点到时才去查 store——名单外的大多数请求不为它多读一次。
 */
import { Store } from '../store/index.mjs';

export const BETA_TOKEN = 'beta';

/** @param {string|undefined|null} value */
export function rolloutList(value) {
  return String(value || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

const storeIsBeta = (userId) => {
  try { return Store().isBetaTester(userId); } catch { return false; }
};

/**
 * 这个人在不在这张名单里。
 *
 * @param {string|undefined|null} value 名单原文（如 `env.CALL_V2_USERS`）
 * @param {{ id?: string, email?: string } | null | undefined} user 没带 email 而名单里有邮箱时，按 id 去 store 补
 * @param {{ isBeta?: (userId: string) => boolean, emailOf?: (userId: string) => string }} [deps]
 */
export function inRollout(value, user, { isBeta = storeIsBeta, emailOf = null } = {}) {
  const list = rolloutList(value);
  if (!list.length || !user) return false;
  if (list.includes('*')) return true;
  const id = String(user.id || '').toLowerCase();
  if (id && list.includes(id)) return true;
  let email = String(user.email || '').toLowerCase();
  if (!email && emailOf && id && list.some((x) => x.includes('@'))) email = String(emailOf(user.id) || '').toLowerCase();
  if (email && list.includes(email)) return true;
  return Boolean(user.id && list.includes(BETA_TOKEN) && isBeta(user.id));
}
