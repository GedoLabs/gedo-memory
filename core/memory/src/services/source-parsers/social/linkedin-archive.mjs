// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * LinkedIn 数据导出 → 一份履历 + 帖子。
 *
 * 为什么走导出而不是登录：普通应用的「用 LinkedIn 登录」（OpenID Connect）只给姓名、邮箱、头像；
 * 履历、教育、技能、帖子都在 Profile API / r_member_social 后面，要 LinkedIn 选中的合作方才有。
 * 欧盟的 DMA 数据可携接口能拿全，但只对资料地区在 EU/EEA/瑞士的会员开放，还要过企业认证。
 * 贴主页链接也不行：机房出口直接回 999、robots.txt 全站禁抓、用户协议明文禁抓取主页。
 * 所以本期教用户自己导出（设置与隐私 › 数据隐私 › 下载你的数据），挑个人资料那几项几分钟就到。
 *
 * 导出的形状（官方没写文档，按社区多年来的样本）：一个 zip，根目录一堆 CSV，列名是英文表头：
 *   Profile.csv     First Name, Last Name, Headline, Summary, Industry, Geo Location, Websites, …
 *   Positions.csv   Company Name, Title, Description, Location, Started On, Finished On
 *   Education.csv   School Name, Start Date, End Date, Notes, Degree Name, Activities
 *   Skills.csv      Name
 *   Shares.csv      Date, ShareLink, ShareCommentary, SharedUrl, MediaUrl, Visibility   （帖子，大档案里才有）
 *   另有 Certifications / Projects / Languages / Honors / Volunteering / Courses。
 * 按表头取列，缺哪个文件都照常（没有证书就没有 Certifications.csv）。
 *
 * **只读这几张表、只读这几列。** Connections.csv 是别人的名字和邮箱，messages.csv 是私信，
 * Email Addresses / PhoneNumbers / Profile 里的 Address、Zip Code、Birth Date、Instant Messengers 是联系方式——
 * 一个字都不读。初见里对用户说的就是这一句（chujian.linkedin.privacy）。
 */

/** 档案里认得出的文件（按文件名，不论在哪一层目录）。 */
const FILES = {
  profile: /(^|\/)Profile\.csv$/i,
  positions: /(^|\/)Positions\.csv$/i,
  education: /(^|\/)Education\.csv$/i,
  skills: /(^|\/)Skills\.csv$/i,
  shares: /(^|\/)Shares\.csv$/i,
  certifications: /(^|\/)Certifications\.csv$/i,
  projects: /(^|\/)Projects\.csv$/i,
  languages: /(^|\/)Languages\.csv$/i,
  honors: /(^|\/)Honors\.csv$/i,
  volunteering: /(^|\/)Volunteering\.csv$/i,
  courses: /(^|\/)Courses\.csv$/i,
};

/** 最多收多少条帖子（新→旧）：与 X 档案同一个数。 */
export const LINKEDIN_MAX_POSTS = 3000;

/** 这个压缩包是不是 LinkedIn 的数据导出：有个人资料、履历或帖子表之一。 */
export function isLinkedInArchive(entryNames) {
  return entryNames.some((n) => FILES.profile.test(n) || FILES.positions.test(n) || FILES.shares.test(n));
}

/** 要读的那几个条目：{ key → 条目名 }。别的文件不进来。 */
export function linkedInEntries(entryNames) {
  const out = {};
  for (const [key, re] of Object.entries(FILES)) {
    const hit = entryNames.find((n) => re.test(n));
    if (hit) out[key] = hit;
  }
  return out;
}

/**
 * RFC 4180 的 CSV：引号包着的字段里可以有逗号、换行，`""` 是一个引号。
 * @returns {string[][]}
 */
export function parseCsv(text) {
  const s = String(text || '').replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += c;
    } else if (c === '"') {
      quoted = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      rows.push(row); row = [];
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim()));
}

/**
 * CSV → 按表头取值的对象数组。LinkedIn 有几张表在表头前塞了几行「Notes:」说明——
 * 找第一行含 `expect` 里任一列名的当表头。
 */
export function csvRecords(text, expect = []) {
  const rows = parseCsv(text);
  let headAt = 0;
  if (expect.length) {
    const want = expect.map((e) => e.toLowerCase());
    const i = rows.findIndex((r) => r.some((v) => want.includes(v.trim().toLowerCase())));
    if (i < 0) return [];
    headAt = i;
  }
  const head = (rows[headAt] || []).map((h) => h.trim().toLowerCase());
  return rows.slice(headAt + 1).map((r) => {
    const o = {};
    head.forEach((h, j) => { o[h] = String(r[j] ?? '').trim(); });
    return o;
  });
}

const get = (rec, ...names) => {
  for (const n of names) {
    const v = rec[n.toLowerCase()];
    if (v) return v;
  }
  return '';
};

/** 帖子正文：LinkedIn 常把整段再包一层引号；换行收成「 / 」，与 X 档案一样一条一行。 */
function cleanCommentary(v) {
  let s = String(v || '').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1).replace(/""/g, '"');
  return s.replace(/\s*\n+\s*/g, ' / ').trim();
}

function span(from, to) {
  if (!from && !to) return '';
  return `${from || '?'} – ${to || 'present'}`;
}

/** `2024-05-01 10:00:00` / `2024/05/01` / `5/1/24` → `YYYY-MM-DD`；读不懂返回 null。 */
function dayOf(v) {
  const s = String(v || '').trim();
  const iso = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(s);
  if (iso) return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
}

const MONTHS = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };

/** LinkedIn 的日期写法（`Mar 2021` / `2021` / `2021-03` / `2021-03-01`）→ `YYYY-MM` 或 `YYYY`；读不懂回 null。 */
export function ymOfLinkedIn(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  let m = /^([A-Za-z]{3})[a-z]*\.?\s+((?:19|20)\d{2})$/.exec(s);
  if (m && MONTHS[m[1].toLowerCase()]) return `${m[2]}-${MONTHS[m[1].toLowerCase()]}`;
  m = /^((?:19|20)\d{2})[-/](\d{1,2})(?:[-/]\d{1,2})?/.exec(s);
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) return `${m[1]}-${m[2].padStart(2, '0')}`;
  m = /^((?:19|20)\d{2})$/.exec(s);
  return m ? m[1] : null;
}

const LEVELS = [
  [/native|bilingual|母语|ネイティブ/i, 'native'],
  [/full professional|fluent|流利/i, 'fluent'],
  [/professional working|limited working|working/i, 'working'],
  [/elementary|basic|初级/i, 'basic'],
];

/**
 * 各表的行 → 结构化的履历条目（分身页的直读，AVATAR_PAGE_CURATION_SKILL_2026-11 §2.2）。字段本来就是结构化的，
 * 不经模型。读的仍只是档案页会展示的那几张表；联系人、私信、邮箱、电话、生日一个字不读（同模块头）。
 * 描述（Description）不带出来：里面常有数字、人名，过不了页面上「一句说明」的闸；要写说明由主人在对话里补。
 * @param {Record<string, string>} texts  key（见 FILES）→ CSV 正文
 * @returns {{ profile: { headline: string, summary: string, location: string } | null, entries: { section: string, fields: object }[] }}
 */
export function linkedInResume(texts) {
  const rows = (key, expect) => (texts?.[key] ? csvRecords(texts[key], expect) : []);
  const entries = [];
  const p = texts?.profile ? csvRecords(texts.profile, ['First Name', 'Headline'])[0] : null;
  const profile = p ? { headline: get(p, 'Headline'), summary: get(p, 'Summary'), location: get(p, 'Geo Location') } : null;

  for (const r of rows('positions', ['Company Name', 'Title'])) {
    if (!get(r, 'Company Name') && !get(r, 'Title')) continue;
    entries.push({ section: 'work', fields: {
      org: get(r, 'Company Name'), title: get(r, 'Title'), from: ymOfLinkedIn(get(r, 'Started On')), to: ymOfLinkedIn(get(r, 'Finished On')),
      city: get(r, 'Location').split(',')[0].trim(),
    } });
  }
  for (const r of rows('education', ['School Name'])) {
    if (!get(r, 'School Name')) continue;
    entries.push({ section: 'education', fields: {
      org: get(r, 'School Name'), degree: get(r, 'Degree Name'), from: ymOfLinkedIn(get(r, 'Start Date')), to: ymOfLinkedIn(get(r, 'End Date')),
    } });
  }
  for (const r of rows('projects', ['Title'])) {
    if (!get(r, 'Title')) continue;
    const link = get(r, 'Url');
    entries.push({ section: 'project', fields: {
      name: get(r, 'Title'), from: ymOfLinkedIn(get(r, 'Started On')), to: ymOfLinkedIn(get(r, 'Finished On')),
      ...(/^https:\/\//i.test(link) ? { link } : {}),
    } });
  }
  for (const r of rows('honors', ['Title'])) {
    const year = (ymOfLinkedIn(get(r, 'Issued On')) || '').slice(0, 4);
    if (get(r, 'Title')) entries.push({ section: 'achievement', fields: { line: get(r, 'Title'), ...(year ? { year: Number(year) } : {}) } });
  }
  for (const r of rows('certifications', ['Name', 'Authority'])) {
    const year = (ymOfLinkedIn(get(r, 'Started On')) || '').slice(0, 4);
    const line = [get(r, 'Name'), get(r, 'Authority')].filter(Boolean).join(' · ');
    if (line) entries.push({ section: 'achievement', fields: { line, ...(year ? { year: Number(year) } : {}) } });
  }
  for (const r of rows('skills', ['Name'])) if (get(r, 'Name')) entries.push({ section: 'skill', fields: { name: get(r, 'Name') } });
  for (const r of rows('languages', ['Name'])) {
    if (!get(r, 'Name')) continue;
    const level = LEVELS.find(([re]) => re.test(get(r, 'Proficiency')))?.[1] || null;
    entries.push({ section: 'language', fields: { lang: get(r, 'Name'), ...(level ? { level } : {}) } });
  }
  return { profile, entries };
}

/**
 * 各表的正文 → 解析产物（与 source-parsers 的 `doc` 同形）。
 * 分节用英文标题（# LinkedIn profile / # Experience / …）：解析层不分语言，提取时模型照常按账号语言写候选。
 * 帖子按月分节（`# LinkedIn 2026-09`），每条带日期，新的在前。
 * @param {Record<string, string>} texts  key（见 FILES）→ CSV 正文
 */
export function parseLinkedInArchive(texts) {
  const out = [];
  const section = (title, lines) => { if (lines.length) out.push(`# ${title}`, '', ...lines, ''); };

  const p = texts.profile ? csvRecords(texts.profile, ['First Name', 'Headline'])[0] : null;
  if (p) {
    const name = [get(p, 'First Name'), get(p, 'Last Name')].filter(Boolean).join(' ');
    const lines = [
      name && `Name: ${name}`,
      get(p, 'Headline') && `Headline: ${get(p, 'Headline')}`,
      get(p, 'Industry') && `Industry: ${get(p, 'Industry')}`,
      get(p, 'Geo Location') && `Location: ${get(p, 'Geo Location')}`,
      get(p, 'Websites') && `Websites: ${get(p, 'Websites')}`,
    ].filter(Boolean);
    const summary = get(p, 'Summary');
    if (summary) lines.push('', summary);
    section('LinkedIn profile', lines);
  }

  const list = (key, expect, render) => (texts[key] ? csvRecords(texts[key], expect).map(render).filter(Boolean) : []);

  section('Experience', list('positions', ['Company Name', 'Title'], (r) => {
    const head = [get(r, 'Title'), get(r, 'Company Name')].filter(Boolean).join(' · ');
    if (!head) return null;
    const meta = [span(get(r, 'Started On'), get(r, 'Finished On')), get(r, 'Location')].filter(Boolean).join(' · ');
    const desc = get(r, 'Description');
    return `- ${head}${meta ? ` (${meta})` : ''}${desc ? `\n  ${desc.replace(/\n+/g, '\n  ')}` : ''}`;
  }));
  section('Education', list('education', ['School Name'], (r) => {
    const head = [get(r, 'School Name'), get(r, 'Degree Name')].filter(Boolean).join(' · ');
    if (!head) return null;
    const when = span(get(r, 'Start Date'), get(r, 'End Date'));
    const more = [get(r, 'Notes'), get(r, 'Activities')].filter(Boolean).join(' / ');
    return `- ${head}${when ? ` (${when})` : ''}${more ? `\n  ${more}` : ''}`;
  }));
  const skills = list('skills', ['Name'], (r) => get(r, 'Name') || null);
  if (skills.length) section('Skills', [skills.join(', ')]);
  section('Certifications', list('certifications', ['Name', 'Authority'], (r) => {
    const head = [get(r, 'Name'), get(r, 'Authority')].filter(Boolean).join(' · ');
    return head ? `- ${head}${get(r, 'Started On') ? ` (${get(r, 'Started On')})` : ''}` : null;
  }));
  section('Projects', list('projects', ['Title'], (r) => {
    if (!get(r, 'Title')) return null;
    const when = span(get(r, 'Started On'), get(r, 'Finished On'));
    return `- ${get(r, 'Title')}${when ? ` (${when})` : ''}${get(r, 'Description') ? `\n  ${get(r, 'Description')}` : ''}`;
  }));
  section('Volunteering', list('volunteering', ['Company Name', 'Role'], (r) => {
    const head = [get(r, 'Role'), get(r, 'Company Name'), get(r, 'Cause')].filter(Boolean).join(' · ');
    return head ? `- ${head}${get(r, 'Description') ? `\n  ${get(r, 'Description')}` : ''}` : null;
  }));
  section('Honors', list('honors', ['Title'], (r) => (get(r, 'Title') ? `- ${get(r, 'Title')}${get(r, 'Issued On') ? ` (${get(r, 'Issued On')})` : ''}` : null)));
  const langs = list('languages', ['Name'], (r) => (get(r, 'Name') ? `${get(r, 'Name')}${get(r, 'Proficiency') ? ` (${get(r, 'Proficiency')})` : ''}` : null));
  if (langs.length) section('Languages', [langs.join(', ')]);
  const courses = list('courses', ['Name'], (r) => get(r, 'Name') || null);
  if (courses.length) section('Courses', [courses.join(', ')]);

  const posts = (texts.shares ? csvRecords(texts.shares, ['ShareCommentary', 'Date']) : [])
    .map((r) => ({ date: dayOf(get(r, 'Date')), text: cleanCommentary(get(r, 'ShareCommentary')) }))
    .filter((x) => x.text)
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  let month = null;
  for (const x of posts.slice(0, LINKEDIN_MAX_POSTS)) {
    const m = x.date ? x.date.slice(0, 7) : 'undated';
    if (m !== month) {
      if (out.length && out[out.length - 1] !== '') out.push('');
      out.push(`# LinkedIn ${m}`, '');
      month = m;
    }
    out.push(x.date ? `[${x.date}] ${x.text}` : x.text);
  }

  const text = out.join('\n').trim();
  if (!text) {
    const e = new Error('LinkedIn 导出里没有可读的履历或帖子');
    e.code = 'NO_CONTENT';
    throw e;
  }
  const warnings = posts.length > LINKEDIN_MAX_POSTS ? ['text_truncated'] : [];
  return { kind: 'doc', text, title: null, warnings, linkedin: { posts: Math.min(posts.length, LINKEDIN_MAX_POSTS), profile: Boolean(p) } };
}
