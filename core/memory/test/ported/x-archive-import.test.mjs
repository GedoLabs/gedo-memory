// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * X 数据档案导入（初见「导入一份记忆」，CHUJIAN_2026-10）——source-parsers/social/x-archive.mjs。
 *
 * 钉死四件事：
 *   1. 单独传 tweets.js、整包 zip、分片（tweets-part1.js）、老档案的 tweet.js 都认
 *   2. 只读帖子：account.js（邮箱、手机号）与私信一个字都不进正文
 *   3. 转推跳过（别人写的）；短链换回原链接、媒体短链去掉、HTML 实体解开
 *   4. 新的在前、按月分节、每条带日期
 *
 * Run: npx vitest run test/ported/x-archive-import.test.mjs
 *
 */
import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { parseSourceInput } from '../../src/services/source-parsers/index.mjs';
import { looksLikeXTweetsJs, isXTweetsFilename, X_MAX_POSTS } from '../../src/services/source-parsers/social/x-archive.mjs';

const tw = (id, createdAt, fullText, extra = {}) => ({
  tweet: { id_str: String(id), created_at: createdAt, full_text: fullText, entities: { urls: [], media: [] }, ...extra },
});

const ytd = (kind, part, rows) => `window.YTD.${kind}.part${part} = ${JSON.stringify(rows, null, 2)}`;

const TWEETS = [
  tw(1, 'Wed Jul 17 02:00:00 +0000 2026', '开始做 Gedo 了 &amp; 先从记忆做起'),
  tw(2, 'Thu Sep 25 10:00:00 +0000 2026', '今天发布了初见 https://t.co/abc https://t.co/img', {
    entities: {
      urls: [{ url: 'https://t.co/abc', expanded_url: 'https://gedo.ai/changelog' }],
      media: [{ url: 'https://t.co/img' }],
    },
  }),
  tw(3, 'Fri Sep 26 10:00:00 +0000 2026', 'RT @someone: 别人的话'),
  tw(4, 'Sat Sep 27 10:00:00 +0000 2026', 'https://t.co/onlymedia', { entities: { urls: [], media: [{ url: 'https://t.co/onlymedia' }] } }),
];

async function zipOf(files) {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({ type: 'nodebuffer' });
}

describe('认得出', () => {
  it('YTD 文件头与文件名', () => {
    expect(looksLikeXTweetsJs(ytd('tweets', 0, []))).toBe(true);
    expect(looksLikeXTweetsJs(ytd('tweet', 0, []))).toBe(true);
    expect(looksLikeXTweetsJs(ytd('account', 0, []))).toBe(false);
    expect(looksLikeXTweetsJs('const a = 1')).toBe(false);
    expect(isXTweetsFilename('data/tweets-part2.js')).toBe(true);
    expect(isXTweetsFilename('account.js')).toBe(false);
  });
});

describe('单独传 tweets.js', () => {
  it('新的在前、按月分节、每条带日期；转推与只有媒体的跳过；链接还原、实体解开', async () => {
    const r = await parseSourceInput({ buffer: Buffer.from(ytd('tweets', 0, TWEETS)), filename: 'tweets.js' });
    expect(r.kind).toBe('doc');
    expect(r.x).toEqual({ posts: 2 });
    expect(r.text).toBe([
      '# X 2026-09', '',
      '[2026-09-25] 今天发布了初见 https://gedo.ai/changelog', '',
      '# X 2026-07', '',
      '[2026-07-17] 开始做 Gedo 了 & 先从记忆做起',
    ].join('\n'));
    expect(r.text).not.toMatch(/别人的话|t\.co/);
  });

  it('全是转推 → NO_CONTENT；JSON 坏了 → PARSE_FAILED', async () => {
    await expect(parseSourceInput({ buffer: Buffer.from(ytd('tweets', 0, [TWEETS[2]])), filename: 'tweets.js' }))
      .rejects.toMatchObject({ code: 'NO_CONTENT' });
    await expect(parseSourceInput({ buffer: Buffer.from('window.YTD.tweets.part0 = [ { oops'), filename: 'tweets.js' }))
      .rejects.toMatchObject({ code: 'PARSE_FAILED' });
  });
});

describe('整包 zip', () => {
  it('分片合并去重；account.js 与私信不读；图片不碍事', async () => {
    const buffer = await zipOf({
      'Your archive.html': '<html>browser</html>',
      'data/account.js': ytd('account', 0, [{ account: { email: 'me@example.com', phone: '+65 8888 8888' } }]),
      'data/direct-messages.js': ytd('dmConversation', 0, [{ dmConversation: { messages: [{ text: '私信内容' }] } }]),
      'data/tweets.js': ytd('tweets', 0, TWEETS.slice(0, 2)),
      'data/tweets-part1.js': ytd('tweets', 1, [TWEETS[1], tw(5, 'Sun Sep 28 10:00:00 +0000 2026', '第二片里的一条')]),
      'data/tweets_media/1-a.jpg': 'jpg',
    });
    const r = await parseSourceInput({ buffer, filename: 'twitter-2026-09-30.zip' });
    expect(r.kind).toBe('doc');
    expect(r.x).toEqual({ posts: 3 });
    expect(r.text.split('\n')[2]).toBe('[2026-09-28] 第二片里的一条');
    expect(r.text).not.toMatch(/me@example\.com|8888|私信内容|browser/);
  });

  it('老档案的 data/tweet.js 也认', async () => {
    const buffer = await zipOf({ 'data/tweet.js': ytd('tweet', 0, TWEETS.slice(0, 1)) });
    const r = await parseSourceInput({ buffer, filename: 'old.zip' });
    expect(r.text).toContain('[2026-07-17]');
  });
});

describe('上限', () => {
  it(`超过 ${X_MAX_POSTS} 条只留最近的，并带截断警告`, async () => {
    const rows = [];
    for (let i = 0; i < X_MAX_POSTS + 5; i += 1) {
      rows.push(tw(10_000 + i, new Date(Date.UTC(2020, 0, 1) + i * 3_600_000).toUTCString(), `第 ${i} 条`));
    }
    const r = await parseSourceInput({ buffer: Buffer.from(ytd('tweets', 0, rows)), filename: 'tweets.js' });
    expect(r.x.posts).toBe(X_MAX_POSTS + 5);
    expect(r.warnings).toContain('text_truncated');
    expect(r.text).toContain(`第 ${X_MAX_POSTS + 4} 条`);
    expect(r.text).not.toContain('] 第 0 条');
  });
});
