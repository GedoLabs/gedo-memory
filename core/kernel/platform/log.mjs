// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 日志只记「发生了什么」，不记「写了什么」（DATA_SOVEREIGNTY_ENCRYPTION_2026-10 §3.2 / §13.3 3.1）。
 *
 * 两样东西：
 *
 *   1. `log.info(event, fields)`——新代码用的结构化 logger。一行一个 JSON（`{t, lvl, ev, …fields}`），
 *      fields 走白名单：数字、布尔、null、id 形的短串原样；其余字符串一律换成 `⟨str len=N h=…⟩`。
 *      要打内容只有一个口：`unsafe(text)`，生产环境恒为占位（只剩长度），开发环境过凭据 / 证件清洗再截短。
 *      `h` 是进程内随机钥匙的 HMAC：同一进程里两行是不是同一个串对得上，跨进程、跨机器对不上，也反推不回去。
 *
 *   2. `installConsoleGuard()`——给现存的九百多处 `console.*` 兜底，不用逐个改：
 *      · 错误对象只留类型、错误码、HTTP 状态、清洗过的一句消息、几帧调用栈。库抛的错误上挂着的东西
 *        （pg 的 `detail: Failing row contains (…)`、请求体、响应体）一律不打；消息里引号括起的长段抹掉
 *        （pg / JSON.parse 都把输入的一截放在引号里）。
 *      · 字符串过凭据清洗（secret-scrub）与证件 / 卡号 / 口令清洗（sensitive-spans），再截短。
 *      · 对象只打到两层，里面的字符串各自截短。
 *      它挡的是「顺手带出来」的那一类（附录 B.2 3/4）；故意把正文拼进日志的，金丝雀闸
 *      （test/log-canary.test.mjs）会找出来，在源头改。
 *
 * 开发机想看完整的栈：`LOG_GUARD=off`（只在 NODE_ENV≠production 时认）。
 */
import crypto from 'node:crypto';
import util from 'node:util';
import { scrubSecrets } from './secret-scrub.mjs';
import { scrubSensitive } from './sensitive-spans.mjs';
import { ID_SHAPE } from '../contract/shapes.mjs';

const isProd = () => process.env.NODE_ENV === 'production';
const guardOff = () => !isProd() && String(process.env.LOG_GUARD || '').toLowerCase() === 'off';

/** 一个字符串参数最多留多长。够看清是哪条日志、带着哪几个 id，不够抄下一段正文。 */
export const LOG_STRING_MAX = 600;
/** 错误消息最多留多长（与 log-snippet 的 LOG_SNIPPET_MAX 同口径）。 */
export const LOG_MESSAGE_MAX = 200;
/** 对象里的单个字符串值。 */
const NESTED_STRING_MAX = 120;
/** 引号括起的段落超过这么长就抹掉：约束名、字段名、枚举都短，引用的输入长。 */
const QUOTED_MAX = 32;

const HASH_KEY = crypto.randomBytes(32);
const shortHash = (s) => crypto.createHmac('sha256', HASH_KEY).update(String(s)).digest('hex').slice(0, 8);

// id 形的定义在合同目录（../contract/shapes.mjs，顶部 import；模块直接 import 那一份，不再读这份源码去对拍）

const UNSAFE = Symbol('gedo.log.unsafe');

/** 明说「这是内容」。生产环境恒为占位；开发环境清洗后截短。 */
export function unsafe(text) {
  return { [UNSAFE]: true, text: text == null ? '' : String(text) };
}

function renderUnsafe(u) {
  if (isProd()) return `⟨unsafe len=${u.text.length}⟩`;
  return truncate(scrub(u.text), LOG_STRING_MAX);
}

function scrub(s) {
  return scrubSensitive(scrubSecrets(String(s)).text).text;
}

function truncate(s, max) {
  return s.length > max ? `${s.slice(0, max)}…(+${s.length - max})` : s;
}

/** 消息里引号括起的长段 → 省略号。直引号、弯引号、直角引号都认。 */
function dropQuoted(s) {
  return s.replace(/"([^"]*)"|“([^”]*)”|「([^」]*)」|'([^'\n]*)'/g, (m, a, b, c, d) => {
    const inner = a ?? b ?? c ?? d ?? '';
    return inner.length > QUOTED_MAX ? `${m[0]}…(${inner.length})${m[m.length - 1]}` : m;
  });
}

/** 错误消息 → 一行、无引用输入、无凭据、不超过 LOG_MESSAGE_MAX。 */
export function cleanMessage(message) {
  const flat = String(message ?? '').replace(/\s+/g, ' ').trim();
  return truncate(scrub(dropQuoted(flat)), LOG_MESSAGE_MAX);
}

function frames(err, n) {
  return String(err?.stack || '')
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('at '))
    .slice(0, n);
}

/**
 * 错误 → 一行摘要：`Name[code](status): 清洗过的消息 @ 帧 < 帧 < 帧`。cause 往下带一层，AggregateError 带条数。
 * 错误上的其它属性（请求体、响应体、SQL 参数、pg detail）一律不要。
 */
export function safeError(err, depth = 0) {
  if (!(err instanceof Error)) return cleanMessage(err);
  const code = err.code != null && ID_SHAPE.test(String(err.code)) ? `[${err.code}]` : '';
  const statusRaw = err.status ?? err.statusCode;
  const status = Number.isFinite(Number(statusRaw)) && statusRaw != null ? `(${Number(statusRaw)})` : '';
  let line = `${err.name || 'Error'}${code}${status}: ${cleanMessage(err.message)}`;
  if (Array.isArray(err.errors)) line += ` (+${err.errors.length} errors)`;
  const at = frames(err, isProd() ? 3 : 8);
  if (at.length) line += ` @ ${at.join(' < ')}`;
  if (err.cause instanceof Error && depth < 1) line += ` | cause: ${safeError(err.cause, depth + 1)}`;
  return line;
}

// ── 结构化 logger ─────────────────────────────────────────────────────────────

function fieldValue(v, depth = 0) {
  if (v == null || typeof v === 'number' || typeof v === 'boolean') return v ?? null;
  if (typeof v === 'bigint') return String(v);
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (v instanceof Error) return safeError(v);
  if (typeof v === 'object' && v[UNSAFE]) return renderUnsafe(v);
  if (typeof v === 'string') return ID_SHAPE.test(v) ? v : `⟨str len=${v.length} h=${shortHash(v)}⟩`;
  if (Array.isArray(v)) {
    if (depth >= 2) return `⟨array n=${v.length}⟩`;
    const out = v.slice(0, 20).map((x) => fieldValue(x, depth + 1));
    if (v.length > 20) out.push(`…(+${v.length - 20})`);
    return out;
  }
  if (typeof v === 'object') {
    if (depth >= 2) return '⟨object⟩';
    const out = {};
    for (const [k, x] of Object.entries(v).slice(0, 30)) out[k] = fieldValue(x, depth + 1);
    return out;
  }
  return `⟨${typeof v}⟩`;
}

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = () => LEVELS[String(process.env.LOG_LEVEL || '').toLowerCase()] ?? LEVELS.info;

function emit(lvl, event, fields) {
  if (LEVELS[lvl] < threshold()) return;
  const row = { t: new Date().toISOString(), lvl, ev: ID_SHAPE.test(String(event)) ? String(event) : 'invalid_event' };
  if (fields && typeof fields === 'object') {
    for (const [k, v] of Object.entries(fields)) {
      if (k === 't' || k === 'lvl' || k === 'ev') continue;
      row[k] = fieldValue(v);
    }
  }
  const line = `${JSON.stringify(row)}\n`;
  // 直接写流，不走 console：这一行已经是白名单之后的样子，再过一遍兜底只会把 JSON 截坏。
  (LEVELS[lvl] >= LEVELS.warn ? process.stderr : process.stdout).write(line);
}

export const log = {
  debug: (event, fields) => emit('debug', event, fields),
  info: (event, fields) => emit('info', event, fields),
  warn: (event, fields) => emit('warn', event, fields),
  error: (event, fields) => emit('error', event, fields),
};

// ── console 兜底 ──────────────────────────────────────────────────────────────

// renderObject 先把对象拷成两层以内的树（循环引用在拷贝时就断了），这里只管叶子。
function replacer(key, value) {
  if (value instanceof Error) return safeError(value);
  if (typeof value === 'string') return truncate(value, NESTED_STRING_MAX);
  if (typeof value === 'bigint') return String(value);
  if (value && typeof value === 'object') {
    if (value[UNSAFE]) return renderUnsafe(value);
    if (value.type === 'Buffer' && Array.isArray(value.data) && key) return `⟨bytes n=${value.data.length}⟩`;
    if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return `⟨bytes n=${value.byteLength ?? value.length}⟩`;
    if (value instanceof Map) return `⟨map n=${value.size}⟩`;
    if (value instanceof Set) return `⟨set n=${value.size}⟩`;
  }
  return value;
}

/** 两层以内的对象 → 一行。超过两层的只说有东西。 */
function renderObject(obj) {
  const shallow = (v, depth) => {
    if (!v || typeof v !== 'object' || v instanceof Error || v[UNSAFE]) return v;
    if (depth >= 2) return Array.isArray(v) ? `⟨array n=${v.length}⟩` : '⟨object⟩';
    if (Array.isArray(v)) return v.slice(0, 20).map((x) => shallow(x, depth + 1));
    if (Buffer.isBuffer(v) || ArrayBuffer.isView(v) || v instanceof Map || v instanceof Set) return v;
    const out = {};
    for (const [k, x] of Object.entries(v).slice(0, 30)) out[k] = shallow(x, depth + 1);
    return out;
  };
  try {
    return JSON.stringify(shallow(obj, 0), replacer) ?? String(obj);
  } catch {
    return util.inspect(obj, { depth: 1, maxStringLength: NESTED_STRING_MAX, maxArrayLength: 20, breakLength: Infinity });
  }
}

/** console 的一个参数 → 兜底之后的样子。导出给测试。 */
export function guardArg(a) {
  if (a instanceof Error) return safeError(a);
  if (a == null || typeof a === 'number' || typeof a === 'boolean') return a;
  if (typeof a === 'string') return truncate(scrub(a), LOG_STRING_MAX);
  if (typeof a === 'object' && a[UNSAFE]) return renderUnsafe(a);
  if (typeof a === 'object') return truncate(scrub(renderObject(a)), LOG_STRING_MAX);
  if (typeof a === 'function') return `⟨function ${a.name || 'anonymous'}⟩`;
  return String(a);
}

const GUARDED = Symbol.for('gedo.log.consoleGuard');
const METHODS = ['log', 'info', 'warn', 'error', 'debug', 'trace'];

/** 给 console 装兜底。幂等；返回卸下的函数（测试用）。 */
export function installConsoleGuard(target = console) {
  if (target[GUARDED]) return target[GUARDED];
  const originals = {};
  for (const m of METHODS) {
    const orig = target[m];
    if (typeof orig !== 'function') continue;
    originals[m] = orig;
    target[m] = function guarded(...args) {
      if (guardOff()) return orig.apply(target, args);
      // trace 自己会打完整的栈（第一行带着消息），这里降成 error + 摘要。
      if (m === 'trace') return originals.error.apply(target, ['Trace:', ...args.map(guardArg)]);
      return orig.apply(target, args.map(guardArg));
    };
  }
  const uninstall = () => {
    for (const [m, fn] of Object.entries(originals)) target[m] = fn;
    delete target[GUARDED];
  };
  target[GUARDED] = uninstall;
  return uninstall;
}

export default { log, unsafe, safeError, cleanMessage, guardArg, installConsoleGuard, LOG_STRING_MAX, LOG_MESSAGE_MAX };
