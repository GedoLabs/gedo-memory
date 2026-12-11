// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 文档导入补齐（10-13，竞品周报里 Obsidian Life OS 的「按页引用」与 OpenHuman 的 PDF / Office 导入）：
 *   ① PDF 每页前插 `=== page N ===`，分块记页码区间，档案检索把它带给模型，回答能说「第 3 页」；
 *   ② PPTX（幻灯片 + 讲者备注，`=== slide N ===`）与 XLSX（按表、制表符分隔、超上限说出来）能导了——
 *      此前它们掉进通用 zip 分支报 NO_DATA_IN_ZIP；
 *   ③ 老来源的块没有位置信息，照旧只引到「哪份资料」。
 *
 * Run: npx vitest run test/ported/doc-pages-office.test.mjs
 *
 * executeTool('personal_archive_search' / 'get_source_excerpt')）不搬——对话工具的执行与引用标签归 chat；随之去掉只给它用的
 * executeTool / locLabel / createSource / saveChunks / wipeUserMemory / Store 几个 import、const store 与 afterAll。
 */
import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { parseSourceInput, WARNINGS } from '../../src/services/source-parsers/index.mjs';
import { chunkDocument } from '../../src/memory/chunking.mjs';
import { XLSX_MAX_ROWS_PER_SHEET } from '../../src/services/source-parsers/doc/ooxml.mjs';

/** 手写一个最小的多页 PDF（Helvetica、每页一行字），偏移量现算，pdf.js 能读。 */
function makePdf(pages) {
  const objs = [];
  const kids = pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ');
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  pages.forEach((text, i) => {
    const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((body, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const dml = (paras) => `<p:sld xmlns:a="a" xmlns:p="p"><p:cSld><p:spTree>${paras.map((t) => `<a:p><a:r><a:t>${t}</a:t></a:r></a:p>`).join('')}</p:spTree></p:cSld></p:sld>`;

async function makePptx() {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types/>');
  zip.file('ppt/slides/slide1.xml', dml(['Q4 roadmap', 'Ship the payments revamp']));
  zip.file('ppt/slides/slide2.xml', dml(['Hiring', 'Two backend engineers &amp; one designer']));
  zip.file('ppt/slides/slide10.xml', dml(['Appendix']));
  zip.file('ppt/notesSlides/notesSlide2.xml', dml(['2', 'Mention the budget freeze']));
  return zip.generateAsync({ type: 'nodebuffer' });
}

async function makeXlsx({ rows = 3 } = {}) {
  const zip = new JSZip();
  zip.file('xl/workbook.xml', '<workbook><sheets><sheet name="Budget" sheetId="1" r:id="rId1"/><sheet name="Empty" sheetId="2" r:id="rId2"/></sheets></workbook>');
  zip.file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>');
  zip.file('xl/sharedStrings.xml', '<sst><si><t>Item</t></si><si><t>Cost</t></si><si><t>Rent &amp; utilities</t></si></sst>');
  const body = [
    '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>Paid</t></is></c></row>',
    '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>2400</v></c><c r="C2" t="b"><v>1</v></c></row>',
  ];
  for (let r = 3; r <= rows; r += 1) body.push(`<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>Row ${r}</t></is></c><c r="C${r}"><v>${r}</v></c></row>`);
  zip.file('xl/worksheets/sheet1.xml', `<worksheet><sheetData>${body.join('')}</sheetData></worksheet>`);
  zip.file('xl/worksheets/sheet2.xml', '<worksheet><sheetData/></worksheet>');
  return zip.generateAsync({ type: 'nodebuffer' });
}

describe('PDF 按页', () => {
  it('每页前一行页码标记，两页的字都在；分块记页码区间', async () => {
    const pdf = makePdf(['The first page talks about the lease renewal terms.', 'The second page lists the deposit and the move-out date.']);
    const parsed = await parseSourceInput({ buffer: pdf, filename: 'lease.pdf', type: 'file' });
    expect(parsed.kind).toBe('doc');
    expect(parsed.text).toMatch(/=== page 1 ===\n\nThe first page talks about the lease renewal terms\./);
    expect(parsed.text).toMatch(/=== page 2 ===\n\nThe second page lists the deposit/);
    const chunks = chunkDocument(parsed.text);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].meta.loc).toEqual({ kind: 'page', from: 1, to: 2 });
    expect(chunks[0].text).not.toContain('=== page');
  });

  it('分块：标记不进正文；切开的块各记各的页；重叠带过去的那一截算上一页', () => {
    const text = ['=== page 1 ===', 'A'.repeat(40), '=== page 2 ===', 'B'.repeat(40), '=== page 3 ===', 'C'.repeat(40)].join('\n\n');
    const chunks = chunkDocument(text, { target: 50, overlap: 10 });
    expect(chunks.map((c) => c.meta.loc)).toEqual([
      { kind: 'page', from: 1, to: 1 },
      { kind: 'page', from: 1, to: 2 },
      { kind: 'page', from: 2, to: 3 },
    ]);
    expect(chunks.every((c) => !c.text.includes('==='))).toBe(true);
    expect(chunkDocument('no markers here at all, just text')[0].meta).toEqual({});
  });
});

describe('PPTX / XLSX', () => {
  it('PPTX：按幻灯片序号（10 排在 2 后面）、讲者备注接在那张后面、实体解码', async () => {
    const parsed = await parseSourceInput({ buffer: await makePptx(), filename: 'deck.pptx', type: 'file' });
    expect(parsed.kind).toBe('doc');
    const order = [...parsed.text.matchAll(/=== slide (\d+) ===/g)].map((m) => Number(m[1]));
    expect(order).toEqual([1, 2, 10]);
    expect(parsed.text).toContain('Two backend engineers & one designer');
    expect(parsed.text).toContain('Notes: Mention the budget freeze');
    expect(chunkDocument(parsed.text)[0].meta.loc).toEqual({ kind: 'slide', from: 1, to: 10 });
  });

  it('XLSX：按表、制表符分隔；共享 / 行内字符串、数字、布尔都认；空表跳过', async () => {
    const parsed = await parseSourceInput({ buffer: await makeXlsx(), filename: 'budget.xlsx', type: 'file' });
    expect(parsed.text.split('\n\n')).toEqual([
      '=== sheet: Budget ===',
      'Item\tCost\tPaid\nRent & utilities\t2400\tTRUE\nRow 3\t\t3',
    ]);
    expect(parsed.warnings).toEqual([]);
    expect(chunkDocument(parsed.text)[0].meta.loc).toEqual({ kind: 'sheet', from: 'Budget' });
  });

  it('XLSX：行数超上限只读前面的，并说出来', async () => {
    const parsed = await parseSourceInput({ buffer: await makeXlsx({ rows: XLSX_MAX_ROWS_PER_SHEET + 5 }), filename: 'big.xlsx', type: 'file' });
    expect(parsed.warnings).toEqual([WARNINGS.XLSX_ROWS_TRUNCATED]);
    expect(parsed.text.split('\n').filter((l) => l.startsWith('Row ')).length).toBe(XLSX_MAX_ROWS_PER_SHEET - 2);
  });
});
