// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 压缩包导出。
 *
 * 真实导出包的几种形状，此前要么在门口整包失败，要么只读了一部分还报「完成」：
 *   ① ChatGPT 重度用户：几百上千张图片 + conversations.json —— 原来按**全部**条目计数
 *      （上限 200），这类包整包失败，而图片我们从来不读；
 *   ② 大账号的分片：conversations-000.json、-001.json… —— 原来只认 conversations.json，
 *      分片包走「最大的一个 JSON」，只读了其中一片；
 *   ③ 笔记导出（Notion / Obsidian / 一个装满 markdown 的文件夹）—— 原来只读最大的一份；
 *   ④ 谎报解压后大小的压缩包 —— 原来只看中央目录里包自己报的数字。
 *
 * Run: npx vitest run test/ported/source-zip-exports.test.mjs
 *
 */
import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { parseSourceInput, loadZipSafely, WARNINGS } from '../../src/services/source-parsers/index.mjs';

/** ChatGPT 官方导出里一段会话的最小形状（mapping 树里一问一答）。 */
const chatgptConv = (i) => ({
  title: `对话 ${i}`,
  create_time: 1_700_000_000 + i * 60,
  update_time: 1_700_000_000 + i * 60 + 30,
  mapping: {
    a: { message: { author: { role: 'user' }, content: { parts: [`第 ${i} 次问`] }, create_time: 1 } },
    b: { message: { author: { role: 'assistant' }, content: { parts: [`第 ${i} 次答`] }, create_time: 2 } },
  },
});

async function zipOf(files, { compression = 'STORE' } = {}) {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({ type: 'nodebuffer', compression });
}

const parse = (buffer, extra = {}) => parseSourceInput({ buffer, filename: 'export.zip', ...extra });

describe('① 媒体条目不算数', () => {
  it('3000 张图片 + conversations.json：照常解析出会话', async () => {
    const files = { 'conversations.json': JSON.stringify([chatgptConv(1), chatgptConv(2)]) };
    for (let i = 0; i < 3000; i += 1) files[`file-${i}.png`] = 'x';
    const r = await parse(await zipOf(files));
    expect(r.kind).toBe('conversations');
    expect(r.convs).toHaveLength(2);
    // 认出了导出结构时，其余文件（图片、chat.html）本来就不是要读的，不该吓人
    expect(r.warnings || []).not.toContain(WARNINGS.ZIP_PICKED_ONE);
  });

  it('可读条目（文本类）过多仍然拦：那才是要解压的东西', async () => {
    const files = {};
    for (let i = 0; i < 2001; i += 1) files[`notes/n-${i}.txt`] = 'x';
    await expect(loadZipSafely(await zipOf(files))).rejects.toMatchObject({ code: 'ZIP_GUARD' });
  });
});

describe('② 会话分片按文件名顺序拼成全量', () => {
  it('conversations-000 / -001 / -010：三片全读，一段不少', async () => {
    const shard = (from, n) => JSON.stringify(Array.from({ length: n }, (_, k) => chatgptConv(from + k)));
    const buf = await zipOf({
      'conversations-000.json': shard(0, 3),
      'conversations-001.json': shard(3, 4),
      'conversations-010.json': shard(7, 2),
      'chat.html': '<html>…</html>',
      'user.json': JSON.stringify({ email: 'x@example.com' }),
    });
    const r = await parse(buf, { platform: 'chatgpt' });
    expect(r.kind).toBe('conversations');
    expect(r.convs).toHaveLength(9);
    expect(r.warnings || []).not.toContain(WARNINGS.ZIP_PICKED_ONE);
  });

  it('分片里有一片坏了：整包报错，而不是悄悄少读一片', async () => {
    const buf = await zipOf({
      'conversations-000.json': JSON.stringify([chatgptConv(0)]),
      'conversations-001.json': '{ 这不是 JSON',
    });
    await expect(parse(buf)).rejects.toMatchObject({ code: 'PARSE_FAILED' });
  });
});

describe('③ 笔记导出逐份读', () => {
  it('每份笔记都进正文、各带标题；配置目录与 __MACOSX 不算内容', async () => {
    const buf = await zipOf({
      'vault/周记/第一周.md': '这周开始学尤克里里。',
      'vault/周记/第二周.md': '尤克里里会弹 C 和弦了。',
      'vault/读书/三体.md': '黑暗森林法则的那一段。',
      'vault/.obsidian/app.json': JSON.stringify({ theme: 'dark', plugins: Array(50).fill('p') }),
      '__MACOSX/vault/._第一周.md': 'binary-ish',
    });
    const r = await parse(buf);
    expect(r.kind).toBe('doc');
    for (const s of ['# vault/周记/第一周', '这周开始学尤克里里', '# vault/周记/第二周', '# vault/读书/三体', '黑暗森林']) {
      expect(r.text).toContain(s);
    }
    expect(r.text).not.toContain('theme');
    expect(r.text).not.toContain('binary-ish');
    expect(r.warnings).toEqual([]);
  });

  it('攒到正文上限就停，带「只读了一部分」的警告', async () => {
    const big = '字'.repeat(250_000);
    const buf = await zipOf({ 'a.md': big, 'b.md': big, 'c.md': big, 'd.md': big });
    const r = await parse(buf);
    expect(r.kind).toBe('doc');
    expect(r.warnings).toContain(WARNINGS.ZIP_PARTIAL);
  });

  it('HTML 笔记（Notion 导出）拆成文字，不带标签', async () => {
    const buf = await zipOf({
      'Notion/计划 1a2b.html': '<html><body><h1>计划</h1><p>十一月跑全马</p></body></html>',
      'Notion/清单 3c4d.html': '<html><body><ul><li>买跑鞋</li></ul></body></html>',
    });
    const r = await parse(buf);
    expect(r.text).toContain('十一月跑全马');
    expect(r.text).toContain('买跑鞋');
    expect(r.text).not.toMatch(/<\/?(p|li|ul|html)>/);
  });
});

describe('没认出结构的包：挑一个读，并如实说', () => {
  it('Takeout 式：最大的 JSON 被读；包里还有别的文本 → 带 zip_picked_one', async () => {
    const buf = await zipOf({
      'Takeout/My Activity/Gemini Apps/MyActivity.json': JSON.stringify([{ title: 'Asked 周末去哪儿', time: '2026-09-01T00:00:00Z' }]),
      'Takeout/说明.txt': '这是一份说明',
      'Takeout/archive_browser.html': '<html>index</html>',
    });
    const r = await parse(buf);
    expect(r.warnings).toContain(WARNINGS.ZIP_PICKED_ONE);
  });

  it('只有那一个 JSON 和各家附带的索引页 → 不带警告（索引页不是内容）', async () => {
    const buf = await zipOf({
      'Takeout/My Activity/Gemini Apps/MyActivity.json': JSON.stringify([{ title: 'Asked 周末去哪儿', time: '2026-09-01T00:00:00Z' }]),
      'Takeout/archive_browser.html': '<html>index</html>',
    });
    const r = await parse(buf);
    expect(r.warnings || []).not.toContain(WARNINGS.ZIP_PICKED_ONE);
  });
});

describe('④ 谎报大小的压缩包', () => {
  /**
   * 造一个中央目录与本地头都报「解压后 1000 字节」、实际解出 65 MB 的包。
   * 只看自报数字的防护会放它进门，然后一口气解压到内存里。
   */
  async function lyingZip() {
    const real = Buffer.alloc(65 * 1024 * 1024, 0x20);   // 65 MB 空格，DEFLATE 后只有几十 KB
    const buf = await zipOf({ 'conversations.json': real }, { compression: 'DEFLATE' });
    const LIE = 1000;
    for (let i = 0; i <= buf.length - 4; i += 1) {
      const sig = buf.readUInt32LE(i);
      if (sig === 0x04034b50) buf.writeUInt32LE(LIE, i + 22);        // 本地文件头：解压后大小
      else if (sig === 0x02014b50) buf.writeUInt32LE(LIE, i + 24);   // 中央目录：解压后大小
    }
    return buf;
  }

  it('自报的数字过得了门，读的时候按实际字节数拦下', async () => {
    const buf = await lyingZip();
    await expect(loadZipSafely(buf)).resolves.toBeTruthy();   // 门口那道只看得见自报数字
    await expect(parse(buf)).rejects.toMatchObject({ code: 'ZIP_GUARD' });
  }, 30_000);
});
