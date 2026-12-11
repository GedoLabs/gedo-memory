// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Markdown → 安全的 HTML，外加从正文里抽表格。
 *
 * 只认对话正文里真会出现的那几样：标题、段落、列表（可嵌套）、引用、分隔线、代码块、GFM 表格；
 * 行内：粗体、斜体、删除线、行内代码、链接。三条纪律：
 *   ① **先转义、再加标签**：正文里任何 HTML 都只会原样显示成文字，出件页面里不会多出一个标签。
 *   ② **不渲染图片**：`![说明](地址)` 画成文字链接。出 PDF 的浏览器在 Cloudflare 那边，它会去拉 <img>
 *      的地址——而这份正文可能受过读进来的网页影响，一个把用户数据拼进查询串的图片地址就是一次外泄。
 *      链接只认 http(s) / mailto；其余（站内相对路径、javascript:）画成纯文字。
 *   ③ GenUI 卡片围栏（```gedo:card:v1）整块丢掉：那是给客户端画卡的数据，不是正文。
 */

const esc = (s) => String(s)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

/** 卡片围栏整块去掉（没闭合的也去到末尾——半张卡同样不是正文）。 */
export function stripCardFences(md) {
  return String(md || '').replace(/```+\s*gedo:card:v1[\s\S]*?(?:```+|$)/gi, '');
}

// ── 行内 ────────────────────────────────────────────────────────────────────

/** 已转义的地址：只有 http(s) / mailto 才做成链接。 */
function linkHtml(labelHtml, urlEsc) {
  const u = String(urlEsc || '').trim();
  if (/^(https?:\/\/|mailto:)/i.test(u)) return `<a href="${u}">${labelHtml}</a>`;
  return labelHtml;
}

function inlineHtml(text) {
  // 行内代码先切出来（里面的星号、方括号都不算标记）
  return String(text).split(/(`[^`\n]+`)/g).map((part, i) => {
    if (i % 2 === 1) return `<code>${esc(part.slice(1, -1))}</code>`;
    let s = esc(part);
    // 图片 → 文字链接（纪律②）。可选的 "标题" 转义后是 &quot;…&quot;
    s = s.replace(/!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+&quot;[^)]*?&quot;)?\s*\)/g, (_, alt, url) => linkHtml(alt || url, url));
    s = s.replace(/\[([^\]]+)\]\(\s*([^)\s]+)(?:\s+&quot;[^)]*?&quot;)?\s*\)/g, (_, label, url) => linkHtml(label, url));
    s = s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, '$1<strong>$2</strong>');
    s = s.replace(/(^|[^*\w])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?!\*)/g, '$1<em>$2</em>');
    s = s.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
    return s;
  }).join('');
}

/** 行内标记剥成纯文字（表格单元格进 xlsx / csv 用）。 */
export function inlineToText(text) {
  return String(text || '')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, '$1')
    .replace(/\*\*([\s\S]*?)\*\*/g, '$1')
    .replace(/__([\s\S]*?)__/g, '$1')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2')
    .replace(/~~([\s\S]*?)~~/g, '$1')
    .replace(/<br\s*\/?>/gi, ' ')
    .trim();
}

// ── 表格 ────────────────────────────────────────────────────────────────────

const SEP_CELL_RE = /^:?-{2,}:?$/;

/** 一行按未转义的 | 切成单元格（首尾的 | 可有可无）。 */
function splitRow(line) {
  let s = String(line).trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (c === '\\' && s[k + 1] === '|') { cur += '|'; k++; continue; }
    if (c === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

function isSeparatorRow(line) {
  if (!line || !line.includes('-')) return false;
  const cells = splitRow(line);
  return cells.length > 0 && cells.every(c => SEP_CELL_RE.test(c.replace(/\s+/g, '')));
}

function isTableStart(lines, i) {
  const head = lines[i];
  const sep = lines[i + 1];
  if (!head || !head.includes('|') || !isSeparatorRow(sep)) return false;
  // 只有一列时分隔行必须带 |，否则就是「一行字 + 下面一条横线」
  return splitRow(head).length > 1 || sep.includes('|');
}

/** 从 i 起读一张表：{ header, align, rows, next }。 */
function readTable(lines, i) {
  const header = splitRow(lines[i]);
  const align = splitRow(lines[i + 1]).map((c) => {
    const t = c.replace(/\s+/g, '');
    return t.startsWith(':') && t.endsWith(':') ? 'center' : t.endsWith(':') ? 'right' : null;
  });
  const rows = [];
  let k = i + 2;
  while (k < lines.length && lines[k].includes('|') && lines[k].trim()) {
    const cells = splitRow(lines[k]);
    // 补齐 / 截齐到表头的列数
    rows.push(header.map((_, c) => cells[c] ?? ''));
    k++;
  }
  return { header, align, rows, next: k };
}

// ── 块级 ────────────────────────────────────────────────────────────────────

const LIST_RE = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const indentOf = (line) => (/^(\s*)/.exec(line)?.[1] || '').replace(/\t/g, '    ').length;

function dedent(lines) {
  const ind = Math.min(...lines.filter(l => l.trim()).map(indentOf));
  return lines.map(l => l.replace(/\t/g, '    ').slice(Number.isFinite(ind) ? ind : 0));
}

function readList(lines, start) {
  const first = LIST_RE.exec(lines[start]);
  const base = first[1].replace(/\t/g, '    ').length;
  const ordered = /\d/.test(first[2]);
  const startNo = ordered ? parseInt(first[2], 10) : 1;
  const items = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    const m = LIST_RE.exec(line);
    const ind = indentOf(line);
    if (m && ind === base && /\d/.test(m[2]) === ordered) {
      items.push({ text: m[3], sub: [] });
      i++;
      continue;
    }
    if (!items.length) break;
    if (line.trim() && ind > base) {
      // 更深的缩进：嵌套列表或续行，都归到上一项
      items[items.length - 1].sub.push(line);
      i++;
      continue;
    }
    if (!line.trim() && i + 1 < lines.length && indentOf(lines[i + 1]) > base && lines[i + 1].trim()) {
      i++; // 项与项之间的空行（后面还是本列表的内容）
      continue;
    }
    break;
  }
  const tag = ordered ? 'ol' : 'ul';
  const startAttr = ordered && startNo !== 1 ? ` start="${startNo}"` : '';
  const html = `<${tag}${startAttr}>${items.map((it) => {
    // 子内容里先是续行（非列表行）就并进本项文字，其余按块级递归
    const sub = dedent(it.sub);
    let text = it.text;
    while (sub.length && sub[0].trim() && !LIST_RE.test(sub[0])) text += ` ${sub.shift().trim()}`;
    return `<li>${inlineHtml(text)}${sub.length ? blocksToHtml(sub) : ''}</li>`;
  }).join('')}</${tag}>`;
  return { html, next: i };
}

function isBlockStart(lines, i) {
  const line = lines[i];
  return /^\s*(```|~~~)/.test(line)
    || /^#{1,6}\s/.test(line)
    || /^\s*>/.test(line)
    || LIST_RE.test(line)
    || /^\s*([-*_])(\s*\1){2,}\s*$/.test(line)
    || isTableStart(lines, i);
}

function blocksToHtml(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*(```+|~~~+)\s*([\w+.-]*)\s*$/.exec(line);
    if (fence) {
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) body.push(lines[i++]);
      i++; // 闭合行（没闭合就吃到末尾）
      out.push(`<pre><code>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      out.push(`<h${h[1].length}>${inlineHtml(h[2])}</h${h[1].length}>`);
      i++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push('<hr>'); i++; continue; }
    if (isTableStart(lines, i)) {
      const t = readTable(lines, i);
      const th = t.header.map((c, k) => `<th${t.align[k] ? ` style="text-align:${t.align[k]}"` : ''}>${inlineHtml(c)}</th>`).join('');
      const trs = t.rows.map(r => `<tr>${r.map((c, k) => `<td${t.align[k] ? ` style="text-align:${t.align[k]}"` : ''}>${inlineHtml(c)}</td>`).join('')}</tr>`).join('');
      out.push(`<table><thead><tr>${th}</tr></thead><tbody>${trs}</tbody></table>`);
      i = t.next;
      continue;
    }
    if (/^\s*>/.test(line)) {
      const inner = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) inner.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push(`<blockquote>${blocksToHtml(inner)}</blockquote>`);
      continue;
    }
    if (LIST_RE.test(line)) {
      const l = readList(lines, i);
      out.push(l.html);
      i = l.next;
      continue;
    }
    // 段落：到空行或下一个块为止；段内换行保留成 <br>（对话正文里的换行是有意的）
    const para = [];
    while (i < lines.length && lines[i].trim() && (para.length === 0 || !isBlockStart(lines, i))) para.push(lines[i++].trim());
    out.push(`<p>${para.map(inlineHtml).join('<br>')}</p>`);
  }
  return out.join('\n');
}

/** Markdown → HTML 片段（不含 <html> 外壳）。 */
export function markdownToHtml(md) {
  const src = stripCardFences(md).replace(/\r\n?/g, '\n');
  return blocksToHtml(src.split('\n'));
}

/**
 * 正文里的全部 GFM 表格 → `[{ columns, rows }]`，单元格是剥掉行内标记后的纯文字。
 * 代码块里的「表格」不算。
 */
export function extractMarkdownTables(md) {
  const lines = stripCardFences(md).replace(/\r\n?/g, '\n').split('\n');
  const tables = [];
  let inFence = null;
  for (let i = 0; i < lines.length; i++) {
    const f = /^\s*(```+|~~~+)/.exec(lines[i]);
    if (f) { inFence = inFence ? (lines[i].trim().startsWith(inFence) ? null : inFence) : f[1]; continue; }
    if (inFence || !isTableStart(lines, i)) continue;
    const t = readTable(lines, i);
    tables.push({ columns: t.header.map(inlineToText), rows: t.rows.map(r => r.map(inlineToText)) });
    i = t.next - 1;
  }
  return tables;
}

/** 正文的标题：第一个标题行；没有就取第一行非空文字（去掉标记，截 60 字）。 */
export function markdownTitle(md) {
  const src = stripCardFences(md);
  const h = /^#{1,3}\s+(.+?)\s*#*\s*$/m.exec(src);
  const line = h ? h[1] : (src.split('\n').find(l => l.trim()) || '');
  return inlineToText(line.replace(/^\s*([-*+>]|\d+[.)])\s+/, '')).slice(0, 60);
}

export default { markdownToHtml, extractMarkdownTables, markdownTitle, inlineToText, stripCardFences };
