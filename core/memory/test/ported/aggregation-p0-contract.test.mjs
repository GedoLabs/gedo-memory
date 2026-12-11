// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 归集 P0 契约地基。
 *
 * 这批代码本身还不同步任何东西，但它定型了三件将来改起来很贵的事，所以先把它们钉死：
 *
 *   ① **secret-box 未配主密钥就拒绝启用**，不从 JWT_SECRET 静默派生。静默降级的后果是
 *      「密钥其实等于 JWT 密钥，而没有任何人知道」——出事那天连范围都圈不出来。
 *   ② **`auth_box` / `cursor` 绝不出路由**。凭据泄漏是一次性的、不可撤回的。
 *   ③ **归集渠道的东西不进对外分身**，且不受 AI 排除开关控制：那里泄漏的往往是
 *      第三方的信息，不是用户能替别人同意的事。
 *
 * 外加删号覆盖：留着等于删号后盘上还躺着用户邮箱凭据的密文。
 *
 * Run: npx vitest run test/ported/aggregation-p0-contract.test.mjs
 *
 * 同步连接归 connect——要连接 id 的几条经本文件的 seedConnection / dropConnection 直接种进假端口 syncConnections（旧的
 * store.createSyncConnection / deleteSyncConnection）。不搬的：「secret-box」里装盒开盒、主密钥校验、改字节、换密钥、版本前缀
 * 六条，连带去掉只给 seal 用的
 * SECRETS_MASTER_KEY 存取；「sync_connections 集合」整块（建连接的缺省用途与状态、redactSyncConnection 出路由、删号带走连接、
 * 跨用户读不到，都是 connect 的连接行与路由语义）。
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Store, ported } from '../helpers/ported-host.mjs';
import {
  createSource, normalizeOrigin, isIngestedSource, findSourceByExternalId,
  SOURCE_CHANNELS,
} from '../../src/memory/source-store.mjs';
import { filterPublicMemories, isIngestedOrigin } from '../../src/memory/persona-fence.mjs';

const store = Store();
let user;

/** 同步连接归 connect：直接种进假端口（旧 store.createSyncConnection / deleteSyncConnection）。 */
const seedConnection = (userId, fields) => ported.ports.syncConnections.create(userId, fields);
const dropConnection = (userId, id) => ported.ports.syncConnections.remove(userId, id, 'keep_archive');

beforeAll(() => {
  user = store.createUser({ email: `agg-${Math.random().toString(36).slice(2, 8)}@example.com` });
});

afterAll(() => {
  store.wipeUser(user.id);
});

describe('origin.channel 契约（§3.2）', () => {
  it('认不出的 channel 落回 manual —— 拼错的 Sync 不能绕过围栏', () => {
    expect(normalizeOrigin({ channel: 'Sync' }).channel).toBe('manual');
    expect(normalizeOrigin({ channel: 'sync' }).channel).toBe('sync');
    expect(normalizeOrigin(undefined).channel).toBe('manual');
    // 'gedo' = Gedo 自己写的交付物（G5）。它**不在** INGESTED_CHANNELS 里：
    // 那组是「从外部持续同步进来的」，围栏按它判定；本地生成的产物不该混进去。
    // 'chat' = 用户在聊天里发的附件（⟨09-07 D5⟩），同理不在围栏内——它是用户
    // 自己动手发的，与 manual 同性质，而不是「别人写的东西同步进来了」。
    // 'gmp' = 从一个记忆包导进来的（⟨09-12 E8⟩）。同样不在围栏内：是用户自己
    // 把包传进来的，与 manual 同性质。单列是因为它另有两条待遇（Q13/Q14）——
    // 自动收下上限按包内会话数放宽、不计档案字节。
    expect(SOURCE_CHANNELS).toEqual(['manual', 'chat', 'sync', 'collector', 'forward', 'gedo', 'gmp']);
    expect(isIngestedSource({ origin: { channel: 'gedo' } })).toBe(false);
    expect(isIngestedSource({ origin: { channel: 'chat' } })).toBe(false);
    expect(isIngestedSource({ origin: { channel: 'gmp' } })).toBe(false);
  });

  it('external 稳定 ID 是去重锚：同一封邮件同步两次找得回第一条', () => {
    const conn = seedConnection(user.id, { provider: 'imap', label: 'x' });
    const src = createSource(user.id, {
      type: 'text',
      title: 'a mail',
      origin: {
        channel: 'sync',
        connection_id: conn.id,
        external: { kind: 'email', id: '<msg-1@example.com>', account: 'a@b.c' },
      },
    });
    expect(isIngestedSource(src)).toBe(true);
    const found = findSourceByExternalId(user.id, conn.id, '<msg-1@example.com>');
    expect(found?.id).toBe(src.id);
    // 别的连接下的同一个 external.id 不算同一条。
    expect(findSourceByExternalId(user.id, 'other-conn', '<msg-1@example.com>')).toBeNull();
    dropConnection(user.id, conn.id);
  });
});

describe('对外分身围栏（§2.3 红线）', () => {
  it('归集渠道的记忆一条都不进公开面，手动的照常进', () => {
    const conn = seedConnection(user.id, { provider: 'imap', label: 'x' });
    const ingested = createSource(user.id, {
      type: 'text',
      title: 'from mailbox',
      origin: { channel: 'sync', connection_id: conn.id, external: { kind: 'email', id: '<m2@example.com>' } },
    });
    const manual = createSource(user.id, { type: 'text', title: 'typed by hand', origin: { channel: 'manual' } });

    const kept = filterPublicMemories(user.id, [
      { id: 'a', source_id: ingested.id, text: 'secret from a mail' },
      { id: 'b', source_id: manual.id, text: 'user typed this' },
      { id: 'c', text: 'no source at all' },
    ]);
    expect(kept.map(k => k.id)).toEqual(['b', 'c']);
    dropConnection(user.id, conn.id);
  });

  it('条目自带的 origin 也算数（还没落成来源的候选）', () => {
    expect(isIngestedOrigin({ channel: 'forward' })).toBe(true);
    expect(isIngestedOrigin({ channel: 'manual' })).toBe(false);
    const kept = filterPublicMemories(user.id, [
      { id: 'x', origin: { channel: 'collector' } },
      { id: 'y', origin: { channel: 'manual' } },
    ]);
    expect(kept.map(k => k.id)).toEqual(['y']);
  });

  it('围栏不看 ai_excluded —— 它是产品对一整类的承诺，不给逐条开关', () => {
    const conn = seedConnection(user.id, { provider: 'imap', label: 'x' });
    const src = createSource(user.id, {
      type: 'text', title: 'm', origin: { channel: 'sync', connection_id: conn.id },
    });
    const kept = filterPublicMemories(user.id, [{ id: 'z', source_id: src.id, ai_excluded: false }]);
    expect(kept).toEqual([]);
    dropConnection(user.id, conn.id);
  });

  it('回链到一个查不到的来源 → 剔除（查不到出处 ≠ 安全）', () => {
    const kept = filterPublicMemories(user.id, [
      { id: 'ghost', source_id: 'src_does_not_exist' },
      { id: 'plain', text: '对话里直接说的，本来就没有来源' },
    ]);
    expect(kept.map(k => k.id)).toEqual(['plain']);
  });
});
