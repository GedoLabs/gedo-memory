// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 删掉的笔记到期真删（12-25 夜定的）：从删的那一刻起留 30 天，这中间找得回来；到期正文、标题、账上抄的标题、
 * 抄出去的副本一起没。笔记自己没有向量（找笔记是按字找的，./knowledge-store.mjs searchKnowledge），没有要另清的。
 * 规矩只有这一份，两棵树共用；读写盘在 ./knowledge-store.mjs 的 purgeDeletedNotes，夜里那一趟叫它。
 *
 * 删的那一刻记在 deleted_at。这条规矩之前删的没有这一格：不拿 updated_at 猜，第一次看见的那一晚补上，从那时起算。
 */
export const NOTE_KEEP_DAYS = 30;
const KEEP_MS = NOTE_KEEP_DAYS * 864e5;

/** 一份笔记清单 → { list 留下的, gone 到期的, stamped 补了日子没有 }。list 里补日子的那几条是新的对象，别的原样。 */
export function sortDeleted(notes, now = Date.now()) {
  const list = [];
  const gone = [];
  let stamped = false;
  for (const n of notes) {
    if (n?.status !== 'archived') { list.push(n); continue; }
    const at = Date.parse(n.deleted_at || '');
    if (!Number.isFinite(at)) {
      stamped = true;
      list.push({ ...n, deleted_at: new Date(now).toISOString() });
    } else if (now - at >= KEEP_MS) gone.push(n);
    else list.push(n);
  }
  return { list, gone, stamped };
}

/** 账上关于这几条的行：发生过什么、什么时候还在，标题和正文的指纹去掉。没有要改的回 null。 */
export function withoutWords(rows, ids) {
  let touched = false;
  const bare = (side) => {
    if (!side || typeof side !== 'object' || !('title' in side)) return side;
    const { title, ...rest } = side;
    return rest;
  };
  const out = rows.map((row) => {
    if (row?.entity !== 'note' || !ids.has(row.entity_id)) return row;
    const { content_hash: hash, ...rest } = row;
    const next = { ...rest, before: bare(row.before), after: bare(row.after) };
    if (hash !== undefined || next.before !== row.before || next.after !== row.after) touched = true;
    return next;
  });
  return touched ? out : null;
}

/**
 * 笔记是从资料上那段「提炼笔记」搬来的，那段字还原样留在资料上：就是它的副本，一起清，不然再点一次搬又回来了。
 * 搬完以后他又在资料上改过的，是另写的一段，留着。hashes＝这条笔记搬来时和现在的正文指纹。
 */
export const isCopyOf = (text, hashes, hashOf) => !!String(text || '').trim() && hashes.includes(hashOf(String(text).trim()));
