// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「Gedo 动过的」每一处：动了什么、当时看到了什么、还退不退得了。
 *
 * 只拼存着的，不调模型：当时看到了什么，念的是留着的那句原话；没留的就说查不到。你自己改的不在这里。
 *   recorded 记下一条 · card 记到图鉴的一张卡上 · filed 按字眼归到哪一面 · merged 夜里把写得一样的并成一条
 *   replaced 有条新的、旧的收起来 · portrait 整理画像改了一处 · dated 照正文里的说法补了日子
 * 已经退回去的、那条已经不在了的不再列；后来又改过的还列着，退不了（can_back: false）。
 * 退掉 recorded 就是删掉那条记忆，没有撤销凭据（deletes: true）：和删一条记忆一样，界面等 30 秒再发。别的都撤得回来。
 * 旧的那张账（GET /v1/me/gedo-changes，商店里的 App 在用）不动，各读各的。
 */
import { dayKeyOf } from '../../../kernel/platform/index.mjs';
import { accountTimezone } from '../../src/lib/timezone.mjs';
import { listChanges } from '../../src/memory/change-log.mjs';
import { DIMENSION_KEYWORDS } from '../../src/memory/dimension-classifier.mjs';
import { canonicalFactKey, entityFactValue } from '../../src/memory/entity-relation.mjs';
import { reviveReplaced, undoCaptureMaterialised } from '../../src/memory/inbox.service.mjs';
import { tokenizeForSearch } from '../../src/memory/memory-file.service.mjs';
import { undoOrganize } from '../../src/memory/organize.service.mjs';
import { hotEntries, isRestorableProfileField, listProfileSnapshots, restoreProfileField } from '../../src/memory/profile-guard.mjs';
import { langKey } from '../proposals.mjs';
import { candidateText } from '../waiting.mjs';
import { isFictional } from './apply.mjs';
import { fail } from './undo.mjs';

/** 你自己交进来的一整份（.gmp、别家的记忆清单、存量迁移），不算 Gedo 自己记的。 */
const HANDED_IN = ['gmp_import', 'memories_list', 'legacy_import'];
const MAX_QUOTES = 3;

const brief = (s, n = 60) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const same = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

/** 八个方面、画像几处叫什么，和两端页面上写的是同一个词。 */
const SAY = {
  zh: {
    dims: { health: '健康', career: '事业', family: '家庭', finance: '财务', growth: '学习', social: '社交', hobby: '兴趣', self_realization: '自我' },
    fields: { name: '称呼', profession: '角色 / 职业', north_star: '北极星愿景', preferred_tone: '沟通偏好', traits: '个人特质', top_priorities: '在意的', non_negotiables: '底线' },
    join: '、', quotes: (list) => list.map((x) => `「${x}」`).join(''),
    recorded: (x) => `记下：${x}`, filed: (x, dims) => `「${x}」归到了${dims}`, dated: (x, date) => `「${x}」补上了日子：${date}`,
    merged: (n, x) => `${n === 2 ? '两' : `${n} `}条说的是同一回事，并成了一条：${x}`, replaced: (x) => `有条新的，旧的收起来了：${x}`,
    portrait: (name, was, now) => `${name}：${was && now ? `${was} → ${now}` : now || `去掉了${was}`}`,
    unknown: '查不到当时看到了什么。', saw: (q) => `当时看到的是这句：${q}`, sawIn: (q) => `当时看到的是资料里的这句：${q}`, says: (q) => `里面写着${q}。`,
    alike: (n) => `这${n === 2 ? '两' : ` ${n} `}条写的是一样的。`, newer: (now, was) => `新的说的是${now}，和旧的${was}对不上，以新的为准。`,
    read: (n, q) => `那次读了你新记下的 ${n} 条，${q ? `和这一处最近的是${q}。` : '查不到是哪一条让它改的。'}`,
  },
  en: {
    dims: { health: 'Health', career: 'Career', family: 'Family', finance: 'Finance', growth: 'Learning', social: 'Social', hobby: 'Hobbies', self_realization: 'Self' },
    fields: { name: 'Name', profession: 'Role / profession', north_star: 'North star vision', preferred_tone: 'Tone', traits: 'Traits', top_priorities: 'Values', non_negotiables: 'Limits' },
    join: ', ', quotes: (list) => list.map((x) => `“${x}”`).join(', '),
    recorded: (x) => `Saved: ${x}`, filed: (x, dims) => `Filed “${x}” under ${dims}`, dated: (x, date) => `Added a date to “${x}”: ${date}`,
    merged: (n, x) => `${n === 2 ? 'Two' : n} memories said the same thing and are now one: ${x}`, replaced: (x) => `There is a newer one, so the old one was put away: ${x}`,
    portrait: (name, was, now) => `${name}: ${was && now ? `${was} → ${now}` : now || `removed ${was}`}`,
    unknown: 'There is no record of what this was based on.', saw: (q) => `This was based on ${q}`, sawIn: (q) => `This was based on a line in a document: ${q}`, says: (q) => `It says ${q}.`,
    alike: (n) => `${n === 2 ? 'Both' : `All ${n}`} say the same thing.`, newer: (now, was) => `The newer one says ${now}, which doesn’t match ${was}, so the newer one counts.`,
    read: (n, q) => `That time Gedo read ${n} new ${n === 1 ? 'memory' : 'memories'}. ${q ? `The closest to this: ${q}.` : 'There is no record of which one led to this.'}`,
  },
  ja: {
    dims: { health: '健康', career: '仕事', family: '家族', finance: 'お金', growth: '学び', social: '人間関係', hobby: '趣味', self_realization: '自己' },
    fields: { name: '呼び方', profession: '役割 / 職業', north_star: '北極星ビジョン', preferred_tone: '話し方の好み', traits: '特性', top_priorities: '価値観', non_negotiables: '譲れない' },
    join: '、', quotes: (list) => list.map((x) => `「${x}」`).join(''),
    recorded: (x) => `記録しました：${x}`, filed: (x, dims) => `「${x}」を${dims}に分類しました`, dated: (x, date) => `「${x}」に日付を付けました：${date}`,
    merged: (n, x) => `同じことを言っている ${n} 件を 1 件にまとめました：${x}`, replaced: (x) => `新しい記憶があるので、古いほうはしまいました：${x}`,
    portrait: (name, was, now) => `${name}：${was && now ? `${was} → ${now}` : now || `${was}を外しました`}`,
    unknown: 'もとになった記録が見つかりません。', saw: (q) => `もとになったのはこの一文です：${q}`, sawIn: (q) => `もとになったのは資料のこの一文です：${q}`, says: (q) => `${q}と書かれています。`,
    alike: (n) => `${n} 件とも同じ内容です。`, newer: (now, was) => `新しいほうは${now}で、古いほうの${was}と合わないため、新しいほうを採りました。`,
    read: (n, q) => `そのとき読んだ新しい記憶は ${n} 件です。${q ? `いちばん近いのは${q}です。` : 'どれがもとになったかは記録がありません。'}`,
  },
};

/** 补上的日子怎么说：到日、到月、到年各说到那一级；说到季节、年代的照正文里的说法。 */
function dateText({ value, precision, label, end }, lang) {
  if (!['day', 'month', 'year'].includes(precision)) return label || value;
  const [y, m, d] = value.split('-').map(Number);
  const text = lang === 'en'
    ? new Date(Date.UTC(y, (m || 1) - 1, d || 1)).toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', ...(m ? { month: 'long' } : {}), ...(d ? { day: 'numeric' } : {}) })
    : `${y} 年${m ? ` ${m} 月` : ''}${d ? ` ${d} 日` : ''}`;
  return end ? `${text} – ${dateText(end, lang)}` : text;
}

/** @param {{ store: object, memory: object }} deps */
export function createChanges({ store, memory }) {
  /**
   * 证据里的那句原话：你说的，还是资料里的。不是你在对话里说的（资料、别家 AI 带来的）另标 outside：
   * 那是别人写的字，交给模型时要包定界。source_id＝出自哪份资料：
   * 这一页是给本人看的，那份不发给模型时照样念；对话里读的那一份在 chat-actions/lane-6b.mjs 换掉。
   */
  const saw = (w, evidence) => {
    const e = (evidence || []).find((x) => x?.excerpt);
    if (!e) return { why: w.unknown };
    const why = w[['chunk', 'source'].includes(e.kind) ? 'sawIn' : 'saw'](w.quotes([brief(e.excerpt, 120)]));
    return { why, ...(e.kind === 'turn' && e.turn_id ? {} : { outside: true }), ...(e.source_id ? { source_id: e.source_id } : {}) };
  };
  const undone = (user, c) => store.updateCapture(user.id, c.id, { status: 'undone', decided_at: new Date().toISOString() });
  /** 一条改口收起来的旧的放回来；新的那条不再算是改掉了它们的——删一条会连同它改掉的旧版本一起删。 */
  function putOldBack(user, c, ep) {
    reviveReplaced(user.id, c);
    const old = (c.supersede_targets || []).map((t) => t?.id);
    memory.setEpisodeFlag(user.id, ep.id, { supersedes: (ep.supersedes || []).filter((id) => !old.includes(id)) }, { actor: 'user' });
  }

  // 每一种回几行：给出去的几格，加 rows（退之前要抄底的）和 back（怎么退；call＝叫页面上手动点的那条路由，seen＝这一批的）
  const KINDS = {
    recorded: ({ w, changes, episodes, captureOf }) => changes
      .filter((ev) => ev.op === 'create' && ev.actor !== 'user' && !HANDED_IN.includes(ev.origin) && episodes.has(ev.episode_id))
      .map((ev) => {
        const ep = episodes.get(ev.episode_id);
        const c = captureOf.get(ep.id);
        return {
          id: `r.${ep.id}`, kind: 'recorded', at: ev.at, text: w.recorded(brief(ep.content_raw)), ...saw(w, ep.evidence?.length ? ep.evidence : c?.evidence),
          episode_id: ep.id, deletes: true, can_back: ep.status !== 'superseded', episodes: [ep], rows: [],
          async back(user, call) {
            if (c?.intent === 'correction') putOldBack(user, c, ep); // 不然新旧两条都不在了
            await call('DELETE', '/v1/me/episodes/:id', { id: ep.id });
          },
        };
      }),

    card: ({ userId, w, lang, captures }) => captures.filter((c) => c.kind === 'entity_fact' && c.status === 'saved').flatMap((c) => {
      const { entity_id, k, v, prev } = c.payload || {};
      const card = entity_id && store.getEntity(userId, entity_id);
      const [now, was] = [card ? entityFactValue(card, canonicalFactKey(k)) : null, prev ?? null];
      if (!card || now === was) return [];
      return [{
        id: `c.${c.id}`, kind: 'card', at: c.decided_at || c.created_at, ...saw(w, c.evidence),
        text: w.recorded(brief(candidateText({ kind: c.kind, entity_name: card.name, fact_key: k, fact_value: v }, null, lang))),
        entity_id, can_back: now === String(v).trim(), hidden: card.ai_excluded, rows: [['entity', entity_id], ['capture', c.id]],
        async back(user) { await undoCaptureMaterialised(user, c); undone(user, c); },
      }];
    }),

    filed: ({ w, changes, episodes, tip }) => changes.filter((ev) => ev.op === 'create' && ev.actor === 'user' && ev.filed).flatMap((ev) => {
      const [first, ep] = [episodes.get(ev.episode_id), tip(ev.episode_id)];
      if (!ep || !same(ep.dimensions || [], ev.filed)) return [];
      const text = [...(first.tags || []), first.content_raw].join(' ').toLowerCase();
      const words = ev.filed.flatMap((d) => DIMENSION_KEYWORDS[d].filter((k) => text.includes(k)));
      return [{
        id: `f.${first.id}`, kind: 'filed', at: ev.at, text: w.filed(brief(ep.content_raw), ev.filed.map((d) => w.dims[d]).join(w.join)),
        why: words.length ? w.says(w.quotes(words)) : w.unknown, episode_id: ep.id, dimensions: ev.filed, can_back: true, episodes: [ep], rows: [['episode', ep.id]],
        back: (user) => memory.setEpisodeFlag(user.id, ep.id, { dimensions: [] }, { actor: 'user' }),
      }];
    }),

    merged: ({ w, captures, episodes }) => captures.filter((c) => c.kind === 'organize_merge' && c.status === 'saved' && c.payload?.auto).flatMap((c) => {
      const keep = episodes.get(c.payload.keep?.id);
      const drops = (c.payload.drops || []).map((d) => episodes.get(d.id)).filter((d) => d && d.superseded_by === keep?.id);
      if (!keep || !drops.length) return [];
      const n = drops.length + 1;
      return [{
        id: `m.${c.id}`, kind: 'merged', at: c.decided_at || c.created_at, text: w.merged(n, brief(keep.content_raw)), why: w.alike(n), episode_id: keep.id,
        can_back: keep.status !== 'superseded', episodes: [keep], rows: [['capture', c.id], ...[keep, ...drops].map((ep) => ['episode', ep.id])],
        back(user) { undoOrganize(user.id, c); undone(user, c); },
      }];
    }),

    replaced: ({ w, captures, episodes }) => captures.filter((c) => c.kind === 'memory' && c.status === 'saved' && c.intent === 'correction').flatMap((c) => {
      const ep = episodes.get(c.episode_id);
      const old = (c.supersede_targets || []).map((t) => episodes.get(t?.id)).filter((x) => x && x.superseded_by === ep?.id);
      if (!ep || !old.length) return [];
      return [{
        id: `s.${c.id}`, kind: 'replaced', at: c.decided_at || c.created_at, text: w.replaced(brief(ep.content_raw)),
        was: old.map((x) => brief(x.content_raw, 200)), now: [brief(ep.content_raw, 200)], episode_id: ep.id,
        why: w.newer(w.quotes([brief(ep.content_raw)]), w.quotes(old.map((x) => brief(x.content_raw)))),
        can_back: ep.status !== 'superseded', episodes: [ep, ...old], rows: [ep, ...old].map((x) => ['episode', x.id]),
        back: (user) => putOldBack(user, c, ep),
      }];
    }),

    portrait({ userId, w, episodes }) {
      const snaps = listProfileSnapshots(userId);
      const [current, ...entries] = [memory.getProfile(userId), ...snaps.map((s) => s.profile)].map((p) => hotEntries(p));
      const at = (map, field) => [...(map.get(field) ?? [])];
      return snaps.flatMap((s, i) => {
        if (s.reason === 'user_restore') return [];
        const next = entries[i + 1] ?? current;
        const fields = s.now ? Object.keys(s.now) : [...new Set([...entries[i].keys(), ...next.keys()])];
        // 那时候读的是哪一版就念哪一版；忘掉的、标了「不让 AI 提起」的早不在这份记录里（memory-file.service.mjs 的 dropFromReads）
        const read = (s.read || []).map((id) => episodes.get(id)).filter((ep) => ep && !isFictional(ep));
        return fields.filter(isRestorableProfileField).flatMap((field) => {
          const [was, now, cur] = [at(entries[i], field), s.now?.[field] ?? at(next, field), at(current, field)];
          if (same(was, now) || same(was, cur)) return [];
          const about = tokenizeForSearch([...was.filter((x) => !now.includes(x)), ...now.filter((x) => !was.includes(x))].join(' '));
          const near = read.map((ep) => ({ ep, score: [...tokenizeForSearch(ep.content_raw)].filter((t) => about.has(t)).length }))
            .filter((x) => x.score).sort((a, b) => b.score - a.score).slice(0, MAX_QUOTES).map((x) => ({ episode_id: x.ep.id, text: brief(x.ep.content_raw, 40) }));
          const [, dim] = /^semantic_memory\.dimensions\.(\w+)\.summary$/.exec(field) || [];
          const say = (list) => list.map((x) => brief(x, 80)).join(w.join);
          return [{
            id: `p.${s.at}.${field}`, kind: 'portrait', at: s.at, field, was: was.map((x) => brief(x, 200)), now: now.map((x) => brief(x, 200)),
            text: w.portrait(dim ? w.dims[dim] : w.fields[field.split('.').at(-1)], say(was), say(now)),
            why: read.length ? w.read(read.length, near.length ? w.quotes(near.map((x) => x.text)) : '') : w.unknown, ...(near.length ? { near } : {}),
            can_back: same(now, cur), rows: [['profile', '']],
            back(user, _call, seen) {
              // 同一批里别的一笔可能刚改过这一格；一批只拍动手之前的一张快照
              if (!same(at(hotEntries(memory.getProfile(user.id)), field), cur) || !restoreProfileField(user.id, { at: s.at, field }, { snap: !seen.snapped })) throw fail('changed', 409);
              seen.snapped = true;
            },
          }];
        });
      });
    },

    dated: ({ userId, w, lang, tip }) => (memory.getProfile(userId).semantic_memory?.life?.backfill_runs || [])
      .flatMap((run) => run.items.flatMap((it) => {
        const ep = tip(it.id);
        const et = ep?.event_time;
        // when＝那一晚补上的日子；你后来定过的不再是 guessed
        if (!et?.guessed || et.value !== it.when) return [];
        return [{
          id: `d.${it.id}`, kind: 'dated', at: run.at, text: w.dated(brief(ep.content_raw), dateText(et, lang)), why: et.label ? w.says(w.quotes([et.label])) : w.unknown,
          episode_id: ep.id, can_back: true, episodes: [ep], rows: [['episode', ep.id]],
          back: (user) => memory.setEpisodeFlag(user.id, ep.id, { event_time: null }, { actor: 'user', op: 'organize_undo', runId: run.run_id }),
        }];
      })),
  };

  /** 全部几处，新的在前。 */
  function collect(userId) {
    const settings = store.getSettings(userId);
    const [lang, timezone] = [langKey(settings?.language), accountTimezone(settings)];
    const episodes = new Map(memory.listEpisodes(userId, { limit: 100000, includeExcluded: true, includeSuperseded: true }).map((e) => [e.id, e]));
    const captures = store.listCaptures(userId, { limit: 100000, maxAgeDays: 36500 });
    /** 这条现在的那一版：改过正文的，顺着往后找。 */
    const tip = (id) => { let ep = episodes.get(id); for (let i = 0; i < 32 && ep?.superseded_by && episodes.has(ep.superseded_by); i += 1) ep = episodes.get(ep.superseded_by); return ep; };
    const ctx = { userId, lang, w: SAY[lang], episodes, captures, captureOf: new Map(captures.map((c) => [c.episode_id, c])), changes: listChanges(userId, { limit: 100000 }), tip };
    return Object.values(KINDS).flatMap((of) => of(ctx)).filter((x) => !(x.episodes || []).some(isFictional))
      .map(({ episodes: about = [], hidden, ...x }) => ({ ...x, day: dayKeyOf(x.at, timezone), ...(hidden || about.some((ep) => ep.ai_excluded || tip(ep.id).ai_excluded) ? { ai_excluded: true } : {}) }))
      .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  }

  // seen＝一批里只算一次的：单子（items）、这一批已经要退的是哪几格（taken）、快照拍过没有（snapped）
  return {
    /** 给出去的样子：怎么退留在里面。 */
    list: (userId, seen = {}) => (seen.items ??= collect(userId)).map(({ rows, back, ...x }) => x),
    /** 能退的那一处；没有抛 404，后来又改过、这一批里已经退过这一格的抛 409。 */
    open(userId, id, seen) {
      const x = (seen.items ??= collect(userId)).find((c) => c.id === id);
      if (!x) throw fail('not_found', 404);
      seen.taken ??= new Set();
      if (!x.can_back || seen.taken.has(x.field ?? id)) throw fail('changed', 409);
      seen.taken.add(x.field ?? id);
      return x;
    },
  };
}
