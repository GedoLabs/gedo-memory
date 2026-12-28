// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * T5 图片附件视觉 OCR（AI_PLATFORM_MEMORY_INTEROP §11 第 11 项）。
 *
 * 钉死的事：
 *   1. 图片必须**先于** utf8 兜底被认出来。之前 png/jpg 会被 `toString('utf8')`
 *      当成文档过一遍，等于给提取漏斗喂乱码——这条是本批修的实际缺陷。
 *   2. 解析层零 LLM：`source-parsers` 不自己调模型，OCR 是注入的；没注入就报
 *      `OCR_UNAVAILABLE`，**不许**退回把二进制当文本。
 *   3. 摄取预算闸在**调模型之前**。提取的预算检查在分块之后，而 OCR 发生在分块
 *      之前——不显式记账的话解析阶段就是绕过速率/兜底两道闸的后门。
 *   4. 超速率是「排队中」不是「失败」（§8 限速 ≠ 限量），管线必须按 queued 处置。
 *   5. 扫描件 PDF **仍然**报 NO_TEXT_LAYER：本仓没有栅格化依赖，那是另一个决定。
 *
 * Run: npx vitest run test/ported/ocr-image.test.mjs
 *
 * ../helpers/ported-host.mjs；档位表归 account——TIER_ENTITLEMENTS 不再从 lib/entitlements 拿（适配器只转端口），
 * 本文件就地抄旧 entitlements.mjs 免费档摄取相关的几格，经 ported.rebind 种进 quota.entitlementsForTier；
 * TASKS 换成 llm/tasks 适配器的 getTask 拼的本地表（适配器只给 getTask，条目与旧 TASKS 逐字相同）。
 */

import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

// 嵌入 provider 钉成"未配置"：本文件不测补嵌，别让它去连开发机上的 Ollama。
const EMBED_ENV = ['EMBEDDING_PROVIDER', 'EMBEDDING_API_KEY'].map((k) => [k, process.env[k]]);
process.env.EMBEDDING_PROVIDER = 'openai-compatible';
delete process.env.EMBEDDING_API_KEY;

/** 逐例投喂 OCR 结果：字符串 = 返回内容，Error = 抛出。 */
const ocrReplies = [];
/** runTask 收到的调用留痕（消息形状要能被断言，否则有人改成纯文本调用也不会红）。 */
const runTaskCalls = [];

vi.mock('../../src/llm/router.mjs', () => ({
  getLLMRouter: () => ({
    runTask: async (taskId, messages, opts) => {
      runTaskCalls.push({ taskId, messages, opts });
      const next = ocrReplies.shift();
      if (next instanceof Error) throw next;
      if (next == null) throw new Error('test: no canned OCR reply queued');
      return { content: next, provenance: { task: taskId, model: 'test-vision' } };
    },
  }),
}));

const { Store, ported } = await import('../helpers/ported-host.mjs');
const { createFakePorts } = await import('../../host/fake-ports.mjs');
const { createBillingService } = await import('../../src/services/billing.service.mjs');
const { _resetEmbeddingProvider } = await import('../../src/memory/embedding-providers.mjs');
const { ocrImage, OCR_MAX_BYTES } = await import('../../src/services/ocr.service.mjs');
const { detectImageMime } = await import('../../src/services/source-parsers/doc/image.mjs');
const { parseSourceInput } = await import('../../src/services/source-parsers/index.mjs');
const { parsePdf } = await import('../../src/services/source-parsers/doc/pdf.mjs');
const { recordExtractUsage, getChunkUsage } = await import('../../src/lib/ingest-budget.mjs');
const SourceStore = await import('../../src/memory/source-store.mjs');
const CollectionStore = await import('../../src/memory/collection-store.mjs');
const { runSourceIngest } = await import('../../src/services/source-pipeline.service.mjs');
const { getTask } = await import('../../src/llm/tasks.mjs');

// 旧 lib/entitlements.mjs 免费档里摄取用到的几格（档位表归 account，这里按旧值种进 quota 端口）。
const TIER_ENTITLEMENTS = {
  free: { memoryItemsLimit: 2000, importSourcesMonthly: Number.MAX_SAFE_INTEGER, importQueueWeight: 0, extractChunksHourly: 200, extractChunksMonthly: 3000, archiveCollectionsLimit: 2, archiveFilesLimit: 30, archiveBytesLimit: 50 * 1024 * 1024 },
};
await ported.rebind({ ports: createFakePorts({ quota: { entitlementsForTier: () => TIER_ENTITLEMENTS.free } }) });
const TASKS = { 'memory.import.ocr': getTask('memory.import.ocr') };

_resetEmbeddingProvider();

const store = Store();
const billing = createBillingService(store);
const uid = (s) => `t5-${s}-${Math.random().toString(36).slice(2, 8)}`;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
const GIF = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(64, 7)]);
const WEBP = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4, 0), Buffer.from('WEBP', 'latin1'), Buffer.alloc(64, 7)]);
/** iPhone 相册原样的 HEIC：前 4 字节是盒子长度，后面 ftyp + 牌子。 */
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 0x24]), Buffer.from('ftypheic', 'latin1'), Buffer.alloc(64, 7)]);

beforeEach(() => { ocrReplies.length = 0; runTaskCalls.length = 0; });
afterAll(() => {
  for (const [k, v] of EMBED_ENV) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  _resetEmbeddingProvider();
});

describe('T5 图片识别：格式判定', () => {
  it('魔数优先认出 png/jpeg/gif/webp；扩展名与 mime 兜底；非图片返回 null', () => {
    expect(detectImageMime(PNG, {})).toBe('image/png');
    expect(detectImageMime(JPEG, {})).toBe('image/jpeg');
    expect(detectImageMime(GIF, {})).toBe('image/gif');
    expect(detectImageMime(WEBP, {})).toBe('image/webp');   // 标识在第 8 字节，只看前 4 字节会漏
    // 魔数说话，不信错填的扩展名
    expect(detectImageMime(PNG, { ext: 'txt', mime: 'text/plain' })).toBe('image/png');
    // 无魔数时才轮到扩展名 / mime
    const opaque = Buffer.alloc(64, 3);
    expect(detectImageMime(opaque, { ext: 'JPEG' })).toBe('image/jpeg');
    expect(detectImageMime(opaque, { mime: 'image/webp; charset=binary' })).toBe('image/webp');
    expect(detectImageMime(opaque, { ext: 'md', mime: 'text/markdown' })).toBe(null);
    expect(detectImageMime(Buffer.from('# 普通文档\n正文', 'utf8'), {})).toBe(null);
  });
});

describe('T5 解析层：图片走注入的 OCR，且不被 utf8 兜底吞掉', () => {
  it('注入 ocr → kind=doc + 识别出的正文', async () => {
    const parsed = await parseSourceInput({
      buffer: PNG, type: 'file', filename: 'scan.png', mime: 'image/png',
      ocr: async (buf, { mime }) => `识别自 ${mime}，${buf.length} 字节`,
    });
    expect(parsed.kind).toBe('doc');
    expect(parsed.text).toBe(`识别自 image/png，${PNG.length} 字节`);
  });

  it('不注入 ocr → OCR_UNAVAILABLE，**不许**把二进制当乱码文档放过去', async () => {
    await expect(parseSourceInput({ buffer: PNG, type: 'file', filename: 'scan.png' }))
      .rejects.toThrowError(expect.objectContaining({ code: 'OCR_UNAVAILABLE' }));
  });

  it('OCR 认不出文字 → OCR_EMPTY（不是静默产出空文档）', async () => {
    await expect(parseSourceInput({ buffer: JPEG, type: 'file', filename: 'blank.jpg', ocr: async () => '   ' }))
      .rejects.toThrowError(expect.objectContaining({ code: 'OCR_EMPTY' }));
  });

  it('读不了的图片（HEIC、TIFF、BMP、AVIF）→ UNSUPPORTED_IMAGE，**不许**当乱码文档收下，也不去调模型', async () => {
    const tiff = Buffer.concat([Buffer.from([0x49, 0x49, 0x2a, 0x00]), Buffer.alloc(64, 7)]);
    const bmp = Buffer.alloc(80, 7); bmp.write('BM', 0, 'latin1'); bmp.writeUInt32LE(bmp.length, 2);
    const avif = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypavif', 'latin1'), Buffer.alloc(64, 7)]);
    const cases = [
      { buffer: HEIC, filename: 'IMG_2031.HEIC', mime: 'image/heic' },
      { buffer: HEIC, filename: 'IMG_2031.jpg', mime: 'image/jpeg' },              // 改了名的 HEIC：文件头说了算
      { buffer: HEIC }, { buffer: tiff }, { buffer: bmp }, { buffer: avif },
      { buffer: Buffer.alloc(64, 3), filename: 'a.heif' },                         // 头认不出，看扩展名
      { buffer: Buffer.alloc(64, 3), mime: 'image/x-adobe-dng' },                  // 再不行看 mime
    ];
    let asked = 0;
    for (const c of cases) {
      await expect(parseSourceInput({ type: 'file', ...c, ocr: async () => { asked += 1; return '不该走到'; } }), JSON.stringify([c.filename, c.mime]))
        .rejects.toThrowError(expect.objectContaining({ code: 'UNSUPPORTED_IMAGE' }));
    }
    expect(asked).toBe(0);
  });

  it('不误伤：「BMW 保养记录」是文字，SVG 是文字写的，读得了的图片写错扩展名照样读', async () => {
    expect((await parseSourceInput({ buffer: Buffer.from('BMW 保养记录：十二月换了机油和滤芯，下次三月。', 'utf8'), type: 'file', filename: 'car.txt' })).text).toContain('保养记录');
    expect((await parseSourceInput({ buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><text>站点图</text></svg>', 'utf8'), type: 'file', filename: 'map.svg', mime: 'image/svg+xml' })).text).toContain('站点图');
    expect((await parseSourceInput({ buffer: PNG, type: 'file', filename: 'scan.heic', mime: 'image/heic', ocr: async () => '读出来的字' })).text).toBe('读出来的字');
  });

  it('普通文档不受影响：图片分支不误伤纯文本 / JSON', async () => {
    const doc = await parseSourceInput({ buffer: Buffer.from('# 标题\n\n正文若干。', 'utf8'), type: 'file', filename: 'a.md' });
    expect(doc.kind).toBe('doc');
    expect(doc.text).toContain('正文若干');
  });
});

describe('T5 ocr.service：调用形状与错误码', () => {
  it('走 memory.import.ocr，图片以 data URL 进 image_url，并交代"不要翻译"', async () => {
    ocrReplies.push('第一行\n第二行');
    const text = await ocrImage(PNG, { mime: 'image/png' });
    expect(text).toBe('第一行\n第二行');

    expect(runTaskCalls).toHaveLength(1);
    const [{ taskId, messages }] = runTaskCalls;
    expect(taskId).toBe('memory.import.ocr');
    const parts = messages.at(-1).content;
    expect(Array.isArray(parts)).toBe(true);   // 纯文本调用（非多模态）在这里红
    const img = parts.find((p) => p.type === 'image_url');
    expect(img.image_url.url.startsWith(`data:image/png;base64,${PNG.toString('base64').slice(0, 12)}`)).toBe(true);
    expect(messages[0].content).toMatch(/不要翻译/);
  });

  it('去掉模型偶发裹上的代码围栏', async () => {
    ocrReplies.push('```\n发票编号 A-1024\n```');
    expect(await ocrImage(JPEG, { mime: 'image/jpeg' })).toBe('发票编号 A-1024');
  });

  it('哨兵 NO_TEXT → OCR_EMPTY；空响应同', async () => {
    ocrReplies.push('NO_TEXT');
    await expect(ocrImage(PNG, { mime: 'image/png' }))
      .rejects.toThrowError(expect.objectContaining({ code: 'OCR_EMPTY' }));
    ocrReplies.push('');
    await expect(ocrImage(PNG, { mime: 'image/png' }))
      .rejects.toThrowError(expect.objectContaining({ code: 'OCR_EMPTY' }));
  });

  it('体积与类型闸在调模型之前（超大图不该先烧一次调用）', async () => {
    await expect(ocrImage(Buffer.alloc(OCR_MAX_BYTES + 1, 1), { mime: 'image/png' }))
      .rejects.toThrowError(expect.objectContaining({ code: 'IMAGE_TOO_LARGE' }));
    await expect(ocrImage(PNG, { mime: 'image/bmp' }))
      .rejects.toThrowError(expect.objectContaining({ code: 'UNSUPPORTED_IMAGE' }));
    expect(runTaskCalls).toHaveLength(0);
  });

  it('全路由失败 → OCR_UNAVAILABLE（不把 provider 的原始报错抛给用户）', async () => {
    ocrReplies.push(new Error('all routes failed: cheap#1: 404'));
    await expect(ocrImage(PNG, { mime: 'image/png' }))
      .rejects.toThrowError(expect.objectContaining({ code: 'OCR_UNAVAILABLE' }));
  });
});

describe('T5 摄取预算：OCR 不计费，但必须占块预算', () => {
  it('成功一次记 1 块、0 智能点（摄取算运营成本）', async () => { // 待修（适配器）：假端口 metering.recordUsage 存的是驼峰 opts（llmCalls），没有旧用量行的 llm_calls / billing_period / credits_deducted，块预算数出 0
    const userId = uid('budget');
    ocrReplies.push('一段文字');
    await ocrImage(PNG, { mime: 'image/png', userId, tier: 'free', billing });
    expect(getChunkUsage(userId)).toEqual({ hour: 1, month: 1 });
    const ev = store.listUsageEvents(userId, { limit: 10 }).find((e) => e.feature === 'memory.extract');
    expect(ev.credits_deducted).toBe(0);   // 有人给 OCR 挂扣点，这里红
  });

  it('超小时窗 → OCR_RATE_LIMITED，且**一次模型都不调**（闸不可绕）', async () => { // 待修（适配器）：假端口 metering.recordUsage 存的是驼峰 opts（llmCalls），没有旧用量行的 llm_calls / billing_period / credits_deducted，块预算数出 0
    const userId = uid('rate');
    recordExtractUsage(userId, TIER_ENTITLEMENTS.free.extractChunksHourly, { billing });
    ocrReplies.push('不该被用到');
    const err = await ocrImage(PNG, { mime: 'image/png', userId, tier: 'free', billing }).catch((e) => e);
    expect(err.code).toBe('OCR_RATE_LIMITED');
    expect(err.retryAfterMs).toBeGreaterThan(0);
    expect(runTaskCalls).toHaveLength(0);
  });
});

describe('T5 管线端到端', () => {
  it('图片来源 → OCR 正文 → 分块落档案', async () => {
    const userId = uid('pipe');
    const col = CollectionStore.createCollection(userId, { name: 'kb' });
    const src = SourceStore.createSource(userId, {
      type: 'file', title: 'scan.png', origin: { filename: 'scan.png', mime: 'image/png', size_bytes: PNG.length },
      collection_id: col.id, purposes: { extract: false },
    }, PNG);
    ocrReplies.push('这是扫描件里的文字内容，足够撑出一个块。'.repeat(8));

    await runSourceIngest({ id: 'job-t5', user_id: userId, source_id: src.id }, { isCanceled: () => false });

    const meta = SourceStore.getSource(userId, src.id);
    expect(meta.status).toBe('done');
    expect(meta.stats.chunk_count).toBeGreaterThan(0);
    expect(SourceStore.readText(userId, src.id)).toContain('扫描件里的文字内容');
    expect(runTaskCalls[0].taskId).toBe('memory.import.ocr');
  });

  it('拍的照片没有文件名：拿读出来的头一行当名字；页码这种不成话的跳过', async () => {
    const userId = uid('photo');
    const col = CollectionStore.createCollection(userId, { name: 'kb' });
    const add = async (title, reply, id) => {
      const src = SourceStore.createSource(userId, {
        type: 'file', title, origin: { filename: title, mime: 'image/jpeg' }, collection_id: col.id, purposes: { extract: false },
      }, Buffer.concat([JPEG, Buffer.from(id, 'latin1')]));
      ocrReplies.push(reply);
      await runSourceIngest({ id: `job-${id}`, user_id: userId, source_id: src.id }, { isCanceled: () => false });
      return SourceStore.getSource(userId, src.id);
    };
    expect((await add(null, '12\n  第三章\t留白的用法  \n留白不是空着，是让人先看见要紧的那一样。', 'p1')).title).toBe('第三章 留白的用法');
    expect((await add('IMG_2031.jpg', '第三章 留白的用法\n正文。', 'p2')).title).toBe('IMG_2031.jpg');   // 有名字的照旧
    // 证件照：判成 sensitive，上面的字只留在正文里
    const card = await add(null, '姓名 张三\n公民身份号码 11010519491231002X\n住址 某市某区某路 1 号', 'p3');
    expect(card.privacy_level).toBe('sensitive');
    expect(card.title).toBeNull();
  });

  it('HEIC 送上来：判成失败、说得出是格式不对，不留一份乱码', async () => {
    const userId = uid('heic');
    const src = SourceStore.createSource(userId, { type: 'file', title: 'IMG_2031.HEIC', origin: { filename: 'IMG_2031.HEIC', mime: 'image/heic' }, purposes: { extract: true } }, HEIC);
    await runSourceIngest({ id: 'job-heic', user_id: userId, source_id: src.id }, { isCanceled: () => false }).catch(() => {});
    const meta = SourceStore.getSource(userId, src.id);
    expect(meta.status).toBe('failed');
    expect(meta.error.code).toBe('UNSUPPORTED_IMAGE');
    expect(SourceStore.readText(userId, src.id) || '').toBe('');
    expect(runTaskCalls).toHaveLength(0);
  });

  it('OCR 超速率时来源停在 queued + throttled，**不是** failed（限速 ≠ 限量）', async () => { // 待修（适配器）：假端口 metering.recordUsage 存的是驼峰 opts（llmCalls），没有旧用量行的 llm_calls / billing_period / credits_deducted，块预算数出 0
    const userId = uid('throttle');
    recordExtractUsage(userId, TIER_ENTITLEMENTS.free.extractChunksHourly, { billing });
    const col = CollectionStore.createCollection(userId, { name: 'kb' });
    const src = SourceStore.createSource(userId, {
      type: 'file', title: 'scan.png', origin: { filename: 'scan.png', mime: 'image/png' },
      collection_id: col.id, purposes: { extract: false },
    }, PNG);

    await runSourceIngest({ id: 'job-t5-throttle', user_id: userId, source_id: src.id }, { isCanceled: () => false });

    const meta = SourceStore.getSource(userId, src.id);
    expect(meta.status).toBe('queued');
    expect(meta.stats.throttled).toBe(true);
    expect(meta.stats.throttle_reason).toBe('rate_limited');
    expect(meta.error).toBe(null);
  });
});

describe('T5 边界：扫描件 PDF 仍不接（本仓无栅格化依赖）', () => {
  it('无文字层的 PDF 报 NO_TEXT_LAYER，不悄悄转去 OCR', async () => {
    // %PDF 头 + 无文字内容：pdf-parse 抽不出文字层 → NO_TEXT_LAYER 或 PARSE_FAILED，
    // 两者都由前端接三语文案；关键是**不会**变成一次视觉调用。
    const fake = Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\ntrailer<<>>\n%%EOF\n', 'latin1');
    const err = await parsePdf(fake).catch((e) => e);
    expect(['NO_TEXT_LAYER', 'PARSE_FAILED']).toContain(err.code);
    expect(runTaskCalls).toHaveLength(0);
  });

  it('memory.import.ocr 走 cheap 首位、gedo 尾位后备（与其余感知任务同规）', () => {
    expect(TASKS['memory.import.ocr'].route).toEqual(['cheap', 'primary', 'gedo']);
    expect(TASKS['memory.import.ocr'].outputSchema).toBeUndefined(); // 输出是纯文本，不是 JSON
  });
});
