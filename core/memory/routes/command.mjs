// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「说一句就改」：记忆那几页的输入框说一句话，听懂了、改掉、撤得回去。
 *
 *   GET  /v1/memory/command         这个人能不能用、今天还剩几次
 *   POST /v1/memory/command         预览：一句话 → 打算怎么改（不落库；规则在 ../ops/say/preview.mjs）
 *   POST /v1/memory/command/apply   照着一批改法做；撤销也走这一条（../ops/say/apply.mjs）
 *   GET  /v1/memory/changes         Gedo 动过的每一处：当时看到了什么、还退不退得了（../ops/say/changes.mjs）
 *
 * 只给本人用：都要登录，外部 AI 的令牌进不来。旧树没有对应的路由（回 503）。
 * 谁能用、一天几次、等多久，和待办那边的同一件事一样，名单也是同一份。
 */
import { accountTimezone } from '../src/lib/timezone.mjs';
import { normalizeLang } from '../src/lib/language.mjs';
import { inRollout } from '../src/lib/rollout.mjs';
import { aiSharingDeclined } from '../src/lib/ai-consent.mjs';
import { getLLMRouter } from '../src/llm/router.mjs';
import { createRoutes as memoryRoutes } from '../src/domains/memory/routes.mjs';
import { dayKeyOf, daysBetween, runtimeEnv, shiftDay } from '../../kernel/platform/index.mjs';
import { createApply, isDay, MAX_OPS } from '../ops/say/apply.mjs';
import { createChanges } from '../ops/say/changes.mjs';
import { createPreview } from '../ops/say/preview.mjs';
import { createMeRoutes } from './me.mjs';

const MAX_TEXT = 300;
const DAILY_LIMIT = 100;
/** 一张单子最多收几条的编号、前面说过没存的最多带几句。 */
const MAX_IDS = 500;
const MAX_BEFORE = 10;
/** Gedo 动过的：没说从哪天起就看这么多天，一次最多给几处。 */
const CHANGE_DAYS = 30;
const MAX_CHANGES = 200;

/** 进程里数着：每人每天最多预览几次，日子一换从头数。 */
function createCounter(limit) {
  let day = ''; let counts = new Map();
  const of = (userId) => {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== day) { day = today; counts = new Map(); }
    return counts.get(userId) ?? 0;
  };
  return { left: (userId) => Math.max(0, limit - of(userId)), take(userId) { const n = of(userId); if (n >= limit) return false; counts.set(userId, n + 1); return true; } };
}

/** @param {import('./context.mjs').RouteContext} ctx */
export function createCommandRoutes(ctx) {
  const { store, MemoryFileService, sendJson, readJsonBody, corsHeaders, sendInternalError } = ctx;
  // 手动改走的那几条路由，这里在进程里直接叫：规矩只有它们那一份
  const byHand = [...createMeRoutes(ctx), ...memoryRoutes(ctx)];
  const find = (method, path) => byHand.find((r) => r.method === method && r.path === path);
  const changes = createChanges({ store, memory: MemoryFileService });
  const { open, check, apply } = createApply({ store, memory: MemoryFileService, changes, find });
  const { pages, look, hear } = createPreview({ store, memory: MemoryFileService, changes, open, check });
  const counter = createCounter(DAILY_LIMIT);

  function usable(user) {
    const env = runtimeEnv();
    return (env.FEATURE_TASK_COMMAND === 'true' || inRollout(env.TASK_COMMAND_USERS, user)) && getLLMRouter().isAvailable() && !aiSharingDeclined(user.id);
  }

  const text = (v) => (typeof v === 'string' && v.trim() && v.trim().length <= MAX_TEXT ? v.trim() : null);
  const id = (v) => typeof v === 'string' && !!v.trim() && v.length <= 200;
  /** 他开着哪一页：五样里给一样，没给、给多了、写得不对的是 null。 */
  function pageIn(body) {
    const given = ['episode_id', 'entity_id', 'period_id', 'capture_ids', 'page'].filter((k) => body[k] != null);
    const [key] = given; const value = body[key];
    if (given.length !== 1) return null;
    if (key === 'page') return pages.includes(value) ? { key: value } : null;
    if (key === 'capture_ids') return Array.isArray(value) && value.length && value.length <= MAX_IDS && value.every(id) ? { key, value } : null;
    return id(value) ? { key, value } : null;
  }

  return [
    {
      method: 'GET', path: '/v1/memory/command', auth: 'user',
      handler: (req, res, { user }) => sendJson(res, 200, { enabled: usable(user), daily_limit: DAILY_LIMIT, remaining: counter.left(user.id) }, corsHeaders()),
    },
    {
      // { text, episode_id | entity_id | period_id | capture_ids | page, today?, before?: [前面说过、还没存的几句] }
      // → { kind: ops | needs | candidates | tell | create | ask | forget | unclear, ops?, confirm?, needs?, candidates?, tell?, missing?, add?, source, today }
      method: 'POST', path: '/v1/memory/command', auth: 'user',
      handler: async (req, res, { user }) => {
        const send = (status, body) => sendJson(res, status, body, corsHeaders());
        const body = await readJsonBody(req);
        if (!body || body.__parse_error) return send(400, { error: 'bad_json' });
        if (!usable(user)) return send(403, { error: 'not_enabled' });
        const [said, before] = [text(body.text), body.before ?? []];
        if (!said || !Array.isArray(before) || before.length > MAX_BEFORE || !before.every(text)) return send(400, { error: 'invalid_input', detail: 'text' });
        const at = pageIn(body);
        if (!at) return send(400, { error: 'invalid_input', detail: 'target' });
        try {
          const settings = store.getSettings(user.id);
          const timezone = accountTimezone(settings);
          const here = dayKeyOf(new Date(), timezone);
          // 手机上的今天和账号时区的差一天以内才信
          const today = body.today?.length === 10 && isDay(body.today) && Math.abs(daysBetween(here, body.today)) <= 1 ? body.today : here;
          const seen = look(user, at, { text: said, before: before.map(text), today, timezone, lang: normalizeLang(settings?.language) });
          // 标了「不让 AI 提起」的不送模型，也不算一次
          if (!seen.page.hidden && !counter.take(user.id)) return send(429, { error: 'rate_limited' });
          return send(200, { ...await hear(seen), today });
        } catch (e) {
          return e?.status ? send(e.status, { error: e.code }) : sendInternalError(res, e, 'memory.command');
        }
      },
    },
    {
      // 照着一批改法做（形状在 ../ops/say/apply.mjs 文件头）。有一处不对整批不做：400 invalid_op / 404 not_found / 409 changed，都带 index。
      // 回 { ok, applied, failed, done: [{ index, op, id, row }], undo: [op]|null }：undo 原样交回这里就是撤销。
      // 带 check: true 只核不做：能做回 { ok: true }，不能做回的和真做一样（对话里出确认卡之前先问一声）。
      // 不看灰度、不看模型开没开：做和撤都不调模型，说一句关了，点出来的改法和撤销也得做得成。
      method: 'POST', path: '/v1/memory/command/apply', auth: 'user',
      handler: async (req, res, { user }) => {
        const body = await readJsonBody(req);
        if (!body || body.__parse_error) return sendJson(res, 400, { error: 'bad_json' }, corsHeaders());
        const ops = Array.isArray(body.ops) ? body.ops : [];
        if (!ops.length || ops.length > MAX_OPS) return sendJson(res, 400, { error: 'invalid_input', detail: 'ops' }, corsHeaders());
        try {
          if (body.check === true) { check(user.id, ops); return sendJson(res, 200, { ok: true }, corsHeaders()); }
          return sendJson(res, 200, await apply(user, ops, req), corsHeaders());
        } catch (e) {
          if (e?.status) return sendJson(res, e.status, { error: e.code, index: e.index }, corsHeaders());
          return sendInternalError(res, e, 'memory.command.apply');
        }
      },
    },
    {
      // ?since=YYYY-MM-DD（账号时区里的一天，算在内；不给是近 30 天）→ { since, total, items }，新的在前。
      // 退一处：把 { op: 'gedo.back', change_id: items[i].id } 交给上面那条；can_back 是 false 的退不了（后来又改过）。
      method: 'GET', path: '/v1/memory/changes', auth: 'user',
      handler(req, res, { u, user }) {
        const from = u.searchParams.get('since');
        if (from !== null && !(from.length === 10 && isDay(from))) return sendJson(res, 400, { error: 'invalid_input', detail: 'since' }, corsHeaders());
        const since = from ?? shiftDay(dayKeyOf(new Date(), accountTimezone(store.getSettings(user.id))), -CHANGE_DAYS);
        const items = changes.list(user.id).filter((x) => x.day >= since);
        return sendJson(res, 200, { since, total: items.length, items: items.slice(0, MAX_CHANGES) }, corsHeaders());
      },
    },
  ];
}
