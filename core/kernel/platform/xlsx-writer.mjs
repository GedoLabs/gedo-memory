// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 表格出件：最小的 XLSX（SpreadsheetML）与 CSV 写出器。
 *
 * 方案原写「表格在沙箱里出」。落地改成服务端直接写：输入已经是结构化的行（记录本查询、正文里的表格），
 * 不需要执行任何代码；jszip 本来就在依赖里，一个工作簿就是几段 XML 打个 zip。这样出表格不依赖沙箱
 * 在不在线（生产上沙箱要到第 2 批才恢复），也没有「为了出一张表开一个容器」的冷启动。
 *
 * 两条纪律：
 *   ① XLSX 的文字一律写成内联字符串（inlineStr）——以 = 开头的单元格不会被当成公式算；
 *      CSV 没有这层保护，以 = + - @ 制表符 回车 开头的**文字**单元格前面补一个 '（OWASP 的 CSV 注入防法），
 *      数字单元格不补（负数照常是负数）。
 *   ② 看起来是数字的文字（「1234」「-5.5」）写成数字，能求和；带前导零的（邮编、编号）与超过 15 位的保持文字，
 *      免得 Excel 吃掉前导零或把卡号尾数变成 0。
 */
import JSZip from 'jszip';

const XML_ILLEGAL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;
const xmlEsc = (s) => String(s)
  .replace(XML_ILLEGAL, '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

/** 0 → A，25 → Z，26 → AA。 */
export function columnName(n) {
  let s = '';
  let x = n + 1;
  while (x > 0) {
    const m = (x - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    x = Math.floor((x - 1) / 26);
  }
  return s;
}

const NUMERIC_RE = /^-?(0|[1-9]\d{0,14})(\.\d{1,10})?$/;

/** 单元格的值：数字、布尔、文字（空串与空值返回 null）。 */
export function cellValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') return JSON.stringify(v);
  const s = String(v);
  if (!s.trim()) return null;
  const t = s.trim();
  if (NUMERIC_RE.test(t) && t.replace(/[-.]/g, '').length <= 15) return Number(t);
  return s;
}

/** 列宽估算：中日韩字符按两个宽度算，8–60 之间。 */
function widthOf(v) {
  const s = String(v ?? '');
  let w = 0;
  for (const ch of s.slice(0, 200)) w += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch) ? 2 : 1;
  return w;
}

/** 工作表名：31 字以内，不含 []:*?/\，不重名。 */
function sheetNames(sheets) {
  const used = new Set();
  return sheets.map((sh, i) => {
    let base = String(sh.name || `Sheet${i + 1}`).replace(/[[\]:*?/\\]/g, ' ').replace(/^'+|'+$/g, '').trim().slice(0, 31) || `Sheet${i + 1}`;
    let name = base;
    for (let k = 2; used.has(name.toLowerCase()); k++) name = `${base.slice(0, 31 - String(k).length - 1)} ${k}`;
    used.add(name.toLowerCase());
    return name;
  });
}

function sheetXml({ columns = [], rows = [] }) {
  const all = [columns, ...rows];
  const ncol = Math.max(1, ...all.map(r => r.length));
  const widths = Array.from({ length: ncol }, (_, c) => Math.min(60, Math.max(8, ...all.slice(0, 200).map(r => widthOf(r[c])) ) + 2));
  const rowXml = (r, idx, header) => {
    const cells = [];
    for (let c = 0; c < ncol; c++) {
      const v = header ? (r[c] ?? null) : cellValue(r[c]);
      if (v === null || v === undefined || v === '') continue;
      const ref = `${columnName(c)}${idx}`;
      const style = header ? ' s="1"' : '';
      if (typeof v === 'number') cells.push(`<c r="${ref}"${style}><v>${v}</v></c>`);
      else if (typeof v === 'boolean') cells.push(`<c r="${ref}" t="b"${style}><v>${v ? 1 : 0}</v></c>`);
      else cells.push(`<c r="${ref}" t="inlineStr"${style}><is><t xml:space="preserve">${xmlEsc(String(v).slice(0, 32767))}</t></is></c>`);
    }
    return `<row r="${idx}">${cells.join('')}</row>`;
  };
  const hasHeader = columns.length > 0;
  const body = [
    ...(hasHeader ? [rowXml(columns.map(String), 1, true)] : []),
    ...rows.map((r, i) => rowXml(r, i + (hasHeader ? 2 : 1), false)),
  ].join('');
  const pane = hasHeader
    ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    : '';
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + pane
    + `<cols>${widths.map((w, c) => `<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
    + `<sheetData>${body}</sheetData>`
    + '</worksheet>';
}

const STYLES_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
  + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
  + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
  + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
  + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
  + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
  + '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>'
  + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
  + '</styleSheet>';

/**
 * 写一个工作簿。
 * @param {{ title?: string, sheets: Array<{ name?: string, columns?: string[], rows: Array<Array<unknown>> }> }} input
 * @returns {Promise<Buffer>}
 */
export async function writeXlsx({ title = '', sheets = [] } = {}) {
  const list = sheets.length ? sheets : [{ name: 'Sheet1', columns: [], rows: [] }];
  const names = sheetNames(list);
  const zip = new JSZip();
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + list.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
    + '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'
    + '</Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
    + '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>'
    + '</Relationships>');
  zip.file('docProps/core.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
    + `<dc:title>${xmlEsc(String(title).slice(0, 200))}</dc:title><dc:creator>Gedo</dc:creator>`
    + `<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified>`
    + '</cp:coreProperties>');
  zip.file('docProps/app.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Gedo</Application></Properties>');
  zip.file('xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + `<sheets>${names.map((n, i) => `<sheet name="${xmlEsc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>`
    + '</workbook>');
  zip.file('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + list.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')
    + `<Relationship Id="rId${list.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`
    + '</Relationships>');
  zip.file('xl/styles.xml', STYLES_XML);
  list.forEach((sh, i) => zip.file(`xl/worksheets/sheet${i + 1}.xml`, sheetXml(sh)));
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

/** CSV 的一个单元格（RFC 4180 引号规则 + 注入防护，见文件头纪律①）。 */
function csvCell(v) {
  const val = cellValue(v);
  if (val === null) return '';
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  let s = String(val);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * 写 CSV：UTF-8 带 BOM（Excel 双击打开中日文不乱码），行尾 CRLF。
 * @returns {Buffer}
 */
export function writeCsv({ columns = [], rows = [] } = {}) {
  const lines = [];
  if (columns.length) lines.push(columns.map(c => csvCell(String(c ?? ''))).join(','));
  for (const r of rows) lines.push(r.map(csvCell).join(','));
  // BOM 写成转义：源码里不放看不见的字符（编辑器或格式化工具顺手去掉它，Excel 打开中日文就是乱码）
  return Buffer.from(`\uFEFF${lines.join('\r\n')}\r\n`, 'utf8');
}

export default { writeXlsx, writeCsv, cellValue, columnName };
