// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * LinkedIn / Facebook 数据导出导入（10-18，初见「社交平台」）——source-parsers/social/linkedin-archive.mjs、
 * facebook-archive.mjs，经由 parseSourceInput 的压缩包分支。
 *
 * 钉死四件事：
 *   1. 认得出两家的导出包（含分片、新旧路径），也认得单独传上来的 Facebook 帖子文件
 *   2. 只读履历与帖子：LinkedIn 的人脉 / 私信 / 联系方式列、Facebook 的私信 / 好友，一个字都不进正文；
 *      认出是 Facebook 的包却没有帖子 → 报 NO_CONTENT，不退回去「挑最大的 JSON」
 *   3. LinkedIn 的 CSV 怪癖：表头前的 Notes 行、引号里的逗号与换行、`""`；按表头取列，缺文件照常
 *   4. Facebook 的编码老毛病（UTF-8 字节被当 latin-1 转义）修回来；新的在前、按月分节、每条带日期
 *
 * Run: npx vitest run test/ported/social-archive-import.test.mjs
 *
 */
import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { parseSourceInput } from '../../src/services/source-parsers/index.mjs';
import { parseCsv, csvRecords } from '../../src/services/source-parsers/social/linkedin-archive.mjs';
import { fixMojibake } from '../../src/services/source-parsers/social/facebook-archive.mjs';

async function zipOf(files) {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({ type: 'nodebuffer' });
}
const parseZip = async (files, platform) => parseSourceInput({ buffer: await zipOf(files), filename: 'export.zip', platform });

/** UTF-8 字节逐个当 latin-1 写出来——Facebook 导出里字符串的样子。 */
const mangle = (s) => Buffer.from(s, 'utf8').toString('latin1');

const PROFILE = [
  'First Name,Last Name,Maiden Name,Address,Birth Date,Headline,Summary,Industry,Zip Code,Geo Location,Twitter Handles,Websites,Instant Messengers',
  'An,Lee,,"12 Secret Rd, #05-01",1990-01-02,Product lead at Gedo,"I build memory for AI.\nBefore that, six years on recsys.",Software,048583,Singapore,@anlee,[PERSONAL:https://an.example.com],skype:an.secret',
].join('\n');
const POSITIONS = [
  'Company Name,Title,Description,Location,Started On,Finished On',
  'Gedo,Product lead,"Own onboarding, memory import",Singapore,Jan 2025,',
  'BigCo,Senior engineer,Recommendation systems,Beijing,Jul 2018,Dec 2024',
].join('\n');
const EDUCATION = 'School Name,Start Date,End Date,Notes,Degree Name,Activities\nTsinghua University,2010,2014,,BEng Computer Science,Running club\n';
const SKILLS = 'Name\nProduct management\nMachine learning\n';
const SHARES = [
  'Date,ShareLink,ShareCommentary,SharedUrl,MediaUrl,Visibility',
  '2025-03-01 09:00:00,https://www.linkedin.com/feed/update/1,"""Shipped our first release, finally.""",,,MEMBER_NETWORK',
  '2026-09-30 12:00:00,https://www.linkedin.com/feed/update/2,"Hiring!\nWe need a designer who ""gets"" memory.",https://gedo.ai/jobs,,PUBLIC',
  '2026-09-01 12:00:00,https://www.linkedin.com/feed/update/3,,https://example.com/repost,,PUBLIC',
].join('\n');
const CONNECTIONS = 'Notes:\n"When exporting your connection data, you may notice that some of the email addresses are missing."\n\nFirst Name,Last Name,URL,Email Address,Company,Position,Connected On\nBob,Secret,https://linkedin.com/in/bob,bob.secret@example.com,X,Y,01 Jan 2020\n';
const MESSAGES = 'CONVERSATION ID,FROM,TO,CONTENT\n1,Carol Secret,An Lee,"private message text"\n';
const EMAILS = 'Email Address,Confirmed,Primary\nan.secret@example.com,Yes,Yes\n';

describe('LinkedIn 数据导出', () => {
  it('CSV：引号里的逗号与换行、"" 转义；表头前的 Notes 行跳过', () => {
    expect(parseCsv('a,b\n"x, y","line1\nline2"\n"he said ""hi""",\n')).toEqual([
      ['a', 'b'], ['x, y', 'line1\nline2'], ['he said "hi"', ''],
    ]);
    const recs = csvRecords(CONNECTIONS, ['First Name', 'URL']);
    expect(recs).toHaveLength(1);
    expect(recs[0]['first name']).toBe('Bob');
  });

  it('整包：履历、教育、技能、帖子进正文；人脉、私信、邮箱、地址 / 生日 / 邮编 / 即时通讯一个字都不进', async () => {
    const parsed = await parseZip({
      'Profile.csv': PROFILE, 'Positions.csv': POSITIONS, 'Education.csv': EDUCATION, 'Skills.csv': SKILLS,
      'Shares.csv': SHARES, 'Connections.csv': CONNECTIONS, 'messages.csv': MESSAGES, 'Email Addresses.csv': EMAILS,
    }, 'linkedin');
    expect(parsed.kind).toBe('doc');
    const t = parsed.text;
    expect(t).toContain('# LinkedIn profile');
    expect(t).toContain('Name: An Lee');
    expect(t).toContain('Headline: Product lead at Gedo');
    expect(t).toContain('Location: Singapore');
    expect(t).toContain('I build memory for AI.');
    expect(t).toContain('- Product lead · Gedo (Jan 2025 – present · Singapore)');
    expect(t).toContain('  Own onboarding, memory import');
    expect(t).toContain('- Senior engineer · BigCo (Jul 2018 – Dec 2024 · Beijing)');
    expect(t).toContain('- Tsinghua University · BEng Computer Science (2010 – 2014)');
    expect(t).toContain('Product management, Machine learning');
    // 帖子：新的在前、按月分节；外层引号剥掉、换行收成「 / 」；没有一句话的转发跳过
    expect(t.indexOf('# LinkedIn 2026-09')).toBeLessThan(t.indexOf('# LinkedIn 2025-03'));
    expect(t).toContain('[2026-09-30] Hiring! / We need a designer who "gets" memory.');
    expect(t).toContain('[2025-03-01] Shipped our first release, finally.');
    expect(t).not.toContain('example.com/repost');
    expect(parsed.linkedin).toEqual({ posts: 2, profile: true });
    for (const secret of ['Secret Rd', '1990-01-02', '048583', 'skype', '@anlee', 'bob.secret', 'Bob', 'Carol', 'private message', 'an.secret@']) {
      expect(t, secret).not.toContain(secret);
    }
  });

  it('只有个人资料那几项（快速导出，几分钟就到的那份）、放在子目录里也认', async () => {
    const parsed = await parseZip({ 'Basic_LinkedInDataExport_10-18-2026/Positions.csv': POSITIONS });
    expect(parsed.text).toContain('# Experience');
    expect(parsed.text).not.toContain('# LinkedIn profile');
    expect(parsed.linkedin.posts).toBe(0);
  });

  it('表都在、却一行能用的都没有 → NO_CONTENT', async () => {
    await expect(parseZip({ 'Profile.csv': 'First Name,Last Name\n', 'Connections.csv': CONNECTIONS }))
      .rejects.toMatchObject({ code: 'NO_CONTENT' });
  });
});

const fbPost = (ts, post, extra = {}) => ({ timestamp: ts, data: [{ post, update_timestamp: ts }], title: 'An Lee updated status.', ...extra });
const FB_POSTS = [
  fbPost(1727690000, mangle('今天跑完了第一个半马，2 小时 05 分。')),            // 2024-09-30
  fbPost(1759226400, mangle('Café 开业了 🎉\n欢迎来坐坐')),                       // 2025-09-30
  { timestamp: 1759000000, attachments: [{ data: [{ external_context: { url: 'https://example.com/a' } }] }], title: 'An Lee shared a link.' },
  fbPost(1727690000, mangle('今天跑完了第一个半马，2 小时 05 分。')),            // 重复的一条
];
const FB_MESSAGES = JSON.stringify({ participants: [{ name: 'Dana Secret' }], messages: [{ sender_name: 'Dana Secret', content: 'secret message body' }] });
const FB_FRIENDS = JSON.stringify({ friends_v2: [{ name: 'Erin Secret', timestamp: 1 }] });

describe('Facebook「导出你的信息」', () => {
  it('编码老毛病修回来；正常的字符串原样不动', () => {
    expect(fixMojibake(mangle('á 你好'))).toBe('á 你好');
    expect(fixMojibake('café')).toBe('café');           // 真正的 latin-1：解不干净就不换
    expect(fixMojibake('你好')).toBe('你好');            // 本来就是好的
    expect(fixMojibake('plain')).toBe('plain');
  });

  it('新版路径整包：只读帖子；私信、好友不进正文；新的在前、去重、只有链接的跳过', async () => {
    const parsed = await parseZip({
      'your_facebook_activity/posts/your_posts__check_ins__photos_and_videos_1.json': JSON.stringify(FB_POSTS),
      'your_facebook_activity/messages/inbox/dana_1/message_1.json': FB_MESSAGES,
      'connections/friends/your_friends.json': FB_FRIENDS,
      'personal_information/profile_information/profile_information.json': JSON.stringify({ profile_v2: { emails: { emails: ['an.secret@example.com'] } } }),
    }, 'facebook');
    expect(parsed.kind).toBe('doc');
    const t = parsed.text;
    expect(t.startsWith('# Facebook 2025-09\n\n[2025-09-30] Café 开业了 🎉 / 欢迎来坐坐')).toBe(true);
    expect(t).toContain('# Facebook 2024-09');
    expect(t).toContain('[2024-09-30] 今天跑完了第一个半马，2 小时 05 分。');
    expect(t.match(/第一个半马/g)).toHaveLength(1);
    expect(parsed.facebook.posts).toBe(2);
    for (const secret of ['Dana', 'secret message', 'Erin', 'an.secret', 'example.com/a', 'updated status']) {
      expect(t, secret).not.toContain(secret);
    }
  });

  it('旧版路径与分片都认', async () => {
    const parsed = await parseZip({
      'posts/your_posts_1.json': JSON.stringify([fbPost(1700000000, 'part one')]),
      'posts/your_posts_2.json': JSON.stringify([fbPost(1710000000, 'part two')]),
    });
    expect(parsed.text).toContain('part one');
    expect(parsed.text).toContain('part two');
  });

  it('认出是 Facebook 的包却没有帖子 → NO_CONTENT，不退回去读私信', async () => {
    await expect(parseZip({
      'your_facebook_activity/messages/inbox/dana_1/message_1.json': FB_MESSAGES,
      'connections/friends/your_friends.json': FB_FRIENDS,
    })).rejects.toMatchObject({ code: 'NO_CONTENT' });
  });

  it('导出时选了 HTML：读帖子那个 HTML，别的不读', async () => {
    const parsed = await parseZip({
      'your_facebook_activity/posts/your_posts__check_ins__photos_and_videos_1.html': '<html><body><div>My first post here</div></body></html>',
      'your_facebook_activity/messages/inbox/dana_1/message_1.html': '<html><body>secret message body</body></html>',
    });
    expect(parsed.text).toContain('My first post here');
    expect(parsed.text).not.toContain('secret message');
  });

  it('单独传 your_posts_1.json 也按帖子读（不当成记忆清单、不拍平）', async () => {
    const parsed = await parseSourceInput({ buffer: Buffer.from(JSON.stringify(FB_POSTS)), filename: 'your_posts_1.json', platform: 'facebook' });
    expect(parsed.kind).toBe('doc');
    expect(parsed.warnings || []).not.toContain('json_flattened');
    expect(parsed.text).toContain('[2025-09-30] Café 开业了');
  });

  it('Instagram 的导出包（也有 personal_information/）不被误认成 Facebook', async () => {
    // 走的是老的通用分支（挑一个 JSON 读）——这里只钉「不是 Facebook 那条『没找到帖子』」。
    const r = await parseZip({
      'personal_information/personal_information.json': JSON.stringify({ profile_user: [{ string_map_data: { Name: { value: 'An' } } }] }),
      'your_instagram_activity/content/posts_1.json': JSON.stringify([{ media: [{ title: 'A long Instagram caption about running my first half marathon in Singapore.', creation_timestamp: 1 }] }]),
    }).catch(e => e);
    expect(String(r?.message || '')).not.toContain('Facebook');
  });
});
