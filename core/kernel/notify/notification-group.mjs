// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 通知分两组：
 *   needs_you  要你动手的（确认、验收、回话、授权、熟人申请、到点提醒）—— 铃铛红点只算这一组；
 *   activity   已经发生、不用你动手的（办完了、盯着有新内容、有人看了你的分身）—— 只读。
 *
 * 为什么放在 lib/ 一个无依赖的纯函数里：store 要它数红点、notification.service 要它序列化，
 * 两边谁依赖谁都会成环。判据只有这一处。
 *
 * 判据按 `type`（细粒度类型）走；认不出的一律 activity —— 宁可少亮一个红点，也别让红点
 * 成为「永远清不掉的数字」（红点的价值在于它亮了就一定有事要你做）。
 */

/** 一律要你动手的类型。 */
const NEEDS_YOU_TYPES = new Set([
  'task_remind',                    // 到点提醒
  'task_action_blocked',            // 等你授权
  'task_action_review',             // 跑完了，等你验收
  'task_action_failed',             // 没办成，等你决定重试还是算了
  'delegation_recovery_gave_up',    // 自动恢复放弃了，要你接手
  'delegation_switch_proposed',     // 提议换个执行方，等你点头
  'person_dispatch',                // 别人派了件事给你
  'page_watch_blocked',             // 盯着的页面要你登录 / 授权
  'page_watch_failing',             // 盯着的页面连着失败
  'browse_session_stopped',         // 共办浏览停下，交还给你
  'persona_message',                // 熟人给你的分身留了言
  'persona_connect_request',        // 想加你的分身为熟人
  'persona_connect_invite',
  'persona_connect_is_this_them',
  'goal_closing',                   // 「这件事算办完了吗」（GOALS_FROM_ACTIONS G4）：只进收件箱，不推送
  'task_closeout',                  // 今天的盘点卡：这几件待办还做吗 / 看起来办完了：不推送
]);

/** 一律只读的类型（列出来是为了让「默认 activity」的规则有据可查，也给测试一个点名的清单）。 */
const ACTIVITY_TYPES = new Set([
  'daily_plan', 'reflector_week', 'reflector_month',
  'task_action_done', 'task_action_rejected',
  'delegation_auto_recovered', 'delegation_idle', 'task_link_expiring',
  'person_dispatch_withdrawn', 'person_dispatch_accepted', 'person_dispatch_declined',
  'page_watch_update', 'persona_mail', 'persona_mail_paused',
  'support_reply', 'feedback_reward', 'push_test',
  'companion_opening',              // 智伴有话说（首页的开场白）：不回也行，不亮红点
  'task_auto_closed',               // 自动标完成 / 收起了几件：已经发生，点开能撤回
]);

/**
 * @param {{ type?: string, payload?: object } | null} n
 * @returns {'needs_you' | 'activity'}
 */
export function notificationGroup(n) {
  if (!n) return 'activity';
  const type = String(n.type || '');
  // 后台工作单（先应后办）的澄清与结果共用 task_delegation_result：澄清要你回话，结果只是通知一声。
  if (type === 'task_delegation_result') return n.payload?.needs_you === true ? 'needs_you' : 'activity';
  if (NEEDS_YOU_TYPES.has(type)) return 'needs_you';
  if (ACTIVITY_TYPES.has(type)) return 'activity';
  return 'activity';
}

export const _NEEDS_YOU_TYPES = NEEDS_YOU_TYPES;
export const _ACTIVITY_TYPES = ACTIVITY_TYPES;
