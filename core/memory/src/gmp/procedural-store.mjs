// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Lightweight on-disk store for L5 procedural rules.
 *
 * memory-file.service.mjs already owns L1/L2/L4 files; we sit beside
 * it as `procedural.json` per user. When the `procedural_rules` table
 * lands in Phase 2, swap this for a DB-backed implementation without
 * changing callers.
 */

// 文件轨读写经密封垫片（lib/vault-fs.mjs，与 node:fs 同签名；不在登记表里的路径原样透传）
import fs from '../lib/vault-fs.mjs';
import path from 'node:path';
import { writeJsonAtomic } from '../lib/vault-fs.mjs';
import { GMP_SCHEMA_VERSION } from './schemas.mjs';
import { dataPath } from '../lib/data-dir.mjs';

const DATA_DIR = dataPath('memories');

function file(userId) {
  return path.join(DATA_DIR, userId, 'procedural.json');
}

function ensureDir(userId) {
  const dir = path.dirname(file(userId));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

export function getProcedural(userId) {
  const p = file(userId);
  if (!fs.existsSync(p)) {
    return { version: `${GMP_SCHEMA_VERSION}.0`, rules: [], preferences: {} };
  }
  try {
    const doc = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!doc.version) doc.version = `${GMP_SCHEMA_VERSION}.0`;
    if (!Array.isArray(doc.rules)) doc.rules = [];
    return doc;
  } catch {
    return { version: `${GMP_SCHEMA_VERSION}.0`, rules: [], preferences: {} };
  }
}

export function replaceProcedural(userId, doc) {
  ensureDir(userId);
  const out = {
    version: doc?.version || `${GMP_SCHEMA_VERSION}.0`,
    rules: Array.isArray(doc?.rules) ? doc.rules : [],
    preferences: doc?.preferences || {},
    // 做法（O4）把每条的原话记在这里（rule 本身的字段被 schema 钉死，additionalProperties:false）
    ...(doc?.extra && typeof doc.extra === 'object' ? { extra: doc.extra } : {}),
  };
  writeJsonAtomic(file(userId), out);
  return out;
}

export default { getProcedural, replaceProcedural };
