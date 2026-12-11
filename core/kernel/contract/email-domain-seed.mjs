// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 注册邮箱域名：**手写钉住**的那几条（SSRF 文档 C5；规则在 ./email-domain.mjs）。
 *
 * 内置名单的大头是开源名单 disposable-email-domains 的同步件（./email-domain-upstream.mjs，生成物，每周同步）。这一份是手写的，只放两类：
 *   · 12-04/05 那次批量注册里出现的域名（euploading.com、guerrillamailblock.com、mailinator.com）；
 *   · 最常见的几家一次性邮箱 / 公用收件箱。
 * 钉在这里的意思：上游名单哪天把它们删了，这里照拦。12-05 核过，下面每一条上游都有。
 *
 * 欢迎增补：一行一个、全小写、按字母排（数字在前），只写注册域名本身，子域自动算命中。`email-domain.test.mjs` 守着有序、无重、写法合法。
 * 上游没有、又确实要长期拦的域名可以加在这里（要发版才生效）；只想马上拦一个：运营台「用户 › 准入 › 邮箱域名」当场加，不用发版。
 *
 * 不能进的：
 *   · 普通邮箱服务（gmail.com、outlook.com、qq.com、163.com、icloud.com …，见 email-domain.mjs 的 COMMON_EMAIL_PROVIDERS，单测钉住）；
 *   · 隐私转发 / 别名服务（duck.com、simplelogin.com、anonaddy.com、33mail.com …）：后面是一个真人的长期信箱，不是一次性收件箱。
 */
export const PINNED_BLOCKED_EMAIL_DOMAINS = Object.freeze([
  '10minutemail.com',
  '10minutemail.net',
  'dispostable.com',
  'euploading.com',
  'fakeinbox.com',
  'getairmail.com',
  'getnada.com',
  'grr.la',
  'guerrillamail.biz',
  'guerrillamail.com',
  'guerrillamail.de',
  'guerrillamail.info',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamailblock.com',
  'mailcatch.com',
  'maildrop.cc',
  'mailinator.com',
  'mailinator.net',
  'mailinator.org',
  'mailnesia.com',
  'mintemail.com',
  'mohmal.com',
  'pokemail.net',
  'sharklasers.com',
  'spam4.me',
  'temp-mail.org',
  'tempmail.plus',
  'throwawaymail.com',
  'trashmail.com',
  'yopmail.com',
  'yopmail.fr',
  'yopmail.net',
]);
