// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 逐条 Markdown 导出 = Open Knowledge Format v0.2 目录。
 *
 * OKF（github.com/GoogleCloudPlatform/open-knowledge-format，Apache-2.0）本身就是「一目录 Markdown +
 * YAML frontmatter」：唯一必填 `type`，可选 `sources`（正文脚注按 id 逐条标出处）、`generated` / `verified`
 * （`human:` 开头的核验即「人工审过」档）、`status`（draft / stable / deprecated）。所以「逐条 Markdown」与
 * 「OKF」是同一件活——Obsidian / Outline 一类直接能读，认 OKF 的工具还能读出信任档。
 *
 * 与 `.gmp` 的分工：`.gmp` 能回导 Gedo、带对话原文；这一份给别的工具读，**规范里没有权限、没有签名**
 * （它自己说信任档「advisory, not access control」），我们也不假装有——权限在连接上，不在文件里。
 *
 * 映射：
 *   一条情节 → `memories/<类型>/<记下日期>-<id 前 8 位>.md`
 *     type: Memory；title / description 取正文开头；tags = 标签 ∪ 八维
 *     generated.by：你亲手写的 human:me，Gedo 抽取 / 自动收下的 gedo/<来路>；verified：你写的或你点过收下的才有 human:me
 *     status：provisional → draft，superseded / expired → deprecated（留着做历史，链接不断），其余 stable
 *     sources：每条证据一项（会话 gedo://conversation/<id>、资料 gedo://source/<id>），正文末尾脚注是原话
 *     扩展键（OKF 允许、要求消费方保留）：gedo_id / memory_type / event_time / recorded_at / authority / supersedes
 *   画像 → `profile.md`（type: Person Profile）
 *   根 `index.md` 带 `okf_version: "0.2"`，每个类型目录一份 index.md；`log.md` 记这次导出
 *
 * 缺省不含你标了「不让 AI 提起」的记忆（这类包常被喂给别的 AI）；`includeExcluded` 才带上，根索引写明各有几条。
 * 你只对外面的 AI 关上的（12-25）怎么都不含，连画像里可能带着它的几段（memory/closed-outside.mjs）。
 * 是快照：Gedo 里改了，这份不跟着变。
 */

import JSZip from 'jszip';
import yaml from 'js-yaml';
import { getMemoryStore } from '../memory/store/index.mjs';
import { pcpProfileToGmpIdentity, pcpProfileToGmpSemantic, pcpProfileToGmpLife } from './pcp-mapping.mjs';
import { closedFor, judgeClosed } from '../mcp/memory-reads.mjs';
import { NOTHING_CLOSED, closedCount, withoutClosedEvidence, withoutClosedInProfile, withoutClosedLife } from '../memory/closed-outside.mjs';

export const OKF_VERSION = '0.2';

const MemoryFileService = getMemoryStore();

const TYPE_DIR = {
  important_info: 'facts', personal_trait: 'traits', decision: 'decisions', relationship_event: 'people',
  key_event: 'events', milestone: 'milestones', failure_learning: 'lessons', date_reminder: 'dates',
};
const TYPE_TITLE = {
  facts: 'Facts', traits: 'Traits', decisions: 'Decisions', people: 'People', events: 'Events',
  milestones: 'Milestones', lessons: 'Lessons', dates: 'Dates', other: 'Other',
};

const iso = (v) => {
  const t = Date.parse(v || '');
  return Number.isFinite(t) ? new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z') : null;
};
const firstLine = (s, max) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  const cut = t.search(/[。！？]|[.!?](?=\s|$)/);
  const head = cut >= 0 ? t.slice(0, cut + 1) : t;
  return head.length > max ? `${head.slice(0, max)}…` : head;
};

/** 谁写的：authority → OKF actor（§7）。只有你亲手写的才是 human:。 */
function generatedBy(ep) {
  if (ep.authority === 'user_authored') return 'human:me';
  if (ep.authority === 'external' || ep.source === 'import' || ep.source_id) return 'gedo/import';
  if (ep.source === 'review' || ep.source === 'consolidation') return 'gedo/review';
  return 'gedo/chat';
}

function statusOf(ep) {
  if (ep.status === 'provisional') return 'draft';
  if (ep.status === 'superseded' || ep.status === 'expired') return 'deprecated';
  return 'stable';
}

function relPathOf(ep) {
  const dir = TYPE_DIR[ep.type] || 'other';
  const day = (iso(ep.created_at) || '0000-00-00').slice(0, 10);
  return `memories/${dir}/${day}-${String(ep.id).slice(0, 8)}.md`;
}

/** 一条情节 → 一份 OKF 概念文档。返回 { path, text, description }。 */
export function episodeToConcept(ep, { pathById = new Map() } = {}) {
  const evidence = (Array.isArray(ep.evidence) ? ep.evidence : []).filter((e) => e && (e.conversation_id || e.source_id || e.excerpt));
  const sources = evidence.map((e, i) => ({
    id: `s${i + 1}`,
    resource: e.conversation_id ? `gedo://conversation/${e.conversation_id}`
      : e.source_id ? `gedo://source/${e.source_id}${typeof e.chunk_i === 'number' ? `#chunk-${e.chunk_i}` : ''}`
        : 'gedo://memory-capture',
    title: e.conversation_id ? 'Conversation with Gedo' : e.source_id ? 'Imported source' : 'Captured note',
  }));
  const at = iso(ep.created_at);
  const tags = [...new Set([...(ep.tags || []), ...(ep.dimensions || [])].map(String).filter(Boolean))];
  const confirmed = ep.authority === 'user_authored' || ep.authority === 'user_confirmed';
  const supersedes = (ep.supersedes || []).map((id) => pathById.get(id)).filter(Boolean);
  const fm = {
    type: 'Memory',
    title: firstLine(ep.content_raw, 40) || 'Memory',
    description: firstLine(ep.content_raw, 120),
    ...(tags.length ? { tags } : {}),
    ...(sources.length ? { sources } : {}),
    ...(at ? { generated: { by: generatedBy(ep), at } } : {}),
    ...(confirmed && at ? { verified: { by: 'human:me', at } } : {}),
    status: statusOf(ep),
    // ── 扩展键（OKF §4.1：消费方必须保留、不得拒收）──
    gedo_id: ep.id,
    memory_type: ep.type || 'important_info',
    ...(ep.event_time && (ep.event_time.value || ep.event_time.label) ? { event_time: {
      ...(ep.event_time.value ? { value: ep.event_time.value } : {}),
      ...(ep.event_time.precision ? { precision: ep.event_time.precision === 'season' || ep.event_time.precision === 'term' ? 'month' : ep.event_time.precision } : {}),
      ...(ep.event_time.label ? { label: ep.event_time.label } : {}),
    } } : {}),
    ...(ep.event_time?.end?.value ? { event_end: ep.event_time.end.value } : {}),
    // 一生（MEMORY_LIFE_REDESIGN_2026-11 §6.3）：人生节点的种类 / 轻重 / 发生了没有 / 地点，计划后来做了没有
    ...(ep.life_event?.kind ? { life_event: {
      kind: ep.life_event.kind,
      ...(ep.life_event.level ? { level: ep.life_event.level } : {}),
      ...(ep.life_event.status ? { status: ep.life_event.status } : {}),
      ...(ep.life_event.subkind ? { subkind: ep.life_event.subkind } : {}),
      ...(ep.life_event.place && (ep.life_event.place.city || ep.life_event.place.name) ? { place: ep.life_event.place.city || ep.life_event.place.name } : {}),
    } } : {}),
    ...(ep.place && (ep.place.city || ep.place.name) && !ep.life_event?.place ? { place: ep.place.city || ep.place.name } : {}),
    ...(ep.plan_outcome === 'done' || ep.plan_outcome === 'missed' ? { plan_outcome: ep.plan_outcome } : {}),
    ...(at ? { recorded_at: at } : {}),
    ...(ep.authority ? { authority: ep.authority } : {}),
    ...(supersedes.length ? { supersedes: supersedes.map((p) => `/${p}`) } : {}),
    // 只在显式带上「不让 AI 提起」的那几条时才会出现：标出来，免得消费方当普通记忆用
    ...(ep.ai_excluded ? { gedo_ai_excluded: true } : {}),
  };
  const head = yaml.dump(fm, { lineWidth: -1, noRefs: true, quotingType: '"' }).trimEnd();
  const cites = sources.length ? sources.map((s) => `[^${s.id}]`).join('') : '';
  const notes = evidence.map((e, i) => `[^s${i + 1}]: ${String(e.excerpt || sources[i].title).replace(/\s+/g, ' ').trim().slice(0, 300)}`);
  const body = `${String(ep.content_raw || '').trim()}${cites}\n${notes.length ? `\n${notes.join('\n')}\n` : ''}`;
  return { path: relPathOf(ep), text: `---\n${head}\n---\n\n${body}`, description: fm.description };
}

/** 基础事实的一项写成一行字：地点取名字，家里人 / 兄弟姐妹写「名字 (关系)」，出生取值。 */
function basicText(v) {
  if (Array.isArray(v)) return v.map((x) => (x?.relation ? `${x.name} (${x.relation})` : x?.name || '')).filter(Boolean).join(', ');
  if (v && typeof v === 'object') return String(v.name || v.value || '');
  return String(v ?? '');
}

/**
 * 画像 → profile.md（只放热层：称呼、职业、北极星、在意 / 底线、特点、重要的人、基础事实、时期、八维小结）。
 * @param {{ at?: string, closed?: object, judge?: object }} [opts] closed / judge＝memory-reads closedFor 与 judgeClosed 的结果，关上过东西的才要
 */
export function profileToConcept(profile, { at, closed = NOTHING_CLOSED, judge = null } = {}) {
  const { identity: id, semantic: sem } = withoutClosedInProfile(
    { identity: pcpProfileToGmpIdentity(profile || {}), semantic: pcpProfileToGmpSemantic(profile || {}) }, closed, judge,
  );
  const fm = {
    type: 'Person Profile',
    title: id.name ? `Profile of ${id.name}` : 'Profile',
    description: 'Who this person is, as Gedo understands it: identity, values, people, and life-dimension summaries.',
    generated: { by: 'gedo/consolidation', at: iso(at) || iso(new Date().toISOString()) },
    status: 'stable',
  };
  const lines = [];
  const kv = (k, v) => { if (v) lines.push(`- **${k}**: ${v}`); };
  kv('Name', id.name); kv('Occupation', id.profession); kv('North star', id.north_star);
  kv('Values', (id.values?.top_priorities || []).join(', '));
  kv('Limits', (id.values?.non_negotiables || []).join(', '));
  kv('Traits', (id.traits || []).join(', '));
  kv('People', (id.key_relationships || []).map((r) => (r.role ? `${r.name} (${r.role})` : r.name)).join(', '));
  const dims = Object.entries(sem.dimensions || {}).filter(([, b]) => b?.summary);
  const dimLines = dims.map(([d, b]) => `- **${d}**: ${String(b.summary).replace(/\s+/g, ' ').trim()}`);
  // 一生（§6.3）：基础事实、确认过的时期与你分的几章——与 .gmp 的 life.json 同一份（pcpProfileToGmpLife）
  const life = withoutClosedLife(pcpProfileToGmpLife(profile || {}), profile?.semantic_memory?.life?.periods, closed, judge);
  const basicLines = life ? Object.entries(life.basics).filter(([k]) => k !== 'source').map(([k, v]) => `- **${k}**: ${basicText(v)}`).filter((l) => !l.endsWith(': ')) : [];
  const periodLines = life ? [...life.periods].sort((a, b) => String(b.start?.value).localeCompare(String(a.start?.value)))
    .map((p) => `- **${p.kind}**: ${p.label} (${p.start?.value || '?'}–${p.end?.value || 'now'})`) : [];
  const chapterLines = (life?.chapters || []).map((c, i) => `${i + 1}. ${c.name}${c.from || c.to ? ` (${c.from || '?'}–${c.to || 'now'})` : ''}`);
  const body = [`# ${fm.title}`, '', ...lines,
    ...(basicLines.length ? ['', '## Basic facts', '', ...basicLines] : []),
    ...(periodLines.length ? ['', '## Periods', '', ...periodLines] : []),
    ...(chapterLines.length ? ['', '## Chapters', '', ...chapterLines] : []),
    ...(dimLines.length ? ['', '## Life dimensions', '', ...dimLines] : []), ''].join('\n');
  return { path: 'profile.md', text: `---\n${yaml.dump(fm, { lineWidth: -1, noRefs: true }).trimEnd()}\n---\n\n${body}` };
}

/**
 * @param {string} userId
 * @param {{ includeExcluded?: boolean, now?: Date, tz?: string }} [opts]
 * @returns {Promise<{ buffer: Buffer, filename: string, stats: object }>}
 */
export async function buildOkfBundle(userId, { includeExcluded = false, now = new Date(), tz = 'UTC' } = {}) {
  const every = MemoryFileService.listEpisodes(userId, { limit: 1_000_000, includeExcluded: true, includeSuperseded: true }) || [];
  const closed = closedFor(userId);
  const all = every.filter((ep) => !closed.ids.has(ep.id));
  const excluded = all.filter((ep) => ep.ai_excluded);
  const episodes = includeExcluded ? all : all.filter((ep) => !ep.ai_excluded);
  const pathById = new Map(episodes.map((ep) => [ep.id, relPathOf(ep)]));

  const zip = new JSZip();
  const root = 'gedo-memory-okf';
  const byDir = new Map();
  for (const ep of episodes) {
    const c = episodeToConcept(withoutClosedEvidence(ep, closed), { pathById });
    zip.file(`${root}/${c.path}`, c.text);
    const dir = c.path.split('/')[1];
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push({ file: c.path.split('/').pop(), title: firstLine(ep.content_raw, 40), description: c.description, status: statusOf(ep) });
  }
  const profile = profileToConcept(MemoryFileService.getProfile(userId), { at: now.toISOString(), closed, judge: judgeClosed(userId, closed) });
  zip.file(`${root}/${profile.path}`, profile.text);

  for (const [dir, items] of byDir) {
    const lines = items.map((it) => `* [${it.title.replace(/[[\]]/g, '')}](${it.file}) - ${it.description}${it.status === 'deprecated' ? ' (superseded)' : it.status === 'draft' ? ' (unconfirmed)' : ''}`);
    zip.file(`${root}/memories/${dir}/index.md`, `# ${TYPE_TITLE[dir] || dir}\n\n${lines.join('\n')}\n`);
  }
  // 文件名与日志按你的时区记日子（新加坡凌晨导出，不该写成「昨天」）
  let day;
  try { day = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now); }
  catch { day = now.toISOString().slice(0, 10); }
  const stats = {
    memories: episodes.length,
    deprecated: episodes.filter((ep) => statusOf(ep) === 'deprecated').length,
    draft: episodes.filter((ep) => statusOf(ep) === 'draft').length,
    excluded_left_out: includeExcluded ? 0 : excluded.length,
    ...(closed.eps.length ? { closed_left_out: closedCount(closed) } : {}),
  };
  const rootIndex = [
    '---', `okf_version: "${OKF_VERSION}"`, '---', '',
    '# About this bundle', '',
    `* Exported from Gedo on ${day}. It is a snapshot: changes made in Gedo afterwards are not reflected here.`,
    '* Each memory is one Markdown file with OKF frontmatter. `verified: human:me` means you wrote or confirmed it; `status: draft` means it was imported and not yet confirmed; `status: deprecated` means a later memory superseded it (kept for history).',
    stats.excluded_left_out ? `* ${stats.excluded_left_out} memories you marked "don't bring this up" are not included.` : '* Memories you marked "don\'t bring this up" are included and tagged with `gedo_ai_excluded`.',
    ...(closed.eps.length ? [`* Memories you closed to AIs outside Gedo are not included (${stats.closed_left_out}, not counting older or expired versions), and neither are the parts of the profile that may repeat them.`] : []),
    '* Access control is not part of this format: whoever has this folder can read all of it.',
    '', '# Profile', '', '* [Profile](profile.md) - Who you are, as Gedo understands it', '',
    '# Memories', '',
    ...[...byDir.keys()].sort().map((dir) => `* [${TYPE_TITLE[dir] || dir}](memories/${dir}/) - ${byDir.get(dir).length} memories`),
    '',
  ].join('\n');
  zip.file(`${root}/index.md`, rootIndex);
  zip.file(`${root}/log.md`, `# Directory Update Log\n\n## ${day}\n* **Export**: Exported ${stats.memories} memories and the profile from Gedo.\n`);
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return { buffer, filename: `gedo-memory-okf-${day.replace(/-/g, '')}.zip`, stats };
}
