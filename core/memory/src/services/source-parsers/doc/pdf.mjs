// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * PDF → 纯文本。依赖 pdf-parse（纯 JS，无 native 依赖），动态 import：
 * 依赖未安装时报 parser_unavailable，不拖累进程启动。
 *
 * 扫描件（无文字层）→ `NO_TEXT_LAYER`。**这里刻意不接 OCR**：pdf-parse 只抽文字层，
 * 把页面栅格化成图要引 pdfjs + canvas 这类原生件，本仓没有、也是单独一个决定
 * （T5 只做了图片 OCR）。前端接三语文案，引导用户截图后按图片上传——那条路已经通了。
 */

/**
 * 页码标记（10-13，按页引用）：每页正文前插一行 `=== page N ===`，自成一段。chunking.mjs 认它、给每块记页码区间，
 * 档案检索把页码带给模型，回答能说「第 3 页」。标记留在落盘的正文里——文字那一栏里看得见分页，也没有坏处。
 */
export const PAGE_MARKER_RE = /^=== (page|slide) (\d+) ===$/;
export const pageMarker = (n, kind = 'page') => `=== ${kind} ${n} ===`;

/** pdf-parse 的缺省逐页渲染（同一套按 y 坐标断行），前面加页码标记。 */
function renderPageWithMarker(pageData) {
  return pageData.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false })
    .then((textContent) => {
      let lastY;
      let text = '';
      for (const item of textContent.items) {
        if (lastY === item.transform[5] || !lastY) text += item.str;
        else text += `\n${item.str}`;
        lastY = item.transform[5];
      }
      return `${pageMarker(pageData.pageNumber || (pageData.pageIndex + 1))}\n\n${text}`;
    });
}

export async function parsePdf(buffer) {
  let pdfParse;
  try {
    // 注意：必须引 lib 深路径——v1 包根入口在无 module.parent 时进 debug 模式去读它的测试文件
    ({ default: pdfParse } = await import('pdf-parse/lib/pdf-parse.js'));
  } catch {
    const e = new Error('PDF 解析器未安装（pdf-parse）');
    e.code = 'PARSER_UNAVAILABLE';
    throw e;
  }
  let data;
  try {
    // 交给 pdf.js 的是同一块内存上的普通 Uint8Array 视图（不拷贝）。pdf-parse 自带的 pdf.js 1.10 拿到 Node
    // Buffer 时，在 vitest 里对小文件会读错偏移、报 bad XRef entry；同一块内存换成 Uint8Array 视图就对。
    // 生产（普通 node 进程）没复现过，换视图没有代价，就不分环境了。
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    data = await pdfParse(bytes, { pagerender: renderPageWithMarker });
  } catch (err) {
    const e = new Error(`PDF 解析失败: ${err?.message || err}`);
    e.code = 'PARSE_FAILED';
    throw e;
  }
  const text = String(data?.text || '').trim();
  // 只有页码标记、没有字的页不算字（扫描件每页也会有一行标记）
  const body = text.split('\n').filter((l) => !PAGE_MARKER_RE.test(l.trim())).join('\n').trim();
  if (!body || body.length < 20) {
    const e = new Error('PDF 没有可提取的文字层（可能是扫描件）');
    e.code = 'NO_TEXT_LAYER';
    throw e;
  }
  return text;
}
