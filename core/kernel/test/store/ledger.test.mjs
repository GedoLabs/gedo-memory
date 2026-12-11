// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gedo-kernel-ledger-'));
process.env.GEDO_DATA_DIR = tmp;
const { createLedger } = await import('../../store/ledger.mjs');

test('账本：append 带 seq、read 的 after / limit、rewrite 重编号、dropPartition、listPartitions', () => {
  const l = createLedger('usage_events', { partition: ['user_id', 'billing_period'] });
  assert.throws(() => l.append(['u1'], { a: 1 }), /partition must be \[user_id, billing_period\]/);
  const r1 = l.append(['u1', '2026-11'], { credits: 1 });
  const r2 = l.append(['u1', '2026-11'], { credits: 2 });
  l.append(['u1', '2026-10'], { credits: 9 });
  l.append(['u2', '2026-11'], { credits: 5 });
  assert.equal(r1.seq, 1); assert.equal(r2.seq, 2);
  assert.deepEqual(l.read(['u1', '2026-11']).map((r) => r.credits), [1, 2]);
  assert.deepEqual(l.read(['u1', '2026-11'], { after: 1 }).map((r) => r.seq), [2]);
  assert.deepEqual(l.read(['u1', '2026-11'], { limit: 1 }).map((r) => r.seq), [1]);
  assert.deepEqual(l.read(['u3', '2026-11']), []);
  const rows = l.rewrite(['u1', '2026-11'], (all) => all.filter((r) => r.credits !== 1).concat([{ credits: 3 }]));
  assert.deepEqual(rows.map((r) => [r.seq, r.credits]), [[1, 2], [2, 3]]);
  assert.deepEqual(l.listPartitions('u1'), [['u1', '2026-10'], ['u1', '2026-11']]);
  assert.deepEqual(l.listPartitions('u2'), [['u2', '2026-11']]);
  assert.equal(l.dropPartition(['u1', '2026-10']), true);
  assert.equal(l.dropPartition(['u1', '2026-10']), false);
  assert.deepEqual(l.listPartitions('u1'), [['u1', '2026-11']]);
  assert.deepEqual(l.rewrite(['u1', '2026-11'], () => []), []);
  assert.deepEqual(l.listPartitions('u1'), [], '重写成空就删掉分区文件');
  assert.ok(!fs.existsSync(path.join(tmp, 'ledgers', 'usage_events', 'u1')), '空目录顺手删');
});

test('账本：一段分区（只按人）与奇怪的键值（含 / 与 .）', () => {
  const l = createLedger('notes', { partition: ['user_id'] });
  l.append(['a/b..c'], { t: 'x' });
  assert.deepEqual(l.listPartitions('a/b..c'), [['a/b..c']]);
  assert.deepEqual(l.read(['a/b..c']).map((r) => r.t), ['x']);
  assert.deepEqual(l.listPartitions('nobody'), []);
  assert.throws(() => l.append([''], {}), /partition/);
});
