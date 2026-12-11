// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * PPTX / XLSX → 纯文本（10-13，文档导入补齐 Office；对照竞品周报里 OpenHuman 的 PDF / Office 导入）。
 *
 * 两者都是 zip + XML，用仓里已有的 JSZip 读，不引新依赖、不跑宏、不读嵌入对象。
 *   · PPTX：按幻灯片顺序取 <a:t> 文字，每张前插一行 `=== slide N ===`（与 PDF 的页码标记同一套，
 *     chunking 据此给每块记「第几张」，回答能说「第 3 张幻灯片」）；演讲者备注接在那一张后面（Notes: …）。
 *   · XLSX：按工作表取单元格，一行一行写成制表符分隔；每张表前一行 `=== sheet: 名字 ===`。
 *     共享字符串、行内字符串、布尔、公式结果都认；行数与列数有上限，截了要说（warnings）。
 */
import JSZip from 'jszip';
import { pageMarker } from './pdf.mjs';

export const XLSX_MAX_ROWS_PER_SHEET = 2000;
export const XLSX_MAX_COLS = 60;

function decodeXml(s) {
  return String(s || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');
}

/** 一段 DrawingML 里的段落文字：<a:p> 一段一行，段里的 <a:t> 拼起来。 */
function drawingText(xml) {
  const paras = [];
  for (const p of String(xml).match(/<a:p[\s>][\s\S]*?<\/a:p>/g) || []) {
    const runs = (p.match(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g) || []).map((t) => decodeXml(t.replace(/^<a:t[^>]*>|<\/a:t>$/g, '')));
    const line = runs.join('').trim();
    if (line) paras.push(line);
  }
  return paras.join('\n');
}

const numOf = (name, re) => Number((re.exec(name) || [])[1] || 0);

export async function parsePptx(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const slides = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => numOf(a, /slide(\d+)\.xml$/) - numOf(b, /slide(\d+)\.xml$/));
  if (!slides.length) {
    const e = new Error('PPTX 里没有找到幻灯片');
    e.code = 'NO_CONTENT';
    throw e;
  }
  const parts = [];
  for (const name of slides) {
    const n = numOf(name, /slide(\d+)\.xml$/);
    const body = drawingText(await zip.file(name).async('string'));
    const notesXml = await zip.file(`ppt/notesSlides/notesSlide${n}.xml`)?.async('string');
    // 备注里第一段常是幻灯片编号占位，drawingText 之后剩下的才是讲者写的话
    const notes = notesXml ? drawingText(notesXml).split('\n').filter((l) => !/^\d+$/.test(l)).join('\n') : '';
    const text = [body, notes ? `Notes: ${notes}` : ''].filter(Boolean).join('\n\n');
    parts.push(`${pageMarker(n, 'slide')}\n\n${text}`);
  }
  return parts.join('\n\n');
}

/** A1 → 列序号（0 起）。 */
function colIndex(ref) {
  const letters = (/^([A-Z]+)/.exec(String(ref || '')) || [])[1] || 'A';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export async function parseXlsx(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const workbook = await zip.file('xl/workbook.xml')?.async('string');
  if (!workbook) {
    const e = new Error('XLSX 里没有工作簿');
    e.code = 'NO_CONTENT';
    throw e;
  }
  const rels = (await zip.file('xl/_rels/workbook.xml.rels')?.async('string')) || '';
  const target = new Map();
  for (const r of rels.match(/<Relationship\b[^>]*>/g) || []) {
    const id = (/\bId="([^"]+)"/.exec(r) || [])[1];
    const t = (/\bTarget="([^"]+)"/.exec(r) || [])[1];
    if (id && t) target.set(id, t.replace(/^\/?(xl\/)?/, 'xl/'));
  }
  const shared = [];
  const sst = (await zip.file('xl/sharedStrings.xml')?.async('string')) || '';
  for (const si of sst.match(/<si>[\s\S]*?<\/si>/g) || []) {
    shared.push((si.match(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g) || []).map((t) => decodeXml(t.replace(/^<t[^>]*>|<\/t>$/g, ''))).join(''));
  }

  const parts = [];
  const warnings = [];
  for (const sheet of workbook.match(/<sheet\b[^>]*\/?>/g) || []) {
    const name = decodeXml((/\bname="([^"]*)"/.exec(sheet) || [])[1] || 'Sheet');
    const rid = (/\br:id="([^"]+)"/.exec(sheet) || [])[1];
    const path = target.get(rid);
    const xml = path ? await zip.file(path)?.async('string') : null;
    if (!xml) continue;
    const lines = [];
    const rows = xml.match(/<row\b[\s\S]*?<\/row>/g) || [];
    for (const row of rows.slice(0, XLSX_MAX_ROWS_PER_SHEET)) {
      const cells = [];
      for (const c of row.match(/<c\b[^>]*(?:\/>|>[\s\S]*?<\/c>)/g) || []) {
        const ref = (/\br="([A-Z]+\d+)"/.exec(c) || [])[1];
        const type = (/\bt="([^"]+)"/.exec(c) || [])[1];
        const v = (/<v>([\s\S]*?)<\/v>/.exec(c) || [])[1];
        let val = '';
        if (type === 's') val = shared[Number(v)] ?? '';
        else if (type === 'inlineStr') val = (c.match(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g) || []).map((t) => decodeXml(t.replace(/^<t[^>]*>|<\/t>$/g, ''))).join('');
        else if (type === 'b') val = v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : '';
        else val = decodeXml(v ?? '');
        const idx = ref ? colIndex(ref) : cells.length;
        if (idx >= XLSX_MAX_COLS) continue;
        cells[idx] = String(val).replace(/[\t\r\n]+/g, ' ').trim();
      }
      const line = Array.from(cells, (x) => x ?? '').join('\t').replace(/\t+$/, '');
      if (line.trim()) lines.push(line);
    }
    if (rows.length > XLSX_MAX_ROWS_PER_SHEET) warnings.push('xlsx_rows_truncated');
    if (lines.length) parts.push(`=== sheet: ${name} ===\n\n${lines.join('\n')}`);
  }
  if (!parts.length) {
    const e = new Error('XLSX 里没有可读的单元格');
    e.code = 'NO_CONTENT';
    throw e;
  }
  return { text: parts.join('\n\n'), warnings: [...new Set(warnings)] };
}
