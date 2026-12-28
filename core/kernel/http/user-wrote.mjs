// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 一个人的写请求走完以后，在总线上说一声 `kernel.user_wrote { user_id, method, route, ids, status }`。
 * 两棵树的分发器在把请求交给 handler 之前各调一次。
 *
 * 给「数跟着谁都可能动」的那种地方听（「等你确认」的数从五个模块来，逐个写口去推一定会漏）。`route` 是路由表里的样子，`ids` 是地址里
 * 的编号，不带正文；只在进程里，不进任何一条推给客户端的帧。没有人听就什么都不发生。读请求不说。
 *
 * 没成的也说，带着状态码（连接半路断了的是 0）：可能已经写了一半，也可能那件事已经不在了，谁记着旧结果谁自己定要不要扔。
 */
import { emit } from '../events/live-bus.mjs';

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * @param {{ userId: string, method: string, route: string, params?: object }} what
 *   route＝路由表里的那个样子（`/v1/tasks/:taskId`），不是真地址；params＝从真地址里认出来的那几段
 */
export function announceWrite(res, { userId, method, route, params = {} }) {
  if (!userId || READS.has(method)) return;
  let said = false;
  const say = (status) => {
    if (said) return;
    said = true;
    emit('kernel.user_wrote', { user_id: String(userId), method, route, ids: Object.values(params || {}).map(String), status });
  };
  res.once?.('finish', () => say(res.statusCode));
  res.once?.('close', () => say(0));
}
