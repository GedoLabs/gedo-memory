// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Autobiography Engine (PHASE_2026-08 §2.3).
 *
 * Builds a whole-life, chronological narrative over episodes ordered by their
 * `event_time` (when the event happened) — distinct from the 7/30/90-day
 * growth narratives. Chapters are cut by life era (decade-ish buckets) so the
 * story reads top-to-bottom as "how I got here".
 *
 * Rule-based backbone always works (no LLM); an optional Claude pass rewrites
 * each chapter into flowing prose ("strong model, low frequency"). Result is
 * cached at data/memories/{userId}/narrative/autobiography.json.
 */

import { getMemoryStore } from '../store/index.mjs';
import { getLLMRouter } from '../../llm/router.mjs';
import { Store } from '../../lib/store.mjs';
import { outputLanguageDirective } from '../../lib/language.mjs';

const memStore = getMemoryStore();
const store = Store();

// Resolve an episode's sortable year + ms from event_time, falling back to created_at.
function resolveYear(ep) {
  const et = ep.event_time;
  if (et && et.value) {
    const m = String(et.value).match(/^(\d{4})/);
    if (m) {
      const year = Number(m[1]);
      // Derive an approximate ms for stable intra-year ordering.
      const mm = String(et.value).match(/^\d{4}-(\d{2})/);
      const ms = Date.UTC(year, mm ? Number(mm[1]) - 1 : 6, 1);
      return { year, ms, fuzzy: et.approximate !== false && et.precision !== 'day' };
    }
  }
  if (et && !et.value && et.label) {
    // Label-only fuzzy time ("大学时期") — no concrete year; sort last.
    return { year: null, ms: Number.POSITIVE_INFINITY, fuzzy: true, label: et.label };
  }
  const created = ep.created_at ? new Date(ep.created_at) : null;
  if (created && !Number.isNaN(created.getTime())) {
    return { year: created.getUTCFullYear(), ms: created.getTime(), fuzzy: false, record: true };
  }
  return { year: null, ms: Number.POSITIVE_INFINITY, fuzzy: true };
}

// Group into era chapters. Concrete years bucket by 5-year spans so a life reads
// as a handful of chapters; label-only/fuzzy items collect into a final chapter.
export function chapterKeyFor(year) {
  if (year == null) return 'era';
  const start = Math.floor(year / 5) * 5;
  return String(start);
}

function gather(userId) {
  const all = (() => { try { return memStore.listEpisodes(userId, { limit: 5000 }) || []; } catch { return []; } })();
  // Owner autobiography includes everything the owner can see; skip ai_excluded
  // only for privacy parity is unnecessary here (it's the owner's own story),
  // but we DO drop rows with neither content nor time.
  const enriched = all
    .filter((e) => e && (e.content_raw || '').trim())
    .map((e) => ({ ep: e, pos: resolveYear(e) }));
  enriched.sort((a, b) => a.pos.ms - b.pos.ms);
  return enriched;
}

function buildRuleDoc(userId, enriched) {
  const profile = (() => { try { return memStore.getProfile(userId) || {}; } catch { return {}; } })();
  const name = profile?.core_identity?.name || null;

  // 按时期分章（MEMORY_LIFE_REDESIGN_2026-11 §3.9，11-24）：有住处时期就一个时期一章（确认的优先、草稿也算），
  // 落不进任何时期的年份照旧按五年一格；没有时期就全按五年一格。
  const periods = (() => {
    try {
      return (memStore.listPeriods(userId)?.periods || [])
        .filter((p) => p.kind === 'residence')
        .map((p) => ({ key: `p:${p.id}`, label: p.label, from: Number(p.start.value.slice(0, 4)), to: p.end ? Number(p.end.value.slice(0, 4)) : null }))
        .sort((x, y) => x.from - y.from);
    } catch { return []; }
  })();
  const periodOf = (year) => (year == null ? null : periods.find((p) => year >= p.from && (p.to == null || year < p.to)) || null);
  const buckets = new Map();
  for (const item of enriched) {
    const p = periodOf(item.pos.year);
    const key = p ? p.key : chapterKeyFor(item.pos.year);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(item);
  }
  const periodByKey = new Map(periods.map((p) => [p.key, p]));
  const startOfKey = (k) => (periodByKey.has(k) ? periodByKey.get(k).from : Number(k));

  const keys = [...buckets.keys()].sort((a, b) => {
    if (a === 'era') return 1;
    if (b === 'era') return -1;
    return startOfKey(a) - startOfKey(b);
  });

  const chapters = keys.map((key) => {
    const items = buckets.get(key);
    const years = items.map((i) => i.pos.year).filter((y) => y != null);
    const minY = years.length ? Math.min(...years) : null;
    const maxY = years.length ? Math.max(...years) : null;
    const period = key === 'era'
      ? null
      : (minY === maxY ? String(minY) : `${minY}–${maxY}`);
    const title = key === 'era' ? '更早 / 模糊时期' : (periodByKey.get(key)?.label || period || '');
    // Rule body: chronological bullets of the memories in this era.
    const lines = items.slice(0, 40).map((i) => {
      const when = i.pos.label ? `（${i.pos.label}）` : '';
      return `· ${(i.ep.content_raw || '').slice(0, 140)}${when}`;
    });
    return { title, period, body: lines.join('\n') };
  });

  return {
    chapters,
    generated_at: new Date().toISOString(),
    source: 'rules',
    method: 'rule',
    episode_count: enriched.length,
    subject: name,
    empty: enriched.length === 0,
  };
}

function buildPrompt(lang, name) {
  return `你是一位传记作家。基于给定的按时间排序的人生片段，写一部温和、真实、连贯的个人自传。
要求：
- 分章节输出（可沿用给定的时期分组），每章 title + 一段流畅的散文 body（2-5 句，忠于素材、不编造）。
- 第一人称${name ? `（主人公：${name}）` : ''}。
只输出 JSON：{"chapters":[{"title":"...","period":"YYYY 或 YYYY–YYYY 或 null","body":"..."}]}
${outputLanguageDirective(lang)}`;
}

async function refineWithLLM(userId, ruleDoc) {
  const router = getLLMRouter();
  if (!router?.isAvailable?.()) return null;
  const lang = (() => { try { return store.getSettings(userId)?.language; } catch { return undefined; } })();

  const payload = {
    subject: ruleDoc.subject || null,
    chapters: ruleDoc.chapters.map((c) => ({ title: c.title, period: c.period, points: c.body.split('\n').slice(0, 30) })),
  };
  const res = await router.chat([
    { role: 'system', content: buildPrompt(lang, ruleDoc.subject) },
    { role: 'user', content: JSON.stringify(payload) },
  ], { json: true, temperature: 0.6, maxTokens: 2200 });

  const text = res?.content || res || '';
  let parsed;
  try { parsed = typeof text === 'string' ? JSON.parse(text) : text; } catch { return null; }
  if (!parsed || !Array.isArray(parsed.chapters) || !parsed.chapters.length) return null;

  const chapters = parsed.chapters
    .filter((c) => c && (c.body || c.title))
    .slice(0, 24)
    .map((c) => ({
      title: String(c.title || '').slice(0, 120),
      period: c.period ? String(c.period).slice(0, 40) : null,
      body: String(c.body || '').slice(0, 1600),
    }));
  return chapters.length ? chapters : null;
}

/**
 * Generate + persist + return the autobiography.
 * @param {string} userId
 * @param {object} [opts] { useLLM=false }
 */
export async function generateAutobiography(userId, { useLLM = false } = {}) {
  const enriched = gather(userId);
  const doc = buildRuleDoc(userId, enriched);
  if (useLLM && !doc.empty) {
    const refined = await refineWithLLM(userId, doc).catch(() => null);
    if (refined) { doc.chapters = refined; doc.source = 'llm'; doc.method = 'llm'; }
  }
  memStore.saveAutobiography?.(userId, doc);
  return doc;
}

/** Return the cached autobiography, or null if never generated. */
export function getAutobiography(userId) {
  try { return memStore.getAutobiography?.(userId) ?? null; } catch { return null; }
}

export default { generateAutobiography, getAutobiography };
