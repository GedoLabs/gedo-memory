// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 删掉的笔记 30 天后真删：用例只有这一份，新旧两棵树各跑一遍。
 * 走夜里那一趟（runNightlyForAll），连接线一起验。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const DAY = 864e5;

export function deletedNotesCases({ Notes, Sources, mindmaps, Jobs, user, dir }) {
  const at = async (days, run) => {
    const start = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: start + days * DAY });
    try { return await run(); } finally { vi.useRealTimers(); }
  };
  const night = (days) => at(days, () => Jobs.runNightlyForAll());
  /** 这个人盘上所有文件里，这几个字还在哪几份。 */
  const holding = (id, words) => fs.readdirSync(dir(id), { recursive: true }).filter((f) => {
    const p = path.join(dir(id), f);
    return fs.statSync(p).isFile() && fs.readFileSync(p, 'utf8').includes(words);
  });
  const file = (id) => path.join(dir(id), 'knowledge', 'notes.json');

  describe('删掉的笔记 30 天后真删', () => {
    it('29 天还在、找得回来；30 天整个盘上一个字都没有，别的笔记和别的账不动', async () => {
      const id = user();
      const gone = Notes.createNote(id, { title: '甲乙丙标题', body: '丁戊己正文' });
      Notes.updateNote(id, gone.id, { title: '甲乙丙标题二' });
      const kept = Notes.createNote(id, { title: '留着的', body: '还在' });
      Notes.archiveNote(id, gone.id);
      await night(29);
      expect(Notes.getNote(id, gone.id)).toMatchObject({ status: 'archived', body: '丁戊己正文' });
      await night(30.1);
      expect(Notes.getNote(id, gone.id)).toBe(null);
      expect(Notes.listNotes(id, { status: null }).map((n) => n.id)).toEqual([kept.id]);
      expect(holding(id, '甲乙丙')).toEqual([]);
      expect(holding(id, '丁戊己')).toEqual([]);
      expect(holding(id, gone.content_hash)).toEqual([]);
      expect(Notes.listEvents(id, { entityId: gone.id }).map((e) => e.event)).toEqual(['archived', 'updated', 'created']);
      expect(Notes.listEvents(id, { entityId: kept.id })[0].after.title).toBe('留着的');
      expect(Notes.restoreNote(id, gone.id)).toBe(null);
    });

    it('找回来的不删；再删一次从那时重新算', async () => {
      const id = user();
      const n = Notes.createNote(id, { title: '来回' });
      Notes.archiveNote(id, n.id);
      Notes.restoreNote(id, n.id);
      expect(Notes.getNote(id, n.id)).not.toHaveProperty('deleted_at');
      await night(40);
      expect(Notes.getNote(id, n.id).status).toBe('active');
      await at(40, () => Notes.archiveNote(id, n.id));
      await night(60);
      expect(Notes.getNote(id, n.id).status).toBe('archived');
      await night(71);
      expect(Notes.getNote(id, n.id)).toBe(null);
    });

    it('以前删的没记日子：第一次看见那晚起再留 30 天，不管它多久以前删的', async () => {
      const id = user();
      const n = Notes.createNote(id, { title: '早就删了' });
      Notes.archiveNote(id, n.id);
      const [row] = JSON.parse(fs.readFileSync(file(id), 'utf8'));
      delete row.deleted_at;
      row.updated_at = '2026-01-01T00:00:00.000Z';
      fs.writeFileSync(file(id), JSON.stringify([row]));
      await night(0);
      expect(Notes.getNote(id, n.id).status).toBe('archived');
      await night(29);
      expect(Notes.getNote(id, n.id).status).toBe('archived');
      await night(30.1);
      expect(Notes.getNote(id, n.id)).toBe(null);
    });

    it('资料上那段是它的副本，一起没，再搬一次也搬不回来；搬完以后另写的那段留着', async () => {
      const id = user();
      const [a, b] = ['甲资料', '乙资料'].map((title) => Sources.createSource(id, { type: 'file', title }));
      Sources.updateSource(id, a.id, { pkm_note: '庚辛壬提炼' });
      Sources.updateSource(id, b.id, { pkm_note: '旧的一段' });
      Notes.migratePkmNotes(id, Sources);
      Sources.updateSource(id, b.id, { pkm_note: '后来另写的' });
      for (const n of Notes.listNotes(id)) { Notes.updateNote(id, n.id, { body: `${n.body}，改过` }); Notes.archiveNote(id, n.id); }
      await night(31);
      expect(Notes.listNotes(id, { status: null })).toEqual([]);
      expect(holding(id, '庚辛壬')).toEqual([]);
      expect(Sources.getSource(id, b.id).pkm_note).toBe('后来另写的');
      expect(Notes.migratePkmNotes(id, Sources).migrated).toBe(1);
    });

    it('从旧综述升上来的：那份旧文件一起没', async () => {
      const id = user();
      const folder = path.join(dir(id), 'mindmaps');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'm1.md'), '---\ntitle: 综述\n---\n癸子丑综述');
      Notes.migrateMindmaps(id, mindmaps);
      const [n] = Notes.listNotes(id);
      Notes.archiveNote(id, n.id);
      await night(31);
      expect(holding(id, '癸子丑')).toEqual([]);
      expect(Notes.migrateMindmaps(id, mindmaps).migrated).toBe(0);
    });

    it('笔记清单读不出来（上着锁）：什么都不写', async () => {
      const id = user();
      Notes.createNote(id, { title: '在' });
      fs.writeFileSync(file(id), 'sealed:…');
      await night(31);
      expect(fs.readFileSync(file(id), 'utf8')).toBe('sealed:…');
    });
  });
}
