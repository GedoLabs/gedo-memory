// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import test from 'node:test';
import assert from 'node:assert/strict';
import { notificationGroup, _NEEDS_YOU_TYPES, _ACTIVITY_TYPES } from '../../notify/notification-group.mjs';

// 通知分「等你 / 动态」两组：铃铛红点只算「等你」。判据只在这一处纯函数里。

test('要你动手的是「等你」，其余（含认不出的、空的、不是字符串的）一律「动态」', () => {
  for (const type of ['task_remind', 'task_action_blocked', 'task_action_review', 'task_action_failed', 'delegation_recovery_gave_up',
    'person_dispatch', 'page_watch_blocked', 'persona_message', 'persona_connect_request', 'goal_closing', 'task_closeout']) {
    assert.equal(notificationGroup({ type }), 'needs_you', type);
  }
  for (const type of ['daily_plan', 'reflector_week', 'task_action_done', 'page_watch_update', 'feedback_reward', 'push_test',
    'task_auto_closed', 'brand_new_unknown_type', '']) {
    assert.equal(notificationGroup({ type }), 'activity', type);
  }
  assert.equal(notificationGroup(null), 'activity');
  assert.equal(notificationGroup(undefined), 'activity');
  assert.equal(notificationGroup({}), 'activity');
  assert.equal(notificationGroup({ type: 42 }), 'activity');
});

test('后台工作单 task_delegation_result：澄清（payload.needs_you === true）等你，结果只是动态', () => {
  assert.equal(notificationGroup({ type: 'task_delegation_result', payload: { needs_you: true } }), 'needs_you');
  assert.equal(notificationGroup({ type: 'task_delegation_result', payload: { needs_you: 'yes' } }), 'activity');
  assert.equal(notificationGroup({ type: 'task_delegation_result', payload: {} }), 'activity');
  assert.equal(notificationGroup({ type: 'task_delegation_result' }), 'activity');
});

test('两张点名清单不重叠、都不含按载荷分的 task_delegation_result，且每个名字的判定与清单一致', () => {
  for (const t of _NEEDS_YOU_TYPES) assert.ok(!_ACTIVITY_TYPES.has(t), `两边都有：${t}`);
  assert.ok(!_NEEDS_YOU_TYPES.has('task_delegation_result') && !_ACTIVITY_TYPES.has('task_delegation_result'));
  for (const t of _NEEDS_YOU_TYPES) assert.equal(notificationGroup({ type: t }), 'needs_you', t);
  for (const t of _ACTIVITY_TYPES) assert.equal(notificationGroup({ type: t }), 'activity', t);
});
