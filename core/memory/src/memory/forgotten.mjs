// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 遗忘指纹。
 *
 * 删除是硬删——没有回收站，容灾备份也不是用户的恢复通道。但「删掉」解决不了一件事：
 * **后台会把它再抽出来**。用户下次又提到同一件事，抽取器照样产候选，于是他删一次、
 * 它回来一次。竞品在这里给了一个干净的答案（遗忘 = 指纹黑名单，同内容永不再生成），
 * 我们照做，但只在用户**显式勾选**时才写——默认删除仍然只是删除。
 *
 * 三条纪律：
 *   · **只存哈希不存正文**。它记的是「别再记这类内容」的意图，不是内容本身；
 *     存正文就等于把删掉的东西换个地方留着，那正是硬删承诺要排除的东西。
 *   · 与「跳过」严格分开。跳过（候选被 reject）7 天后允许重现——那是「这次不必」；
 *     遗忘是「以后都别」。两个词各管一件事，不互相解释（附录 A 术语）。
 *   · 落在 `data/memories/{uid}/` 内，账号硬删 / GMP 导出 / wipeUserMemory 三条既有
 *     路径天然覆盖，不用再补一处删除逻辑（K0 那次的教训）。
 */

import fs, { writeJsonAtomic } from '../lib/vault-fs.mjs';
import path from 'node:path';
import { dataPath } from '../lib/data-dir.mjs';
import { episodeFingerprint, legacyEpisodeFingerprint } from './types.mjs';
import * as Metrics from '../lib/metrics.mjs';

const DATA_DIR = dataPath('memories');
/** 上限：命中率随条数下降，无界增长只会让每次抽取都多扫一遍。满了淘汰最旧。 */
const MAX_ITEMS = 2000;

const filePath = (userId) => path.join(DATA_DIR, String(userId), 'forgotten.json');

// 整份封在语义层（lib/sealed-fields.mjs FILE_TRACKS）。钥匙不在时读会抛 423：**往上抛，不当成空名单**——
// 当成空名单再写回，就把真的名单盖掉了（vault-fs 底线 ② 也会拦，但别指望它）。
function read(userId) {
  try {
    const raw = fs.readFileSync(filePath(userId), 'utf8');
    const data = JSON.parse(raw);
    return Array.isArray(data?.items) ? data : { version: 1, items: [] };
  } catch (e) {
    if (e?.code === 'vault_locked' || e?.code === 'vault_open_failed') throw e;
    return { version: 1, items: [] };
  }
}

/** 这条内容的两种指纹：现在的（带密钥）与 10-26 以前的（FNV）——名单里两种都认。 */
const fingerprintsOf = (type, contentRaw) => [episodeFingerprint(type, contentRaw), legacyEpisodeFingerprint(type, contentRaw)];

function write(userId, data) {
  const dir = path.dirname(filePath(userId));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(filePath(userId), data);
}

/**
 * 记住「以后也别再记这个」。
 * @returns {boolean} 是否新增（已在名单里返回 false，幂等）
 */
export function forget(userId, { type, contentRaw }) {
  const [fp, legacy] = fingerprintsOf(type, contentRaw);
  const data = read(userId);
  const old = data.items.find((x) => x.fp === fp || x.fp === legacy);
  if (old) {
    if (old.fp !== fp) { old.fp = fp; write(userId, data); } // 老指纹就地换新
    return false;
  }
  data.items.push({ fp, type: type || null, hits: 0, created_at: new Date().toISOString() });
  if (data.items.length > MAX_ITEMS) data.items = data.items.slice(-MAX_ITEMS);
  write(userId, data);
  return true;
}

/**
 * 这条内容是不是被遗忘过？命中会**计数**——诊断面板要能回答「它替你挡了多少次」，
 * 否则这个功能是否真在工作只能靠猜。
 *
 * @returns {boolean}
 */
export function isForgotten(userId, { type, contentRaw }) {
  let data;
  try {
    data = read(userId);
  } catch (e) {
    // 名单封着、钥匙不在（自动路径本该先要到钥匙）：宁可这一条这次不记，也不让你说过「以后别记」的东西回来
    if (e?.code === 'vault_locked') { Metrics.incr('memory_forgotten_locked'); return true; }
    throw e;
  }
  if (!data.items.length) return false;
  const [fp, legacy] = fingerprintsOf(type, contentRaw);
  const hit = data.items.find((x) => x.fp === fp || x.fp === legacy);
  if (!hit) return false;
  hit.fp = fp; // 老指纹命中就换新：名单里的 FNV 越来越少
  hit.hits = (hit.hits || 0) + 1;
  hit.last_hit_at = new Date().toISOString();
  try { write(userId, data); } catch { /* 计数失败不该影响判定 */ }
  return true;
}

/** 撤销一条遗忘（用户改主意了）。 */
export function unforget(userId, { type, contentRaw }) {
  const fps = new Set(fingerprintsOf(type, contentRaw));
  const data = read(userId);
  const before = data.items.length;
  data.items = data.items.filter((x) => !fps.has(x.fp));
  if (data.items.length === before) return false;
  write(userId, data);
  return true;
}

/**
 * 遗忘表本身。
 *
 * 此前这张名单只对外露两个数（条数 + 累计拦截次数）。于是用户按下「以后也别再记
 * 这个」之后，**再也见不到自己按过什么** —— 既确认不了它真的记住了，也没有反悔的
 * 路。一个只进不出的黑名单，用户第二次就不敢按了。
 *
 * 交出去的仍然**只有指纹**（前 8 位够肉眼区分，全长留给删除用）。正文从来就没存过，
 * 这一点不因为要做界面而改：那正是硬删承诺要排除的东西。
 * 代价诚实说清：用户在界面上认不出「这条是哪件事」——只认得出「我在那天按过一次，
 * 它替我挡了 N 次」。要能认出内容就得存内容，那笔交易我们不做。
 */
export function listForgotten(userId) {
  const data = read(userId);
  // 新加的在前：最近按下的那条最可能是用户要找的
  return data.items.slice().reverse().map((x) => ({
    fp: x.fp,
    fp_short: String(x.fp || '').slice(0, 8),
    type: x.type || null,
    hits: x.hits || 0,
    created_at: x.created_at || null,
    last_hit_at: x.last_hit_at || null,
  }));
}

/**
 * 按指纹撤销一条（B5-1）。与 `unforget` 的区别只在入参：那个要拿正文现算指纹，
 * 而界面手里**只有指纹** —— 正文早就删了，这正是设计本身。
 * @returns {boolean} 是否删掉了一条
 */
export function unforgetByFingerprint(userId, fp) {
  const target = String(fp || '').trim();
  if (!target) return false;
  const data = read(userId);
  const before = data.items.length;
  data.items = data.items.filter((x) => x.fp !== target);
  if (data.items.length === before) return false;
  write(userId, data);
  return true;
}

/** 诊断面板用：条数与累计拦截次数。 */
export function forgottenStats(userId) {
  const data = read(userId);
  return {
    count: data.items.length,
    hits: data.items.reduce((n, x) => n + (x.hits || 0), 0),
  };
}

export default { forget, isForgotten, unforget, unforgetByFingerprint, listForgotten, forgottenStats };
