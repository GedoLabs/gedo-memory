// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Google Keep（Takeout）→ 一份文档，一条笔记一节（10-27）。
 * 导出路径：takeout.google.com → 只勾 Keep → 导出。zip 里 `Takeout/Keep/` 下每条笔记一对 `.html` + `.json`
 * （另有 Labels.txt 与图片）。
 *
 *   { title, textContent, listContent: [{ text, isChecked }], labels: [{ name }],
 *     isTrashed, isArchived, isPinned, createdTimestampUsec, userEditedTimestampUsec }
 *
 * 只读 JSON：此前这类包走「多份文档」那条路读 html，标签、日期、清单的勾选状态全丢。回收站里的不读。
 * 依据：Takeout Keep 的 JSON（gist ThomasHineXYZ/36b61133… 的转换脚本读的就是这几个字段）。
 */

/** zip 里认这个路径：任何一层的 `Keep/` 目录下的 json。 */
export const KEEP_ENTRY = /(^|\/)Keep\/[^/]+\.json$/i;

const usecToMs = (v) => (Number(v) > 0 ? Math.round(Number(v) / 1000) : 0);

/** 一条 Keep 笔记的形状：有 textContent 或 listContent，且带 Keep 自己的时间戳字段。 */
export function looksLikeKeepNote(json) {
  return !!(json && typeof json === 'object' && !Array.isArray(json)
    && ('userEditedTimestampUsec' in json || 'createdTimestampUsec' in json)
    && ('textContent' in json || 'listContent' in json));
}

/**
 * @param {object[]} notes  每个元素是一条笔记的 JSON
 * @returns {{ kind: 'doc', text: string, title: string, warnings: string[], keep: { notes: number } }}
 */
export function parseKeepNotes(notes) {
  const rows = (Array.isArray(notes) ? notes : [])
    .filter(looksLikeKeepNote)
    .filter((n) => !n.isTrashed)
    .map((n) => {
      const list = (Array.isArray(n.listContent) ? n.listContent : [])
        .filter((i) => i && typeof i.text === 'string' && i.text.trim())
        .map((i) => `- [${i.isChecked ? 'x' : ' '}] ${i.text.trim()}`);
      const body = [String(n.textContent || '').trim(), list.join('\n')].filter(Boolean).join('\n\n');
      const labels = (Array.isArray(n.labels) ? n.labels : []).map((l) => l?.name).filter((s) => typeof s === 'string' && s.trim());
      const at = usecToMs(n.userEditedTimestampUsec) || usecToMs(n.createdTimestampUsec);
      return { title: String(n.title || '').trim(), body, labels, at, archived: !!n.isArchived };
    })
    .filter((r) => r.body || r.title)
    .sort((a, b) => a.at - b.at);
  if (!rows.length) {
    const err = new Error('Keep 导出里没有带文字的笔记');
    err.code = 'NO_CONTENT';
    throw err;
  }
  const text = rows.map((r) => {
    const day = r.at ? new Date(r.at).toISOString().slice(0, 10) : '';
    const head = [r.title || day || 'Note', r.title && day ? day : ''].filter(Boolean).join(' · ');
    const meta = [r.labels.length ? `#${r.labels.join(' #')}` : '', r.archived ? '(archived)' : ''].filter(Boolean).join(' ');
    return `# ${head}\n\n${r.body}${meta ? `\n\n${meta}` : ''}`;
  }).join('\n\n');
  return { kind: 'doc', text, title: 'Google Keep', warnings: [], keep: { notes: rows.length } };
}
