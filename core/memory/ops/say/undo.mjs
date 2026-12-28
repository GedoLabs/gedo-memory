// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「说一句就改」的撤销。
 *
 * 动手之前把要动的几行抄一份，做完再看一眼，变了的那几格就是撤销要放回去的。撤的时候先看每一格还是不是改完的样子：
 * 有一处后来又改过就整份不撤，都对得上才放回原样——不重新算、不重新归一，和没动过一样。
 * 凭据留在内存里：每人最近 20 份、一天之内；服务重启就没了，那时候回 undo_expired。
 */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getCloudHook } from '../../src/lib/cloud-hooks.mjs';
import { deleteCapturedEpisode } from '../../src/memory/capture.mjs';
import * as EntitySummary from '../../src/memory/entity-summary.service.mjs';
import { putCapturesBack } from '../../src/memory/inbox.service.mjs';
import { episodeById, skillKey } from '../../src/memory/memory-file.service.mjs';
import { unhideRawSources } from '../../src/memory/raw-hidden.mjs';

const KEEP_PER_USER = 20;
const KEEP_MS = 24 * 3600 * 1000;
const KEEP_ALL = 5000;

export const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });

// Gedo 分身世界（只有云端有）的两声招呼：不等它、不让它抛
const tellWorlds = (hook, ...args) => { Promise.resolve().then(() => getCloudHook(hook)?.(...args)).catch((e) => console.error('[say] world hook failed:', e?.message || e)); };
/** 来路里的记忆、时期变了，重新对一遍范围。 */
export const worldAgain = (userId) => tellWorlds('worlds.retraceReconcile', userId);
/** 这几条记忆删了：世界里引用它们的段落要打码。 */
const redactInWorlds = (userId, ids) => tellWorlds('worlds.redactEpisodes', userId, ids);

/** 新加的一条后来有没有再改过，看这几格。 */
const OWN = ['content_raw', 'type', 'nature', 'tags', 'dimensions', 'entity_ids', 'event_time', 'life_event', 'plan_outcome', 'impact_score', 'ai_excluded', 'outside_ai_excluded', 'persona_audience', 'superseded_by'];
const pick = (row, keys) => (row ? Object.fromEntries(keys.map((k) => [k, row[k]])) : null);
/** 新加的一张卡后来有没有再改过，看内容；系统自己记的这几格不算。 */
const BY_SYSTEM = ['updated_at', 'ai_summary', 'ai_summary_meta', 'interaction_count', 'last_interaction'];
/** 每晚整理自己记的两格：这一条读过没有、写没写进画像。 */
const BY_NIGHT = ['consolidated', 'not_in_profile'];
/** 还是不是原来那一条，看哪一格。 */
const STILL = { capture: 'status', episode: 'superseded_by' };

const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/** a 变成 b，变了的是哪几格。depth＝往里看几层；at＝拿掉的那一项原来排第几。 */
function changesOf(a, b, depth, path = []) {
  if (isDeepStrictEqual(a, b)) return [];
  if (depth === 0 || !plain(a) || !plain(b)) return [{ path, was: a, now: b }];
  const keys = Object.keys(a);
  return [...new Set([...keys, ...Object.keys(b)])].filter((k) => path.length || k !== 'updated_at')
    .flatMap((k) => changesOf(a[k], b[k], depth - 1, [...path, k]).map((c) => (b[k] === undefined && c.path.length === path.length + 1 ? { ...c, at: keys.indexOf(k) } : c)));
}
const valueAt = (row, path) => path.reduce((o, k) => o?.[k], row);
function putAt(row, { path, was, at }) {
  const key = path.at(-1);
  const o = valueAt(row, path.slice(0, -1));
  if (was === undefined) { delete o[key]; return; }
  if (key in o || at === undefined) { o[key] = was; return; }
  const rows = Object.entries(o).toSpliced(at, 0, [key, was]);
  for (const k of Object.keys(o)) delete o[k];
  Object.assign(o, Object.fromEntries(rows));
}

// 画像里这几张清单按项比：一项归一项，加了甲再加乙，照样能只撤甲
const byKey = (list, key) => Object.fromEntries((Array.isArray(list) ? list : []).map((x) => [key(x), x]));
function eachList(profile, fn) {
  const sm = profile.semantic_memory;
  sm.life ??= {};
  sm.life.periods = fn(sm.life.periods, (p) => p.id);
  sm.life.dismissed_drafts = fn(sm.life.dismissed_drafts, String);
  sm.own_skills = fn(sm.own_skills, (s) => skillKey(s.label));
  for (const d of Object.values(sm.dimensions || {})) if (d) d.skills = fn(d.skills, skillKey);
  return profile;
}
/** 一张卡上的几样事实也是一样归一样；同名的两条各算各的，次序照旧。 */
function byFact(card) {
  const nth = new Map();
  const key = ({ k }) => { nth.set(k, (nth.get(k) ?? 0) + 1); return `${k} ${nth.get(k)}`; };
  return card && { ...card, facts: byKey(card.facts, key) };
}
/** 基础事实一格归一格，和清单同理：头一回填的时候连装它们的盒子都还没有，先摆好；放回去的时候，空的收走。 */
function basicsBox(profile) {
  const b = (profile.core_identity.basics ??= {});
  b.confirmed_at ??= {};
  b.source ??= {};
  return profile;
}
function dropEmptyBasics(profile) {
  const b = profile.core_identity.basics;
  for (const k of ['confirmed_at', 'source']) if (!Object.keys(b[k]).length) delete b[k];
  if (Object.keys(b).every((k) => k === 'updated_at')) delete profile.core_identity.basics;
  return profile;
}
/** 「哪天动过」那一格跟着最后一次走：后来动过旁边的，它就变了，不算这一处又改过。 */
const isStamp = (c) => c.path?.at(-1) === 'updated_at';

export function createUndo({ store, memory }) {
  const kept = new Map(); // 凭据 → { userId, at, cells }

  const READ = {
    episode: episodeById,
    entity: (userId, id) => byFact(store.getEntity(userId, id)),
    capture: (userId, id) => store.getCapture(userId, id),
    profile: (userId) => basicsBox(eachList(memory.getProfile(userId), byKey)),
  };
  const before = (cells) => Object.fromEntries(cells.map((c) => [c.path[0], c.was]));
  const WRITE = {
    episode(userId, id, cells) {
      const { outside_ai_excluded: closed, ...rest } = before(cells);
      memory.setEpisodeFlag(userId, id, { put_back: rest }, { actor: 'user' });
      // 给不给外面的 AI 看，走页面上那条路：画像这中间可能照着写过一遍，由那条路去补
      if (cells.some((c) => c.path[0] === 'outside_ai_excluded')) memory.setEpisodeFlag(userId, id, { outside_ai_excluded: closed === true }, { actor: 'user' });
      const cards = cells.filter((c) => c.path[0] === 'entity_ids').flatMap((c) => [...(c.was || []), ...(c.now || [])]);
      for (const card of cards) EntitySummary.markDirty(userId, card);
    },
    entity(userId, id, cells) {
      const card = READ.entity(userId, id);
      for (const c of cells) putAt(card, c);
      card.facts = Object.values(card.facts);
      store.upsertEntity(userId, { id, ...pick(card, cells.map((c) => c.path[0])) });
      EntitySummary.markDirty(userId, id);
    },
    capture: (userId, id, cells) => store.updateCapture(userId, id, before(cells)),
    profile(userId, _id, cells) {
      const p = READ.profile(userId);
      for (const c of cells) if (!isStamp(c) || valueAt(p, c.path) === c.now) putAt(p, c);
      memory.replaceProfile(userId, dropEmptyBasics(eachList(p, (rows) => Object.values(rows))), { actor: 'user' });
    },
  };
  // 整条新加的、整条没要的：撤回去不是放回几格，是把那一条收走或放回来
  const WHOLE = {
    new_episode: {
      read: (userId, id) => pick(episodeById(userId, id), OWN),
      write(user, id) {
        // 改字留下的新一版连着原来那一版：删它会把「哪一晚读过」和当初那句原话一起带走，而回来的那一版还要用
        memory.setEpisodeFlag(user.id, id, { put_back: { supersedes: [] } }, { actor: 'user' });
        deleteCapturedEpisode({ store, userId: user.id, episodeId: id });
        unhideRawSources(user.id, id, { onlyReason: null });
        redactInWorlds(user.id, [id]);
      },
    },
    new_entity: {
      read(userId, id) {
        const card = store.getEntity(userId, id);
        return card && pick(card, Object.keys(card).filter((k) => !BY_SYSTEM.includes(k)));
      },
      write(user, id) { store.deleteEntity(user.id, id); tellWorlds('worlds.redactSources', user.id, [{ kind: 'entity', id }]); },
    },
    dropped_capture: { read: (userId, id) => store.getCapture(userId, id)?.status ?? null, write: (user, id) => putCapturesBack(user, [id]) },
  };

  function cellsOf(userId, { kind, id, row }) {
    const now = structuredClone(READ[kind](userId, id));
    const cells = changesOf(row, now, kind === 'profile' ? Infinity : 1).filter((c) => kind !== 'episode' || !BY_NIGHT.includes(c.path[0]))
      .flatMap((c) => (kind === 'entity' && c.path[0] === 'facts' ? changesOf(c.was, c.now, 1, c.path) : c));
    if (cells.every(isStamp)) return [];
    // 单子上的一条还在不在单子上、一条记忆还是不是这一版，也算一格：点过头了、改过字了，前面那次改动就撤不回去了
    const still = STILL[kind];
    if (still && isDeepStrictEqual(row[still], now[still])) cells.push({ path: [still], was: row[still], now: now[still] });
    return cells.map((c) => ({ kind, id, ...c }));
  }

  function keep(userId, cells) {
    const now = Date.now();
    const mine = [...kept.keys()].filter((token) => kept.get(token).userId === userId);
    for (const token of mine.slice(0, Math.max(0, mine.length + 1 - KEEP_PER_USER))) kept.delete(token);
    for (const [token, x] of kept) { if (kept.size < KEEP_ALL && now - x.at < KEEP_MS) break; kept.delete(token); }
    const token = randomUUID();
    kept.set(token, { userId, at: now, cells });
    return token;
  }

  return {
    /**
     * 开始一批。run：先把要动的 rows（[[哪一种, id]]）各抄一份（一批里只抄第一次），再做 fn；整条新加的、没要的经 also 报上来。
     * end：整批做完了，看哪几格变了，存一份；回 { cells, token }，什么都没动过 token 是 null。
     */
    begin(userId) {
      const was = new Map(); const whole = [];
      return {
        run(rows, fn) {
          for (const [kind, id] of rows) {
            const key = `${kind} ${id}`;
            if (!was.has(key)) was.set(key, { kind, id, row: structuredClone(READ[kind](userId, id)) });
          }
          return fn((kind, id) => whole.push({ kind, id }));
        },
        end() {
          const cells = [
            ...whole.map((c) => ({ ...c, now: WHOLE[c.kind].read(userId, c.id) })),
            ...[...was.values()].flatMap((x) => cellsOf(userId, x)),
          ];
          return { cells, token: cells.length ? keep(userId, cells) : null };
        },
      };
    },

    /** 撤得回去吗：回 null，或者为什么不行。 */
    problem(userId, token) {
      const x = kept.get(token);
      if (!x || x.userId !== userId || Date.now() - x.at >= KEEP_MS) return 'undo_expired';
      const rows = new Map();
      const now = ({ kind, id, path }) => {
        if (WHOLE[kind]) return WHOLE[kind].read(userId, id);
        const key = `${kind} ${id}`;
        if (!rows.has(key)) rows.set(key, structuredClone(READ[kind](userId, id)));
        const row = rows.get(key);
        return row ? valueAt(row, path) : NaN; // 整行都没了：和什么都对不上
      };
      return x.cells.every((c) => isStamp(c) || isDeepStrictEqual(now(c), c.now)) ? null : 'changed';
    },

    async undo(user, token) {
      const why = this.problem(user.id, token);
      if (why) throw fail(why, 409);
      const { cells } = kept.get(token);
      kept.delete(token);
      const rows = new Map(); const fresh = [];
      for (const c of cells) {
        if (c.kind === 'new_episode') { fresh.push(c); continue; }
        if (WHOLE[c.kind]) { await WHOLE[c.kind].write(user, c.id); continue; }
        const key = `${c.kind} ${c.id}`;
        rows.set(key, [...(rows.get(key) || []), c]);
      }
      for (const list of rows.values()) WRITE[list[0].kind](user.id, list[0].id, list);
      // 新的一版等旧的放回来了再收：它对外面的 AI 关着的话，先收走它，被它取代的那一版会跟着关上
      for (const c of fresh) await WHOLE.new_episode.write(user, c.id);
      if (cells.some((c) => ['episode', 'profile'].includes(c.kind))) worldAgain(user.id);
    },
  };
}
