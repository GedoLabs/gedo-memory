// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 博客 / 个人主页导入（10-18，初见「社交平台 › 博客 / 主页」）——source-parsers/social/blog-feed.mjs +
 * source-pipeline 的 stageFetchBlog。
 *
 * 钉死四件事：
 *   1. 贴的是主页：顺着 `<link rel="alternate">` 声明的订阅源读文章，而不是读首页那排目录；
 *   2. 三种订阅源都认（RSS 2.0 / Atom / JSON Feed），新的在前、按文章分节、每篇带日期；
 *   3. 没有订阅源、或订阅源读不出正文：退回读这一页本身（与普通网页导入一样）；
 *   4. 只对 platform='blog' 这样做——普通的「添加网页」照旧只读那一页（用户贴一篇文章，要的就是那一篇）。
 *
 * Run: npx vitest run test/ported/blog-feed.test.mjs
 *
 * （建账号落在假端口种子上）。没有丢的块。
 */
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

/** url → { content, contentType } | Error */
const net = new Map();
const fetched = [];
vi.mock('../../src/lib/web-fetch.mjs', async (orig) => ({
  ...(await orig()),
  fetchPublicUrl: async (url, opts = {}) => {
    fetched.push({ url, allow: opts.allowContentTypes ? String(opts.allowContentTypes) : null });
    const hit = net.get(url);
    if (!hit) throw Object.assign(new Error('目标返回 404'), { code: 'FETCH_FAILED', status: 404 });
    if (hit instanceof Error) throw hit;
    return { content: hit.content, contentType: hit.contentType, finalUrl: url, truncated: false };
  },
}));

const {
  looksLikeFeed, discoverFeedUrls, parseFeed, feedToDoc, BLOG_MAX_ENTRIES,
} = await import('../../src/services/source-parsers/social/blog-feed.mjs');
const { Store } = await import('../helpers/ported-host.mjs');
const SourceStore = await import('../../src/memory/source-store.mjs');
const { runSourceIngest } = await import('../../src/services/source-pipeline.service.mjs');
const { wipeUserMemory } = await import('../../src/memory/memory-file.service.mjs');

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>小安的博客</title>
    <item>
      <title>为什么我从大厂出来创业</title>
      <link>https://an.example.com/posts/why</link>
      <pubDate>Mon, 06 Oct 2026 10:00:00 +0000</pubDate>
      <description>摘要而已</description>
      <content:encoded><![CDATA[<p>做了六年<b>推荐系统</b>之后，我想做一件自己的事。</p><p>第二段。</p>]]></content:encoded>
    </item>
    <item>
      <title>跑完第一个半马</title>
      <link>https://an.example.com/posts/hm</link>
      <pubDate>Sun, 14 Sep 2025 08:00:00 +0800</pubDate>
      <description>&lt;p&gt;2 小时 05 分，比预想的快。&lt;/p&gt;</description>
    </item>
  </channel>
</rss>`;

const ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>An's notes</title>
  <entry>
    <title>Older note</title>
    <link rel="alternate" href="https://an.example.com/old"/>
    <updated>2024-01-02T00:00:00Z</updated>
    <summary>An older one.</summary>
  </entry>
  <entry>
    <title type="html">Shipping &amp;lt;Gedo&amp;gt;</title>
    <link rel="replies" href="https://an.example.com/new#comments"/>
    <link rel="alternate" href="https://an.example.com/new"/>
    <published>2026-09-30T12:00:00Z</published>
    <content type="html">&lt;p&gt;We shipped it today.&lt;/p&gt;</content>
  </entry>
</feed>`;

const JSON_FEED = JSON.stringify({
  version: 'https://jsonfeed.org/version/1.1',
  title: 'Micro',
  items: [
    { id: '1', url: 'https://m.example.com/1', date_published: '2026-08-01T00:00:00Z', content_text: 'Plain text post.' },
    { id: '2', url: 'https://m.example.com/2', date_published: '2026-08-03T00:00:00Z', content_html: '<p>HTML post.</p>', title: 'Two' },
  ],
});

const HOME = (head = '') => `<!doctype html><html><head><title>小安</title>${head}</head>
<body><nav>首页 归档 关于</nav><main><h1>小安</h1><p>${'我在新加坡做 AI 产品，这里记录创业和跑步。'.repeat(8)}</p>
<ul><li><a href="/posts/why">为什么我从大厂出来创业</a></li><li><a href="/posts/hm">跑完第一个半马</a></li></ul></main></body></html>`;

describe('订阅源解析', () => {
  it('认得出订阅源：看内容类型，也看开头', () => {
    expect(looksLikeFeed(RSS, 'text/xml')).toBe(true);
    expect(looksLikeFeed(ATOM, 'application/octet-stream')).toBe(true);
    expect(looksLikeFeed('', 'application/rss+xml')).toBe(true);
    expect(looksLikeFeed(JSON_FEED, 'application/json')).toBe(true);
    expect(looksLikeFeed(HOME(), 'text/html')).toBe(false);
    expect(looksLikeFeed('<?xml version="1.0"?><urlset></urlset>', 'application/xml')).toBe(false);
  });

  it('网页里声明的订阅源：相对地址补全、去重、评论订阅跳过、最多两个', () => {
    const html = HOME(`
      <link rel="alternate" type="application/rss+xml" title="评论" href="/comments/feed/">
      <link rel='alternate' type='application/rss+xml' href='/feed.xml'>
      <link type="application/atom+xml" rel="alternate" href="https://an.example.com/atom.xml">
      <link rel="alternate" type="application/rss+xml" href="/feed.xml">
      <link rel="alternate" type="application/feed+json" href="/feed.json">
      <link rel="stylesheet" type="text/css" href="/a.css">`);
    expect(discoverFeedUrls(html, 'https://an.example.com/')).toEqual([
      'https://an.example.com/feed.xml', 'https://an.example.com/atom.xml',
    ]);
    expect(discoverFeedUrls(HOME(), 'https://an.example.com/')).toEqual([]);
  });

  it('RSS：正文取 content:encoded，没有就退回 description；去标签；新的在前', async () => {
    const feed = await parseFeed(RSS, 'application/rss+xml');
    expect(feed.title).toBe('小安的博客');
    expect(feed.entries.map(e => e.date)).toEqual(['2026-10-06', '2025-09-14']);
    expect(feed.entries[0].text).toContain('做了六年推荐系统之后');
    expect(feed.entries[0].text).not.toContain('<b>');
    expect(feed.entries[0].text).not.toContain('摘要而已');
    expect(feed.entries[1].text).toBe('2 小时 05 分，比预想的快。');
  });

  it('Atom：取 alternate 链接、content 优先于 summary；JSON Feed 也认', async () => {
    const atom = await parseFeed(ATOM, 'application/atom+xml');
    expect(atom.entries[0]).toMatchObject({ title: 'Shipping <Gedo>', link: 'https://an.example.com/new', date: '2026-09-30', text: 'We shipped it today.' });
    expect(atom.entries[1].text).toBe('An older one.');
    const jf = await parseFeed(JSON_FEED, 'application/feed+json');
    expect(jf.entries.map(e => [e.date, e.text])).toEqual([['2026-08-03', 'HTML post.'], ['2026-08-01', 'Plain text post.']]);
  });

  it('成文：每篇一节（# 标题 + 日期 · 链接），最多 BLOG_MAX_ENTRIES 篇，多了带截断警告', async () => {
    const doc = feedToDoc(await parseFeed(RSS), { siteUrl: 'https://an.example.com/' });
    expect(doc.kind).toBe('doc');
    expect(doc.title).toBe('小安的博客');
    expect(doc.text.startsWith('# 为什么我从大厂出来创业\n2026-10-06 · https://an.example.com/posts/why')).toBe(true);
    expect(doc.warnings).toEqual([]);

    const many = { title: 't', entries: Array.from({ length: BLOG_MAX_ENTRIES + 5 }, (_, i) => ({ title: `p${i}`, date: null, link: '', text: `正文 ${i}` })) };
    const big = feedToDoc(many);
    expect(big.blog.entries).toBe(BLOG_MAX_ENTRIES);
    expect(big.warnings).toEqual(['text_truncated']);
    expect(() => feedToDoc({ title: 'x', entries: [{ title: '只有标题', text: '' }] })).toThrow(expect.objectContaining({ code: 'NO_CONTENT' }));
  });
});

// ══════════════════════════════════════════════════════════════════
//  真管线：贴一个链接 → 抓回来的正文
// ══════════════════════════════════════════════════════════════════

const store = Store();
const users = [];
afterAll(async () => {
  for (const id of users) {
    try { await store.wipeUser(id); wipeUserMemory(id); } catch { /* best effort */ }
  }
});
beforeEach(() => { net.clear(); fetched.length = 0; });

/** 只存档不提取：解析、分块完就停，不碰模型。 */
async function ingestUrl(url, { platform = 'blog' } = {}) {
  const u = store.createUser({ email: `blog-${randomUUID().slice(0, 8)}@example.com`, email_verified: true });
  users.push(u.id);
  const meta = SourceStore.createSource(u.id, {
    type: 'url', platform, title: url, origin: { url }, purposes: { extract: false },
  });
  await runSourceIngest({ id: `job-${meta.id}`, user_id: u.id, source_id: meta.id }, { isCanceled: () => false });
  const after = SourceStore.getSource(u.id, meta.id);
  return { source: after, text: SourceStore.readText(u.id, meta.id) || '' };
}

describe('stageFetchBlog（platform=blog 的链接来源）', () => {
  it('主页声明了订阅源 → 读的是文章，不是首页目录', async () => {
    net.set('https://an.example.com/', { content: HOME('<link rel="alternate" type="application/rss+xml" href="/feed.xml">'), contentType: 'text/html' });
    net.set('https://an.example.com/feed.xml', { content: RSS, contentType: 'application/rss+xml' });
    const { source, text } = await ingestUrl('https://an.example.com/');
    expect(source.status).toBe('done');
    expect(text).toContain('做了六年推荐系统之后');
    expect(text).toContain('# 跑完第一个半马');
    expect(text).not.toContain('这里记录创业和跑步');
    expect(source.origin.feed_url).toBe('https://an.example.com/feed.xml');
    // 订阅源要收 xml：抓的时候换了白名单
    expect(fetched.every(f => f.allow)).toBe(true);
  });

  it('贴的本身就是订阅源 → 直接读', async () => {
    net.set('https://an.example.com/atom.xml', { content: ATOM, contentType: 'application/atom+xml' });
    const { source, text } = await ingestUrl('https://an.example.com/atom.xml');
    expect(source.status).toBe('done');
    expect(text).toContain('We shipped it today.');
    expect(fetched).toHaveLength(1);
  });

  it('没有订阅源 / 订阅源坏了 → 退回读这一页', async () => {
    net.set('https://an.example.com/', { content: HOME('<link rel="alternate" type="application/rss+xml" href="/gone.xml">'), contentType: 'text/html' });
    const { source, text } = await ingestUrl('https://an.example.com/');
    expect(source.status).toBe('done');
    expect(text).toContain('这里记录创业和跑步');
    expect(fetched.map(f => f.url)).toEqual(['https://an.example.com/', 'https://an.example.com/gone.xml']);
  });

  it('普通的网页导入（不带 blog 标）照旧只读那一页，不去碰订阅源', async () => {
    net.set('https://an.example.com/', { content: HOME('<link rel="alternate" type="application/rss+xml" href="/feed.xml">'), contentType: 'text/html' });
    net.set('https://an.example.com/feed.xml', { content: RSS, contentType: 'application/rss+xml' });
    const { text } = await ingestUrl('https://an.example.com/', { platform: null });
    expect(text).toContain('这里记录创业和跑步');
    expect(fetched.map(f => f.url)).toEqual(['https://an.example.com/']);
  });
});
