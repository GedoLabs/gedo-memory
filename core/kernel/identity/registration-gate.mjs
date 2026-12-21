// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 注册闸门（v2 B2 从 server.mjs 沉淀到 src/http/）：常青邀请码、强制邀请开关、开放注册容量；
 * inviteRequired 需要读 store 的注册统计，所以是工厂。语义一字不改。
 */
import { isCloud } from '../platform/edition.mjs';
import { runtimeRaw } from '../platform/runtime-config.mjs';

// 邀请码配置：注册邀请码以运营台「邀请码管理」动态发放为主（store.invite_codes，限次数/限期）。
// INVITE_CODES 是可选的"常青码"env 静态名单（逗号分隔），不设置时为空——不再有固定默认码。
const RAW_INVITE_CODES = process.env.INVITE_CODES || '';
export const INVITE_CODES = RAW_INVITE_CODES.split(',')
  .map((c) => c.trim())
  .filter((c) => c.length > 0);
// 强制邀请码开关（硬性）：显式 REQUIRE_INVITE=true 时始终要求邀请码，忽略容量。
// 默认关闭 → 开放注册（免邀请码），达到 OPEN_REG_MAX_USERS 容量后自动切回邀请码模式。
export const REQUIRE_INVITE = (process.env.REQUIRE_INVITE || 'false') === 'true';
// 开放注册容量：已占用名额（注册用户 + 占着名额的预约邮箱，去重）达到该值后自动转邀请码。
// 0 或非法值表示不限量。仅 cloud edition 生效；自托管 OSS 一律不限量。
export const OPEN_REG_MAX_USERS = Math.max(0, Number.parseInt(process.env.OPEN_REG_MAX_USERS ?? '1000', 10) || 0);
// 上面两个常量是起动时的 `.env` 值（旧导出名，留给旧调用方）。12-17 起两项都能在运营台开关页改（platform/runtime-config.mjs）：
// 判定与展示一律用下面两个函数，每次现读——运营台的值盖过 `.env`，删掉运营台的值回到 `.env`。解析与上面逐字相同。
export function requireInviteNow() {
  return (runtimeRaw('REQUIRE_INVITE') || 'false') === 'true';
}
export function openRegMaxUsersNow() {
  return Math.max(0, Number.parseInt(runtimeRaw('OPEN_REG_MAX_USERS') ?? '1000', 10) || 0);
}


export function createInviteRequired({ store }) {
  // 是否需要邀请码：显式强制优先；否则 cloud 版达量后自动开启。
  // 传 email 时回答「这个邮箱注册要不要邀请码」：达量前留邮箱 / 存平行人生档占下的名额
  // （store.emailHoldsSpot）达量后照样能直接注册——占名额时已经计入容量，注册只是把预约
  // 转成账号，consumed 不变。豁免只针对容量闸；REQUIRE_INVITE 是运维的硬开关，一律要码。
  function inviteRequired(email) {
    if (requireInviteNow()) return true;
    const cap = openRegMaxUsersNow();
    if (!isCloud() || cap <= 0) return false;
    if (store.registrationStats().consumed < cap) return false;
    return !(email && store.emailHoldsSpot(email));
  }
  return inviteRequired;
}
