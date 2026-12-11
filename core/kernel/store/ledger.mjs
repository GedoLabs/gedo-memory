// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 账本集合（host.mjs 的 LEDGER_HANDLE：append 为主、按分区读、整分区重写或删）：每个分区一个 JSONL 文件，
 * 放在 DATA_DIR/ledgers/<集合>/<分区各段>.jsonl。分区 = manifest collections[name].partition 列出的字段按序组成的数组，
 * 第一段约定是持有者（ownerKey），删号按它整目录删。行上带 seq（分区内从 1 起）。
 *
 * **读写经密封门面的文件垫片**（vaultPort().seal.fs，11-15 内核第 2 轮）：off 时它就是 node:fs，行为不变；sovereignty 给
 * `ledgers/<集合>/**` 登记了文件轨（集合声明 seal: 'sealed' 的那些，组合根起动时交给 sovereignty）之后，追加 / 读回 / 重写的每一行按轨道封 / 开——不登记就是明文。
 * 删分区、列分区只碰文件名，仍用 node:fs。门面还没登记（裸测试）时退回 node:fs。
 *
 * 旧树里按人分片的 JSONL（usage_events、conversations、analytics）各有自己的目录布局；它们的切片换装时要么保留自己的文件代码、
 * 要么写一次性迁移把文件挪进这里——这里不认旧布局。json 与 pg 两种后端都用文件：账本本来就不进 store_documents。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './data-dir.mjs';
import { writeFileAtomic } from './fs-atomic.mjs';
import { vaultPort } from '../contract/vault-port.mjs';
import { LEDGER_DIR, LEDGER_EXT, encodeSegment as enc, decodeSegment as dec } from '../contract/ledger-layout.mjs';

/** 行内容的读写走密封垫片；门面没登记就是 node:fs（加内核自己的原子写）。每次现取：组合根起动时才登记真实现。 */
const io = () => {
  try { const s = vaultPort().seal.fs; if (s) return s; } catch { /* 还没登记 */ }
  return { existsSync: fs.existsSync, readFileSync: fs.readFileSync, appendFileSync: fs.appendFileSync, mkdirSync: fs.mkdirSync, writeFileAtomic };
};

// 布局（目录名、分区段编码）在合同里：sovereignty 的文件轨按同一份认路径
const ROOT = () => path.join(DATA_DIR, LEDGER_DIR);

function readRows(file) {
  const sfs = io();
  if (!sfs.existsSync(file)) return [];
  const out = [];
  for (const line of String(sfs.readFileSync(file, 'utf8')).split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* 半行（写到一半掉电）：跳过，不让整分区读不出来 */ }
  }
  return out;
}

function pruneEmptyDirs(dir, stopAt) {
  let d = dir;
  while (d.startsWith(stopAt) && d !== stopAt) {
    try { if (fs.readdirSync(d).length) break; fs.rmdirSync(d); } catch { break; }
    d = path.dirname(d);
  }
}

export function createLedger(name, spec) {
  const arity = Array.isArray(spec?.partition) ? spec.partition.length : 0;
  if (!arity) throw new Error(`store: ledger ${name} needs partition: [fields]`);
  const base = path.join(ROOT(), name);
  const fileOf = (partition) => {
    if (!Array.isArray(partition) || partition.length !== arity || partition.some((p) => p == null || p === '')) {
      throw new Error(`store: ledger ${name} partition must be [${spec.partition.join(', ')}]`);
    }
    return path.join(base, ...partition.map(enc)) + LEDGER_EXT;
  };
  return {
    append(partition, row) {
      const file = fileOf(partition);
      const sfs = io();
      sfs.mkdirSync(path.dirname(file), { recursive: true });
      const seq = readRows(file).length + 1;
      const r = { ...structuredClone(row), seq };
      sfs.appendFileSync(file, JSON.stringify(r) + '\n');
      return structuredClone(r);
    },
    read(partition, { after = 0, limit = Infinity } = {}) {
      return readRows(fileOf(partition)).filter((r) => r.seq > after).slice(0, limit);
    },
    rewrite(partition, fn) {
      const file = fileOf(partition);
      const next = fn(readRows(file));
      if (!Array.isArray(next)) throw new Error(`store: ledger ${name} rewrite must return an array`);
      const rows = next.map((r, i) => ({ ...structuredClone(r), seq: i + 1 }));
      if (rows.length) { const sfs = io(); sfs.mkdirSync(path.dirname(file), { recursive: true }); (sfs.writeFileAtomic ?? writeFileAtomic)(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n'); }
      else { fs.rmSync(file, { force: true }); pruneEmptyDirs(path.dirname(file), base); }
      return rows.map((r) => structuredClone(r));
    },
    dropPartition(partition) {
      const file = fileOf(partition);
      const had = fs.existsSync(file);
      fs.rmSync(file, { force: true });
      pruneEmptyDirs(path.dirname(file), base);
      return had;
    },
    /** 这个持有者（第一段）的全部分区。 */
    listPartitions(ownerId) {
      const out = [];
      const head = path.join(base, enc(ownerId));
      if (arity === 1) { if (fs.existsSync(head + '.jsonl')) out.push([String(ownerId)]); return out; }
      const walk = (dir, parts) => {
        let names = [];
        try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const d of names) {
          if (d.isDirectory()) walk(path.join(dir, d.name), [...parts, dec(d.name)]);
          else if (d.name.endsWith('.jsonl')) out.push([String(ownerId), ...parts, dec(d.name.slice(0, -'.jsonl'.length))]);
        }
      };
      walk(head, []);
      return out.filter((p) => p.length === arity).sort((a, b) => a.join('\u0000').localeCompare(b.join('\u0000')));
    },
  };
}
