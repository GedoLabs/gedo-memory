// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 「找到的资料」卡上的几份。检索按段给，同一份文件命中两段就来两次：并成一份，每一段都留着。
 * 新旧两份 personal_archive_search 共用。给模型看的 `excerpts` 不动。
 */

const MAX_FILES = 4;
const SNIPPET_CHARS = 120;

/**
 * @param {{ source_id: string, source: string, open_url: string, text?: string }[]} excerpts 按像不像排好的
 * @returns {{ source_id: string, title: string, snippet: string, open_url: string, snippets?: string[] }[]}
 *   snippet 是最像的那一段；snippets 是命中的每一段（含第一段），只命中一段的没有
 */
export function sourceItems(excerpts) {
  const files = new Map();
  for (const e of excerpts) {
    const snippet = String(e.text || '').slice(0, SNIPPET_CHARS);
    const file = files.get(e.source_id);
    if (!file) files.set(e.source_id, { source_id: e.source_id, title: e.source, open_url: e.open_url, said: new Set([snippet]) });
    else file.said.add(snippet);
  }
  return [...files.values()].slice(0, MAX_FILES).map(({ said, open_url, ...file }) => {
    const [snippet] = said;
    return { ...file, snippet, open_url, ...(said.size > 1 ? { snippets: [...said] } : {}) };
  });
}

export default { sourceItems };
