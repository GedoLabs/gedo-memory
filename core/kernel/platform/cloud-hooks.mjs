// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * Cloud hooks — open-core 的跨层注入点。
 *
 * 开源核心（共享代码）里凡是需要「商业模块存在时才有的能力」，一律通过
 * getCloudHook(name) 取用：闭源仓的 src/cloud/index.mjs 启动时 register，
 * 开源构建下 src/cloud/ 不存在 → hook 恒为 null，调用方自行降级。
 *
 * 约定：hook 名用 "domain.action" 形式（如 assessment.getState）；
 * 共享代码只能读（getCloudHook），注册（registerCloudHook）只允许 cloud 模块调用。
 *
 * ── 为什么名字要先登记（P2-2.5 / D9）────────────────────────────────────────
 * 这个接缝的降级语义是「取不到就当没有」，于是**名字打错和模块不存在长得一模
 * 一样**：`getCloudHook('assessment.getstate')` 返回 null，调用方安静地走降级
 * 分支，功能没了、日志干净、测试全绿。开源构建下这是正确行为，cloud 构建下
 * 这是事故。
 *
 * 所以名字必须先进 KNOWN_HOOKS：写错即抛错（明确的失败），而不是静默降级
 * （沉默的失败）。这张表同时也是这个接缝的**全部面积**——审计 open-core 边界
 * 就是读它，不用去 grep 两个仓。
 */

/**
 * 全部合法 hook 名 → 用途。新增一个跨层能力，先在这里写一行。
 * @type {Record<string, string>}
 */
export const KNOWN_HOOKS = {
  'assessment.getState': '自我认知报告的状态（cloud 独占的 insight-engine 产物）；'
    + '开源构建下取不到 → 画像页不显示该区块',
  // 主产品活跃账（AVATAR_WORLD_PRD §10.14.2 `place.confirmed`）：足迹住在 Gedo 世界的个人层，由世界模块提供。
  // 开源构建 / 世界没上线时取不到 → 「足迹确认」这一类恒为 0。
  'activity.footprints': '这个人确认过的足迹（userId → [{ city_id, origin, confirmed_at, deleted_at? }]，删过的也要带上 deleted_at；'
    + '只要这四个字段）；活跃账夜间任务按城终身一次计数',
  // 分身邮箱：收发都经 Resend 与一个独立的分身邮件域，只在云端有。
  // 开源构建下取不到 → 名片上没有邮箱、对话里没有那两个工具、确认端点回「用不了」。
  'personaMail.publicEntry': '分身名片上的邮箱（persona → { address } | null）；取不到 → 公开页不画邮箱',
  'personaMail.access': '这个人现在能不能收、能不能以分身名义发信（userId → { receive, send, reason, … }）',
  'personaMail.ensureAddress': '主人打开邮箱渠道时发地址（userId → address | null）',
  'personaMail.inbox': '最近几段邮件会话（userId, { limit } → { address, items }），给 persona_mail_inbox 工具',
  'personaMail.plan': '拟一封以分身名义发的信：认收件人、查内容、查数，不发（userId, input → { ok, plan, display } | { ok:false, code }）',
  'personaMail.send': '确认卡点了发送之后真的发（userId, args, { actionId, workOrderTaskId } → Promise<result>）；分身某件事发的信记下线程',
  'personaMail.awaitingReply': '这件事发出去、还在等回信的那几封（userId, taskId → [{ id, to, subject, at, session_id }]）；取不到 → 不等回信',
  'personaMail.settleAwaiting': '这件事等着的那几封信，回音从电话 / 分身页来了：记成已有回音（userId, taskId, { via } → 记了几封）；没有 → 什么都不做',
  // Gedo 世界：忘掉 / 删除一条记忆之后，世界里引用它的段落要打码。
  // 开源构建下取不到 → 没有世界，什么都不用做。
  'worlds.redactEpisodes': '情节删掉之后给每个世界排打码（userId, episodeIds → 排了几条）；只写家里的队列再试一次，永不抛',
  'worlds.redactSources': '记录、图鉴卡删掉之后给每个世界排打码（userId, [{ kind: record|entity|episode, id }] → 排了几条）；同上，永不抛',
  'worlds.retraceReconcile': '来路交出去过的那几条重新对一遍范围（userId → Promise<排了几条>）：标了不让 AI 提起、改了节点、'
    + '出生年改了之后调；落在范围外的打码。调用方不等它、不让它抛',
  'worlds.notificationsOpen': '设置页露不露「Gedo 世界」那一行推送开关（userId|null → 有世界开着且这个人能进）；取不到 → 不露',
  'worlds.briefLine': '简报里「先走一遍」那一行（userId, { now } → Promise<{ routes, pending, trip } | null>）：连夜走跑完、还没点开看过、3 天内，且这个人在世界名单与 E 期名单里；只有两个数与不透明的那一趟 id；取不到 → 没有这一行',
  // 分身页「放一遍」：城市名 → 坐标，查的是 Gedo 世界的城市字典（种子 + 管线出的那份）。
  // 开源构建 / 没有世界时取不到 → 地图上不点城（只有轴与那一句），与 Q13「没有 place 的节点地图不动」同口径。
  'atlas.locate': '城市名 → 坐标（name, country → { lat, lon } | null）；只认字典里的，认不出回 null、不猜',
  'worlds.unattended': '「不用问我的事」里 Gedo 世界那几行（userId → [{ world_id, since, admitted, reason, acts, carry, spends_points }]）；'
    + '连着的投影一个世界一行，只有枚举与时间；取不到 → 没有这一行',
  // 家里的公共数据模块：世界的公共行在世界存储里，由世界的家侧读成条目交给它。
  // 开源构建 / 没有世界时取不到 → commons 只有随包带着的静态表（学制、服役、退休年龄、城），世界那几类回 null。
  'commons.publicItems': '世界的公共行（月刷指标、历史年景、查证过的事实卡、制度格的卡）读成共用数据的条目（() → Promise<item[]>）；没有人',
  'commons.recheck': '重查一格（{ kind, region, period, reason, slot? } → Promise<{ status: submitted | refreshed | unavailable, reason? }>）：'
    + '制度格与事实卡走行前调研的系统重查、宏观走月刷；只有种类、地区、时间段，没有人',
};

const hooks = new Map();

function assertKnown(name, who) {
  if (Object.hasOwn(KNOWN_HOOKS, name)) return;
  throw new Error(
    `[cloud-hooks] ${who}: 未登记的 hook 名 "${name}"。`
    + `新增跨层能力请先在 KNOWN_HOOKS 里写一行（已登记：${Object.keys(KNOWN_HOOKS).join(', ') || '无'}）。`
    + '不登记就用，名字打错会静默降级成「功能不存在」，查不出来。',
  );
}

export function registerCloudHook(name, fn) {
  assertKnown(name, 'registerCloudHook');
  if (typeof fn !== 'function') {
    throw new Error(`[cloud-hooks] registerCloudHook("${name}"): 第二个参数必须是函数`);
  }
  hooks.set(name, fn);
}

export function getCloudHook(name) {
  assertKnown(name, 'getCloudHook');
  return hooks.get(name) || null;
}

/** 测试用：清空注册表（cloud 模块未加载时的降级路径）。 */
export function _resetCloudHooks() {
  hooks.clear();
}
