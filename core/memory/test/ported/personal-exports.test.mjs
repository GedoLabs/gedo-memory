// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 个人数据导出（10-27）：Day One / Google Keep / Kindle 划线 / Goodreads 书单 / Telegram。
 *
 * 此前这几类要么被拍平成一段字（标签、日期、书与书的边界全丢），要么被「成品记忆清单」探测认走、
 * 绕过提取直接进确认队列（短日记）。Telegram 这一类还守着一条线：只读用户自己发的话。
 *
 * Run: npx vitest run test/ported/personal-exports.test.mjs
 *
 */
import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { parseSourceInput, WARNINGS } from '../../src/services/source-parsers/index.mjs';

async function zipOf(files) {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({ type: 'nodebuffer' });
}
const fromJson = (json, filename = 'export.json') => parseSourceInput({ buffer: Buffer.from(JSON.stringify(json)), filename });
const fromText = (text, filename = 'export.txt') => parseSourceInput({ buffer: Buffer.from(text), filename });

describe('Day One', () => {
  const journal = (entries) => ({ metadata: { version: '1.0' }, entries });
  const entry = (uuid, date, text, extra = {}) => ({ uuid, creationDate: date, modifiedDate: date, text, ...extra });

  it('按日期排、地名不带经纬度、图片引用去掉；短日记不会被当成「成品记忆」', async () => {
    const r = await fromJson(journal([
      entry('b', '2025-06-02T08:00:00Z', 'Second day in Lisbon. ![](dayone-moment://ABC)', { location: { placeName: 'LX Factory', localityName: 'Lisbon', country: 'Portugal', latitude: 38.7, longitude: -9.17 }, tags: ['travel'] }),
      entry('a', '2025-06-01T08:00:00Z', 'Landed in Lisbon with Mia.'),
    ]));
    expect(r.kind).toBe('doc');
    expect(r.title).toBe('Day One');
    expect(r.text.indexOf('2025-06-01')).toBeLessThan(r.text.indexOf('2025-06-02'));
    expect(r.text).toContain('# 2025-06-02 · LX Factory, Lisbon, Portugal');
    expect(r.text).toContain('#travel');
    expect(r.text).not.toMatch(/38\.7|dayone-moment/);
  });

  it('zip 里几本日记都读（不是只挑最大的那本），附件目录不碰', async () => {
    const buf = await zipOf({
      'Journal.json': JSON.stringify(journal([entry('a', '2025-01-01T00:00:00Z', 'Main journal entry, quite a bit longer than the other one so it is the biggest file.')])),
      'Work.json': JSON.stringify(journal([entry('b', '2025-01-02T00:00:00Z', 'Work log')])),
      'photos/abc.jpeg': 'x',
    });
    const r = await parseSourceInput({ buffer: buf, filename: 'Export.zip' });
    expect(r.kind).toBe('doc');
    expect(r.text).toContain('Main journal entry');
    expect(r.text).toContain('Work log');
    expect(r.warnings).not.toContain(WARNINGS.ZIP_PICKED_ONE);
  });
});

describe('Google Keep（Takeout）', () => {
  const note = (title, extra) => ({ title, isTrashed: false, isArchived: false, userEditedTimestampUsec: 1717200000000000, createdTimestampUsec: 1717000000000000, ...extra });

  it('只读 Keep/ 下的 json：标签、清单勾选、日期都在；回收站的不读；html 不读', async () => {
    const buf = await zipOf({
      'Takeout/Keep/Packing.json': JSON.stringify(note('Packing', { listContent: [{ text: 'Passport', isChecked: true }, { text: 'Charger', isChecked: false }], labels: [{ name: 'travel' }] })),
      'Takeout/Keep/Packing.html': '<html><body>Packing</body></html>',
      'Takeout/Keep/Old.json': JSON.stringify(note('Old', { textContent: 'deleted thing', isTrashed: true })),
      'Takeout/Keep/Idea.json': JSON.stringify(note('', { textContent: 'Start a sourdough starter on Sunday' })),
      'Takeout/Keep/Labels.txt': 'travel',
    });
    const r = await parseSourceInput({ buffer: buf, filename: 'takeout.zip' });
    expect(r.kind).toBe('doc');
    expect(r.title).toBe('Google Keep');
    expect(r.text).toContain('- [x] Passport');
    expect(r.text).toContain('- [ ] Charger');
    expect(r.text).toContain('#travel');
    expect(r.text).toContain('Start a sourdough starter on Sunday');
    expect(r.text).toContain('2024-06-01');
    expect(r.text).not.toContain('deleted thing');
    expect(r.keep.notes).toBe(2);
  });
});

describe('Kindle My Clippings.txt', () => {
  const clip = (book, meta, body) => `${book}\r\n${meta}\r\n\r\n${body}\r\n==========\r\n`;
  const en = '﻿'
    + clip('Atomic Habits (James Clear)', '- Your Highlight on page 27 | Location 410-411 | Added on Sunday, March 1, 2020 10:00:00 AM', 'You do not rise to the level of your goals.')
    + clip('Atomic Habits (James Clear)', '- Your Highlight on page 27 | Location 410-411 | Added on Sunday, March 1, 2020 10:01:00 AM', 'You do not rise to the level of your goals.')
    + clip('Atomic Habits (James Clear)', '- Your Note on page 27 | Location 411 | Added on Sunday, March 1, 2020 10:02:00 AM', 'Try this with running')
    + clip('Atomic Habits (James Clear)', '- Your Bookmark on page 30 | Location 450 | Added on Sunday, March 1, 2020 10:03:00 AM', '')
    + clip('百年孤独 (加西亚·马尔克斯)', '- 您在第 12 页（位置 #172-173）的标注 | 添加于 2021年5月4日星期二 上午10:00:00', '多年以后，面对行刑队')
    + clip('ノルウェイの森 (村上春樹)', '- 12ページ|位置No. 172-173のハイライト |作成日: 2022年1月9日日曜日 10:00:00', '死は生の対極としてではなく');

  it('按书分节；重复划线只留一条；笔记写成 Note；书签跳过；中日英三种机器语言都认', async () => {
    const r = await fromText(en, 'My Clippings.txt');
    expect(r.kind).toBe('doc');
    expect(r.title).toBe('Kindle highlights');
    expect(r.kindle).toEqual({ books: 3, clips: 4 });
    expect(r.text.match(/You do not rise/g)).toHaveLength(1);
    expect(r.text).toContain('Note (2020-03-01): Try this with running');
    expect(r.text).toContain('# 百年孤独 (加西亚·马尔克斯)');
    expect(r.text).toContain('(2021-05-04)');
    expect(r.text).toContain('(2022-01-09)');
  });

  it('粘贴进来也认得', async () => {
    const r = await parseSourceInput({ text: en, type: 'text' });
    expect(r.title).toBe('Kindle highlights');
  });
});

describe('Goodreads CSV', () => {
  const head = 'Book Id,Title,Author,Author l-f,Additional Authors,ISBN,ISBN13,My Rating,Average Rating,Publisher,Binding,Number of Pages,Year Published,Original Publication Year,Date Read,Date Added,Bookshelves,Bookshelves with positions,Exclusive Shelf,My Review,Spoiler,Private Notes,Read Count,Recommended For,Recommended By,Owned Copies,Original Purchase Date,Original Purchase Location,Condition,Condition Description,BCID';
  const csv = `${head}\n`
    + '42036538,Gideon the Ninth (The Locked Tomb #1),Tamsyn Muir,"Muir, Tamsyn",,"=""1250313198""","=""9781250313195""",3,4.20,Tor,Hardcover,448,2019,2019,2020/10/25,2020/10/21,,,read,"Fun, but long<br/>Loved the ending",,,1,,,0,,,,,\n'
    + '1,Project Hail Mary,Andy Weir,"Weir, Andy",,,,0,4.50,Ballantine,Hardcover,476,2021,2021,,2024/01/02,sci-fi,,to-read,,,Recommended by Leo,0,,,0,,,,,\n';

  it('按书架分节；只写自己的评分、日期、书评与私人笔记，平均分与 ISBN 不写', async () => {
    const r = await fromText(csv, 'goodreads_library_export.csv');
    expect(r.kind).toBe('doc');
    expect(r.title).toBe('Goodreads');
    expect(r.text.indexOf('# Goodreads: read')).toBeLessThan(r.text.indexOf('# Goodreads: to-read'));
    expect(r.text).toContain('Gideon the Ninth (The Locked Tomb #1) — by Tamsyn Muir · my rating 3/5 · read 2020/10/25');
    expect(r.text).toContain('  My review: Fun, but long\n  Loved the ending');
    expect(r.text).toContain('Private notes: Recommended by Leo');
    expect(r.text).not.toMatch(/4\.20|9781250313195/);
  });
});

describe('Telegram result.json', () => {
  const exp = (withSelf = true) => ({
    ...(withSelf ? { personal_information: { user_id: 111, first_name: 'Me', phone_number: '+65 0000 0000' } } : {}),
    chats: { list: [
      { name: 'Mom', type: 'personal_chat', id: 1, messages: [
        { id: 1, type: 'message', date: '2025-05-01T09:00:00', from: 'Mom', from_id: 'user222', text: 'Your aunt is in hospital, keep it private' },
        { id: 2, type: 'message', date: '2025-05-01T09:05:00', from: 'Me', from_id: 'user111', text: ['I will visit on ', { type: 'bold', text: 'Saturday' }] },
        { id: 3, type: 'service', date: '2025-05-01T09:06:00', actor_id: 'user111', action: 'phone_call' },
      ] },
      { name: 'Climbing crew', type: 'private_group', id: 2, messages: [
        { id: 4, type: 'message', date: '2025-05-03T18:00:00', from: 'Leo', from_id: 'user333', text: 'Bouldering at 7?' },
        { id: 5, type: 'message', date: '2025-05-03T18:01:00', from: 'Me', from_id: 'user111', text: 'In, bringing my new shoes' },
      ] },
      { type: 'saved_messages', id: 3, messages: [
        { id: 6, type: 'message', date: '2025-05-04T07:00:00', from: 'Someone forwarded', from_id: 'user444', text: 'Note to self: renew passport before August' },
      ] },
      { name: 'News', type: 'public_channel', id: 4, messages: [
        { id: 7, type: 'message', date: '2025-05-04T07:00:00', from: 'News', from_id: 'channel9', text: 'Breaking news' },
      ] },
    ] },
  });

  it('只收本人发的话 + 收藏夹全收；别人的话、频道、手机号都不进', async () => {
    const r = await fromJson(exp(), 'result.json');
    expect(r.kind).toBe('doc');
    expect(r.title).toBe('Telegram');
    expect(r.text).toContain('2025-05-01: I will visit on Saturday');
    expect(r.text).toContain('In, bringing my new shoes');
    expect(r.text).toContain('# Telegram: Saved Messages');
    expect(r.text).toContain('renew passport before August');
    expect(r.text).not.toMatch(/aunt is in hospital|Bouldering at 7|Breaking news|\+65/);
    expect(r.telegram).toEqual({ chats: 3, messages: 3 });
  });

  it('导出里没带 personal_information：认「出现在最多个对话里的那个人」', async () => {
    const r = await fromJson(exp(false), 'result.json');
    expect(r.text).toContain('I will visit on Saturday');
    expect(r.text).not.toContain('aunt is in hospital');
  });
});
