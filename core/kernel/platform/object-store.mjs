// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 对象存储（Cloudflare R2，S3 兼容接口）—— / S2。
 *
 * 为什么自己签而不引 AWS SDK：我们只用得到四个动作（传、删、查、签一个下载地址），SDK 要带进
 * 几十个包；SigV4 是公开的规范，一百来行就够，且测试里用 AWS 文档给的官方样例钉住签名。
 *
 * 配置（每次现读 process.env）：
 *   R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET_NAME —— 四个都有才算配了
 *   R2_ENDPOINT   可选，缺省 https://<account>.r2.cloudflarestorage.com（本地起 MinIO 测试时改它）
 *   R2_PROXY_URL  可选，显式出站代理（与 SANDBOX_PROXY_URL 同一哲学：不兜底 HTTPS_PROXY）
 *
 * 用法约定：**键里不放用户可见的名字以外的秘密**；预签名地址只签 GET、有效期按分钟算，
 * 由我们自己的签名路由验过权限后 302 过去（客户端手上的永远是我们自己的地址）。
 * R2 的预签名只认它自己的 S3 接口域名，不认自定义域名（官方文档，2026-08）。
 */
import crypto from 'node:crypto';
import { fetch as undiciFetch } from 'undici';
import { makeProxyAgent } from '../llm/proxy.mjs';

const REGION = 'auto';
const SERVICE = 's3';

export function readObjectStoreConfig() {
  const accountId = (process.env.R2_ACCOUNT_ID || '').trim();
  const endpoint = (process.env.R2_ENDPOINT || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '')).trim().replace(/\/+$/, '');
  return {
    accountId,
    accessKeyId: (process.env.R2_ACCESS_KEY_ID || '').trim(),
    secretAccessKey: (process.env.R2_SECRET_ACCESS_KEY || '').trim(),
    bucket: (process.env.R2_BUCKET_NAME || '').trim(),
    endpoint,
  };
}

export function isObjectStoreConfigured() {
  const c = readObjectStoreConfig();
  return Boolean(c.endpoint && c.accessKeyId && c.secretAccessKey && c.bucket);
}

// ── SigV4 ───────────────────────────────────────────────────────────────────

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

/** RFC 3986 编码（S3 口径）：只留 A-Z a-z 0-9 - _ . ~；斜杠按需保留。 */
export function uriEncode(str, { keepSlash = false } = {}) {
  return String(str).split('').map((ch) => {
    if (/[A-Za-z0-9\-_.~]/.test(ch)) return ch;
    if (keepSlash && ch === '/') return ch;
    return [...Buffer.from(ch, 'utf8')].map(b => `%${b.toString(16).toUpperCase().padStart(2, '0')}`).join('');
  }).join('');
}

function amzDate(now) {
  // 20130524T000000Z
  return new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

function signingKey(secret, date) {
  const kDate = hmac(`AWS4${secret}`, date);
  const kRegion = hmac(kDate, REGION_OVERRIDE ?? REGION);
  const kService = hmac(kRegion, SERVICE);
  return hmac(kService, 'aws4_request');
}

// 测试用：AWS 官方样例用的是 us-east-1；生产固定 R2 的 'auto'。
let REGION_OVERRIDE = null;
export function _setRegionForTest(r) { REGION_OVERRIDE = r; }

function canonicalQuery(params) {
  return Object.keys(params).sort().map(k => `${uriEncode(k)}=${uriEncode(params[k])}`).join('&');
}

/**
 * 算一个请求的 SigV4 签名。
 *
 * @param {object} p
 * @param {string} p.method
 * @param {string} p.host
 * @param {string} p.path      已编码的路径（/bucket/key，每段 uriEncode、保留斜杠）
 * @param {Record<string,string>} [p.query]   未编码的查询参数（签名时按规范编码排序）
 * @param {Record<string,string>} [p.headers] 要签的头（名字小写）
 * @param {string} p.payloadHash  body 的 sha256 hex，或 'UNSIGNED-PAYLOAD'
 * @param {number} p.now
 * @param {string} p.accessKeyId
 * @param {string} p.secretAccessKey
 */
export function signV4({ method, host, path, query = {}, headers = {}, payloadHash, now, accessKeyId, secretAccessKey }) {
  const ts = amzDate(now);
  const date = ts.slice(0, 8);
  const scope = `${date}/${REGION_OVERRIDE ?? REGION}/${SERVICE}/aws4_request`;
  const allHeaders = {};
  for (const [k, v] of Object.entries({ host, ...headers })) allHeaders[k.toLowerCase()] = String(v).trim();
  const names = Object.keys(allHeaders).sort();
  const canonicalHeaders = names.map(n => `${n}:${allHeaders[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [method, path, canonicalQuery(query), canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', ts, scope, sha256Hex(canonicalRequest)].join('\n');
  const signature = crypto.createHmac('sha256', signingKey(secretAccessKey, date)).update(stringToSign).digest('hex');
  return { signature, signedHeaders, scope, ts, credential: `${accessKeyId}/${scope}` };
}

/**
 * 预签名 GET（query 里带签名）。`expiresIn` 秒，夹在 1 秒到 7 天（S3 / R2 的上限）。
 * 可选 `responseContentType` / `responseContentDisposition`：让对象存储按我们定的头回发。
 */
export function presignGet({ host, path, now = Date.now(), expiresIn = 300, accessKeyId, secretAccessKey, extraQuery = {} }) {
  const exp = Math.max(1, Math.min(7 * 24 * 3600, Math.round(expiresIn)));
  const ts = amzDate(now);
  const scope = `${ts.slice(0, 8)}/${REGION_OVERRIDE ?? REGION}/${SERVICE}/aws4_request`;
  const query = {
    ...extraQuery,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKeyId}/${scope}`,
    'X-Amz-Date': ts,
    'X-Amz-Expires': String(exp),
    'X-Amz-SignedHeaders': 'host',
  };
  const { signature } = signV4({ method: 'GET', host, path, query, headers: {}, payloadHash: 'UNSIGNED-PAYLOAD', now, accessKeyId, secretAccessKey });
  return `https://${host}${path}?${canonicalQuery(query)}&X-Amz-Signature=${signature}`;
}

// ── 请求 ────────────────────────────────────────────────────────────────────

let _dispatcher;
function doFetch(url, init) {
  if (_dispatcher === undefined) {
    const proxy = (process.env.R2_PROXY_URL || '').trim();
    _dispatcher = proxy ? makeProxyAgent(proxy) : null;
  }
  return _dispatcher ? undiciFetch(url, { ...init, dispatcher: _dispatcher }) : fetch(url, init);
}

function target(key) {
  const c = readObjectStoreConfig();
  const u = new URL(c.endpoint);
  // 空键＝桶本身（列对象）：路径是 /bucket，不带尾斜杠
  const path = key ? `/${uriEncode(c.bucket)}/${uriEncode(key, { keepSlash: true })}` : `/${uriEncode(c.bucket)}`;
  return { c, host: u.host, origin: `${u.protocol}//${u.host}`, path };
}

async function signedRequest(method, key, { body = null, contentType = null, timeoutMs = 30_000, extraHeaders = null, query = null } = {}) {
  if (!isObjectStoreConfigured()) throw Object.assign(new Error('object store not configured'), { code: 'object_store_not_configured' });
  const { c, host, origin, path } = target(key);
  const now = Date.now();
  const payloadHash = body ? sha256Hex(body) : sha256Hex('');
  const headers = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate(now),
    ...(contentType ? { 'content-type': contentType } : {}),
  };
  const { signature, signedHeaders, credential } = signV4({
    method, host, path, ...(query ? { query } : {}), headers, payloadHash, now, accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey,
  });
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await doFetch(`${origin}${path}${query ? `?${canonicalQuery(query)}` : ''}`, {
      method,
      headers: {
        // 不参与签名的头（Range）：SigV4 只要求签 host 与 x-amz-*，多带的头照常生效
        ...(extraHeaders || {}),
        ...headers,
        authorization: `AWS4-HMAC-SHA256 Credential=${credential}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      },
      ...(body ? { body } : {}),
      signal: ctl.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** 传一个对象。body 是 Buffer（交付物最大几十 MB，一次传完，不走分片）。 */
export async function putObject(key, body, { contentType = 'application/octet-stream' } = {}) {
  const res = await signedRequest('PUT', key, { body, contentType, timeoutMs: 120_000 });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw Object.assign(new Error(`R2 put failed: HTTP ${res.status} ${text.slice(0, 200)}`), { code: `http_${res.status}` });
  }
  return { key, bytes: body.length };
}

/** 删一个对象。不存在也算成功（S3 语义就是这样，删是幂等的）。 */
export async function deleteObject(key) {
  const res = await signedRequest('DELETE', key);
  if (!res.ok && res.status !== 404) {
    throw Object.assign(new Error(`R2 delete failed: HTTP ${res.status}`), { code: `http_${res.status}` });
  }
  return true;
}

/** 对象在不在（404 → false）。 */
export async function headObject(key) {
  const res = await signedRequest('HEAD', key);
  if (res.status === 404) return false;
  if (!res.ok) throw Object.assign(new Error(`R2 head failed: HTTP ${res.status}`), { code: `http_${res.status}` });
  return true;
}

/**
 * 取一个对象（流式）。用在「必须经我们自己回发」的那些上：html / svg 要带我们的安全头（对象存储那边回发
 * 不带）；网页端用 fetch 取正文的那几类不想依赖桶上的跨源配置；公开的小件要让前面的 CDN 缓存得住。
 * `range` 原样透传（分段请求）。超时只管到响应头回来为止，正文怎么流由调用方接。
 *
 * @returns {Promise<{ status: number, headers: Headers, body: ReadableStream|null } | null>} 对象不存在返回 null
 */
export async function getObject(key, { range = null, timeoutMs = 30_000 } = {}) {
  const res = await signedRequest('GET', key, { timeoutMs, extraHeaders: range ? { range: String(range) } : null });
  if (res.status === 404) { try { await res.body?.cancel(); } catch { /* 已断 */ } return null; }
  if (!res.ok && res.status !== 416) {
    const text = await res.text().catch(() => '');
    throw Object.assign(new Error(`R2 get failed: HTTP ${res.status} ${text.slice(0, 200)}`), { code: `http_${res.status}` });
  }
  return { status: res.status, headers: res.headers, body: res.body };
}

const LIST_PAGE = 1000;
const LIST_MAX_PAGES = 200;   // 20 万个键封顶：再多说明前缀给错了，宁可抛也不无界地翻
const xmlText = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/**
 * 列出某个前缀下的全部对象键（ListObjectsV2，翻页到完）。删号时找「这个人名下的上传件」用——文件名里带属主前缀，按行找不全。
 * 查不通、翻页超过上限都抛（调用方按「列不了」处理，别当成没有）。
 * @returns {Promise<string[]>}
 */
export async function listObjects(prefix = '', { timeoutMs = 30_000 } = {}) {
  const keys = [];
  let token = null;
  for (let page = 0; page < LIST_MAX_PAGES; page++) {
    const query = { 'list-type': '2', 'max-keys': String(LIST_PAGE), ...(prefix ? { prefix } : {}), ...(token ? { 'continuation-token': token } : {}) };
    const res = await signedRequest('GET', '', { query, timeoutMs });
    const text = await res.text().catch(() => '');
    if (!res.ok) throw Object.assign(new Error(`R2 list failed: HTTP ${res.status} ${text.slice(0, 200)}`), { code: `http_${res.status}` });
    for (const m of text.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(xmlText(m[1]));
    const next = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(text);
    if (!/<IsTruncated>true<\/IsTruncated>/.test(text) || !next) return keys;
    token = xmlText(next[1]);
  }
  throw Object.assign(new Error(`R2 list: more than ${LIST_MAX_PAGES * LIST_PAGE} keys under "${prefix}"`), { code: 'list_too_large' });
}

/** 给一个对象签短时下载地址（缺省 5 分钟）。只在我们自己的签名路由验过权限之后调。 */
export function presignedGetUrl(key, { expiresIn = 300, contentType = null, disposition = null, now = Date.now() } = {}) {
  const { c, host, path } = target(key);
  return presignGet({
    host, path, now, expiresIn, accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey,
    extraQuery: {
      ...(contentType ? { 'response-content-type': contentType } : {}),
      ...(disposition ? { 'response-content-disposition': disposition } : {}),
    },
  });
}

export default {
  readObjectStoreConfig, isObjectStoreConfigured, putObject, deleteObject, headObject, getObject, listObjects, presignedGetUrl, signV4, presignGet, uriEncode,
};
