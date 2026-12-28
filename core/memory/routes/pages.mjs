// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 1.0「记忆」那几页要、以前给不出来的几样。只给本人看：都要登录，
 * 外部 AI 的令牌进不来。旧树没有对应的路由（回 503）；规则在 ../ops/ 下，一件事一个文件。
 */
import { accountTimezone } from '../src/lib/timezone.mjs';
import { normalizeLang } from '../src/lib/language.mjs';
import { isMemoryPaused } from '../src/memory/context-builder.mjs';
import { approveCaptureWithEdits } from '../src/memory/inbox.service.mjs';
import { dayKeyOf, parsePeriodKey } from '../../kernel/platform/index.mjs';
import { isOpen, nameOf, suggestPeople } from '../ops/card-suggestion.mjs';
import { createFind, GROUPS } from '../ops/find.mjs';
import { memoryMonth } from '../ops/month.mjs';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** @param {import('./context.mjs').RouteContext} ctx */
export function createPageRoutes(ctx) {
  const { store, MemoryFileService, sendJson, readJsonBody, corsHeaders, sendInternalError } = ctx;
  const find = createFind({ store, memory: MemoryFileService });
  /** 数字参数：没给、给错用缺省，给大了收到上限。 */
  const count = (raw, dflt, max) => { const n = Math.trunc(Number(raw)); return raw && n >= 0 ? Math.min(n, max) : dflt; };

  /** 建卡建议全部要，连很久以前定过的：「不用」过的不再提。天数给足，读一次不顺手把别的候选过期掉。 */
  const cardCaptures = (userId) => store.listCaptures(userId, { kind: 'entity_suggest', limit: 100000, maxAgeDays: 36500 });
  const people = (userId, captures) => suggestPeople({
    // 不让 AI 提起的、旧版本，缺省就不在里面
    episodes: MemoryFileService.listEpisodes(userId, { limit: 100000 }), captures, profile: MemoryFileService.getProfile(userId),
    cards: store.listEntities(userId), cardOf: (name) => store.matchEntityByName(userId, name), lang: normalizeLang(store.getSettings(userId)?.language),
  });

  return [
    {
      // 一句话把四类都找一遍：每类先给三条加总数，字面上有的在前；没取到的那类写在 failed 里
      method: 'GET', path: '/v1/memory/find', auth: 'user',
      handler: async (req, res, { u, user }) => {
        const p = (name) => (u.searchParams.get(name) || '').trim();
        const q = p('q').slice(0, 200);
        if (!q) return sendJson(res, 400, { error: 'q_required' }, corsHeaders());
        const only = p('only') ? p('only').split(',') : GROUPS;
        if (!only.every((id) => GROUPS.includes(id))) return sendJson(res, 400, { error: 'unknown_group' }, corsHeaders());
        const day = (name) => (DAY.test(p(name)) ? p(name) : undefined);
        try {
          return sendJson(res, 200, await find(user.id, {
            q, only, limit: count(p('limit'), 3, 50), offset: count(p('offset'), 0, 100000), wordsOnly: p('by') === 'word',
            dimension: p('dimension') || undefined, origin: p('origin') || undefined, sourceId: p('source_id') || undefined, from: day('from'), to: day('to'),
          }), corsHeaders());
        } catch (e) {
          return sendInternalError(res, e, 'memory.find');
        }
      },
    },
    {
      // 一个月记了几件、哪几天有、从哪天开始记的，和照数拼的一句；不给 month＝账号时区的这个月
      method: 'GET', path: '/v1/memory/month', auth: 'user',
      handler: async (req, res, { u, user }) => {
        const settings = store.getSettings(user.id);
        const timezone = accountTimezone(settings);
        const month = u.searchParams.get('month') || dayKeyOf(new Date(), timezone).slice(0, 7);
        if (parsePeriodKey(month)?.type !== 'monthly') return sendJson(res, 400, { error: 'bad_month' }, corsHeaders());
        try {
          const list = MemoryFileService.listEpisodes(user.id, { limit: 100000, includeExcluded: true, includeSuperseded: true });
          return sendJson(res, 200, memoryMonth(list, { month, timezone, lang: normalizeLang(settings?.language) }), corsHeaders());
        } catch (e) {
          return sendInternalError(res, e, 'memory.month');
        }
      },
    },
    {
      // 图鉴里还没有卡、近两个月提过好几回的人，至多一个；没有就什么键都不给。暂停记忆时不提
      method: 'GET', path: '/v1/memory/card-suggestion', auth: 'user',
      handler: async (req, res, { user }) => {
        try {
          const [top] = isMemoryPaused(user.id) ? [] : people(user.id, cardCaptures(user.id));
          return sendJson(res, 200, top ? { suggestion: { name: top.name, mentions: top.evidence_count, text: top.text } } : {}, corsHeaders());
        } catch (e) {
          return sendInternalError(res, e, 'memory.card-suggestion');
        }
      },
    },
    {
      // 立一张，或者「不用」（以后不再提）。和夜里的建卡建议是同一种候选，已经有这一条、还没定过的就定那一条
      // （过期不久的，再建一条会被当成重复的挡回来）；立错了走现成的 POST /v1/me/captures/:id/undo
      method: 'POST', path: '/v1/memory/card-suggestion', auth: 'user',
      handler: async (req, res, { user }) => {
        const { name, accept } = (await readJsonBody(req)) || {};
        if (typeof name !== 'string' || typeof accept !== 'boolean') return sendJson(res, 400, { error: 'name_and_accept_required' }, corsHeaders());
        const captures = cardCaptures(user.id);
        const person = people(user.id, captures).find((p) => p.name === name);
        // 没有这个人、刚在别处立了卡或定过了：不是还能提的
        if (!person) return sendJson(res, 409, { error: 'not_suggested' }, corsHeaders());
        const payload = { name, entity_type: 'person', content: person.text, evidence_count: person.evidence_count, episode_ids: person.episode_ids };
        const row = captures.find((c) => isOpen(c) && nameOf(c) === name) ?? store.createCapture(user.id, { kind: 'entity_suggest', source: 'consolidation', payload });
        try {
          const patch = accept ? await approveCaptureWithEdits(user, { ...row, payload: { ...row.payload, ...payload } }) : { status: 'rejected', decided_at: new Date().toISOString() };
          const decided = store.updateCapture(user.id, row.id, patch);
          return sendJson(res, 200, { capture_id: decided.id, ...(accept ? { entity_id: decided.payload.entity_id } : {}) }, corsHeaders());
        } catch (e) {
          return sendInternalError(res, e, 'memory.card-suggestion');
        }
      },
    },
  ];
}
