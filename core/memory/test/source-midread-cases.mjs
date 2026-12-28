// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 资料还在读，他在详情里动了手（标敏感、标私密、关掉「发给模型」）：读完还是他定的那一档，规则判出来的理由照记；
 * 关着的，剩下的一个字都不再送出去——认字、提取、进原文层、算向量、分身能不能用，都照他定的来。已经送过的不追。
 * 同一套用例对两棵树各跑一遍；
 * 真后端、两种接线。
 */
const SENSITIVE = { privacy_level: 'sensitive' };
const PRIVATE = { privacy_level: 'private' };
const OFF = { ai_processing_allowed: false };
const OPEN = { ai_processing_allowed: true };

const PLAIN = '周末想去近郊走走，路线还没定。';
const WITH_PHONE = '联系人的手机是 13800138000，周三之前打一个。';
const ID_CARD = '办签证用的，身份证号 110101199003074514。';
/** 够长，必然切成好几块；每段开头带编号，认得出送出去的是哪一块。 */
const LONG = Array.from({ length: 12 }, (_, i) => `# 第 ${i} 节\n\n${`这是第 ${i} 节的填充文字，内容本身不重要。`.repeat(60)}`).join('\n\n');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const ON_PHOTO = '冰箱上的便条\n牛奶喝完了';
const TALK = [{
  title: '搬家', create_time: 1_790_000_000, update_time: 1_790_000_100,
  mapping: {
    a: { message: { id: 'm1', author: { role: 'user' }, content: { parts: ['我打算下个月搬去杭州'] }, create_time: 1_790_000_000 } },
    b: { message: { id: 'm2', author: { role: 'assistant' }, content: { parts: ['可以先看看西湖区'] }, create_time: 1_790_000_005 } },
  },
}];
/** 每块提出来的那一条：互不相干，免得被当成重复的。 */
const FACTS = [
  '在 Northwind 做基础设施', '周末常去近郊徒步', '对花生过敏', '正在学西班牙语', '每天早上跑五公里', '养了一只叫团子的猫', '只喝无糖乌龙茶', '大学读的是物理',
  '十一月要跑第一个全马', '妹妹在慕尼黑读研', '用 Neovim 写代码', '每周三晚上练尤克里里', '不喜欢开会超过半小时', '冬天会去北海道滑雪',
];

/** 假模型：asked 记着每次送出去的字（照片记成「照片」）；onAsk(第几次) 就是他动手的那一刻。 */
export function fakeModel() {
  let nth = 0;
  const model = {
    asked: [], onAsk: null, isAvailable: () => true,
    async runTask(_task, messages) {
      const said = messages[1].content;
      const photo = Array.isArray(said);
      model.asked.push(photo ? '照片' : said);
      model.onAsk?.(model.asked.length);
      if (photo) return { content: ON_PHOTO };
      const items = [{ kind: 'memory', type: 'important_info', content: FACTS[nth++ % FACTS.length], confidence: 0.9 }];
      return { json: items, content: JSON.stringify(items) };
    },
  };
  return model;
}

/** 假向量服务：fetch 换成它；sent 记着送出去的每一段字，onSend(第几次) 同上。 */
export function fakeEmbedder() {
  const embedder = {
    sent: [], onSend: null,
    env: { EMBEDDING_PROVIDER: 'openai-compatible', EMBEDDING_BASE_URL: 'http://127.0.0.1:9/v1', EMBEDDING_DIM: '8', EMBEDDING_API_KEY: 'test-key' },
    async fetch(_url, init) {
      const input = [].concat(JSON.parse(init.body).input);
      embedder.sent.push(...input);
      embedder.onSend?.(embedder.sent.length);
      return { ok: true, json: async () => ({ data: input.map(() => ({ embedding: Array(8).fill(0.125) })) }) };
    },
  };
  return embedder;
}

/**
 * kit：{ SourceStore, Raw, runSourceIngest, drainEmbedBacklog, reconcileUserVectors, mayLeaveToPersona, model, embedder,
 *        user(标签) 建号回 id, pending(userId, sourceId) 待确认的条数, used(userId) 这一小时用了几块, spend(userId, n) 先用掉几块, hourly 一小时的额度 }
 */
export function sourceMidreadCases({ describe, it, expect, vi, beforeEach }, {
  SourceStore, Raw, runSourceIngest, drainEmbedBacklog, reconcileUserVectors, mayLeaveToPersona, model, embedder, user, pending, used, spend, hourly,
}) {
  const { createSource, getSource, updateSource, readChunks, readText } = SourceStore;
  const file = (userId, text, fields = {}) => createSource(userId, { type: 'text', title: '一份资料', origin: {}, ...fields }, Buffer.from(text)).id;
  /** 他在详情里动手，和 PATCH /v1/memory/sources/:id 写的一样。 */
  const set = (userId, id, body) => updateSource(userId, id, { ...body, ...('privacy_level' in body ? { privacy_set_by: 'user' } : {}) });
  const read = async (userId, id) => {
    await runSourceIngest({ id: `job-${id}`, user_id: userId, source_id: id }, { isCanceled: () => false });
    await drainEmbedBacklog();
    return getSource(userId, id);
  };
  /** 刚开始解析他就动了手：read 跑到第一个 await 才交回来，这时正文还没读完。 */
  const readWhile = async (userId, id, body) => {
    const reading = read(userId, id);
    expect(getSource(userId, id).status).toBe('parsing');
    if (body) set(userId, id, body);
    return reading;
  };
  const embedded = (userId, id) => readChunks(userId, id).filter((c) => c.embedding).length;

  beforeEach(() => { model.asked.length = 0; model.onAsk = null; embedder.sent.length = 0; embedder.onSend = null; });

  describe('刚开始读他就动了手：读完还是他定的那一档', () => {
    it('标了敏感、关掉了「发给模型」：一块都没送出去，向量也不算；正文还在', async () => {
      for (const [body, level] of [[SENSITIVE, 'sensitive'], [OFF, 'private']]) {
        const userId = user('early');
        const id = file(userId, WITH_PHONE);
        const meta = await readWhile(userId, id, body);
        expect([model.asked, embedder.sent]).toEqual([[], []]);
        expect(meta).toMatchObject({ status: 'done', privacy_level: level, privacy_reasons: ['contact'], index_state: 'unavailable' });
        expect([meta.stats.extract_skipped_privacy, pending(userId, id)]).toEqual([1, 0]);
        expect(readText(userId, id)).toBe(WITH_PHONE);
      }
    });

    it('标了私密：照样读，不进分身', async () => {
      const userId = user('private');
      const id = file(userId, PLAIN);
      const meta = await readWhile(userId, id, PRIVATE);
      expect(meta).toMatchObject({ status: 'review', privacy_level: 'private', privacy_reasons: [], index_state: 'ready' });
      expect(model.asked).toHaveLength(1);
      expect(mayLeaveToPersona(meta, FACTS[0])).toBe(false);
    });

    it('规则判敏感、他说普通：听他的，理由照记', async () => {
      const userId = user('mine');
      const id = file(userId, ID_CARD);
      const meta = await readWhile(userId, id, { privacy_level: 'normal' });
      expect(meta).toMatchObject({ status: 'review', privacy_level: 'normal', privacy_reasons: ['cn_id'] });
      expect(model.asked).toHaveLength(1);
    });

    it('他没动手：规则判什么就是什么', async () => {
      const userId = user('rule');
      const [plain, card] = [file(userId, PLAIN), file(userId, ID_CARD)];
      expect(await readWhile(userId, plain)).toMatchObject({ status: 'review', privacy_level: 'normal', index_state: 'ready' });
      expect(model.asked).toHaveLength(1);
      expect(await readWhile(userId, card)).toMatchObject({ status: 'done', privacy_level: 'sensitive', privacy_reasons: ['cn_id'] });
      expect(model.asked).toHaveLength(1);
      expect(embedder.sent).toEqual([PLAIN]);   // 判敏感的，向量也不送
    });

    it('导入的聊天：关掉了，原话不进原文层；没关的照进', async () => {
      const read4 = async (body) => {
        const userId = user('talk');
        const id = createSource(userId, { type: 'chat_export', platform: 'chatgpt', title: '聊天', origin: { filename: 'conversations.json' } }, Buffer.from(JSON.stringify(TALK))).id;
        const meta = await readWhile(userId, id, body);
        return [meta.stats.conv_count, Raw.listRawEntries(userId, { includeHidden: true }).length];
      };
      expect(await read4(null)).toEqual([1, 2]);
      for (const body of [SENSITIVE, OFF]) expect(await read4(body)).toEqual([1, 0]);
    });
  });

  describe('提取到一半他关掉了：剩下的不再送', () => {
    it('读过的几块照算；放开以后从停下的地方接着读，读过的不再送', async () => {
      for (const body of [SENSITIVE, OFF]) {
        const userId = user('half');
        const id = file(userId, LONG);
        model.asked.length = 0;
        model.onAsk = (n) => { if (n === 2) set(userId, id, body); };
        const meta = await read(userId, id);
        const chunks = readChunks(userId, id);
        const total = chunks.length;
        expect(total).toBeGreaterThan(4);
        expect(model.asked).toHaveLength(2);
        expect(meta).toMatchObject({ status: 'review', extract_cursor: { next: 2, total }, progress: { chunks_done: 2, chunks_total: total } });
        // 「没有发给 AI」那句只说给一块都没送过的听：这份送过两块，另记一格
        expect([meta.stats.extract_stopped_privacy, meta.stats.extract_skipped_privacy ?? 0]).toEqual([1, 0]);
        expect([pending(userId, id), used(userId)]).toEqual([2, 2]);

        model.onAsk = null;
        model.asked.length = 0;
        set(userId, id, OPEN);
        expect(await read(userId, id)).toMatchObject({ status: 'review', extract_cursor: { next: total, total } });
        expect(model.asked.map((text) => chunks.findIndex((c) => text.includes(c.text.slice(0, 200))))).toEqual(chunks.slice(2).map((c) => c.i));
      }
    });

    it('等下一个钟头接着读的那会儿关掉的：一块都不再送，不再说在排队', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-09-15T12:00:00Z'));   // 月中：往后拨两小时不跨计费的月
        const userId = user('wait');
        const id = file(userId, LONG);
        spend(userId, hourly - 3);
        expect(await read(userId, id)).toMatchObject({ status: 'queued', extract_cursor: { next: 3 }, stats: { throttled: true } });
        set(userId, id, SENSITIVE);
        vi.setSystemTime(new Date('2026-09-15T14:00:00Z'));
        const meta = await read(userId, id);
        expect(model.asked).toHaveLength(3);
        expect(meta).toMatchObject({ status: 'review', extract_cursor: { next: 3 }, stats: { extract_stopped_privacy: 1, throttled: false } });
        expect(pending(userId, id)).toBe(3);
      } finally { vi.useRealTimers(); }
    });
  });

  describe('照片', () => {
    const photo = (userId) => createSource(userId, { type: 'file', title: null, origin: { filename: null, mime: 'image/png' } }, PNG).id;

    it('排队的时候就关了：图不送去认字；放开再读，从头认', async () => {
      for (const body of [SENSITIVE, OFF]) {
        const userId = user('photo');
        const id = photo(userId);
        model.asked.length = 0;
        set(userId, id, body);
        const meta = await read(userId, id);
        expect(model.asked).toEqual([]);
        expect([meta.status, meta.error, meta.stats.extract_skipped_privacy]).toEqual(['done', null, 1]);
        set(userId, id, OPEN);
        expect((await read(userId, id)).status).toBe('review');
        expect(model.asked[0]).toBe('照片');
        expect(model.asked).toHaveLength(2);
      }
    });

    it('认字的时候关的：认出来的字留着，不送去提取，也不拿头一行当名字', async () => {
      for (const [body, asked, title] of [[null, 2, '冰箱上的便条'], [SENSITIVE, 1, null], [OFF, 1, null]]) {
        const userId = user('ocr');
        const id = photo(userId);
        model.asked.length = 0;
        model.onAsk = (n) => { if (n === 1 && body) set(userId, id, body); };
        const { title: named } = await read(userId, id);
        expect([model.asked.length, named, readText(userId, id)]).toEqual([asked, title, ON_PHOTO]);
      }
    });
  });

  describe('算向量', () => {
    const archive = (userId) => file(userId, LONG, { collection_id: 'col_x', purposes: { extract: false } });

    it('算到一半关掉：下一批不送，夜里也不补；放开了夜里补齐', async () => {
      const userId = user('vec');
      const id = archive(userId);
      embedder.onSend = (n) => { if (n === 1) set(userId, id, OFF); };   // 一批 4 块一起送的：头一批送出去了，不追
      expect((await read(userId, id)).index_state).toBe('partial');
      const total = readChunks(userId, id).length;
      expect(total).toBeGreaterThan(4);
      expect([embedder.sent.length, embedded(userId, id)]).toEqual([4, 4]);
      expect(await reconcileUserVectors(userId)).toMatchObject({ chunksEmbedded: 0, chunksPending: 0 });
      expect(embedder.sent).toHaveLength(4);
      set(userId, id, OPEN);
      expect(await reconcileUserVectors(userId)).toMatchObject({ chunksEmbedded: total - 4, chunksPending: 0 });
      expect([embedded(userId, id), getSource(userId, id).index_state]).toEqual([total, 'ready']);
    });

    it('夜里补到一半关掉：下一批不送', async () => {
      const userId = user('night');
      const id = archive(userId);
      set(userId, id, OFF);
      await read(userId, id);
      expect(embedder.sent).toEqual([]);
      set(userId, id, OPEN);
      embedder.onSend = (n) => { if (n === 1) set(userId, id, SENSITIVE); };
      set(userId, id, { ai_processing_allowed: null });
      await reconcileUserVectors(userId);
      expect([embedder.sent.length, embedded(userId, id), getSource(userId, id).index_state]).toEqual([4, 4, 'partial']);
    });

    it('导入聊天的原话：关掉就停，放开接着补', async () => {
      const userId = user('rawvec');
      const id = createSource(userId, { type: 'chat_export', platform: 'chatgpt', title: '聊天', origin: {} }, Buffer.from('[]')).id;
      Raw.ingestRawImport(userId, { sourceId: id, conversations: [{ messages: [1, 2, 3, 4].map((n) => ({ role: n % 2 ? 'user' : 'assistant', text: `第 ${n} 句说的是搬家`, id: `m${n}` })) }] });
      embedder.onSend = (n) => { if (n === 1) set(userId, id, OFF); };
      expect(await Raw.embedRawForSource(userId, id, { batch: 1 })).toEqual({ entries: 1, pairs: 0 });
      expect(await Raw.embedRawForSource(userId, id, { batch: 1 })).toEqual({ entries: 0, pairs: 0 });
      expect(embedder.sent).toHaveLength(1);
      set(userId, id, OPEN);
      embedder.onSend = (n) => { if (n === 5) set(userId, id, OFF); };   // 逐句的 4 条补完，一问一答的刚送第一条
      expect(await Raw.embedRawForSource(userId, id, { batch: 1 })).toEqual({ entries: 3, pairs: 1 });
      expect(embedder.sent).toHaveLength(5);
    });
  });
}
