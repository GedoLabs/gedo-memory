// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 推送载荷组装与线级判定的纯函数部分。decidePush / deliverNotification 要走 Store()（引擎提纯中），这里不碰；
// 它们各自的闸门用的正是下面这些函数。
// push-delivery → store/index.mjs → data-dir.mjs 在 import 期要 GEDO_DATA_DIR（store 车道有意为之）：先给空的临时目录再动态 import。
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-notify-payload-'));
process.env.GEDO_DATA_DIR = DATA_DIR;
after(() => { assert.deepEqual(fs.readdirSync(DATA_DIR), []); fs.rmSync(DATA_DIR, { recursive: true, force: true }); });
const { createOffVaultPort, registerVaultPort, useOffVaultPort } = await import('../../contract/vault-port.mjs');
const {
  buildPushMessages, collapseKeyFor, collapseIdOf, collapseIdForDedupKey, collapseIdForGroup, actionSetOf,
  nextWorkWindow, lineKindOf, isLineMuted,
} = await import('../../notify/push-delivery.service.mjs');
const { serializeNotification } = await import('../../notify/notification.service.mjs');

// 密封门面（反向引用⑤）：模块在**调用时**取 vaultPort()，所以用例跑之前先把缺省（off）实现登记上——import 期它什么都不取。
await useOffVaultPort();

const IOS = { id: 'pd_ios', platform: 'ios', credentials: { token: 'ExponentPushToken[ios-aaaaaaaa]' } };
const ANDROID = { id: 'pd_and', platform: 'android', credentials: { token: 'ExponentPushToken[and-bbbbbbbb]' } };

test('buildPushMessages：敏感 → 三语通用标题、不带正文；badge / channelId / data / collapseId / categoryId / android tag', () => {
  const zh = buildPushMessages({ id: 'n1', language: 'zh', sensitive: true, category: 'care', title: '真实敏感内容', body: '正文', payload: { route: '/pending' } }, [IOS], { badge: 3 })[0];
  assert.equal(zh.to, IOS.credentials.token);
  assert.equal(zh.title, 'Gedo 有一条新消息');
  assert.equal('body' in zh, false);
  assert.equal(zh.badge, 3);
  assert.equal(zh.sound, 'default');
  assert.equal(zh.channelId, 'care');
  assert.deepEqual(zh.data, { ntf_id: 'n1', route: '/pending' });
  assert.equal(zh.collapseId, 'care');          // 非 task、没点名 → 按类目折叠
  assert.equal(zh.categoryId, 'care');          // 动作条缺省跟类目
  assert.equal('tag' in zh, false);             // iOS 不带 tag

  const ja = buildPushMessages({ id: 'n2', language: 'ja', sensitive: true, category: 'system', title: 't', payload: {} }, [IOS])[0];
  assert.equal(ja.title, 'Gedoから新しいメッセージがあります');
  assert.equal(ja.channelId, 'default');        // 非 brief / task / care / reflection 落 default
  assert.equal(ja.badge, 0);

  const en = buildPushMessages({ id: 'n3', language: null, sensitive: false, category: 'brief', title: 'Morning brief', body: 'hi', payload: {} }, [IOS, ANDROID]);
  assert.equal(en.length, 2);
  assert.equal(en[0].title, 'Morning brief');
  assert.equal(en[0].body, 'hi');
  assert.equal(en[0].channelId, 'brief');
  assert.equal(en[1].to, ANDROID.credentials.token);
  assert.equal(en[1].tag, 'brief');             // Android 另带 tag 替换已展示通知
  assert.equal(en[1].collapseId, 'brief');

  // 正文为空就不带 body 键；语言认不出回落 en 的通用文案；payload 缺省空对象
  const noBody = buildPushMessages({ id: 'n4', language: 'fr', sensitive: true, category: 'brief', title: 'x', body: '' }, [IOS])[0];
  assert.equal(noBody.title, 'You have a new message from Gedo');
  assert.equal('body' in noBody, false);
  assert.deepEqual(noBody.data, { ntf_id: 'n4' });
  assert.deepEqual(buildPushMessages({ id: 'n0', category: 'task', title: 't' }, []), []);
});

test('buildPushMessages：图标上的数可以按设备给；回 null 的那台不带这个键（手机上留着原来的数），0 照写', () => {
  const ntf = { id: 'n9', language: 'en', category: 'task', title: 't' };
  const [ios, android] = buildPushMessages(ntf, [IOS, ANDROID], { badge: (d) => (d.id === 'pd_ios' ? null : 0) });
  assert.equal('badge' in ios, false);
  assert.equal(android.badge, 0);
});

test('buildPushMessages：标题 / 正文还是密封占位（钥匙不在）→ 按敏感通知发，绝不把占位推到锁屏', async () => {
  const off = await createOffVaultPort();
  registerVaultPort({ ...off, seal: { ...off.seal, isSealedPlaceholder: (v) => v === '⟨sealed⟩' } }, { by: 'sovereignty' });
  try {
    const m = buildPushMessages({ id: 'n5', language: 'en', category: 'task', title: '⟨sealed⟩', body: '⟨sealed⟩', payload: { route: '/x' } }, [IOS])[0];
    assert.equal(m.title, 'You have a new message from Gedo');
    assert.equal('body' in m, false);
    assert.deepEqual(m.data, { ntf_id: 'n5', route: '/x' });
    const bodyOnly = buildPushMessages({ id: 'n6', language: 'zh', category: 'task', title: '明文标题', body: '⟨sealed⟩' }, [IOS])[0];
    assert.equal(bodyOnly.title, 'Gedo 有一条新消息');
    assert.equal('body' in bodyOnly, false);
    const plain = buildPushMessages({ id: 'n7', language: 'zh', category: 'task', title: '明文标题', body: '明文' }, [IOS])[0];
    assert.equal(plain.title, '明文标题');
    assert.equal(plain.body, '明文');
  } finally { await useOffVaultPort(); }
  // off 门面下占位不算占位（什么都没封过）
  assert.equal(buildPushMessages({ id: 'n8', language: 'en', category: 'task', title: '⟨sealed⟩' }, [IOS])[0].title, '⟨sealed⟩');
});

test('折叠键：点名的 collapse_key > task 一条一个（按去重键推导）> 按类目；两套 id 不相撞、定长、不超 APNs 64 字节', () => {
  assert.equal(collapseKeyFor({ id: 'n1', category: 'brief' }), 'brief');
  assert.equal(collapseKeyFor({ id: 'n1', category: 'task' }), 'n1');
  assert.equal(collapseKeyFor({ id: 'n1', category: 'task', dedup_key: 'k' }), collapseIdForDedupKey('k'));
  assert.equal(collapseKeyFor({ id: 'n1', category: 'task', dedupKey: 'k' }), collapseIdForDedupKey('k'));          // 驼峰也认
  assert.equal(collapseKeyFor({ id: 'n1', category: 'task', dedup_key: 'k', collapse_key: 'g' }), collapseIdForGroup('g'));
  assert.equal(collapseKeyFor({ id: 'n1', category: 'brief', collapseKey: 'g' }), collapseIdForGroup('g'));
  assert.equal(collapseIdOf({ id: 'n9' }), 'n9');
  assert.equal(collapseIdOf({ id: 'n9', dedup_key: 'k' }), collapseIdForDedupKey('k'));
  // 同一条待办的两个时刻仍是两个键（两次提醒各响各的）
  assert.notEqual(collapseIdForDedupKey('task_remind:t1:2026-10-05T01:00:00.000Z'), collapseIdForDedupKey('task_remind:t1:2026-10-06T01:00:00.000Z'));
  // 确定性、两个空间分开、定长
  assert.equal(collapseIdForDedupKey('same'), collapseIdForDedupKey('same'));
  assert.equal(collapseIdForGroup('same'), collapseIdForGroup('same'));
  assert.notEqual(collapseIdForGroup('same'), collapseIdForDedupKey('same'));
  assert.match(collapseIdForDedupKey('x'.repeat(300)), /^d_[A-Za-z0-9_-]{20}$/);
  assert.match(collapseIdForGroup('x'.repeat(300)), /^g_[A-Za-z0-9_-]{20}$/);
  assert.ok(Buffer.byteLength(collapseIdForGroup('x'.repeat(300))) <= 64);
  // 推送消息用的就是这一份
  assert.equal(buildPushMessages({ id: 'n1', category: 'task', title: 't', dedup_key: 'k' }, [IOS])[0].collapseId, collapseIdForDedupKey('k'));
});

test('动作条：缺省跟类目；none 不挂（整个字段不下发）；点名的按点名（蛇形 / 驼峰都认）', () => {
  assert.equal(actionSetOf({ category: 'task' }), 'task');
  assert.equal(actionSetOf({ category: 'task', push_actions: 'none' }), null);
  assert.equal(actionSetOf({ category: 'task', pushActions: 'none' }), null);
  assert.equal(actionSetOf({ category: 'brief', push_actions: 'task' }), 'task');
  assert.equal(actionSetOf({}), null);
  assert.equal(actionSetOf(null), null);
  const none = buildPushMessages({ id: 'n7', category: 'task', title: 't', push_actions: 'none' }, [IOS])[0];
  assert.equal('categoryId' in none, false);
  assert.equal(buildPushMessages({ id: 'n7', category: 'task', title: 't' }, [IOS])[0].categoryId, 'task');
});

test('nextWorkWindow（上海，周一至周五 09:00–19:00）：时段内 null；平日 07:00 → 今天 09:00；平日 20:00 → 明天 09:00；周六 / 周五 19:00 → 周一 09:00', () => {
  const tz = 'Asia/Shanghai';
  // 2026-07-14 是周二；上海无夏令时，UTC+8
  assert.equal(nextWorkWindow(new Date('2026-07-14T02:00:00Z'), tz), null);                                     // 周二 10:00
  assert.equal(nextWorkWindow(new Date('2026-07-14T01:00:00Z'), tz), null);                                     // 周二 09:00 整，含
  assert.equal(nextWorkWindow(new Date('2026-07-17T10:59:00Z'), tz), null);                                     // 周五 18:59
  assert.equal(nextWorkWindow(new Date('2026-07-13T23:00:00Z'), tz).toISOString(), '2026-07-14T01:00:00.000Z'); // 周二 07:00 → 09:00
  assert.equal(nextWorkWindow(new Date('2026-07-14T12:00:00Z'), tz).toISOString(), '2026-07-15T01:00:00.000Z'); // 周二 20:00 → 周三 09:00
  assert.equal(nextWorkWindow(new Date('2026-07-17T11:00:00Z'), tz).toISOString(), '2026-07-20T01:00:00.000Z'); // 周五 19:00 整 → 周一
  assert.equal(nextWorkWindow(new Date('2026-07-18T02:00:00Z'), tz).toISOString(), '2026-07-20T01:00:00.000Z'); // 周六 10:00 → 周一 09:00
  assert.equal(nextWorkWindow(new Date('2026-07-19T22:00:00Z'), tz).toISOString(), '2026-07-20T01:00:00.000Z'); // 周一 06:00 → 09:00
  // 非法时区回落 UTC：周二 10:00Z 在时段内
  assert.equal(nextWorkWindow(new Date('2026-07-14T10:00:00Z'), 'Not/AZone'), null);
});

test('载荷 line 字段：line / 旧键 conversation_line；新键优先；非字符串、空、不带 → null', () => {
  assert.equal(lineKindOf({ payload: { line: 'role' } }), 'role');
  assert.equal(lineKindOf({ payload: { conversation_line: 'main' } }), 'main');
  assert.equal(lineKindOf({ payload: { line: 'chat', conversation_line: 'role' } }), 'chat');
  assert.equal(lineKindOf({ payload: { line: '' } }), null);
  assert.equal(lineKindOf({ payload: { line: 3 } }), null);
  assert.equal(lineKindOf({ payload: {} }), null);
  assert.equal(lineKindOf({}), null);
  assert.equal(lineKindOf(null), null);
});

test('线级开关，没带 line（旧缺省）→ 线行看自己、和角色开的对话看角色的线行：关了 → 静音；普通对话永不静音；对话不存在 / 别人的不静音；旧键 conversationId 照认', () => {
  const rows = {
    conversations: {
      line_secretary_u1: { id: 'line_secretary_u1', kind: 'line', role_id: 'secretary', notify: false },
      line_coach_u1:     { id: 'line_coach_u1', kind: 'line', role_id: 'coach' },                 // 缺省开（没存 false）
      main_u1:           { id: 'main_u1', kind: 'line', is_main: true, notify: false },
      chat_1:            { id: 'chat_1', kind: 'chat', notify: false },                            // 普通对话不是线：就算带着 notify:false 也不算
      chat_role:         { id: 'chat_role', role_id: 'secretary' },                               // 和角色开的对话（kind 缺省）
    },
    // 按方法调用：这里故意用 this，验证 isLineMuted 不把方法解构出来
    getConversation(id, userId) { return userId === 'u1' ? (this.conversations[id] ?? null) : null; },
    findRoleLine(userId, roleId) { return this.conversations[`line_${roleId}_${userId}`] ?? null; },
  };
  const ntf = (payload) => ({ category: 'task', payload });
  assert.equal(isLineMuted(ntf({ conversation_id: 'line_secretary_u1' }), 'u1', rows), true);
  assert.equal(isLineMuted(ntf({ conversation_id: 'line_coach_u1' }), 'u1', rows), false);
  assert.equal(isLineMuted(ntf({ conversation_id: 'main_u1' }), 'u1', rows), true);
  assert.equal(isLineMuted(ntf({ conversation_id: 'chat_1' }), 'u1', rows), false);
  assert.equal(isLineMuted(ntf({ conversation_id: 'nope' }), 'u1', rows), false);
  assert.equal(isLineMuted(ntf({ conversation_id: 'line_secretary_u1' }), 'u2', rows), false);
  // 和角色开的对话（有 role_id、自己不是线行也不是主线）、没带 line：按旧树 isRoleConversation 的缺省看**角色的线行**（旧测试 role-lines-records ⑤，
  // 换装闸 11-03 钉回）——秘书的线行关了 → 静音；发通知的模块写明 line:'role' 结果一样
  assert.equal(isLineMuted(ntf({ conversation_id: 'chat_role' }), 'u1', rows), true);
  // 09-23 之前委托结果写的旧键 conversationId（静默时段里顺延的那批还带着它）
  assert.equal(isLineMuted(ntf({ conversationId: 'line_secretary_u1' }), 'u1', rows), true);
  assert.equal(isLineMuted(ntf({ conversation_id: 'line_coach_u1', conversationId: 'line_secretary_u1' }), 'u1', rows), false); // 契约键优先
  // 没指向对话 / id 不是字符串 / 没有取行方法 → 不静音、不抛
  assert.equal(isLineMuted(ntf({}), 'u1', rows), false);
  assert.equal(isLineMuted(ntf(undefined), 'u1', rows), false);
  assert.equal(isLineMuted(ntf({ conversation_id: 7 }), 'u1', rows), false);
  assert.equal(isLineMuted(ntf({ conversation_id: '' }), 'u1', rows), false);
  assert.equal(isLineMuted(ntf({ conversation_id: 'line_secretary_u1' }), 'u1', {}), false);
  assert.equal(isLineMuted(ntf({ conversation_id: 'line_secretary_u1' }), 'u1', null), false);
  assert.equal(isLineMuted(null, 'u1', rows), false);
});

test("线级开关，line:'role' → 开关住在角色的线行上：按 payload.role_id 查，没带就按对话行上的 role_id；线行开着 / 查不到不静音", () => {
  const rows = {
    lines: { secretary: { kind: 'line', role_id: 'secretary', notify: false }, coach: { kind: 'line', role_id: 'coach', notify: true } },
    getConversation(id) { return id === 'chat_role' ? { id, role_id: 'secretary' } : null; },
    findRoleLine(userId, roleId) { return this.lines[roleId] ?? null; },
  };
  const ntf = (payload) => ({ category: 'task', payload });
  assert.equal(isLineMuted(ntf({ conversation_id: 'chat_role', line: 'role' }), 'u1', rows), true);                     // role_id 取自对话行
  assert.equal(isLineMuted(ntf({ conversation_id: 'chat_role', line: 'role', role_id: 'coach' }), 'u1', rows), false);  // 载荷点名的优先
  assert.equal(isLineMuted(ntf({ conversation_id: 'chat_role', line: 'role', role_id: 'secretary' }), 'u1', rows), true);
  assert.equal(isLineMuted(ntf({ conversation_id: 'gone', line: 'role', role_id: 'secretary' }), 'u1', rows), true);    // 对话删了，线行还在
  assert.equal(isLineMuted(ntf({ conversation_id: 'gone', line: 'role' }), 'u1', rows), false);                         // 谁的线都不知道
  assert.equal(isLineMuted(ntf({ conversation_id: 'chat_role', conversation_line: 'role' }), 'u1', rows), true);        // 旧键同义
  assert.equal(isLineMuted(ntf({ conversation_id: 'chat_role', line: 'main' }), 'u1', rows), false);                    // 不是 role → 看对话行自己
  assert.equal(isLineMuted(ntf({ conversation_id: 'chat_role', line: 'chat' }), 'u1', rows), false);
  // 引擎没有 findRoleLine → 不静音、不抛
  assert.equal(isLineMuted(ntf({ conversation_id: 'chat_role', line: 'role' }), 'u1', { getConversation: rows.getConversation }), false);
});

test('serializeNotification：带分组、read 由 read_at 派生、缺省值、字段顺序', () => {
  assert.equal(serializeNotification(null), null);
  assert.equal(serializeNotification(undefined), null);
  const s = serializeNotification({ id: 'n1', category: 'task', type: 'task_remind', title: '到点了', body: 'b', read_at: '2026-07-14T00:00:00Z', created_at: 'c', user_id: 'u1', push_status: 'sent' });
  assert.equal(s.group, 'needs_you');
  assert.equal(s.read, true);
  assert.deepEqual(s.payload, {});
  assert.equal(s.feedback, null);
  assert.equal(s.snoozed_until, null);
  assert.equal(s.sensitive, false);
  assert.equal(s.expires_at, null);
  assert.equal('user_id' in s, false);                                                 // 行上的内部字段不出站
  assert.equal('push_status' in s, false);
  const a = serializeNotification({ id: 'n2', type: 'daily_plan', payload: { route: '/brief' }, sensitive: 1, feedback: 'dismissed', snoozed_until: 's', expires_at: 'e' });
  assert.equal(a.group, 'activity');
  assert.equal(a.read, false);
  assert.equal(a.sensitive, true);
  assert.deepEqual(a.payload, { route: '/brief' });
  assert.equal(a.feedback, 'dismissed');
  assert.deepEqual(Object.keys(s), ['id', 'category', 'type', 'group', 'title', 'body', 'payload', 'read', 'feedback', 'snoozed_until', 'sensitive', 'created_at', 'expires_at']);
});
