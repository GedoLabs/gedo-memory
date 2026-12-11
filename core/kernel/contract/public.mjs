// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 内核的公开子模块：模块能 import 的只有这些子路径，
 * `@gedo/kernel/<子模块>`（或相对路径 core/kernel/<子模块>/index.mjs）。每个子模块导出什么，
 * 第 1 轮搬入时按 public.json（实测：旧文件 → 子模块 → 被别的模块拿走的符号）原名导出，不改名。
 * 这个目录只 import 自己。
 */
export const KERNEL_SUBMODULES = Object.freeze({
  http: '路由注册表、响应、body、SSE、限流、上传、RouteContext',
  identity: '鉴权三态、会话签发、两步验证、登录防爆破、社交登录、验证码、以用户身份运行、id 与令牌派生',
  store: 'store 引擎与切片装配、PG 快照、原子写、数据根路径、密封编解码与密封文件 / 上传、用户数据登记',
  llm: '模型路由、provider、lanes、代理、用量累计、严格 schema、嵌入',
  jobs: '定时任务注册表、队列、cron 表达式、pg-boss 封装',
  events: '事件总线与载荷契约、用户事件流（订阅者）',
  notify: '通知与推送投递、通知分组',
  comms: '交易邮件、短信',
  vault: '静态加密与取钥、任务解锁、钥匙代理客户端、secret box',
  platform: '日志、指标、开关、版本、语言与时区规整、去重、常量、幂等、串行、取网页、敏感片段、markdown、媒体探测、对象存储',
  db: 'PG 连接池与旧 repositories',
});

/** 旧树里的内核文件 → 子模块（搬入时的去向；也是 public.json 的分组依据）。 */
export function kernelSubOf(oldFile) {
  const f = oldFile.replaceAll('\\', '/');
  if (/^http\/(auth|session|refresh-cookie|registration-gate)\.mjs$/.test(f)) return 'identity';
  if (f.startsWith('http/')) return 'http';
  if (f.startsWith('security/') || /^lib\/(oauth[^/]*|email-code|crypto|desktop-handoff|request-user)\.mjs$/.test(f)) return 'identity';
  if (/^lib\/(store[^/]*|fs-atomic|data-dir|vault-codec|vault-fs|vault-uploads|sealed-fields|user-data-registry)\.mjs$/.test(f)) return 'store';
  if (f.startsWith('llm/') || f === 'domains/llm/routes.mjs') return 'llm';
  if (f.startsWith('jobs/') || /^lib\/(job-queue|cron-schedule)\.mjs$/.test(f)) return 'jobs';
  if (/^lib\/(live-bus|live-contract)\.mjs$/.test(f) || f === 'services/user-events.service.mjs') return 'events';
  if (/^services\/(notification[^/]*|push[^/]*|expo-push[^/]*)\.mjs$/.test(f) || f === 'lib/notification-group.mjs' || /^domains\/(notifications|push)\//.test(f)) return 'notify';
  if (f === 'services/email.service.mjs' || f.startsWith('lib/email/') || f.startsWith('lib/sms/')) return 'comms';
  if (/^lib\/(vault|vault-keys|vault-jobs|key-broker-client|secret-box)\.mjs$/.test(f)) return 'vault';
  if (f.startsWith('db/')) return 'db';
  return 'platform';
}
