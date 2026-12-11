// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * platform 纯函数的几条断言：
 * language · timezone · clip-text · title-case · safe-link · failure-reason · brief-period · markdown-html · dedup ·
 * sensitive-spans · secret-scrub · log-snippet · log · robots · public-base · idempotency · user-serial · media-probe ·
 * xlsx-writer · geo · cloud-hooks · agent-bridge · edition · metrics · file-access · object-store(SigV4) · constants。
 * 这些文件 import 期不碰 store / 数据目录，所以直接静态 import。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLang, replyLanguageDirective, outputLanguageDirective } from '../../platform/language.mjs';
import { FALLBACK_TIMEZONE, accountTimezone, isValidTimeZone, tzOffsetMs, wallClockToUtcIso, toWallClock, weekdayInTz, resolveNow } from '../../platform/timezone.mjs';
import { clipAtWord } from '../../platform/clip-text.mjs';
import { sentenceCaseTitle } from '../../platform/title-case.mjs';
import { isWebUrl } from '../../platform/safe-link.mjs';
import { classifyFailure, failureReason } from '../../platform/failure-reason.mjs';
import { dayKeyOf, shiftDay, daysBetween, weekdayOf, parsePeriodKey, periodKeyOfDay, previousPeriodKey, periodLabel, naturalWindow } from '../../platform/brief-period.mjs';
import { markdownToHtml, extractMarkdownTables, markdownTitle, stripCardFences } from '../../platform/markdown-html.mjs';
import { normalizeForDedup, diceCoefficient, isNearDuplicate, isSameFact, factValuesConflict, numbersOrDatesDiffer, captureDedupKey, captureText } from '../../platform/dedup.mjs';
import { findSensitiveSpans, scrubSensitive } from '../../platform/sensitive-spans.mjs';
import { scrubSecrets, scrubFields } from '../../platform/secret-scrub.mjs';
import { logSnippet, errorForLog, LOG_SNIPPET_MAX } from '../../platform/log-snippet.mjs';
import { guardArg, safeError, installConsoleGuard } from '../../platform/log.mjs';
import { parseRobots, robotsVerdict, ROBOTS_PRODUCT_TOKEN } from '../../platform/robots.mjs';
import { publicBaseHealth } from '../../platform/public-base.mjs';
import { normalizeRequestId, beginIdempotent, settleIdempotent, abortIdempotent, _resetIdempotency } from '../../platform/idempotency.mjs';
import { runSerial, isBusy, _resetUserSerial } from '../../platform/user-serial.mjs';
import { probeImageSize, probePdfPages, hasContentCredentials } from '../../platform/media-probe.mjs';
import { writeCsv, writeXlsx, cellValue, columnName } from '../../platform/xlsx-writer.mjs';
import { lookupPlace, detectPlacesInText } from '../../platform/geo/cities.mjs';
import { getCloudHook, registerCloudHook, _resetCloudHooks, KNOWN_HOOKS } from '../../platform/cloud-hooks.mjs';
import { agentBridge, bindAgentBridge } from '../../platform/agent-bridge.mjs';
import edition, { isCloud, isOSS, getEdition } from '../../platform/edition.mjs';
import * as Metrics from '../../platform/metrics.mjs';
import { signUploadUrl, verifyUploadSignature, uploadNameFromPath, stripUploadSignature, heldUploadName, signUploadsDeep, isPrivateUploadName, UPLOAD_PREFIX } from '../../platform/file-access.mjs';
import * as OS from '../../platform/object-store.mjs';
import { LIFE_DIMENSIONS } from '../../platform/constants.mjs';

const withEnv = (patch, fn) => {
  const saved = {};
  for (const [k, v] of Object.entries(patch)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};

test('language：三语归一、兜底英文、两种指令', () => {
  assert.equal(normalizeLang('zh'), 'zh'); assert.equal(normalizeLang('ja'), 'ja');
  assert.equal(normalizeLang('fr'), 'en'); assert.equal(normalizeLang(undefined), 'en');
  assert.match(replyLanguageDirective('en'), /switch to follow them/);
  assert.match(replyLanguageDirective('ja'), /日本語/);
  assert.match(replyLanguageDirective('zh'), /简体中文/);
  assert.match(outputLanguageDirective('zh'), /简体中文/);
  assert.match(outputLanguageDirective('xx'), /in English/);
});

test('timezone：账号时区兜底 UTC、墙钟 ↔ UTC 两遍法过 DST、半小时偏移、拒收带时区的串', () => {
  assert.equal(FALLBACK_TIMEZONE, 'UTC');
  assert.equal(accountTimezone(null), 'UTC'); assert.equal(accountTimezone({ timezone: 'Not/AZone' }), 'UTC');
  assert.equal(accountTimezone({ timezone: 'Europe/Berlin' }), 'Europe/Berlin');
  assert.equal(isValidTimeZone('Asia/Singapore'), true); assert.equal(isValidTimeZone(''), false); assert.equal(isValidTimeZone(123), false);
  assert.equal(wallClockToUtcIso('2026-08-01T15:00', 'Asia/Shanghai'), '2026-08-01T07:00:00.000Z');
  assert.equal(wallClockToUtcIso('2026-01-15T09:00', 'America/New_York'), '2026-01-15T14:00:00.000Z');
  assert.equal(wallClockToUtcIso('2026-07-15T09:00', 'America/New_York'), '2026-07-15T13:00:00.000Z');
  assert.equal(wallClockToUtcIso('2026-03-08T01:30', 'America/New_York'), '2026-03-08T06:30:00.000Z');
  assert.equal(wallClockToUtcIso('2026-03-08T03:30', 'America/New_York'), '2026-03-08T07:30:00.000Z');
  assert.equal(wallClockToUtcIso('2026-08-01T15:00', 'Asia/Kolkata'), '2026-08-01T09:30:00.000Z');
  assert.equal(wallClockToUtcIso('2026-08-01 15:00', 'Asia/Shanghai'), '2026-08-01T07:00:00.000Z');
  assert.equal(wallClockToUtcIso('2026-08-01T15:00:00Z', 'Asia/Shanghai'), null);
  assert.equal(wallClockToUtcIso('明天下午三点', 'Asia/Shanghai'), null);
  assert.equal(wallClockToUtcIso('2026-08-01T15:00', 'Not/AZone'), '2026-08-01T15:00:00.000Z');
  for (const tz of ['Asia/Shanghai', 'America/New_York', 'Australia/Sydney', 'Asia/Kolkata', 'UTC']) {
    for (const wall of ['2026-01-15T09:00', '2026-07-15T09:00', '2026-08-01T23:45']) assert.equal(toWallClock(tz, wallClockToUtcIso(wall, tz)), wall);
  }
  assert.equal(toWallClock('Asia/Shanghai', 'not-a-date'), null);
  const H = 3600_000;
  assert.equal(tzOffsetMs(new Date('2026-08-01T00:00:00Z'), 'Asia/Shanghai'), 8 * H);
  assert.equal(tzOffsetMs(new Date('2026-07-15T12:00:00Z'), 'America/New_York'), -4 * H);
  const at = new Date('2026-07-31T23:00:00Z');
  assert.equal(weekdayInTz('UTC', at), 'Friday'); assert.equal(weekdayInTz('Asia/Shanghai', at), 'Saturday');
  assert.equal(resolveNow('2026-01-02T03:04:05Z').toISOString(), '2026-01-02T03:04:05.000Z');
  assert.equal(resolveNow(0).getTime(), 0);
  assert.ok(Math.abs(resolveNow('garbage').getTime() - Date.now()) < 5000);
});

test('clip-text：词边界、截口标点、中日文按字、代理对', () => {
  const MIT = 'Draft portfolio case study A — outcome section';
  assert.equal(clipAtWord('  Pay   rent ', 40), 'Pay rent');
  assert.equal(clipAtWord(MIT, MIT.length), MIT);
  assert.equal(clipAtWord(MIT, 40), 'Draft portfolio case study A — outcome…');
  assert.equal(clipAtWord(MIT, 30), 'Draft portfolio case study A…');
  assert.equal(clipAtWord('Plan Q3 & Q4 budget', 10), 'Plan Q3…');
  assert.equal(clipAtWord('ケーススタディA「成果」セクション', 9), 'ケーススタディA…');
  assert.equal(clipAtWord('写作品集案例 A —— 成果那一节', 14), '写作品集案例 A —— 成果…');
  assert.equal(clipAtWord('Supercalifragilisticexpialidocious', 10), 'Supercalif…');
  assert.equal(clipAtWord('🚀'.repeat(5), 5), '🚀🚀…');
});

test('title-case：Title Case 改 sentence case，专有名词按原话认', () => {
  assert.equal(sentenceCaseTitle('Half Marathon Training Plan', 'I want to run a half marathon next March.'), 'Half marathon training plan');
  assert.equal(sentenceCaseTitle('Reply To Studio Kumo About Tokyo', 'Sato from Studio Kumo in Tokyo asked about a project.'), 'Reply to Studio Kumo about Tokyo');
  assert.equal(sentenceCaseTitle('Follow Up On LDL And Uric Acid', 'My checkup results are in. Can you take a look?'), 'Follow up on LDL and uric acid');
  assert.equal(sentenceCaseTitle('Birthday Gift For Mom By Saturday', 'What should I get?'), 'Birthday gift for Mom by Saturday');
  assert.equal(sentenceCaseTitle('Call Sato Back Next Week', 'Sato asked whether I take Tokyo projects.'), 'Call Sato back next week');
  assert.equal(sentenceCaseTitle('Tokyo work trip with an extra day', 'x'), 'Tokyo work trip with an extra day');
  assert.equal(sentenceCaseTitle('Long Day', 'Long day.'), 'Long Day');
  assert.equal(sentenceCaseTitle('半马训练计划', '我想明年三月跑半马'), '半马训练计划');
});

test('safe-link：只认 http(s)', () => {
  for (const u of ['https://www.ica.gov.sg/', 'http://example.com', 'HTTPS://EXAMPLE.COM/a?b=1#c']) assert.equal(isWebUrl(u), true, u);
  for (const u of ['tel:4000001234', 'sms:10086?body=hi', 'alipays://platformapi/startapp', 'weixin://dl/business/', 'javascript:alert(1)', '//evil.example/x', 'data:text/html,<b>',
    'https:evil.example', 'https:///x', 'https://', 'https://\\evil.example', ' https://example.com', '', null, undefined, 42, {}]) assert.equal(isWebUrl(u), false, JSON.stringify(u));
});

test('failure-reason：分类与三语短语', () => {
  assert.equal(classifyFailure({ code: 'ai_consent_required', message: 'whatever' }), 'ai_off');
  assert.equal(classifyFailure(new Error('a2a http 502')), 'unavailable');
  assert.equal(classifyFailure(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 'unavailable');
  assert.equal(classifyFailure('529 {"type":"error","error":{"type":"overloaded_error"}}'), 'unavailable');
  assert.equal(classifyFailure('a2a rpc: Invalid params'), null);
  assert.equal(classifyFailure(null), null); assert.equal(classifyFailure(''), null);
  assert.equal(failureReason('unavailable', 'en'), 'the AI service is temporarily unavailable');
  assert.equal(failureReason('unavailable', 'en', { standalone: true }), 'The AI service is temporarily unavailable');
  assert.equal(failureReason('ai_off', 'en', { standalone: true }), 'AI services are off');
  assert.equal(failureReason('timeout', 'zh', { standalone: true }), '超时了');
  assert.equal(failureReason('unavailable', 'fr'), 'the AI service is temporarily unavailable');
  assert.equal(failureReason(null, 'zh'), ''); assert.equal(failureReason('nope', 'zh'), '');
});

test('brief-period：自然周 / 月 / 年的键、叫法、窗口', () => {
  assert.deepEqual(naturalWindow('weekly', '2026-09-30'), {
    key: '2026-W40', start: '2026-09-28', end: '2026-09-30', fullEnd: '2026-10-04',
    prevKey: '2026-W39', prevStart: '2026-09-21', prevEnd: '2026-09-23', inProgress: true,
  });
  const full = naturalWindow('weekly', '2026-10-04', { full: true });
  assert.equal(full.prevStart, '2026-09-21'); assert.equal(full.prevEnd, '2026-09-27');
  assert.equal(periodLabel('2026-W40', 'zh'), '10月第1周');   // 周四是 10/1
  assert.equal(periodLabel('2026-W39', 'zh'), '9月第4周');
  assert.equal(periodLabel('2026-W39', 'en'), 'Week 4 of September');
  assert.equal(periodLabel('2026-W39', 'ja'), '9月第4週');
  assert.equal(periodLabel('2026-09', 'en'), 'September'); assert.equal(periodLabel('2026', 'zh'), '2026年');
  const w = parsePeriodKey('2026-W40');
  assert.equal(w.type, 'weekly'); assert.equal(w.start, '2026-09-28'); assert.equal(w.end, '2026-10-04');
  assert.equal(parsePeriodKey('2026-13'), null); assert.equal(parsePeriodKey('garbage'), null);
  assert.equal(periodKeyOfDay('weekly', '2026-10-04'), '2026-W40');
  assert.equal(periodKeyOfDay('monthly', '2026-10-04'), '2026-10'); assert.equal(periodKeyOfDay('yearly', '2026-10-04'), '2026');
  assert.equal(previousPeriodKey('2026-01'), '2025-12'); assert.equal(previousPeriodKey('2026'), '2025'); assert.equal(previousPeriodKey('nope'), null);
  assert.equal(shiftDay('2026-02-28', 1), '2026-03-01'); assert.equal(daysBetween('2026-01-01', '2026-01-31'), 30);
  assert.equal(weekdayOf('2026-11-03'), 2);
  assert.equal(dayKeyOf(new Date('2026-07-31T23:00:00Z'), 'Asia/Shanghai'), '2026-08-01');
  assert.equal(dayKeyOf(new Date('2026-07-31T23:00:00Z'), 'Not/AZone'), '2026-07-31');
});

test('markdown-html：先转义再加标签、不画 <img>、链接只认 http(s)、卡片围栏丢掉、抽表格、取标题', () => {
  const html = markdownToHtml('# 京都三日行程\n\n**早上七点前**出发。\n\n| 日期 | 预算 |\n|---|---:|\n| 10-01 | 3000 |\n\n- a\n- b');
  assert.ok(html.includes('<h1>京都三日行程</h1>'));
  assert.ok(html.includes('<p><strong>早上七点前</strong>出发。</p>'));
  assert.ok(html.includes('<table><thead><tr><th>日期</th><th style="text-align:right">预算</th></tr></thead>'));
  assert.ok(html.includes('<td style="text-align:right">3000</td>'));
  assert.ok(html.includes('<ul><li>a</li><li>b</li></ul>'));
  const hostile = markdownToHtml('看 <script>alert(1)</script> [外站](https://a.example.com) [坏](javascript:alert(1)) ![图](https://e.example/x.png) [站内](/public/v1/uploads/a.pdf)');
  assert.doesNotMatch(hostile, /<script|<img|javascript:|href="\/public/);
  assert.ok(hostile.includes('&lt;script&gt;'));
  assert.ok(hostile.includes('<a href="https://a.example.com">外站</a>'));
  assert.ok(hostile.includes('<a href="https://e.example/x.png">图</a>'));
  assert.equal(stripCardFences('a\n```gedo:card:v1\n{"card_type":"x"}\n```\nb'), 'a\n\nb');
  const tables = extractMarkdownTables('| **名** | [链接](https://a.example.com) |\n|--|--|\n| 甲 | 乙 |\n\n```\n| x | y |\n|---|---|\n| 1 | 2 |\n```');
  assert.deepEqual(tables, [{ columns: ['名', '链接'], rows: [['甲', '乙']] }]);
  assert.equal(markdownTitle('- **先说结论**：可以去'), '先说结论：可以去');
  assert.equal(markdownTitle('```gedo:card:v1\n{}\n```\n## 标题 here\n'), '标题 here');
});

test('dedup：规范化、Dice、近重复、值不同不算同一件、捕获键', () => {
  assert.equal(normalizeForDedup('完成 90 天英语目标！'), '完成90天英语目标');
  assert.equal(isNearDuplicate('完成90天英语目标', '完成 90 天英语目标'), true);
  assert.ok(diceCoefficient('学好英语', '把英语学好') > 0.5 && diceCoefficient('学好英语', '把英语学好') < 1);
  assert.equal(diceCoefficient('', ''), 1); assert.equal(diceCoefficient('a', ''), 0);
  assert.equal(isSameFact('My favorite color is blue', 'My favorite color is green'), false);
  assert.equal(isSameFact('My favorite color is blue', 'my favorite color is blue.'), true);
  assert.equal(factValuesConflict('I weigh 78 kg', 'I weigh 71 kg'), true);
  assert.equal(numbersOrDatesDiffer('The lease ends on 2026-03-01', 'The lease ends on 2026-04-01'), true);
  assert.equal(numbersOrDatesDiffer('The lease ends on 2026-03-01', 'The lease ends on 2026-03-01'), false);
  assert.equal(captureDedupKey('task', { title: '交 房租', due_date: '2026-11-05' }), 'task|交房租|2026-11-05');
  assert.equal(captureText('entity_fact', { entity_name: '妈妈', k: 'birthday', v: '03-08' }), '妈妈 birthday 03-08');
});

test('sensitive-spans：认得出（卡号 + 语境、口令值）、不误伤（日期、时间戳、「我把密码改了」）', () => {
  const r = scrubSensitive('信用卡 4111 1111 1111 1111 帮我记一下；wifi 密码是 Tp-Link#2024；我把密码改了');
  assert.equal(r.text, '信用卡 [REDACTED:bank_card] 帮我记一下；wifi 密码是 [REDACTED:password]；我把密码改了');
  assert.deepEqual(r.hits, ['bank_card', 'password']);
  assert.deepEqual(findSensitiveSpans('NRIC: S1234567D').map((s) => [s.kind, s.safe_kind, s.field]), [['sg_nric', 'id_document', 'number']]);
  assert.deepEqual(findSensitiveSpans('IBAN GB82 WEST 1234 5698 7654 32 for the refund').map((s) => s.kind), ['iban']);
  for (const t of ['2026-09-30 2026-10-05 出差', '1761456000000 那一刻', '打 +86 138 0013 8000 找我', '订单 4111111111111111 已发货', 'my password is weak', '密码是什么忘了', 'S1234567A']) {
    assert.deepEqual(findSensitiveSpans(t), [], t); assert.equal(scrubSensitive(t).changed, false, t);
  }
  assert.deepEqual(findSensitiveSpans(''), []);
});

test('secret-scrub：只清凭据形状、kv 赋值只吃值、不动个人信息', () => {
  const r = scrubSecrets('key api_key=aaaaaaaaaaaaaaaa and ghp_abcdefghijklmnopqrstuv end, mail x@y.com');
  assert.equal(r.text, 'key api_key=[REDACTED] and [REDACTED] end, mail x@y.com');
  assert.deepEqual(r.hits, ['github_token', 'kv_assignment']);
  assert.equal(scrubSecrets('我把密码改了').changed, false);
  assert.deepEqual(scrubSecrets(''), { text: '', changed: false, hits: [] });
  const obj = { a: 'Bearer abcdefghijklmnopqrstuvwxyz', b: 'plain', c: 3 };
  assert.equal(scrubFields(obj, ['a', 'b', 'c']), 1); assert.equal(obj.a, '[REDACTED]'); assert.equal(obj.b, 'plain');
});

test('log-snippet / log：片段一行、过凭据、截短；错误摘要只带几帧；console 兜底幂等', () => {
  const long = `第一行\n第二行  ${'x'.repeat(500)}`;
  const out = logSnippet(long);
  assert.doesNotMatch(out, /\n/); assert.ok(out.length <= LOG_SNIPPET_MAX + 20); assert.match(out, /…\(\+\d+\)$/);
  assert.ok(!logSnippet('upstream said: sk-abcdefghijklmnopqrstuvwxyz0123').includes('sk-abcdefghijklmnopqrstuvwxyz0123'));
  const err = Object.assign(new Error('boom sk-abcdefghijklmnopqrstuvwxyz0123'), { code: 'E_TEST' });
  const line = errorForLog(err);
  assert.ok(line.startsWith('Error[E_TEST]: boom [REDACTED]')); assert.match(line, / @ at /); assert.ok(line.split(' < ').length <= 3);
  assert.equal(guardArg('token sk-abcdefghijklmnopqrstuvwxyz0123'), 'token [REDACTED]');
  const pg = Object.assign(new Error(`pg says "${'x'.repeat(50)}"`), { code: '23505', detail: 'Failing row contains (secret)' });
  const safe = safeError(pg);
  assert.ok(safe.startsWith('Error[23505]: pg says "…(50)"')); assert.ok(!safe.includes('Failing row'));
  const target = { log() {}, warn() {}, error() {} };
  const uninstall = installConsoleGuard(target);
  assert.equal(installConsoleGuard(target), uninstall, 'idempotent: second install returns the same uninstall');
  uninstall();
});

test('robots：专门写给我们的组优先、空规则放行、robots.txt 自己永远可读', () => {
  const txt = 'User-agent: *\nDisallow: /private/\n\nUser-agent: GedoBot\nDisallow: /jobs/\n';
  const verdict = (t, url) => robotsVerdict(parseRobots(t), url);
  assert.equal(ROBOTS_PRODUCT_TOKEN, 'gedobot');
  assert.deepEqual(verdict(txt, 'https://example.com/jobs/1'), { allowed: false, rule: 'Disallow: /jobs/', crawlDelay: null, specific: true });
  assert.equal(verdict(txt, 'https://example.com/private/x').allowed, true);
  assert.equal(verdict('', 'https://example.com/jobs').allowed, true);
  assert.equal(verdict('User-agent: *\nDisallow:\n', 'https://example.com/anything').allowed, true);
  assert.equal(verdict('User-agent: *\nDisallow: /\n', 'https://example.com/robots.txt').allowed, true);
  const star = verdict('User-agent: *\nDisallow: /private/\n', 'https://example.com/private/x');
  assert.equal(star.allowed, false); assert.equal(star.specific, false);
});

test('public-base：前缀错配现形、直连容器时 mismatch 是 null、永不抛', () => {
  const req = (prefix) => (prefix === undefined ? undefined : { headers: { 'x-forwarded-prefix': prefix } });
  withEnv({ API_PUBLIC_URL: 'https://gedo.ai/api' }, () => {
    const h = publicBaseHealth(req('/api'));
    assert.equal(h.one_click_unsubscribe, true); assert.equal(h.observed_prefix, '/api'); assert.equal(h.prefix_mismatch, false);
    assert.equal(publicBaseHealth(req('/api/')).prefix_mismatch, false);
    assert.doesNotThrow(() => publicBaseHealth(undefined)); assert.doesNotThrow(() => publicBaseHealth({}));
  });
  withEnv({ API_PUBLIC_URL: 'https://gedo.ai' }, () => {
    assert.equal(publicBaseHealth(req('/api')).prefix_mismatch, true);   // 2026-09-09 的生产故障
    assert.equal(publicBaseHealth(req(undefined)).prefix_mismatch, null);
    assert.equal(publicBaseHealth(req('/')).observed_prefix, null);
  });
  withEnv({ API_PUBLIC_URL: undefined }, () => {
    const h = publicBaseHealth(req('/api'));
    assert.equal(h.configured, null); assert.equal(h.one_click_unsubscribe, false); assert.equal(h.prefix_mismatch, true);
  });
  withEnv({ API_PUBLIC_URL: 'gedo.ai/api' }, () => assert.equal(publicBaseHealth(req('/api')).one_click_unsubscribe, false));
});

test('idempotency：请求 id 规范形、首次 / 重放 / 在飞 / 撤占位', () => {
  _resetIdempotency();
  assert.equal(normalizeRequestId('short'), null); assert.equal(normalizeRequestId('req-aaaaaaaa'), 'req-aaaaaaaa');
  assert.equal(normalizeRequestId('bad id with spaces!'), null); assert.equal(normalizeRequestId(42), null); assert.equal(normalizeRequestId('x'.repeat(65)), null);
  assert.equal(beginIdempotent('u1', 'req-aaaaaaaa').state, 'fresh');
  settleIdempotent('u1', 'req-aaaaaaaa', 200, { task: { id: 't1' } });
  assert.deepEqual(beginIdempotent('u1', 'req-aaaaaaaa'), { state: 'replay', status: 200, body: { task: { id: 't1' } } });
  assert.equal(beginIdempotent('u2', 'req-aaaaaaaa').state, 'fresh', 'keys are per user');
  assert.equal(beginIdempotent('u1', 'req-bbbbbbbb').state, 'fresh'); assert.equal(beginIdempotent('u1', 'req-bbbbbbbb').state, 'in_flight');
  beginIdempotent('u1', 'req-cccccccc'); abortIdempotent('u1', 'req-cccccccc');
  assert.equal(beginIdempotent('u1', 'req-cccccccc').state, 'fresh', 'aborted placeholder is released');
  const t0 = 1_000_000;
  assert.equal(beginIdempotent('u1', 'req-dddddddd', t0).state, 'fresh');
  assert.equal(beginIdempotent('u1', 'req-dddddddd', t0 + 31_000).state, 'fresh', 'in-flight placeholder expires after 30s');
  _resetIdempotency();
});

test('user-serial：同一个人按到达顺序、失败不影响后一个、不同人并行', async () => {
  _resetUserSerial();
  const order = [];
  const p1 = runSerial('u1', async () => { await new Promise((r) => setTimeout(r, 15)); order.push('a'); return 'A'; });
  const p2 = runSerial('u1', async () => { order.push('b'); throw new Error('boom'); });
  const p3 = runSerial('u1', async () => { order.push('c'); return 'C'; });
  const p4 = runSerial('u2', async () => { order.push('other'); return 'O'; });
  assert.equal(isBusy('u1'), true);
  assert.equal(await p1, 'A'); await assert.rejects(p2, /boom/); assert.equal(await p3, 'C'); assert.equal(await p4, 'O');
  assert.equal(order[0], 'other', 'u2 did not wait for u1');
  assert.deepEqual(order.filter((x) => x !== 'other'), ['a', 'b', 'c']);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(isBusy('u1'), false);
  _resetUserSerial();
});

test('media-probe：PNG 宽高、PDF 页数、内容凭证标记', () => {
  const png = Buffer.alloc(24); png[0] = 0x89; png.write('PNG', 1, 'latin1'); png.writeUInt32BE(640, 16); png.writeUInt32BE(480, 20);
  assert.deepEqual(probeImageSize(png), { width: 640, height: 480, format: 'png' });
  const gif = Buffer.alloc(24); gif.write('GIF89a', 0, 'latin1'); gif.writeUInt16LE(320, 6); gif.writeUInt16LE(200, 8);
  assert.deepEqual(probeImageSize(gif), { width: 320, height: 200, format: 'gif' });
  assert.equal(probeImageSize(Buffer.from('not an image at all, really')), null); assert.equal(probeImageSize('x'), null);
  assert.equal(probePdfPages(Buffer.from('%PDF-1.4 /Type /Page /Type /Pages /Type /Page')), 2);
  assert.equal(probePdfPages(Buffer.from('%PDF-1.4 nothing')), null); assert.equal(probePdfPages(Buffer.from('hello')), null);
  assert.equal(hasContentCredentials(Buffer.from('xxxxjumbxxxxc2paxxxx')), true); assert.equal(hasContentCredentials(Buffer.from('xxxxxxxxxxxxxxxxxxxx')), false);
});

test('xlsx-writer：CSV 带 BOM / CRLF / 公式注入防护；xlsx 是合法 zip；单元格判型', async () => {
  assert.equal(writeCsv({ columns: ['a', 'b'], rows: [['=1+1', 'x,y'], [12, true]] }).toString('utf8'), '﻿a,b\r\n\'=1+1,"x,y"\r\n12,true\r\n');
  assert.equal(cellValue('007'), '007'); assert.equal(cellValue('12.5'), 12.5); assert.equal(cellValue(''), null); assert.equal(cellValue(null), null);
  assert.equal(columnName(0), 'A'); assert.equal(columnName(25), 'Z'); assert.equal(columnName(27), 'AB');
  const buf = await writeXlsx({ title: 't', sheets: [{ name: 'S', columns: ['a'], rows: [[1]] }] });
  assert.equal(buf.subarray(0, 2).toString('latin1'), 'PK'); assert.ok(buf.length > 500);
});

test('geo：三语查表、国家不给城市、文本里按出现顺序找全', () => {
  assert.deepEqual(lookupPlace('新加坡'), { city: 'Singapore', country: 'SG' });
  assert.deepEqual(lookupPlace('日本'), { city: null, country: 'JP' });
  assert.equal(lookupPlace('火星'), null); assert.equal(lookupPlace(''), null); assert.equal(lookupPlace(null), null);
  assert.deepEqual(detectPlacesInText('moved from Shanghai to Singapore last year').map((p) => p.city), ['Shanghai', 'Singapore']);
  assert.deepEqual(detectPlacesInText('had a great class today'), []);
});

test('cloud-hooks / agent-bridge：名字先登记，取不到就是 null；桥接按键绑', () => {
  _resetCloudHooks();
  assert.ok(Object.hasOwn(KNOWN_HOOKS, 'assessment.getState'));
  assert.equal(getCloudHook('assessment.getState'), null);
  assert.throws(() => getCloudHook('assessment.getstate'), /未登记的 hook 名/);
  const fn = () => 1;
  registerCloudHook('assessment.getState', fn); assert.equal(getCloudHook('assessment.getState'), fn);
  assert.throws(() => registerCloudHook('assessment.getState', 'nope'), /必须是函数/);
  _resetCloudHooks(); assert.equal(getCloudHook('assessment.getState'), null);
  assert.equal(agentBridge().pickSilentDimension, null);
  const pick = () => 'health';
  bindAgentBridge({ pickSilentDimension: pick, unknownKey: 1 });
  assert.equal(agentBridge().pickSilentDimension, pick); assert.equal('unknownKey' in agentBridge(), false);
  bindAgentBridge({ pickSilentDimension: null });
});

test('edition：缺省 cloud；GEDO_EDITION=oss 翻转；default 对象与具名导出同一份', () => {
  withEnv({ GEDO_EDITION: undefined }, () => { assert.equal(getEdition(), 'cloud'); assert.equal(isCloud(), true); assert.equal(isOSS(), false); });
  withEnv({ GEDO_EDITION: 'OSS' }, () => { assert.equal(isOSS(), true); assert.equal(isCloud(), false); });
  withEnv({ GEDO_EDITION: 'weird' }, () => assert.equal(getEdition(), 'cloud'));
  assert.deepEqual(Object.keys(edition).sort(), ['getEdition', 'isCloud', 'isOSS']);
  assert.equal(edition.isCloud, isCloud);
});

test('metrics：路由归一、计数器、直方图渲染、事件循环延迟地板归零', () => {
  assert.equal(Metrics.normalizeRoute('/v1/tasks/550e8400-e29b-41d4-a716-446655440000/checkin'), '/v1/tasks/:id/checkin');
  assert.equal(Metrics.normalizeRoute('/v1/users/123'), '/v1/users/:id');
  assert.equal(Metrics.normalizeRoute('/v1/conversations/conv_abc123DEF'), '/v1/conversations/:id');
  assert.equal(Metrics.normalizeRoute(''), '/');
  Metrics.incr('platform_test_total'); Metrics.incr('platform_test_total', 2);
  assert.equal(Metrics.getCounter('platform_test_total'), 3);
  assert.deepEqual(Metrics.listCounters('platform_test_'), { platform_test_total: 3 });
  Metrics.observeHttp('GET', '/v1/users/123', 12, 200);
  Metrics.observeNamed('platform_test_hist', 7);
  const text = Metrics.renderMetrics({ up: 1 });
  assert.match(text, /^# gedo backend-api metrics /); assert.match(text, /\nup 1\n/); assert.match(text, /platform_test_total 3/);
  assert.match(text, /event_loop_delay_ms\{q="max"\} \d/); assert.match(text, /platform_test_hist_ms\{q="p50"\} 10/);
  assert.match(text, /http\{route="GET \/v1\/users\/:id",q="p50"\} 25/);
  assert.equal(Metrics.loopDelayExcessMs(25e6), 15); assert.equal(Metrics.loopDelayExcessMs(3e6), 0);
  const done = Metrics.startTimer(); assert.ok(done() >= 0);
});

test('file-access：私有件签名 / 校验 / 过期 / 剥签名 / 深度改写；公开件不签', () => {
  const now = 1_700_000_000_000;
  withEnv({ FILE_URL_SECRET: 'platform-test-secret', JWT_SECRET: undefined }, () => {
    assert.equal(UPLOAD_PREFIX, '/public/v1/uploads/');
    assert.equal(isPrivateUploadName('chat_abc_1.png'), true); assert.equal(isPrivateUploadName('me_avatar.png'), false);
    const signed = signUploadUrl('/public/v1/uploads/chat_abc_1.png', { now });
    assert.match(signed, /^\/public\/v1\/uploads\/chat_abc_1\.png\?exp=1700021600000&sig=[A-Za-z0-9_-]{43}$/);
    assert.equal(signUploadUrl('/public/v1/uploads/me_avatar.png', { now }), '/public/v1/uploads/me_avatar.png');
    assert.equal(uploadNameFromPath(signed), 'chat_abc_1.png'); assert.equal(uploadNameFromPath('/elsewhere/x.png'), null);
    assert.equal(stripUploadSignature(signed), '/public/v1/uploads/chat_abc_1.png');
    const q = new URLSearchParams(signed.split('?')[1]);
    assert.equal(verifyUploadSignature('chat_abc_1.png', { exp: q.get('exp'), sig: q.get('sig'), now }), true);
    assert.equal(verifyUploadSignature('chat_abc_1.png', { exp: q.get('exp'), sig: q.get('sig'), now: now + 7 * 3600_000 }), false, 'expired');
    assert.equal(verifyUploadSignature('chat_abc_2.png', { exp: q.get('exp'), sig: q.get('sig'), now }), false, 'other file');
    assert.equal(verifyUploadSignature('chat_abc_1.png', { exp: q.get('exp'), sig: 'x', now }), false);
    assert.deepEqual(heldUploadName(`https://gedo.ai/api${signed}`, { now }), { name: 'chat_abc_1.png', private: true });
    assert.deepEqual(heldUploadName('/public/v1/uploads/me_a.png'), { name: 'me_a.png', private: false });
    assert.equal(heldUploadName('/public/v1/uploads/chat_abc_1.png'), null, 'private without signature is not held');
    const deep = signUploadsDeep({ a: '/public/v1/uploads/chat_abc_1.png', b: ['/public/v1/uploads/me_a.png', { c: 1 }] }, { now });
    assert.equal(deep.a, signed); assert.equal(deep.b[0], '/public/v1/uploads/me_a.png'); assert.deepEqual(deep.b[1], { c: 1 });
  });
});

test('object-store：SigV4 钉在 AWS 官方样例上；没配 R2 就是未配置', () => {
  const R2 = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET_NAME', 'R2_ENDPOINT'];
  withEnv(Object.fromEntries(R2.map((k) => [k, undefined])), () => {
    assert.equal(OS.isObjectStoreConfigured(), false);
    const creds = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };
    const now = Date.parse('2013-05-24T00:00:00Z');
    OS._setRegionForTest('us-east-1');
    try {
      const url = OS.presignGet({ host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', now, expiresIn: 86400, ...creds });
      assert.ok(url.includes('X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request'));
      assert.equal(url.split('X-Amz-Signature=')[1], 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
      const empty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
      const r = OS.signV4({ method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', headers: { range: 'bytes=0-9', 'x-amz-content-sha256': empty, 'x-amz-date': '20130524T000000Z' }, payloadHash: empty, now, ...creds });
      assert.equal(r.signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
      assert.equal(r.signedHeaders, 'host;range;x-amz-content-sha256;x-amz-date');
    } finally { OS._setRegionForTest(null); }
    assert.equal(OS.uriEncode('a b/c~d', { keepSlash: true }), 'a%20b/c~d');
  });
  withEnv({ R2_ACCOUNT_ID: 'acct', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's', R2_BUCKET_NAME: 'b', R2_ENDPOINT: undefined }, () => {
    assert.equal(OS.isObjectStoreConfigured(), true);
    assert.equal(OS.readObjectStoreConfig().endpoint, 'https://acct.r2.cloudflarestorage.com');
  });
});

test('constants：生命之花八维', () => {
  assert.equal(LIFE_DIMENSIONS.length, 8); assert.ok(LIFE_DIMENSIONS.includes('health') && LIFE_DIMENSIONS.includes('self_realization'));
});
