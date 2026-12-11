// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/** @memory-adapter kernel — 旧树：runAsUser（有状态：请求级用户上下文）。调用时宿主给了 host.kernel.identity.runAsUser 就经它跑（内核出站口的 AI 同意闸 guardOutbound 读的是内核自己那份 AsyncLocalStorage，只有这样才认得这个人）；没绑宿主或内核没给这个方法时退回引擎私有的一份（同签名同返回，但内核读不到——拒绝过第三方 AI 的人的批任务会被放行）。两条路都在私有那份里也记一遍。copied from kernel lib/request-user.mjs; switch to a re-export of @gedo/kernel/identity when that package has real exports.*/
/**
 * 「这次出站是替谁发的」——请求级的用户上下文（AsyncLocalStorage）。
 *
 * 为什么需要它：模型路由（llm/router.mjs）、转写、合成、画图这几个出站口都不知道自己在替谁干活
 * （调用点三十来处，没有一处把 userId 往下传）。而「拒绝把数据交给第三方 AI」（见
 * lib/ai-consent.mjs）必须在**出站那一步**执行：按路由拦会漏掉请求里顺手触发的
 * 后续处理（抽取、复盘、整理），它们走的也是这几个口。
 *
 * 用法：
 *   · server.mjs 给每个请求开一个**新的**上下文（`runWithRequestContext`），鉴权通过时
 *     `setRequestUser` 把用户记进去；请求里派生的异步工作（包括它挂的定时器）都看得见。
 *   · 出站口调 `currentUserId()`。拿到 null ＝ 不在任何用户的请求里（公开页、启动逻辑、批任务），
 *     那些路径各自在入口处按用户过滤（批任务走 `listUsersForJob`）。
 *   · 批任务里要替某个人跑、又想让出站口认得他：`runAsUser(userId, fn)`。
 *
 * ⚠ 不用 `enterWith`：它改的是当前异步资源的存储，同一条 keep-alive 连接上的下一个请求会
 * 继承上一个人的身份。每个请求 `run` 一个新对象、鉴权时改这个对象的字段，才不会串。
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isBound, kernel } from '../_host/binding.mjs';

const als = new AsyncLocalStorage();

/** 以某个用户的身份跑 fn（批任务、测试）。 */
export function runAsUser(userId, fn) {
  const run = () => als.run({ userId: userId || null }, fn);
  // 调用时才找宿主（import 时绝不碰）；内核的那份上下文才是出站口读的那份
  const identity = isBound() ? kernel()?.identity : null;
  return typeof identity?.runAsUser === 'function' ? identity.runAsUser(userId, run) : run();
}
