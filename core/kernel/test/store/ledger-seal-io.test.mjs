// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 账本的行内容读写经密封门面的文件垫片（store/ledger.mjs，内核第 2 轮）：登记了垫片，追加 / 读回 / 重写都经它；
 * 垫片按路径把行变了形（这里用一个只认 ledgers/secret/ 的假垫片，把每行反转来模拟「封」），盘上不是明文、读回是明文；
 * 门面没登记时退回 node:fs。删分区与列分区只碰文件名。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-ledger-seal-'));
process.env.GEDO_DATA_DIR = dir;
const { createLedger } = await import('../../store/ledger.mjs');
const { registerVaultPort, createOffVaultPort } = await import('../../contract/vault-port.mjs');
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const flip = (s) => String(s).split('\n').map((l) => (l ? [...l].reverse().join('') : l)).join('\n');
const tracked = (p) => String(p).includes(`${path.sep}ledgers${path.sep}secret${path.sep}`);

test('登记了垫片：账本经它读写；按轨道「封」过的行在盘上不是明文，读回是明文；重写同样经它；不在轨道上的账本原样', async () => {
  const off = await createOffVaultPort();
  const calls = [];
  const sealFs = {
    ...off.seal.fs,
    appendFileSync: (p, data) => { calls.push('append'); return fs.appendFileSync(p, tracked(p) ? flip(data) : data); },
    readFileSync: (p, enc) => { calls.push('read'); const raw = fs.readFileSync(p, enc); return tracked(p) ? flip(raw) : raw; },
    writeFileAtomic: (p, data) => { calls.push('rewrite'); return off.seal.fs.writeFileAtomic(p, tracked(p) ? flip(data) : data); },
  };
  registerVaultPort({ ...off, seal: { ...off.seal, fs: sealFs } }, { by: 'test' });

  const secret = createLedger('secret', { partition: ['user_id', 'conversation_id'] });
  secret.append(['u1', 'c1'], { role: 'user', content: '我的秘密' });
  secret.append(['u1', 'c1'], { role: 'assistant', content: '收到' });
  const file = path.join(dir, 'ledgers', 'secret', 'u1', 'c1.jsonl');
  assert.equal(fs.readFileSync(file, 'utf8').includes('我的秘密'), false, '盘上不是明文');
  assert.deepEqual(secret.read(['u1', 'c1']).map((r) => [r.seq, r.content]), [[1, '我的秘密'], [2, '收到']]);
  secret.rewrite(['u1', 'c1'], (rows) => rows.filter((r) => r.role === 'user'));
  assert.equal(fs.readFileSync(file, 'utf8').includes('我的秘密'), false, '重写之后盘上仍不是明文');
  assert.deepEqual(secret.read(['u1', 'c1']).map((r) => r.content), ['我的秘密']);
  assert.ok(calls.includes('append') && calls.includes('read') && calls.includes('rewrite'));

  const plain = createLedger('plain', { partition: ['user_id'] });
  plain.append(['u1'], { n: 1 });
  assert.match(fs.readFileSync(path.join(dir, 'ledgers', 'plain', 'u1.jsonl'), 'utf8'), /"n":1/);

  assert.deepEqual(secret.listPartitions('u1'), [['u1', 'c1']]);
  assert.equal(secret.dropPartition(['u1', 'c1']), true);
  assert.equal(fs.existsSync(file), false);
});
