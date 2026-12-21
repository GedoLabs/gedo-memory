// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 运行时配置：平时要改 `.env`、再重新发版才生效的那几类值，改成在运营台改、一分钟内生效（运营台开关页 `#switches`）。
 *
 *   · 登记表：每一项写明键、缺省取 `.env` 的哪个变量、类型、范围、说明、影响谁；键就是那个变量名。
 *     内核只登记自己读的几项（注册闸、壳与分身通话的名单、主备模型）；别的项由用到它的一方在起动时
 *     registerRuntimeConfigItems(owner, defs) 登记（与 registerLlmTasks 同一个做法：内核只有机制，不认识业务）。
 *   · 值存 backend 的集合 `runtimeConfig`：一项一行 `{ id, key, active, value, previous, set_at, set_by, reason, action }`。
 *     active＝运营台的值在生效；false＝删掉了运营台的值、回到 `.env`（行留着，previous 记着删之前的值，回得去）。
 *   · 读：按项读，整张表的快照缓存 RUNTIME_CONFIG_TTL_MS（30 秒，上限 60 秒）；写完当场 invalidateRuntimeConfig()。
 *     运营台的值盖过 `.env`；行上的值按今天的登记表校验不过（登记表收紧了范围）就当没有，回到 `.env`。
 *     没登记的键一律按 `.env`（登记之前读到的、别的进程没登记的，都不会被库里的行改掉）。
 *   · runtimeEnv()：process.env 的一层视图——登记过的变量名回生效值（运营台的值序列化成 `.env` 那种字符串），其余原样。
 *     原来现读 `env.X` 的地方换成它，解析逻辑一字不改；没交读源的进程（脚本、测试）它就是 process.env。
 *
 * 读源由组合根交（bindRuntimeConfigSource(() => rows)，同步）：旧树 server.mjs 交它的 store；新树 createKernel 登记内核自己的切片并交引擎。
 * 内核不 import 旧树、不在 import 期读库（kernel/AGENTS.md 规矩 3）。
 *
 * 不放进来的：密钥；模块换装开关 `MODULE_*`（要重启、改错了整个模块下线）；要重启才生效的项。
 */

export const RUNTIME_CONFIG_COLLECTION = 'runtimeConfig';
/**
 * 集合的声明（与旧树 DEFAULT_STORE 同名同形）。这张表归 ops：新树写在 的 collections 里（密封策略与 wipe 覆盖
 * 按 manifest 汇总），旧树归 legacy 切片（ops 换装也不让出，同 admin_settings）。内核不登记它的归属，只给读写方法（registerRuntimeConfigStoreSlice）。
 */
export const RUNTIME_CONFIG_COLLECTIONS = Object.freeze({
  runtimeConfig: Object.freeze({ shared: true, seal: 'plain', why: '运营台开关页改的全站运行时配置：一项一行，不是用户内容，删号不碰' }),
});
/** 快照缓存多久（毫秒）。需求：不超过 60 秒。 */
export const RUNTIME_CONFIG_TTL_MS = 30_000;
export const RUNTIME_CONFIG_GROUPS = Object.freeze(['signup', 'rollout', 'auto_ban', 'promo', 'llm', 'cost']);
export const RUNTIME_CONFIG_TYPES = Object.freeze(['bool', 'int', 'number', 'enum', 'list', 'enum_list', 'datetime', 'model']);
export const RUNTIME_CONFIG_ACTIONS = Object.freeze(['set', 'clear', 'revert']);
/** 审计动作（运营台审计页「开关」分页按它筛）。 */
export const RUNTIME_CONFIG_AUDIT_ACTIONS = Object.freeze({ set: 'runtime_config_set', clear: 'runtime_config_clear', revert: 'runtime_config_revert' });
export const RUNTIME_CONFIG_REASON_MAX = 500;

const L = (zh, en) => Object.freeze({ zh, en });
const LIST_MAX_ITEMS = 500;
const LIST_MAX_CHARS = 10_000;

/**
 * 内核自己读的几项（identity/registration-gate、platform/flags、llm/router 与两个 provider）。
 * 灰度名单的写法与 platform/rollout.mjs 的 inRollout 一致：逗号分隔的用户 id 或邮箱，`*`＝所有人，`beta`＝灰度测试里通过的人，空＝谁都不在。
 */
const KERNEL_DEFS = [
  { key: 'REQUIRE_INVITE', group: 'signup', type: 'bool', default: false,
    label: L('强制邀请码', 'Require invite code'),
    help: L('开着时每个新注册都要邀请码，不看开放注册名额。', 'When on, every new sign-up needs an invite code, regardless of open seats.'),
    affects: L('所有新注册', 'Everyone signing up') },
  { key: 'OPEN_REG_MAX_USERS', group: 'signup', type: 'int', min: 0, max: 1_000_000, default: 1000,
    label: L('开放注册名额', 'Open sign-up seats'),
    help: L('已注册加上占名额的预约到这个数之后，新注册改成要邀请码。0＝不限。只在云端版生效。', 'Once accounts plus reserved spots reach this number, new sign-ups need an invite code. 0 means no limit. Cloud edition only.'),
    affects: L('所有新注册', 'Everyone signing up') },
  { key: 'SHELL_V3_USERS', group: 'rollout', type: 'list', default: '', companion: 'FEATURE_SHELL_V3',
    label: L('新壳', 'New shell'),
    help: L('名单里的人用「对话优先」新壳。全局开关 FEATURE_SHELL_V3=true 时所有人都用，名单不起作用。', 'People on the list get the conversation-first shell. When FEATURE_SHELL_V3=true everyone gets it and the list has no effect.'),
    affects: L('名单里的人下次打开 web 和 App 时换壳', 'Listed people switch shells the next time they open web or the app') },
  { key: 'PERSONA_CALL_USERS', group: 'rollout', type: 'list', default: '', companion: 'FEATURE_PERSONA_CALL',
    label: L('分身通话（按主人开）', 'Digital persona calls (by owner)'),
    help: L('名单里的主人，他的数字分身能接访客的网页通话和电话。全局开关 FEATURE_PERSONA_CALL=true 时所有主人都开。通话厂商没配好时照样不开。', 'Owners on the list can have their digital persona take visitor web calls and phone calls. When FEATURE_PERSONA_CALL=true it’s on for every owner. Still off if the call vendors aren’t configured.'),
    affects: L('名单里的主人的分身页通话键、电话号码', 'Call button and phone number on listed owners’ persona pages') },
  { key: 'PRIMARY_LLM', envAlso: Object.freeze(['LLM_PROVIDER']), group: 'llm', type: 'enum', values: Object.freeze(['anthropic', 'openai', 'bailian']), default: 'anthropic',
    label: L('主车道厂商', 'Primary provider'),
    help: L('对话先走哪一家，失败了换另一家（anthropic 和 openai 互为备用）。那一家的密钥没配时照旧落回已配的那家。.env 里 LLM_PROVIDER 优先于 PRIMARY_LLM。', 'Which provider chat tries first; on failure it switches to the other (anthropic and openai back each other up). Falls back to a configured provider if this one has no key. LLM_PROVIDER in .env wins over PRIMARY_LLM.'),
    affects: L('所有人的对话和走主车道的任务', 'Everyone’s chat and tasks on the primary lane') },
  { key: 'ANTHROPIC_MODEL', group: 'llm', type: 'model', default: 'claude-sonnet-5-5',
    label: L('Anthropic 主模型', 'Anthropic main model'),
    help: L('标准档用的模型名。写错了所有走 Anthropic 的对话都会失败，改之前先在本地试。', 'Model id for the standard lane. A wrong id breaks every chat on Anthropic, so try it locally first.'),
    affects: L('所有走 Anthropic 标准档的对话和任务', 'All chat and tasks on the Anthropic standard lane') },
  { key: 'OPENAI_MODEL', group: 'llm', type: 'model', default: 'gpt-6-sol',
    label: L('OpenAI 模型（备用）', 'OpenAI model (backup)'),
    help: L('OpenAI 那一家用的模型名；主车道是 anthropic 时它是备用。', 'Model id used on OpenAI; the backup when the primary is anthropic.'),
    affects: L('走 OpenAI 的对话和任务', 'Chat and tasks on OpenAI') },
];

const ITEMS = [];
const BY_KEY = new Map();
const BY_ENV = new Map();
const OWNER = new Map();
const isText = (o) => !!o && typeof o.zh === 'string' && o.zh !== '' && typeof o.en === 'string' && o.en !== '';

/** 一条定义 → 冻结的登记项；不合规矩就抛（键是变量名的写法、组与类型认得、数字有范围、枚举有候选、两种语言的说明都在）。 */
function itemOf(d) {
  const key = String(d?.key ?? '');
  if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(key)) throw new Error(`runtime-config: bad key ${key}`);
  if (!RUNTIME_CONFIG_GROUPS.includes(d.group)) throw new Error(`runtime-config: ${key} bad group ${d.group}`);
  if (!RUNTIME_CONFIG_TYPES.includes(d.type)) throw new Error(`runtime-config: ${key} bad type ${d.type}`);
  if ((d.type === 'int' || d.type === 'number') && !(Number.isFinite(d.min) && Number.isFinite(d.max) && d.min <= d.max)) throw new Error(`runtime-config: ${key} needs min / max`);
  if ((d.type === 'enum' || d.type === 'enum_list') && !(Array.isArray(d.values) && d.values.length)) throw new Error(`runtime-config: ${key} needs values`);
  for (const f of ['label', 'help', 'affects']) if (!isText(d[f])) throw new Error(`runtime-config: ${key} needs ${f} in zh and en`);
  return Object.freeze({
    key,
    env: d.env ?? key,
    envAlso: Object.freeze([...(d.envAlso ?? [])]),
    group: d.group,
    type: d.type,
    ...(d.min !== undefined ? { min: d.min } : {}),
    ...(d.max !== undefined ? { max: d.max } : {}),
    ...(d.values ? { values: Object.freeze([...d.values]) } : {}),
    required: d.required === true,
    default: d.default,
    label: Object.freeze({ ...d.label }),
    help: Object.freeze({ ...d.help }),
    affects: Object.freeze({ ...d.affects }),
    ...(d.companion ? { companion: d.companion } : {}),
  });
}

/**
 * 登记一批项（起动时、读之前）。同一个 owner 再登记同一个键＝换成新定义（模块重载幂等）；别的 owner 已经登记过的键即抛。
 * 登记完作废快照：登记之前取的快照里没有这些键的运营台值。
 * @param {string} owner  谁登记的（'kernel'、'backend' …）
 * @param {Array<object>} defs  { key, group, type, min?, max?, values?, default, required?, envAlso?, companion?, label, help, affects }
 */
export function registerRuntimeConfigItems(owner, defs) {
  const who = String(owner || '');
  if (!who) throw new Error('runtime-config: owner required');
  const items = (Array.isArray(defs) ? defs : []).map(itemOf);
  const seen = new Set();
  for (const i of items) {
    if (seen.has(i.key)) throw new Error(`runtime-config: duplicate key ${i.key}`);
    seen.add(i.key);
    const had = OWNER.get(i.key);
    if (had && had !== who) throw new Error(`runtime-config: ${i.key} already registered by ${had}`);
  }
  for (const i of items) {
    const at = ITEMS.findIndex((x) => x.key === i.key);
    if (at >= 0) { BY_ENV.delete(ITEMS[at].env); ITEMS[at] = i; } else ITEMS.push(i);
    BY_KEY.set(i.key, i);
    BY_ENV.set(i.env, i);
    OWNER.set(i.key, who);
  }
  invalidateRuntimeConfig();
  return items.length;
}

/** 现在登记着的全部项（登记顺序）。 */
export function runtimeConfigItems() {
  return ITEMS.slice();
}

/** 登记表里的一项；不认识回 null。 */
export function runtimeConfigItem(key) {
  return BY_KEY.get(String(key ?? '')) ?? null;
}

// ── 校验与序列化 ─────────────────────────────────────────────────────────────

const ROLLOUT_ENTRY = /^[^\s,]{1,254}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const ISO_WITH_TZ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

const fail = (error, detail = null) => ({ ok: false, error, ...(detail ? { detail } : {}) });

function splitList(input) {
  const parts = Array.isArray(input) ? input.map((x) => String(x ?? '')) : String(input ?? '').split(',');
  const out = [];
  const seen = new Set();
  for (const p of parts) {
    const s = p.trim();
    if (!s) continue;
    const k = s.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

/**
 * 按登记表校验一个值。回 { ok: true, value }（value 是规范化后的值：bool / number / string）或 { ok: false, error, detail? }。
 * error：unknown_key | bad_type | out_of_range | bad_value | too_long | required。
 * @param {string} key
 * @param {unknown} input  字符串（`.env` 那种）或界面交来的 JSON 值
 */
export function validateRuntimeValue(key, input) {
  const item = runtimeConfigItem(key);
  if (!item) return fail('unknown_key');
  switch (item.type) {
    case 'bool': {
      if (input === true || input === 'true') return { ok: true, value: true };
      if (input === false || input === 'false') return { ok: true, value: false };
      return fail('bad_type');
    }
    case 'int':
    case 'number': {
      if (typeof input !== 'number' && (typeof input !== 'string' || !input.trim())) return fail('bad_type');
      const n = Number(input);
      if (!Number.isFinite(n)) return fail('bad_type');
      if (item.type === 'int' && !Number.isInteger(n)) return fail('bad_type');
      if ((item.min !== undefined && n < item.min) || (item.max !== undefined && n > item.max)) return fail('out_of_range', { min: item.min, max: item.max });
      return { ok: true, value: item.type === 'number' ? Math.round(n * 1e6) / 1e6 : n };
    }
    case 'enum': {
      const s = String(input ?? '').trim();
      if (!item.values.includes(s)) return fail('bad_value', { values: item.values });
      return { ok: true, value: s };
    }
    case 'list':
    case 'enum_list': {
      if (typeof input !== 'string' && !Array.isArray(input)) return fail('bad_type');
      const list = splitList(input);
      if (item.required && !list.length) return fail('required');
      if (list.length > LIST_MAX_ITEMS) return fail('too_long', { max_items: LIST_MAX_ITEMS });
      if (item.type === 'enum_list') {
        const bad = list.filter((x) => !item.values.includes(x));
        if (bad.length) return fail('bad_value', { values: item.values });
      } else if (list.some((x) => !ROLLOUT_ENTRY.test(x))) return fail('bad_value');
      const value = list.join(',');
      if (value.length > LIST_MAX_CHARS) return fail('too_long', { max_chars: LIST_MAX_CHARS });
      return { ok: true, value };
    }
    case 'datetime': {
      const s = String(input ?? '').trim();
      if (!ISO_WITH_TZ.test(s) || !Number.isFinite(Date.parse(s))) return fail('bad_value');
      return { ok: true, value: s };
    }
    case 'model': {
      const s = String(input ?? '').trim();
      if (!MODEL_ID.test(s)) return fail('bad_value');
      return { ok: true, value: s };
    }
    default:
      return fail('bad_type');
  }
}

/** 规范化后的值 → `.env` 里那种字符串（runtimeEnv 回这个，消费方的解析逻辑不用改）。 */
export function runtimeConfigRaw(value) {
  if (value === true) return 'true';
  if (value === false) return 'false';
  if (value === null || value === undefined) return undefined;
  return String(value);
}

// ── 读源与快照缓存 ───────────────────────────────────────────────────────────

let source = null;
let snapshot = { at: 0, rows: null };
let lastSourceError = null;
const EMPTY = new Map();

/**
 * 交读源：同步函数，回 runtimeConfig 集合的全部行。null＝撤掉（只看 `.env`）。组合根起动时交一次。
 * @param {null | (() => Array<object>)} fn
 */
export function bindRuntimeConfigSource(fn) {
  source = typeof fn === 'function' ? fn : null;
  invalidateRuntimeConfig();
}

/** 作废快照：下一次读重新取（backend 写完当场调；别的进程最多等一个 TTL）。 */
export function invalidateRuntimeConfig() {
  snapshot = { at: 0, rows: null };
}

/** 生效中的运营台值：key → { value, row }（只收 active、登记表认识、校验得过的行）。读源出错时沿用上一份快照。 */
function activeOverrides(now = Date.now()) {
  if (!source) return EMPTY;
  if (snapshot.rows && now - snapshot.at < RUNTIME_CONFIG_TTL_MS) return snapshot.rows;
  let rows;
  try {
    rows = source();
    lastSourceError = null;
  } catch (e) {
    if (!lastSourceError) {
      try { console.warn('[runtime-config] 读不到运行时配置，先按 .env（和上一份快照）:', e?.message || e); } catch { /* 日志不该让读失败 */ }
    }
    lastSourceError = e;
    return snapshot.rows || EMPTY;
  }
  const map = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || r.active !== true || !BY_KEY.has(r.key)) continue;
    const v = validateRuntimeValue(r.key, r.value);
    if (v.ok) map.set(r.key, { value: v.value, row: r });
  }
  snapshot = { at: now, rows: map };
  return map;
}

/**
 * `.env` 里这一项的原文，照消费方原来的读法：envAlso 里的变量非空就用它（如 `LLM_PROVIDER || PRIMARY_LLM`），
 * 否则主变量原样（空串也原样回——有的消费方区分「没设」与「设成空」）。没设回 undefined。
 */
function envExactOf(item, env = process.env) {
  for (const name of item.envAlso) {
    const v = env?.[name];
    if (v) return String(v);
  }
  const v = env?.[item.env];
  return v === undefined || v === null ? undefined : String(v);
}
/** 给开关页看的：空串算没设（来源记「缺省」）。 */
function envRawOf(item, env = process.env) {
  const v = envExactOf(item, env);
  return v === undefined || v === '' ? undefined : v;
}

/**
 * 这一项此刻的生效原文（`.env` 那种字符串）：运营台的值在生效就是它，否则 `.env` 原文（没设回 undefined）。
 * 消费方照旧自己解析、自己兜缺省。
 */
export function runtimeRaw(key, { env = process.env } = {}) {
  const item = runtimeConfigItem(key);
  if (!item) return env?.[key];
  const hit = activeOverrides().get(item.key);
  if (hit) return runtimeConfigRaw(hit.value);
  return envExactOf(item, env);
}

/** 这一项此刻的规范化值：运营台的 → `.env` 里校验得过的 → 登记表缺省。 */
export function runtimeValue(key, { env = process.env } = {}) {
  const item = runtimeConfigItem(key);
  if (!item) throw new Error(`runtime-config: unknown key ${key}`);
  const hit = activeOverrides().get(item.key);
  if (hit) return hit.value;
  const raw = envRawOf(item, env);
  if (raw !== undefined) {
    const v = validateRuntimeValue(item.key, raw);
    if (v.ok) return v.value;
  }
  return item.default;
}

/** 这一项此刻的值从哪来：'console'（运营台）| 'env'（`.env`）| 'default'（都没设，用登记表缺省）。 */
export function runtimeSource(key, { env = process.env } = {}) {
  const item = runtimeConfigItem(key);
  if (!item) return 'env';
  if (activeOverrides().has(item.key)) return 'console';
  return envRawOf(item, env) !== undefined ? 'env' : 'default';
}

const VIEW = new Proxy({}, {
  get(_t, k) {
    if (typeof k !== 'string') return undefined;
    const item = BY_ENV.get(k);
    if (item) {
      const hit = activeOverrides().get(item.key);
      if (hit) return runtimeConfigRaw(hit.value);
    }
    return process.env[k];
  },
  has(_t, k) {
    if (typeof k !== 'string') return false;
    if (k in process.env) return true;
    const item = BY_ENV.get(k);
    return !!item && activeOverrides().has(item.key);
  },
  ownKeys() {
    const keys = new Set(Reflect.ownKeys(process.env));
    for (const key of activeOverrides().keys()) keys.add(BY_KEY.get(key).env);
    return [...keys];
  },
  getOwnPropertyDescriptor(_t, k) {
    const v = typeof k === 'string' ? VIEW[k] : undefined;
    return v === undefined ? undefined : { value: v, enumerable: true, configurable: true, writable: true };
  },
});

/**
 * process.env 的运行时视图：登记过的变量名回生效值，其余原样（每次现读 process.env，测试里整个换掉 process.env 也跟得上）。
 * 原来现读 `env.X` / 收 `env = process.env` 的地方换成它就行。
 */
export function runtimeEnv() {
  return VIEW;
}

// ── 开关页：读一览、算一次改动 ─────────────────────────────────────────────────

/** 一个状态（active＋value）在这一项上的生效值与来源。 */
function effectiveOf(item, state, env) {
  if (state?.active) {
    const v = validateRuntimeValue(item.key, state.value);
    if (v.ok) return { source: 'console', value: v.value };
  }
  const raw = envRawOf(item, env);
  if (raw !== undefined) {
    const v = validateRuntimeValue(item.key, raw);
    return { source: 'env', value: v.ok ? v.value : raw, invalid: !v.ok };
  }
  return { source: 'default', value: item.default };
}

const stateOf = (row) => (row?.active === true ? { active: true, value: row.value } : { active: false });
const sameState = (a, b) => a.active === b.active && (!a.active || runtimeConfigRaw(a.value) === runtimeConfigRaw(b.value));

/**
 * 开关页的一览：每一项的登记信息、此刻生效的值与来源、`.env` 的值、运营台的值、上一个状态。
 * rows 由调用方直接从库里读（不走快照：页面要看的是落盘的那一份）。
 * @param {{ rows?: Array<object>, env?: Record<string, string|undefined> }} [o]
 */
export function describeRuntimeConfig({ rows = [], env = process.env } = {}) {
  const byKey = new Map((Array.isArray(rows) ? rows : []).filter((r) => r && BY_KEY.has(r.key)).map((r) => [r.key, r]));
  return ITEMS.map((item) => {
    const row = byKey.get(item.key) ?? null;
    const now = effectiveOf(item, stateOf(row), env);
    const envNow = effectiveOf(item, { active: false }, env);
    const storedInvalid = row?.active === true && !validateRuntimeValue(item.key, row.value).ok;
    const prev = row?.previous && typeof row.previous === 'object' ? row.previous : null;
    return {
      key: item.key, env: item.env, env_also: item.envAlso, group: item.group, type: item.type,
      ...(item.min !== undefined ? { min: item.min } : {}), ...(item.max !== undefined ? { max: item.max } : {}),
      ...(item.values ? { values: item.values } : {}),
      required: item.required, default: item.default, label: item.label, help: item.help, affects: item.affects,
      ...(item.companion ? { companion: item.companion, companion_on: String(env?.[item.companion] ?? '') === 'true' } : {}),
      value: now.value, source: now.source,
      env_value: envNow.source === 'env' ? envNow.value : null, env_set: envNow.source === 'env', env_invalid: envNow.invalid === true,
      console_value: row?.active === true ? row.value : null, stored_invalid: storedInvalid,
      set_at: row?.set_at ?? null, set_by: row?.set_by ?? null, reason: row?.reason ?? null, last_action: row?.action ?? null,
      previous: prev ? { ...effectiveOf(item, stateOf(prev), env), active: prev.active === true } : null,
    };
  });
}

/**
 * 算一次改动（不落盘）：set＝运营台写一个值；clear＝删掉运营台的值、回到 `.env`；revert＝回到上一个状态（再点一次又回来）。
 * 回 { ok: true, row, from, to } 或 { ok: false, error, detail? }；error 另有 bad_action | unchanged | no_previous。
 * from / to 是改动前后的生效值与来源（审计与确认框都写这两样）。
 * @param {string} key
 * @param {object|null} row  这一项现在库里的行（没有为 null）
 * @param {{ action: string, value?: unknown, reason?: string, by?: string|null, now?: number, env?: object }} change
 */
export function planRuntimeConfigChange(key, row, { action, value, reason = '', by = null, now = Date.now(), env = process.env } = {}) {
  const item = runtimeConfigItem(key);
  if (!item) return fail('unknown_key');
  if (!RUNTIME_CONFIG_ACTIONS.includes(action)) return fail('bad_action');
  const cur = stateOf(row);
  let next;
  if (action === 'set') {
    const v = validateRuntimeValue(item.key, value);
    if (!v.ok) return v;
    next = { active: true, value: v.value };
  } else if (action === 'clear') {
    next = { active: false };
  } else {
    if (!row?.previous || typeof row.previous !== 'object') return fail('no_previous');
    next = stateOf(row.previous);
    if (next.active) {
      const v = validateRuntimeValue(item.key, next.value);
      if (!v.ok) return fail('no_previous', { stored_invalid: true });
      next = { active: true, value: v.value };
    }
  }
  if (sameState(cur, next)) return fail('unchanged');
  const out = {
    id: item.key, key: item.key, active: next.active, value: next.active ? next.value : null,
    previous: cur.active ? { active: true, value: cur.value } : { active: false },
    set_at: new Date(now).toISOString(), set_by: by ? String(by).slice(0, 80) : null,
    reason: String(reason || '').trim().slice(0, RUNTIME_CONFIG_REASON_MAX) || null, action,
  };
  return { ok: true, row: out, from: effectiveOf(item, cur, env), to: effectiveOf(item, next, env) };
}

// ── 存储：旧树 legacy 方法与新树切片共用的方法体（raw 句柄 { read, write }，同 notify 的切片）────────────

/**
 * @param {{ read: () => object, write: (st: object) => void }} s
 */
export function runtimeConfigStoreMethods(s) {
  const copy = (r) => ({ ...r, previous: r.previous && typeof r.previous === 'object' ? { ...r.previous } : null });
  return {
    /** 全部行（含已回到 `.env` 的那些，它们留着上一个值）。 */
    listRuntimeConfig() {
      const st = s.read();
      return (Array.isArray(st?.runtimeConfig) ? st.runtimeConfig : []).filter((r) => r && typeof r.key === 'string').map(copy);
    },
    /** 写一行（planRuntimeConfigChange 算出来的那行）。按 key 覆盖。只收登记表认识的键。 */
    putRuntimeConfig(row) {
      const item = runtimeConfigItem(row?.key);
      if (!item) throw new Error('runtime-config: unknown key');
      const clean = {
        id: item.key, key: item.key, active: row.active === true, value: row.active === true ? row.value : null,
        previous: row.previous && typeof row.previous === 'object'
          ? (row.previous.active === true ? { active: true, value: row.previous.value } : { active: false }) : null,
        set_at: row.set_at || new Date().toISOString(), set_by: row.set_by ?? null, reason: row.reason ?? null,
        action: RUNTIME_CONFIG_ACTIONS.includes(row.action) ? row.action : 'set',
      };
      const st = s.read();
      if (!Array.isArray(st.runtimeConfig)) st.runtimeConfig = [];
      const i = st.runtimeConfig.findIndex((r) => r?.key === clean.key);
      if (i >= 0) st.runtimeConfig[i] = clean; else st.runtimeConfig.push(clean);
      s.write(st);
      return copy(clean);
    },
  };
}

/** 新树组合根（createKernel）把它装进引擎；重复调幂等。换装期旧进程里这张表归旧树的 legacy 切片，不调它。 */
export function registerRuntimeConfigStoreSlice(engine) {
  if (engine.registeredSlices().includes('runtime-config')) return false;
  // 只给方法、不认领集合（raw 切片读写整库）：集合归 ops 的 manifest（见 RUNTIME_CONFIG_COLLECTIONS 的注释）。没装 ops 时读出来是空表，按 .env
  engine.registerStoreSlice('runtime-config', { raw: true, collections: {}, methods: (s) => runtimeConfigStoreMethods(s) });
  return true;
}

// 内核自己读的那几项（放在文件末尾：登记会作废快照，快照的变量要先声明）
registerRuntimeConfigItems('kernel', KERNEL_DEFS);
