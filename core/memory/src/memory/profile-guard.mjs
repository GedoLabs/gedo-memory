// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 画像热层的写前快照 + 误删形状守卫。
 *
 * 夜间 / 每周巩固让模型改画像，写回用的是 updateProfile 的合并。模型偶尔会交回一份「瘦身版」：
 * 底线少了几条、特质只剩一个、整份画像缩成两三行——合并照单全收，第二天注入的就是一个
 * 更薄的你，而且没有人知道发生过什么（LifeOS issue #1761「12 条规则 48 小时流失」是同一件事）。
 *
 * 这里在写之前拍一张快照（环形保留 10 份），写之后比形状：
 *   · 骤缩（shrink）：原来 ≥ 3 条，写完剩不到 3 条，或一次删掉一半以上；
 *   · 侵蚀（erosion）：底线 / 当前最在意的事这两张清单，一次净少 ≥ 2 条。
 * 任一触发，**被删掉的那几处原样写回**，模型想改成的样子作为画像变更进待确认（conflicts.json →
 * 收件箱「记忆梳理」组，逐项裁决、不能整组收）。没被删的那部分更新照常生效。
 *
 * 只看「删」不看「改」：改一条措辞、加几条，都是巩固该做的事。
 */

// 文件轨读写经密封垫片（lib/vault-fs.mjs，与 node:fs 同签名；不在登记表里的路径原样透传）
import fs from '../lib/vault-fs.mjs';
import path from 'node:path';
import { dataPath } from '../lib/data-dir.mjs';
import { getProfile, updateProfile, replaceProfile, addConflict } from './memory-file.service.mjs';

const SNAP_MAX = 10;
const snapFile = (userId) => path.join(dataPath('memories'), String(userId), 'profile-snapshots.jsonl');

/** 热层里的「条目」：标量字段一条，清单字段每项一条。键是字段路径，值是去掉空白的字符串。 */
const SCALARS = [
  'core_identity.name', 'core_identity.profession', 'core_identity.north_star',
  'core_identity.communication.preferred_tone',
];
const LISTS = [
  'core_identity.traits', 'core_identity.values.top_priorities', 'core_identity.values.non_negotiables',
];
/** 侵蚀只看这两张：它们是你明说过的「在意什么、不接受什么」，少一条就是少一条原则。 */
const PROTECTED_LISTS = ['core_identity.values.top_priorities', 'core_identity.values.non_negotiables'];
const DIM_SUMMARY = (dim) => `semantic_memory.dimensions.${dim}.summary`;

function getPath(obj, p) {
  return p.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}

function setPath(obj, p, value) {
  const keys = p.split('.');
  let o = obj;
  for (const k of keys.slice(0, -1)) {
    if (!o[k] || typeof o[k] !== 'object') o[k] = {};
    o = o[k];
  }
  o[keys[keys.length - 1]] = value;
}

const str = (v) => (typeof v === 'string' ? v.trim() : (v == null ? '' : String(v).trim()));

/** @returns {Map<string, Set<string>>} 字段路径 → 该字段里非空的条目 */
export function hotEntries(profile) {
  const out = new Map();
  const add = (p, v) => {
    const s = str(v);
    if (!s) return;
    if (!out.has(p)) out.set(p, new Set());
    out.get(p).add(s);
  };
  for (const p of SCALARS) add(p, getPath(profile, p));
  for (const p of LISTS) {
    const list = getPath(profile, p);
    if (Array.isArray(list)) for (const v of list) add(p, typeof v === 'object' ? (v?.text ?? v?.name ?? JSON.stringify(v)) : v);
  }
  const dims = getPath(profile, 'semantic_memory.dimensions');
  if (dims && typeof dims === 'object') for (const d of Object.keys(dims)) add(DIM_SUMMARY(d), dims[d]?.summary);
  return out;
}

const countOf = (m) => [...m.values()].reduce((n, s) => n + s.size, 0);

/**
 * 比较写前写后。按**净条数**算：改一条措辞是「删一加一」，净数不变，不算删；
 * 清空一个标量、清单变短，才算删。
 * @returns {{ ok: boolean, reason?: 'shrink'|'erosion', fields: string[] }} fields＝净条数变少的字段（不 ok 时要写回的那些）
 */
export function shapeVerdict(before, after) {
  const b = hotEntries(before);
  const a = hotEntries(after);
  const fields = [];
  for (const [p, vals] of b) {
    if (vals.size > (a.get(p)?.size || 0)) fields.push(p);
  }
  const bCount = countOf(b);
  const aCount = countOf(a);
  if (bCount >= 3 && (aCount < 3 || bCount - aCount > bCount / 2)) return { ok: false, reason: 'shrink', fields };
  for (const p of PROTECTED_LISTS) {
    const net = (b.get(p)?.size || 0) - (a.get(p)?.size || 0);
    if (net >= 2) return { ok: false, reason: 'erosion', fields };
  }
  return { ok: true, fields: [] };
}

function snapshot(userId, profile, reason) {
  try {
    const file = snapFile(userId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let lines = [];
    try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { /* 第一份 */ }
    lines.push(JSON.stringify({ at: new Date().toISOString(), reason, profile }));
    fs.writeFileSync(file, `${lines.slice(-SNAP_MAX).join('\n')}\n`, 'utf8');
  } catch (e) {
    console.warn('[profile-guard] snapshot failed:', e?.message || e);
  }
}

/** 最近几份快照（新的在后）。给排查与将来的「回到某一版」用。 */
export function listProfileSnapshots(userId) {
  try {
    return fs.readFileSync(snapFile(userId), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

/** 画像里能被「恢复这一处」的字段：热层那几项（标量、清单、八维小结）——与快照比形状的口径一致。 */
export function isRestorableProfileField(field) {
  const f = String(field || '');
  return SCALARS.includes(f) || LISTS.includes(f) || /^semantic_memory\.dimensions\.[a-z_]+\.summary$/.test(f);
}

/**
 * 把画像的一处恢复成某份快照里的样子（NOWLEDGE R4「Gedo 自己动过什么」里的「恢复这一处」）。
 * 恢复前先给此刻拍一张快照（reason 'user_restore'），所以恢复本身也能再恢复回去。
 * @returns {boolean} 找不到那份快照 / 字段不在热层名单里就是 false，什么都不改
 */
export function restoreProfileField(userId, { at, field }) {
  if (!isRestorableProfileField(field)) return false;
  const snap = listProfileSnapshots(userId).find((x) => x.at === at);
  if (!snap?.profile) return false;
  const current = structuredClone(getProfile(userId));
  snapshot(userId, current, 'user_restore');
  setPath(current, field, structuredClone(getPath(snap.profile, field) ?? null));
  replaceProfile(userId, current);
  return true;
}

/**
 * 巩固写画像的唯一入口：快照 → 合并写 → 比形状 → 不对就把被删的几处写回、改动进待确认。
 * @returns {{ written: boolean, guarded?: { reason: string, fields: string[] } }}
 */
export function guardedProfileWrite(userId, patch, { source = 'consolidation' } = {}) {
  const before = structuredClone(getProfile(userId));
  snapshot(userId, before, source);
  updateProfile(userId, patch);
  const after = getProfile(userId);
  const verdict = shapeVerdict(before, after);
  if (verdict.ok) return { written: true };

  const restored = structuredClone(after);
  for (const p of verdict.fields) {
    const oldValue = getPath(before, p);
    const newValue = getPath(after, p);
    setPath(restored, p, structuredClone(oldValue));
    // 想改成的样子进待确认：收件箱「记忆梳理」组，旧值 → 新值，你收下才生效
    addConflict(userId, {
      field: p, old_value: oldValue ?? null, new_value: newValue ?? null,
      old_evidence: null, new_evidence: null,
    });
  }
  replaceProfile(userId, restored);
  console.warn(`[profile-guard] ${source}: ${verdict.reason} → kept ${verdict.fields.length} field(s), sent to review`);
  return { written: true, guarded: { reason: verdict.reason, fields: verdict.fields } };
}
