// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 回发一个上传件（2026-11-10 认领：avatar 第 5 批点名 http.serveUpload 无人认领；chat 的 routes/file-shares.mjs 也在等）。
 * 搬自旧树 domains/public/routes.mjs 的 serveUpload 闭包，行为逐条不变：
 *   · GET /public/v1/uploads/:file 与 GET /public/v1/file-shares/:token/file 共用这一份，好让分享链接与签名链接走**同一套**头
 *     （html 壳页与沙箱、私有件不进共享缓存、不带 Referer）。**调用方必须先把过关**（签名 / 分享链接有效），这里只管怎么回发。
 *   · 本地卷有就流式回发（密封件按块解密）；本地没有、配了对象存储——视频与音频 302 到五分钟有效的预签名地址，其余经我们自己取来回发。
 *   · 分段请求只支持单段；越界回 416；多段或写错了回整文件（规范允许）。
 *
 * 全部依赖注入（http 子模块不 import platform / vault）：由 core/kernel/index.mjs 组装进 kernel.http.serveUpload。
 * html 被当文档直开时的壳页（旧 lib/page-sandbox.mjs 的 buildShellHtml / shellHeaders / wantsDocument）归 skills 模块，
 * 内核只认一个挂点 registerPageWrap；没挂（skills 还没装）就照原样回发——头里本来就带 sandbox 策略（RAW_PAGE_CSP），脚本不跑，
 * 与旧树「内联不划算（太大）」那条回落路径同一个行为。
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { UPLOADS_DIR, uploadResponseHeaders, isHtmlUpload, redirectsToObjectStore } from './uploads.mjs';

/** 直开 html 时内联进壳页的上限；再大就照原样回发（脚本不跑）。 */
export const PAGE_WRAP_MAX_BYTES = 5 * 1024 * 1024;

let pageWrapHook = null;
/**
 * skills 装载时挂：`{ wants(headers) → boolean, build({ page, title }) → string, headers() → object, maxBytes? }`。
 * build 回完整壳页 html；headers 回壳页自己的响应头（CSP 等）。传 null 摘掉。
 */
export function registerPageWrap(hook) {
  if (hook != null && !(typeof hook.wants === 'function' && typeof hook.build === 'function' && typeof hook.headers === 'function')) {
    throw new Error('registerPageWrap: hook needs wants / build / headers');
  }
  pageWrapHook = hook || null;
}

/** 落盘名 → 给人看的名字（沙箱产物是 `sbx_<属主>_<随机>_<原名>`；与 shared-utils 的 displayNameOfUpload 同一条规矩）。 */
export function uploadDisplayName(file) {
  const m = /^sbx_[A-Za-z0-9]+_[A-Za-z0-9-]+_(.+)$/.exec(String(file || ''));
  return m ? m[1] : String(file || '');
}

/**
 * @param {object} deps
 * @param {Function} deps.sendJson @param {Function} deps.corsHeaders
 * @param {Function} deps.resolveUploadForServe @param {Function} deps.readUploadBuffer @param {Function} deps.getObject @param {Function} deps.parseRange
 * @param {() => object} deps.vault  取 vault 门面（要 seal.openUpload / seal.createUploadReadStream / seal.parseUploadHeader? / unlock.ensureSession）
 * @param {(event: string, fields?: object) => void} [deps.warn]  事件名按内核 log 的口径（字母数字开头、只含 _.:/#+-）
 */
export function createServeUpload({ sendJson, corsHeaders, resolveUploadForServe, readUploadBuffer, getObject, parseRange, vault, warn = (event, fields) => console.warn(event, fields) }) {
  /** 对象存储里的一个对象整份读进内存（密封件要整份解开时用）。不存在返回 null。 */
  async function readUploadBufferAll(objectKey) {
    const obj = await getObject(objectKey);
    if (!obj) return null;
    const chunks = [];
    const reader = obj.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }

  /**
   * @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res @param {string} file 落盘名（已 basename）
   * @param {{ private_?: boolean, download?: boolean, downloadName?: string|null, cacheControl?: string|null }} [opts]
   *   · downloadName：给人看的文件名（分享链接用），进 Content-Disposition 与壳页标题；
   *   · cacheControl：盖掉缺省的缓存策略（分享链接要 no-store：关掉分享就得立刻打不开）。
   */
  return async function serveUpload(req, res, file, { private_ = false, download = false, downloadName = null, cacheControl = null } = {}) {
    const seal = () => vault().seal;
    const ensureSession = (owner) => vault().unlock.ensureSession(req, res, owner, { purpose: 'share' });
    // content-type 与附加头查表（http/uploads.mjs）：认不出的扩展名不再冒充 image/jpeg；html/svg 带 sandbox 与断网策略（S5）。
    const typeHeaders = uploadResponseHeaders(file, { download });
    // 分享链接回发时用给人看的名字（落盘名里有账号 id 前段，不该出现在别人的下载框里）。认不出的类型照旧是 attachment。
    if (downloadName) {
      const disp = download || typeHeaders['content-disposition'] ? 'attachment' : 'inline';
      typeHeaders['content-disposition'] = `${disp}; filename*=UTF-8''${encodeURIComponent(downloadName)}`;
    }
    // 私有件禁止任何共享缓存留存：前面挂着 Cloudflare，png/jpg/pdf 都在它按扩展名缓存的默认清单里。
    // 浏览器自己可以短暂缓存（同一张图在一屏里会被渲染多次），共享缓存一概不行。
    const html = isHtmlUpload(file);
    const cacheHeaders = {
      // html：`no-transform`——前面的 CDN 不许改写它（壳页的内联脚本一个字都不能变，它的哈希是写死在策略里的）
      'cache-control': `${cacheControl || (private_ ? 'private, max-age=300' : 'public, max-age=86400')}${html ? ', no-transform' : ''}`,
      // 私有件不带 Referer 出门：在浏览器里打开的 PDF / 页面上点一条外链，地址里的签名不该跟着走。
      ...(private_ ? { 'x-robots-tag': 'noindex, nofollow', 'referrer-policy': 'no-referrer' } : {}),
      // 同一个 html 地址按来意回两种东西（下面那一段），缓存要分开存
      ...(html ? { vary: 'sec-fetch-dest, accept' } : {}),
    };

    // S2（§6.9）：本地卷上有就流式回发；本地没有、配了对象存储——视频与音频 302 到五分钟有效的预签名地址，其余经我们自己取来回发。
    const where = resolveUploadForServe(file, {
      contentType: typeHeaders['content-type'] || null,
      disposition: typeHeaders['content-disposition'] || null,
      redirect: redirectsToObjectStore(typeHeaders['content-type']),
    });
    if (!where) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
    // 密封的私有件：签名 / 分享链接打开时主人多半不在场，先给主人要附件层钥匙（share 用途）
    if (where.sealed && !(await ensureSession(where.sealed.owner))) return undefined;

    // S5：html 被当成文档打开——回的不是原文，而是一份把原文内联进去的壳页
    // （缺省静态，点了「运行脚本」才跑，在两层沙箱与断网策略里）。原样回发一份带脚本的顶层页面拦不住它把自己导航走。
    // fetch、下载、原生下载器拿到的仍是原文（下面），那一份脚本不跑。
    const wrap = pageWrapHook;
    if (html && !download && wrap && wrap.wants(req.headers)) {
      let buf = null;
      try { buf = await readUploadBuffer(file, { maxBytes: wrap.maxBytes || PAGE_WRAP_MAX_BYTES }); }
      catch (e) {
        warn('uploads.object_read_failed', { file, reason: String(e?.code || e?.message || e) });
        return sendJson(res, 502, { error: 'storage_unavailable' }, corsHeaders());
      }
      if (buf === null) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      if (buf !== 'too_large') {
        const body = wrap.build({ page: buf.toString('utf8'), title: downloadName || uploadDisplayName(file) });
        res.writeHead(200, { ...corsHeaders(req), ...wrap.headers(), ...cacheHeaders, 'content-length': String(Buffer.byteLength(body)) });
        return res.end(body);
      }
      // 太大（内联不划算）：落到下面照原样回发，脚本不跑
    }

    if (where.redirect) {
      // 302 本身不许被缓存：预签名地址几分钟就过期
      res.writeHead(302, { ...corsHeaders(req), location: where.redirect, 'cache-control': 'private, no-store', ...(private_ ? { 'x-robots-tag': 'noindex, nofollow' } : {}) });
      return res.end();
    }
    if (where.object && where.mayBeSealed) {
      // 对象存储里的私有件可能是密文：整份取来（不带 Range）、解开、在内存里按 Range 切（vault 开着时才走这条）
      let buf = null;
      try { buf = await readUploadBufferAll(where.object); }
      catch (e) {
        warn('uploads.object_read_failed', { file, reason: String(e?.code || e?.message || e) });
        return sendJson(res, 502, { error: 'storage_unavailable' }, corsHeaders());
      }
      if (!buf) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      const h = seal().parseUploadHeader?.(buf) || null;
      if (h && !(await ensureSession(h.owner))) return undefined;
      const plain = h ? seal().openUpload(file, buf) : buf;
      const range = parseRange(req.headers?.range, plain.length);
      if (range === 'unsatisfiable') {
        res.writeHead(416, { ...corsHeaders(req), 'content-range': `bytes */${plain.length}`, 'accept-ranges': 'bytes' });
        return res.end();
      }
      const body = range ? plain.subarray(range.start, range.end + 1) : plain;
      res.writeHead(range ? 206 : 200, {
        ...corsHeaders(req), ...typeHeaders, ...cacheHeaders, 'accept-ranges': 'bytes',
        ...(range ? { 'content-range': `bytes ${range.start}-${range.end}/${plain.length}` } : {}),
        'content-length': String(body.length),
      });
      return res.end(body);
    }
    if (where.object) {
      let obj = null;
      try { obj = await getObject(where.object, { range: req.headers?.range || null }); }
      catch (e) {
        warn('uploads.object_read_failed', { file, reason: String(e?.code || e?.message || e) });
        return sendJson(res, 502, { error: 'storage_unavailable' }, corsHeaders());
      }
      if (!obj) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      const pass = (name) => (obj.headers.get(name) ? { [name]: obj.headers.get(name) } : {});
      res.writeHead(obj.status, {
        ...corsHeaders(req), ...typeHeaders, ...cacheHeaders, 'accept-ranges': 'bytes',
        ...pass('content-length'), ...pass('content-range'), ...pass('etag'), ...pass('last-modified'),
      });
      if (!obj.body) return res.end();
      const body = Readable.fromWeb(obj.body);
      body.on('error', () => { try { res.destroy(); } catch { /* 已断 */ } });
      body.pipe(res);
      return undefined;
    }
    const fp = where.local;
    if (!fp.startsWith(UPLOADS_DIR)) return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
    const size = where.size;
    // 分段请求（S2）：iOS 的 <video> 只认支持 Range 的服务器，拖进度条也靠它。只支持单段；多段或写错了就回整文件，越界回 416。
    const range = parseRange(req.headers?.range, size);
    if (range === 'unsatisfiable') {
      res.writeHead(416, { ...corsHeaders(req), 'content-range': `bytes */${size}`, 'accept-ranges': 'bytes' });
      return res.end();
    }
    // P0-C5（架构文档 M15）：流式回发——沙箱产物 docx/zip 可达数十 MB，同步读会冻结事件循环、并发下载顶内存峰值。
    res.writeHead(range ? 206 : 200, {
      ...corsHeaders(req), ...typeHeaders, ...cacheHeaders, 'accept-ranges': 'bytes',
      ...(range ? { 'content-range': `bytes ${range.start}-${range.end}/${size}` } : {}),
      'content-length': String(range ? range.end - range.start + 1 : size),
    });
    // 密封件按块解密（只解 Range 落到的那几块）；明文件照旧直接读
    const stream = where.sealed
      ? seal().createUploadReadStream(fp, file, range ? { start: range.start, end: range.end } : {})
      : fs.createReadStream(fp, range ? { start: range.start, end: range.end } : undefined);
    stream.on('error', () => { try { res.destroy(); } catch { /* 已断 */ } });
    stream.pipe(res);
    return undefined;
  };
}

/**
 * GET /public/v1/uploads/:file（旧 domains/public/routes.mjs）：auth 'public'，两类东西走这一条——
 * 公开件（头像 / 分身立绘，公开页要用）与私有件（聊天附件 chat_、沙箱产物 sbx_；必须带签名，签名由带鉴权的出口下发）。
 * **先验签，再看文件在不在**：存在对象存储里的文件本地没有，先查存在性会让没签名的请求与「文件不存在」走不同的路，等于替人探测。
 * 私有件没签名一律 404（「存在但你没权限」本身就是信息）。
 */
export function createUploadRoutes({ sendJson, corsHeaders, serveUpload, isPrivateUploadName, verifyUploadSignature }) {
  return [{
    method: 'GET', path: '/public/v1/uploads/:file', auth: 'public',
    handler: async (req, res, { u, params }) => {
      const file = path.basename(params.file);
      const private_ = isPrivateUploadName(file);
      if (private_ && !verifyUploadSignature(file, { exp: u?.searchParams?.get('exp'), sig: u?.searchParams?.get('sig') })) {
        return sendJson(res, 404, { error: 'not_found' }, corsHeaders());
      }
      // `?download=1`：明说是下载（签名只管文件名与有效期，多一个参数不影响验签）。
      const download = u?.searchParams?.get('download') === '1';
      return serveUpload(req, res, file, { private_, download });
    },
  }];
}
