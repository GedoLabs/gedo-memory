// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Feature Flags (横切关注点)
 *
 * 读取顺序：process.env → feature_flags 表（用户级 override 高于全局）
 *
 * 当前支持的 flag（与计划文档一致）：
 *   FEATURE_CHAT_FIRST_UI     — S0-2 chat-first UI（生产先 48h 关闭）
 *   FEATURE_GENUI_V1          — P1-B Generative UI 卡片
 *   FEATURE_PROACTIVE         — P2-B 主动 Agent
 *   FEATURE_LAYERED_MEMORY    — P3-A L1-L5 记忆层抽象
 *   FEATURE_HYBRID_V2         — P3-B 4 路 Hybrid Retrieval
 *   FEATURE_PERSONA_AS_MODE   — P3-C AS 代写模式（opt-in）
 *   FEATURE_SKILLS_V1         — 人生 OS 技能层（L0 索引 + use_skill + 生活记录）
 *   FEATURE_ARCHIVE_TOOL      — personal_archive_search 对话工具（档案层 O1）
 *   FEATURE_DEEP_WORK         — 深度执行档（交办轮自动执行 + 进度卡 + 澄清卡）
 *   FEATURE_CALL_MODE         — 语音 / 视频通话（默认关）
 *   FEATURE_CALL_CAMERA       — 通话里开摄像头（§6 方案 A：回合带帧；默认关，要 FEATURE_CALL_MODE 先开）
 *   FEATURE_PERSONA_CALL      — 访客与分身语音通话
 *   FEATURE_CROSS_TURN_CACHE  — 跨回合缓存（每轮变的上下文挪到历史之后，历史窗口成块滑动）
 *   FEATURE_SHELL_V3          — 「对话优先」新壳
 *   FEATURE_OWN_KEYS          — 自带模型密钥（保险箱里的 Anthropic / OpenAI key，跑在上面的不计点；默认开，要 broker）
 *
 * 用法：
 *   从 platform/index.mjs（或旧树 lib/flags.mjs 的 shim）取 isEnabled，然后：
 *   if (isEnabled('FEATURE_GENUI_V1', userId)) { ... }
 */
import { inRollout } from './rollout.mjs';
import { runtimeEnv, runtimeRaw } from './runtime-config.mjs';
import { Store } from '../store/index.mjs';

const ENV_FLAGS = {
  FEATURE_CHAT_FIRST_UI:   process.env.FEATURE_CHAT_FIRST_UI   !== 'false',
  FEATURE_GENUI_V1:        process.env.FEATURE_GENUI_V1        !== 'false',
  FEATURE_PROACTIVE:       process.env.FEATURE_PROACTIVE       === 'true',
  FEATURE_LAYERED_MEMORY:  process.env.FEATURE_LAYERED_MEMORY  === 'true',
  FEATURE_HYBRID_V2:       process.env.FEATURE_HYBRID_V2       === 'true',
  FEATURE_PERSONA_AS_MODE: process.env.FEATURE_PERSONA_AS_MODE === 'true',
  // 默认开：技能索引进稳定段是可缓存的固定成本，灰度价值不大；
  // 真出问题时 FEATURE_SKILLS_V1=false 一把关掉索引与亮灯（工具面同步隐藏）。
  FEATURE_SKILLS_V1:       process.env.FEATURE_SKILLS_V1       !== 'false',

  // 档案层 O1：模型主动检索用户资料（此前档案只有 chips 圈定一条入口，
  // 模型自己够不着）。默认开——它是只读检索、零 LLM、有预算护栏；
  // 真出问题（过度触发/延迟）FEATURE_ARCHIVE_TOOL=false 一把摘掉工具。
  FEATURE_ARCHIVE_TOOL:    process.env.FEATURE_ARCHIVE_TOOL    !== 'false',

  // 深度执行档（services/deep-work.service.mjs）：用户把事情交办给你的那一轮
  // 换一套守则跑 —— 先出计划卡、工具往返上限 16、一次性澄清卡。默认开：
  // 它只在 detectDelegation 命中的回合生效，普通轮的工具表与提示一字不改。
  // 真出问题（过度触发 / 单轮成本失控）FEATURE_DEEP_WORK=false 一把退回旧行为。
  FEATURE_DEEP_WORK:       process.env.FEATURE_DEEP_WORK       !== 'false',

  // 先应后办（CHAT_ACK_DELIVER_MODEL_TIERS_2026-09 §4）：前台回合多一件 hand_off 工具，
  // 慢的事交给后台工作单去办、结果另落一条消息。默认关，灰度期 FEATURE_ASYNC_REPLY=true
  // 或按用户 setUserFlag 打开。
  FEATURE_ASYNC_REPLY:     process.env.FEATURE_ASYNC_REPLY     === 'true',

  // 跨回合缓存（conversation.service 的 buildSystemBlocks / buildMessagesFromHistory）：
  // Anthropic 车道把每轮都变的上下文（时间、记忆、检索、任务快照…）从 system 挪进本轮
  // 用户消息，历史窗口改成每 10 条跳一次，历史前缀才能被下一回合读回。默认开；
  // 回复质量或规则遵守出问题时 FEATURE_CROSS_TURN_CACHE=false 一把退回旧布局。
  FEATURE_CROSS_TURN_CACHE: process.env.FEATURE_CROSS_TURN_CACHE !== 'false',

  // 通话模式：语音 / 视频通话的总开关。
  // **默认关**，与上面那几个「默认开」的不同——通话要先过三语擂台与灰度，
  // 而且它一开就会往五家外部厂商发数据。没灰度到的人打过来，该收到的是
  // 「这个功能还没开」，不是一次失败的连接。
  FEATURE_CALL_MODE:        process.env.FEATURE_CALL_MODE        === 'true',

  // 通话里开摄像头：摄像头开着时，每轮把最近一帧随回合交给大脑。
  // **默认关，且与通话总开关分开**：它多一类数据（画面）出站、多一档计价（6 点 / 分钟），
  // 语音通话灰度稳了再开它；出问题时也能单独关掉而不动语音。⚠ 新开关必须登记在这张表里——
  // `isEnabled` 读的是这张表，漏登记＝恒 false、功能永远开不起来且不报错（FEATURE_CALL_MODE 栽过一次）。
  FEATURE_CALL_CAMERA:      process.env.FEATURE_CALL_CAMERA      === 'true',

  // 重置卡（QUOTA_NO_CLIFF_2026-11 §4–§6）：付费档已覆盖的赠送换成卡（不再挂起到订阅结束）、卡相关的站内通知、
  // 存量挂起赠送的批量转换。**默认关**：卡包界面在第 3 批（web + App OTA），在那之前打开，用户会收到「卡到了」
  // 却找不到卡包。关着时赠送照旧挂起。按账号灰度用 setUserFlag；卡包与兑换接口不看这个开关（运营手发的卡照样能兑）。
  FEATURE_QUOTA_CARDS:      process.env.FEATURE_QUOTA_CARDS      === 'true',
  // 访客与分身语音通话（网页 + 电话）。与 FEATURE_CALL_MODE 各管各的：那个是用户打给自己的智伴。
  FEATURE_PERSONA_CALL:     process.env.FEATURE_PERSONA_CALL     === 'true',

  // 「对话优先」新壳：左栏改角色栏、顶栏、模块页页头。
  // **默认关**。这一条 =true 是对所有人开；灰度期按账号放开走名单 `SHELL_V3_USERS`（见下面的 shellV3For）。
  // 它只决定客户端画哪一套壳，服务端没有任何行为跟着它变——回退＝把人从名单里拿掉。
  FEATURE_SHELL_V3:         process.env.FEATURE_SHELL_V3         === 'true',

  // 角色都是机器人：左栏、药丸、开场、通话、角色库、角色面板画「这个角色的机器人」，
  // 角色面板与开场能换造型（存在线行的 `look` 上）。**默认关**，=true 对所有人开；灰度走名单 `ROLE_LOOKS_USERS`
  //（见 roleLooksFor）。服务端只下发结论：`look` 字段的读写不看它（没开的客户端不读，读了也无妨）。
  // web 上它只在新壳里生效——新壳没开的账号，名单里有也还是原来的字形方块。
  FEATURE_ROLE_LOOKS:       process.env.FEATURE_ROLE_LOOKS       === 'true',

  // 自带模型密钥（DATA_SOVEREIGNTY_ENCRYPTION_2026-10 §15.14）：把自己的 Anthropic / OpenAI key 放进保险箱，跑在上面的不计点。
  // 默认开——它本来就要保险箱（broker）在才可用；要停（定价调整、服务商条款变了）FEATURE_OWN_KEYS=false 一把关掉：
  // 已存的密钥留在保险箱里，路由器与计费立刻回到「全部用 Gedo 的钥匙、照常计点」。
  FEATURE_OWN_KEYS:         process.env.FEATURE_OWN_KEYS         !== 'false',
};

// In-memory per-user override cache: { userId -> { flagName -> bool } }
// Phase 2: replace with DB-backed feature_flags table + pg LISTEN/NOTIFY refresh.
const _userOverrides = new Map();

/**
 * Set a per-user feature flag override (used by admin endpoints / tests).
 * @param {string} userId
 * @param {string} flag
 * @param {boolean} value
 */
export function setUserFlag(userId, flag, value) {
  if (!_userOverrides.has(userId)) _userOverrides.set(userId, {});
  _userOverrides.get(userId)[flag] = Boolean(value);
}

/**
 * Check whether a feature flag is enabled.
 * User-level override (if present) takes precedence over global env value.
 *
 * @param {string} flag  — e.g. 'FEATURE_GENUI_V1'
 * @param {string} [userId] — optional; if provided checks per-user override first
 * @returns {boolean}
 */
export function isEnabled(flag, userId) {
  if (userId && _userOverrides.has(userId)) {
    const overrides = _userOverrides.get(userId);
    if (flag in overrides) return overrides[flag];
  }
  if (ENV_FLAGS[flag]) return true;
  const list = FLAG_ROLLOUT_LISTS[flag];
  if (list && userId) return inRollout(runtimeRaw(list), { id: userId }, { emailOf: emailOfUser });
  return ENV_FLAGS[flag] ?? false;
}

/**
 * 全局开关关着时，按人开的名单（12-17 运营台开关页，platform/runtime-config.mjs：运营台的值盖过 `.env`、每次现读）。
 * 写法同其他灰度名单（id / 邮箱 / `*` / `beta`）。FEATURE_PERSONA_CALL 按**主人**的 id 判，所以名单写主人。
 */
const FLAG_ROLLOUT_LISTS = Object.freeze({ FEATURE_PERSONA_CALL: 'PERSONA_CALL_USERS' });
const emailOfUser = (userId) => {
  try { return Store().getUserById?.(String(userId))?.email || ''; } catch { return ''; }
};

/**
 * Return all flags enabled for a given user (for /v1/me/flags endpoint).
 * @param {string} [userId]
 * @returns {Record<string, boolean>}
 */
export function getAllFlags(userId) {
  const result = { ...ENV_FLAGS };
  if (userId) for (const flag of Object.keys(FLAG_ROLLOUT_LISTS)) if (!result[flag]) result[flag] = isEnabled(flag, userId);
  if (userId && _userOverrides.has(userId)) {
    Object.assign(result, _userOverrides.get(userId));
  }
  return result;
}

/**
 * 这个账号用不用新壳（FEATURE_SHELL_V3）。三条路任一条成立就是 true：
 *   · 全局开关 `FEATURE_SHELL_V3=true`（对所有人开）；
 *   · 逐用户覆盖（`setUserFlag`，只存在内存里、重启就丢——所以灰度不靠它）；
 *   · 名单 `SHELL_V3_USERS`：逗号分隔的用户 id 或邮箱，`*`＝所有人，`beta`＝灰度测试者，空＝谁都不在。
 *     口径与 `CALL_V2_USERS` / `TWIN_V2_USERS` 一致（lib/rollout.mjs）。
 *
 * 名单**每次调用现读 env**，不进上面那张 import 时就算死的表：改名单不用改代码，测试也切得动。
 * 缺省读运行时视图（12-17）：运营台开关页改了名单，最多一个快照周期（30 秒）就按新名单判。
 *
 * @param {{ id?: string, email?: string } | null | undefined} user
 * @param {Record<string, string|undefined>} [env]
 * @returns {boolean}
 */
export function shellV3For(user, env = runtimeEnv()) {
  if (!user) return false;
  if (isEnabled('FEATURE_SHELL_V3', user.id)) return true;
  return inRollout(env.SHELL_V3_USERS, user);
}

/**
 * 这个账号画不画角色机器人（FEATURE_ROLE_LOOKS）。与 {@link shellV3For} 同一套口径：全局开关、逐用户覆盖、
 * 名单 `ROLE_LOOKS_USERS`（id / 邮箱 / `*` / `beta`，每次调用现读 env）。
 *
 * @param {{ id?: string, email?: string } | null | undefined} user
 * @param {Record<string, string|undefined>} [env]
 * @returns {boolean}
 */
export function roleLooksFor(user, env = process.env) {
  if (!user) return false;
  if (isEnabled('FEATURE_ROLE_LOOKS', user.id)) return true;
  return inRollout(env.ROLE_LOOKS_USERS, user);
}

/**
 * 目标从行动里长出来对这个账号是哪一档：
 *   · `off`：不参与（缺省）。
 *   · `shadow`：参与但**只记不写**——复盘照常把「在追的事」交给模型、照常攒苗头（苗头对用户不可见），
 *     但不写目标动态、不改待办、不出提议，只打指标。名单里的人缺省就是这一档（Q7：先影子一周看数字）。
 *   · `on`：真写。要 `GOALS_EMERGE_MODE=on` 显式打开。
 * 谁参与：全局 `FEATURE_GOALS_EMERGE=true`、逐用户覆盖，或名单 `GOALS_EMERGE_USERS`（id / 邮箱 / `*` / `beta`，
 * 口径与 {@link shellV3For} 一致，每次调用现读 env）。
 *
 * @param {{ id?: string, email?: string } | null | undefined} user
 * @param {Record<string, string|undefined>} [env]
 * @param {{ emailOf?: (userId: string) => string }} [deps] 名单里写了邮箱而调用方只有 id 时，按 id 补邮箱
 * @returns {'off'|'shadow'|'on'}
 */
export function goalsEmergeMode(user, env = process.env, { emailOf = null } = {}) {
  if (!user?.id) return 'off';
  const listed = isEnabled('FEATURE_GOALS_EMERGE', user.id) || inRollout(env.GOALS_EMERGE_USERS, user, { emailOf });
  if (!listed) return 'off';
  return String(env.GOALS_EMERGE_MODE || '').trim().toLowerCase() === 'on' ? 'on' : 'shadow';
}

/**
 * 待办的完成自检对这个账号是哪一档：
 *   · `off`：不参与（缺省）。
 *   · `shadow`：参与但**只数不写**——自动判定、盘点、收起都照算，只打指标（会自动完成几件、会问几件、会收起几件），
 *     不改任何一条待办、不发通知。名单里的人缺省就是这一档（Q10：先影子一周看数字）。
 *   · `on`：真写。要 `TASK_CLOSEOUT_MODE=on` 显式打开。
 * 谁参与：名单 `TASK_CLOSEOUT_USERS`（id / 邮箱 / `*` / `beta`，口径与 {@link shellV3For} 一致，每次调用现读 env）。
 * 与目标那一档（goalsEmergeMode）不同，这里**不认**全局 FEATURE_ 开关：它会改待办状态，只走名单。
 *
 * @param {{ id?: string, email?: string } | null | undefined} user
 * @param {Record<string, string|undefined>} [env]
 * @param {{ emailOf?: (userId: string) => string }} [deps]
 * @returns {'off'|'shadow'|'on'}
 */
export function taskCloseoutMode(user, env = process.env, { emailOf = null } = {}) {
  if (!user?.id) return 'off';
  if (!inRollout(env.TASK_CLOSEOUT_USERS, user, { emailOf })) return 'off';
  return String(env.TASK_CLOSEOUT_MODE || '').trim().toLowerCase() === 'on' ? 'on' : 'shadow';
}
