// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * contract/email-domain.mjs：注册时拦一次性 / 公用收件箱邮箱域名。
 * 两棵树的注册 / 改邮箱路由、存名单的两处、运营台的名单页读的是这同一页规则。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMMON_EMAIL_PROVIDERS, EMAIL_DOMAIN_BLOCKED_ERROR, EMAIL_DOMAIN_LIST_MAX, PINNED_BLOCKED_EMAIL_DOMAINS, SIGNUP_BLOCKED_EMAIL_DOMAIN_EVENT,
  UPSTREAM_BLOCKED_EMAIL_DOMAINS, UPSTREAM_EMAIL_DOMAINS_META,
  applyDomainPatch, blockedDomainStats, builtinEmailDomainHit, builtinEmailDomainInfo, domainEntryProblem, domainStatus, emailDomainBlockOn,
  emailDomainBlocked, emailDomainOf, emailDomainVerdict, normalizeDomain, normalizeDomainLists,
} from '../../contract/email-domain.mjs';

const NAMED = [
  'mailinator.com', 'guerrillamail.com', 'guerrillamailblock.com', 'guerrillamail.net', 'guerrillamail.org', 'grr.la',
  'euploading.com', 'yopmail.com', '10minutemail.com', 'temp-mail.org', 'sharklasers.com',
];

test('对外的两个码', () => {
  assert.equal(EMAIL_DOMAIN_BLOCKED_ERROR, 'email_domain_blocked');
  assert.equal(SIGNUP_BLOCKED_EMAIL_DOMAIN_EVENT, 'signup_blocked_email_domain');
});

test('手写钉住的那份：按字母排、无重、全小写、每条都是写得对的域名；点名的那几个都钉着（上游删了也照拦）', () => {
  const list = [...PINNED_BLOCKED_EMAIL_DOMAINS];
  assert.deepEqual(list, [...list].sort(), '按字母排（数字在前）');
  assert.equal(new Set(list).size, list.length, '无重');
  for (const d of list) {
    assert.equal(normalizeDomain(d), d, `${d} 写法规整`);
    assert.equal(domainEntryProblem(d), null, `${d} 可以进封禁栏`);
  }
  for (const d of NAMED) assert.ok(list.includes(d), `${d} 钉在手写名单里`);
});

test('上游同步件（生成物）：有序、无重、写法规整、没有常见邮箱与公共后缀；元数据对得上', () => {
  const list = [...UPSTREAM_BLOCKED_EMAIL_DOMAINS];
  assert.ok(list.length >= 1000, `上游名单 ${list.length} 条`);
  assert.deepEqual(list, [...list].sort(), '有序');
  assert.equal(new Set(list).size, list.length, '无重');
  for (const d of list) {
    if (normalizeDomain(d) !== d) assert.fail(`${d} 写法不规整`);
    if (domainEntryProblem(d)) assert.fail(`${d} 不该在名单里（${domainEntryProblem(d)}）`);
  }
  assert.equal(UPSTREAM_EMAIL_DOMAINS_META.count, list.length);
  assert.equal(UPSTREAM_EMAIL_DOMAINS_META.source, 'https://github.com/disposable-email-domains/disposable-email-domains');
  assert.equal(UPSTREAM_EMAIL_DOMAINS_META.license, 'CC0-1.0');
  assert.match(UPSTREAM_EMAIL_DOMAINS_META.ref, /^[0-9a-f]{40}$|^main$|^local$/);
  assert.match(UPSTREAM_EMAIL_DOMAINS_META.synced_at, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(Array.isArray(UPSTREAM_EMAIL_DOMAINS_META.dropped));
  for (const d of UPSTREAM_EMAIL_DOMAINS_META.dropped) assert.ok(!list.includes(d), `${d} 被剔掉了就不该还在`);
});

test('内置名单＝上游同步件 ∪ 手写钉住的；条数与来源给运营台看', () => {
  const info = builtinEmailDomainInfo();
  const union = new Set([...UPSTREAM_BLOCKED_EMAIL_DOMAINS, ...PINNED_BLOCKED_EMAIL_DOMAINS]);
  assert.equal(info.count, union.size);
  assert.equal(info.pinned, PINNED_BLOCKED_EMAIL_DOMAINS.length);
  assert.equal(info.upstream, UPSTREAM_BLOCKED_EMAIL_DOMAINS.length);
  assert.equal(info.upstream_ref, UPSTREAM_EMAIL_DOMAINS_META.ref);
  assert.equal(info.upstream_synced_at, UPSTREAM_EMAIL_DOMAINS_META.synced_at);
  assert.ok(info.count >= 1000);
  // 只在上游里的也拦（不靠手写那份）
  const upstreamOnly = UPSTREAM_BLOCKED_EMAIL_DOMAINS.find((d) => !PINNED_BLOCKED_EMAIL_DOMAINS.includes(d));
  assert.deepEqual(emailDomainVerdict(`a@${upstreamOnly}`), { domain: upstreamOnly, entry: upstreamOnly, source: 'builtin' });
  for (const d of NAMED) assert.ok(emailDomainBlocked(`a@${d}`), `${d} 拦`);
  // 运营台加之前问一句「内置有没有」
  assert.equal(builtinEmailDomainHit('Mailinator.com'), 'mailinator.com');
  assert.equal(builtinEmailDomainHit('x.y.mailinator.com.'), 'mailinator.com');
  assert.equal(builtinEmailDomainHit('gedo.ai'), null);
  assert.equal(builtinEmailDomainHit('not a domain'), null);
});

test('常见邮箱服务一个都不误伤：不在内置名单里，带子域、大小写怎么写都放行', () => {
  for (const d of ['gmail.com', 'outlook.com', 'qq.com', '163.com', 'icloud.com', 'hotmail.com', 'yahoo.com', 'yahoo.co.jp', 'proton.me', 'foxmail.com', '126.com', 'naver.com', 'docomo.ne.jp', 'me.com', 'live.com']) {
    assert.ok(COMMON_EMAIL_PROVIDERS.includes(d), `${d} 在常见邮箱清单里`);
  }
  const builtin = new Set([...UPSTREAM_BLOCKED_EMAIL_DOMAINS, ...PINNED_BLOCKED_EMAIL_DOMAINS]);
  for (const d of COMMON_EMAIL_PROVIDERS) {
    assert.equal(normalizeDomain(d), d, `${d} 写法规整`);
    assert.ok(!builtin.has(d), `${d} 不许进内置名单`);
    assert.equal(builtinEmailDomainHit(d), null, `${d} 的上级域也不在内置名单里`);
    assert.equal(builtinEmailDomainHit(`mail.${d}`), null);
    assert.equal(emailDomainVerdict(`someone@${d}`), null, `${d} 放行`);
    assert.equal(emailDomainVerdict(`Someone@${d.toUpperCase()}.`), null, `${d} 大写带点也放行`);
    assert.equal(emailDomainVerdict(`someone@mail.${d}`), null, `${d} 的子域也放行`);
  }
  // 自己的域名、公司邮箱、学校邮箱
  for (const e of ['a@gedo.ai', 'a@gedolabs.com', 'a@example.com', 'a@u.nus.edu', 'a@company.co.jp']) assert.equal(emailDomainVerdict(e), null, e);
});

test('取域名：最后一个 @ 之后，转小写、去结尾的点；写得不像域名的回空', () => {
  assert.equal(emailDomainOf('User@Mailinator.COM'), 'mailinator.com');
  assert.equal(emailDomainOf('  user@mailinator.com.  '), 'mailinator.com');
  assert.equal(emailDomainOf('user@mailinator.com...'), 'mailinator.com');
  assert.equal(emailDomainOf('"a@b"@x.yopmail.com'), 'x.yopmail.com');
  assert.equal(emailDomainOf('no-at-sign'), '');
  assert.equal(emailDomainOf('@mailinator.com'), '');
  assert.equal(emailDomainOf('user@localhost'), '');
  assert.equal(emailDomainOf('user@127.0.0.1'), '');
  assert.equal(emailDomainOf('user@bad_domain.com'), '');
  assert.equal(emailDomainOf(null), '');
  assert.equal(emailDomainOf(undefined), '');
});

test('规整一条名单：@ / *. / 开头的点都去掉；非 ASCII 转 punycode；不像域名的回空', () => {
  assert.equal(normalizeDomain(' @Mailinator.com '), 'mailinator.com');
  assert.equal(normalizeDomain('*.Example.org.'), 'example.org');
  assert.equal(normalizeDomain('.example.org'), 'example.org');
  assert.equal(normalizeDomain('例子.中国'), 'xn--fsqu00a.xn--fiqs8s');
  assert.equal(normalizeDomain('mailinator。com'), 'mailinator.com');   // 全角句点
  for (const bad of ['', 'com', 'a b.com', 'http://x.com', 'x.com/path', 'a@b.com', '-x.com', 'x-.com', '1.2.3.4', 'x..com', `${'a'.repeat(64)}.com`]) {
    assert.equal(normalizeDomain(bad), '', JSON.stringify(bad));
  }
});

test('命中：域名本身、任意层子域、大小写、结尾点；长得像但不是子域的不算', () => {
  assert.deepEqual(emailDomainVerdict('a@mailinator.com'), { domain: 'mailinator.com', entry: 'mailinator.com', source: 'builtin' });
  assert.deepEqual(emailDomainVerdict('a@X.Mailinator.com'), { domain: 'x.mailinator.com', entry: 'mailinator.com', source: 'builtin' });
  assert.deepEqual(emailDomainVerdict('a@a.b.c.mailinator.com.'), { domain: 'a.b.c.mailinator.com', entry: 'mailinator.com', source: 'builtin' });
  assert.ok(emailDomainBlocked('A@GUERRILLAMAILBLOCK.COM'));
  assert.ok(emailDomainBlocked('a@euploading.com'));
  assert.ok(emailDomainBlocked('a@mailinator。com'));
  assert.equal(emailDomainVerdict('a@notmailinator-really.com'), null);
  assert.equal(emailDomainVerdict('a@mailinator.com.example.org'), null);   // 名单域名在前头不算子域
  assert.equal(emailDomainVerdict('a@xmailinator.com'), null);
  assert.equal(emailDomainVerdict('not-an-email'), null);
  assert.equal(emailDomainVerdict(''), null);
});

test('运营台加的域名同样连子域一起拦，来源记 custom；写法不规整的条目也认', () => {
  const lists = { block: ['Spammy.Example', '*.burner.test.'] };
  assert.deepEqual(emailDomainVerdict('a@spammy.example', lists), { domain: 'spammy.example', entry: 'spammy.example', source: 'custom' });
  assert.deepEqual(emailDomainVerdict('a@mx.burner.test', lists), { domain: 'mx.burner.test', entry: 'burner.test', source: 'custom' });
  assert.equal(emailDomainVerdict('a@other.example', lists), null);
  assert.equal(emailDomainVerdict('a@spammy.example', { block: null, allow: undefined }), null);
});

test('例外优先：放行栏里的域名（连子域）不拦，不管命中内置还是运营台加的', () => {
  // 放行一个内置域名
  assert.equal(emailDomainVerdict('a@mailinator.com', { allow: ['mailinator.com'] }), null);
  assert.equal(emailDomainVerdict('a@x.mailinator.com', { allow: ['mailinator.com'] }), null);
  // 只放行一个子域：别的子域与主域照拦
  const sub = { allow: ['team.mailinator.com'] };
  assert.equal(emailDomainVerdict('a@team.mailinator.com', sub), null);
  assert.equal(emailDomainVerdict('a@x.team.mailinator.com', sub), null);
  assert.ok(emailDomainBlocked('a@mailinator.com', sub));
  assert.ok(emailDomainBlocked('a@other.mailinator.com', sub));
  // 同一个域名两栏都有：放行赢
  assert.equal(emailDomainVerdict('a@both.example', { block: ['both.example'], allow: ['both.example'] }), null);
  // 上级域放行、子域在封禁栏：放行赢
  assert.equal(emailDomainVerdict('a@bad.corp.example', { block: ['bad.corp.example'], allow: ['corp.example'] }), null);
});

test('查一个域名此刻的状态：放行 > 运营台封禁 > 内置；与判邮箱的结论一致', () => {
  const lists = { block: ['burner.example', 'mailinator.com'], allow: ['team.mailinator.com', 'yopmail.com'] };
  assert.deepEqual(domainStatus('gedo.ai', lists), { domain: 'gedo.ai', state: 'open', source: null, entry: null, builtin: null });
  assert.deepEqual(domainStatus('X.Burner.example.', lists), { domain: 'x.burner.example', state: 'blocked', source: 'custom', entry: 'burner.example', builtin: null });
  // 两层都有：记运营台那一条，另告诉内置也有
  assert.deepEqual(domainStatus('mailinator.com', lists), { domain: 'mailinator.com', state: 'blocked', source: 'custom', entry: 'mailinator.com', builtin: 'mailinator.com' });
  assert.deepEqual(domainStatus('grr.la', lists), { domain: 'grr.la', state: 'blocked', source: 'builtin', entry: 'grr.la', builtin: 'grr.la' });
  assert.deepEqual(domainStatus('a.team.mailinator.com', lists), { domain: 'a.team.mailinator.com', state: 'allowed', source: null, entry: 'team.mailinator.com', builtin: 'mailinator.com' });
  assert.deepEqual(domainStatus('yopmail.com', lists), { domain: 'yopmail.com', state: 'allowed', source: null, entry: 'yopmail.com', builtin: 'yopmail.com' });
  assert.equal(domainStatus('not a domain', lists), null);
  assert.equal(domainStatus('grr.la').state, 'blocked');
  for (const d of ['gedo.ai', 'x.burner.example', 'mailinator.com', 'grr.la', 'a.team.mailinator.com', 'yopmail.com', 'gmail.com']) {
    assert.equal(domainStatus(d, lists).state === 'blocked', emailDomainBlocked(`a@${d}`, lists), d);
  }
});

test('总开关：SIGNUP_EMAIL_DOMAIN_BLOCK=0 / false / off / no 关；没设、空串、别的值开', () => {
  for (const v of ['0', 'false', 'FALSE', ' off ', 'no']) {
    assert.equal(emailDomainBlockOn({ SIGNUP_EMAIL_DOMAIN_BLOCK: v }), false, v);
    assert.equal(emailDomainVerdict('a@mailinator.com', { block: ['x.example'] }, { env: { SIGNUP_EMAIL_DOMAIN_BLOCK: v } }), null, v);
    assert.equal(emailDomainVerdict('a@x.example', { block: ['x.example'] }, { env: { SIGNUP_EMAIL_DOMAIN_BLOCK: v } }), null, v);
  }
  for (const v of [undefined, '', '1', 'true', 'on']) {
    assert.equal(emailDomainBlockOn({ SIGNUP_EMAIL_DOMAIN_BLOCK: v }), true, String(v));
    assert.ok(emailDomainBlocked('a@mailinator.com', {}, { env: { SIGNUP_EMAIL_DOMAIN_BLOCK: v } }), String(v));
  }
  assert.equal(emailDomainBlockOn(undefined), true);
  assert.equal(emailDomainBlockOn(null), true);
});

test('能不能加进名单：写坏的、公共后缀、常见邮箱（连把它们盖进去的上级域）进不了封禁栏；放行栏不查常见邮箱', () => {
  assert.equal(domainEntryProblem('spammy.example'), null);
  assert.equal(domainEntryProblem('not a domain'), 'invalid');
  assert.equal(domainEntryProblem('com'), 'invalid');
  assert.equal(domainEntryProblem('co.uk'), 'public_suffix');
  assert.equal(domainEntryProblem('com.cn'), 'public_suffix');
  assert.equal(domainEntryProblem('ne.jp'), 'public_suffix');
  assert.equal(domainEntryProblem('gmail.com'), 'common_provider');
  assert.equal(domainEntryProblem('@GMAIL.com.'), 'common_provider');
  assert.equal(domainEntryProblem('sina.com'), 'common_provider');
  assert.equal(domainEntryProblem('softbank.jp'), 'common_provider');   // 会把 i.softbank.jp 盖进去
  assert.equal(domainEntryProblem('x.gmail.com'), null);                // 子域不是那个服务本身
  assert.equal(domainEntryProblem('gmail.com', { list: 'allow' }), null);
  assert.equal(domainEntryProblem('co.uk', { list: 'allow' }), 'public_suffix');
});

test('读库里那一格：规整、去重、排序，写坏的与不该有的丢掉；空的、形状不对的当两栏都空', () => {
  assert.deepEqual(normalizeDomainLists({ block: ['B.example', 'a.example', 'b.example.', 'gmail.com', 'nope', 42, null], allow: ['*.Ok.example', 'co.uk'] }),
    { block: ['a.example', 'b.example'], allow: ['ok.example'] });
  for (const raw of [null, undefined, {}, [], 'x', { block: 'a.example' }]) assert.deepEqual(normalizeDomainLists(raw), { block: [], allow: [] });
  const many = Array.from({ length: EMAIL_DOMAIN_LIST_MAX + 50 }, (_, i) => `d${i}.example`);
  assert.equal(normalizeDomainLists({ block: many }).block.length, EMAIL_DOMAIN_LIST_MAX);
});

test('加删：加过的不重复算、没有的不算删；进不去的列出原因，其余照做；不改传进来的那一份', () => {
  const current = { block: ['a.example'], allow: [] };
  const out = applyDomainPatch(current, {
    block: { add: ['B.example', 'a.example', 'gmail.com', 'bad entry', 'co.uk'], remove: ['zzz.example'] },
    allow: { add: ['team.mailinator.com'] },
  });
  assert.deepEqual(out.lists, { block: ['a.example', 'b.example'], allow: ['team.mailinator.com'] });
  assert.deepEqual(out.added, { block: ['b.example'], allow: ['team.mailinator.com'] });
  assert.deepEqual(out.removed, { block: [], allow: [] });
  assert.deepEqual(out.rejected, [
    { list: 'block', domain: 'gmail.com', reason: 'common_provider' },
    { list: 'block', domain: 'bad entry', reason: 'invalid' },
    { list: 'block', domain: 'co.uk', reason: 'public_suffix' },
  ]);
  assert.deepEqual(current, { block: ['a.example'], allow: [] });

  const del = applyDomainPatch(out.lists, { block: { remove: ['A.EXAMPLE.'] }, allow: { remove: ['team.mailinator.com', 'never.example'] } });
  assert.deepEqual(del.lists, { block: ['b.example'], allow: [] });
  assert.deepEqual(del.removed, { block: ['a.example'], allow: ['team.mailinator.com'] });

  // 没有补丁、补丁形状不对：原样（规整后）回
  assert.deepEqual(applyDomainPatch(out.lists).lists, out.lists);
  assert.deepEqual(applyDomainPatch(out.lists, { block: 'x', allow: null }).lists, out.lists);
  // 满了
  const full = { block: Array.from({ length: EMAIL_DOMAIN_LIST_MAX }, (_, i) => `d${i}.example`) };
  assert.deepEqual(applyDomainPatch(full, { block: { add: ['one-more.example'] } }).rejected, [{ list: 'block', domain: 'one-more.example', reason: 'list_full' }]);
});

test('近 7 天被拦的域名：按域名聚合、多的在前、数不同的 IP；别的事件与窗口外的不算', () => {
  const NOW = Date.parse('2026-12-05T12:00:00Z');
  const ev = (domain, ip, hoursAgo, extra = {}) => ({
    type: SIGNUP_BLOCKED_EMAIL_DOMAIN_EVENT, ip, created_at: new Date(NOW - hoursAgo * 3600e3).toISOString(), detail: { domain, source: 'builtin' }, ...extra,
  });
  const out = blockedDomainStats([
    ev('mailinator.com', '203.0.113.7', 1), ev('mailinator.com', '203.0.113.7', 2), ev('mailinator.com', '198.51.100.2', 30),
    ev('yopmail.com', '203.0.113.7', 3),
    ev('old.example', '203.0.113.7', 8 * 24),
    ev('mailinator.com', '203.0.113.9', 1, { type: 'signup' }),
    { type: SIGNUP_BLOCKED_EMAIL_DOMAIN_EVENT, created_at: new Date(NOW).toISOString(), detail: null },
    null,
  ], { now: NOW });
  assert.deepEqual(out, [
    { domain: 'mailinator.com', n: 3, ips: 2, last_at: new Date(NOW - 3600e3).toISOString(), source: 'builtin' },
    { domain: 'yopmail.com', n: 1, ips: 1, last_at: new Date(NOW - 3 * 3600e3).toISOString(), source: 'builtin' },
  ]);
  assert.deepEqual(blockedDomainStats(null), []);
  assert.equal(blockedDomainStats([ev('a.example', '1.1.1.1', 1), ev('b.example', '1.1.1.1', 1)], { now: NOW, limit: 1 }).length, 1);
});
