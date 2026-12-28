// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
/**
 * 邮件模板纯渲染（不碰 store、不出网）：render / layout / lang 三件 + 几个有代表性的模板，
 * 断言主题行、三语切换（zh / en / ja）与占位替换。waitlist_confirm / sim_claim_nudge 两组照搬旧树
 * test/waitlist-confirm-email.test.mjs 的断言。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderEmail, TEMPLATE_NAMES } from '../../comms/email/render.mjs';
import { normalizeEmailLang, resolveEmailLang, SUPPORTED_EMAIL_LANGS } from '../../comms/email/lang.mjs';
import { escapeHtml, renderBlocks, wrapHtml, textFooter } from '../../comms/email/layout.mjs';

const LANGS = ['en', 'zh', 'ja'];
const FOOTER_HELP = { en: 'Questions? Reach us at support@gedo.ai', zh: '有疑问?联系我们:support@gedo.ai', ja: 'ご不明な点は support@gedo.ai までお問い合わせください' };

test('lang：归一化与优先级（显式 > 已存设置 > 漏斗 locale > en；合成的默认设置不算选择）', () => {
  assert.deepEqual(SUPPORTED_EMAIL_LANGS, ['en', 'zh', 'ja']);
  assert.equal(normalizeEmailLang('zh-CN'), 'zh');
  assert.equal(normalizeEmailLang(' JA '), 'ja');
  assert.equal(normalizeEmailLang('fr'), 'en');
  assert.equal(normalizeEmailLang(undefined), 'en');
  assert.equal(resolveEmailLang({ explicit: 'ja', settingsLanguage: 'zh', hasSettingsRow: true, funnelLocale: 'en' }), 'ja');
  assert.equal(resolveEmailLang({ settingsLanguage: 'zh', hasSettingsRow: true, funnelLocale: 'ja' }), 'zh');
  assert.equal(resolveEmailLang({ settingsLanguage: 'zh', hasSettingsRow: false, funnelLocale: 'ja' }), 'ja', '没有设置行时 zh 是合成默认，不算');
  assert.equal(resolveEmailLang({ funnelLocale: 'zh-TW' }), 'zh');
  assert.equal(resolveEmailLang({}), 'en');
});

test('layout：块渲染、转义、外壳按语言换页脚、未知块忽略', () => {
  assert.equal(escapeHtml(`<a href="x">Tom & Jerry's</a>`), '&lt;a href=&quot;x&quot;&gt;Tom &amp; Jerry&#39;s&lt;/a&gt;');
  const { html, text } = renderBlocks([
    { type: 'p', text: 'Hi <you>' },
    { type: 'button', label: 'Go', href: 'https://x.test/?a=1&b=2' },
    { type: 'code', value: '123456' },
    { type: 'kv', rows: [['Plan', 'Pro']] },
    { type: 'link', label: 'Or:', href: 'https://x.test/l' },
    { type: 'hr' },
    { type: 'nope', text: 'ignored' },
  ]);
  assert.match(html, /Hi &lt;you&gt;/);
  assert.match(html, /href="https:\/\/x\.test\/\?a=1&amp;b=2"/);
  assert.match(html, /letter-spacing:0\.22em[^>]*>123456</);
  assert.match(html, /<td[^>]*>Plan<\/td>/);
  assert.ok(!html.includes('ignored'));
  assert.equal(text, 'Hi <you>\n\nGo: https://x.test/?a=1&b=2\n\n123456\n\nPlan: Pro\n\nOr: https://x.test/l\n\n---');
  for (const l of LANGS) {
    const shell = wrapHtml({ lang: l, previewText: 'pre <view>', contentHtml: '<p>body</p>' });
    assert.match(shell, new RegExp(`<html lang="${l}">`));
    assert.ok(shell.includes(escapeHtml(FOOTER_HELP[l])), `${l} 页脚`);
    assert.match(shell, /opacity:0">pre &lt;view&gt;<\/div>/);
    assert.ok(textFooter(l).endsWith(FOOTER_HELP[l]));
  }
  assert.ok(wrapHtml({ lang: 'xx', contentHtml: '' }).includes(escapeHtml(FOOTER_HELP.en)), '未知语言回落 en 页脚');
});

test('registry：18 个模板三语都渲染得出来；未知模板抛；langRaw 归一化', () => {
  assert.equal(TEMPLATE_NAMES.length, 19);   // 12-04 +2：account_suspended、account_restored（ACCOUNT_BAN_AND_APPEAL_2026-12）；12-13 +1：data_export_ready（代为导出）
  for (const name of TEMPLATE_NAMES) {
    for (const l of LANGS) {
      const r = renderEmail(name, l, { code: '111222', ref: 'GD-1', kind: 'new_login', count: 1, holdsSpot: true, signupUrl: 'https://gedo.ai/auth/signup', tier: 'pro', interval: 'monthly' });
      assert.equal(r.lang, l, `${name}/${l}`);
      assert.ok(typeof r.subject === 'string' && r.subject.trim(), `${name}/${l} 主题`);
      assert.match(r.html, new RegExp(`<html lang="${l}">`), `${name}/${l} 外壳`);
      assert.ok(r.html.includes(escapeHtml(FOOTER_HELP[l])), `${name}/${l} 页脚`);
      assert.ok(r.text.endsWith(textFooter(l)), `${name}/${l} 纯文本页脚`);
    }
  }
  assert.throws(() => renderEmail('nope', 'en'), /unknown email template: nope/);
  assert.equal(renderEmail('password_reset', 'zh-Hant', { resetUrl: 'https://x' }).lang, 'zh');
  assert.equal(renderEmail('password_reset', 'de', { resetUrl: 'https://x' }).lang, 'en');
});

test('email_code：主题就是码、三语、purpose 换正文、minutes 占位、name 问候与转义', () => {
  const code = '483920';
  const en = renderEmail('email_code', 'en', { code, purpose: 'signup', minutes: 10, name: 'Alice' });
  assert.equal(en.subject, '483920 is your Gedo verification code');
  assert.match(en.html, /Hi Alice,/);
  assert.match(en.html, /finish creating your Gedo account/);
  assert.match(en.html, /expires in 10 minutes/);
  assert.match(en.html, />483920</);
  assert.match(en.text, /no account is created without it/);

  const zh = renderEmail('email_code', 'zh', { code, purpose: 'login', minutes: 5 });
  assert.equal(zh.subject, '483920 是你的 Gedo 验证码');
  assert.match(zh.text, /^你好,/);
  assert.match(zh.text, /用这个验证码登录 Gedo/);
  assert.match(zh.text, /验证码 5 分钟内有效/);
  assert.match(zh.text, /谁也登不进你的账户/);

  const ja = renderEmail('email_code', 'ja', { code, purpose: 'password_change', minutes: 10, name: '太郎' });
  assert.equal(ja.subject, '483920 は Gedo の確認コードです');
  assert.match(ja.text, /^太郎 さん、こんにちは。/);
  assert.match(ja.text, /パスワード変更を確認/);
  assert.match(ja.text, /support@gedo\.ai までご連絡ください/, '账号内操作的尾句升级为「请联系我们」');

  const unknown = renderEmail('email_code', 'en', { code, purpose: 'not_a_purpose' });
  assert.match(unknown.text, /finish creating your Gedo account/, '未知 purpose 回落 signup');
  const bad = renderEmail('email_code', 'en', { code, purpose: 'signup', minutes: -3, name: '<b>x</b>' });
  assert.match(bad.text, /expires in 10 minutes/, 'minutes 非正数回落 10');
  assert.match(bad.html, /Hi &lt;b&gt;x&lt;\/b&gt;,/);
  assert.ok(!bad.html.includes('<b>x</b>'));
});

test('password_reset：三语主题、按钮与粘贴链接都带 resetUrl（html 转义 &、text 原样）', () => {
  const resetUrl = 'https://gedo.ai/auth/reset-password?token=abc&x=1';
  const S = { en: 'Reset your Gedo password', zh: '重置你的 Gedo 密码', ja: 'Gedo パスワードの再設定' };
  const CTA = { en: 'Reset password', zh: '重置密码', ja: 'パスワードを再設定' };
  for (const l of LANGS) {
    const r = renderEmail('password_reset', l, { name: 'Bob', resetUrl });
    assert.equal(r.subject, S[l]);
    assert.equal((r.html.match(/https:\/\/gedo\.ai\/auth\/reset-password\?token=abc&amp;x=1/g) || []).length, 3, `${l}：按钮 href + 链接 href + 链接文字`);
    assert.ok(!r.html.includes('token=abc&x=1'), 'html 里不该有未转义的 &');
    assert.match(r.text, new RegExp(`${CTA[l]}: https://gedo\\.ai/auth/reset-password\\?token=abc&x=1`));
  }
  assert.match(renderEmail('password_reset', 'zh', { resetUrl }).text, /或将此链接粘贴到浏览器打开:/);
});

test('subscription_receipt：kv 行按语言、periodEnd / manageUrl 可选', () => {
  const en = renderEmail('subscription_receipt', 'en', { name: 'Cy', tier: 'pro', interval: 'yearly', periodEnd: 'Dec 1, 2027', manageUrl: 'https://gedo.ai/app/account' });
  assert.equal(en.subject, 'Your Gedo subscription is active');
  assert.match(en.text, /Plan: Pro\n\nBilling: Yearly\n\nRenews on: Dec 1, 2027/);
  assert.match(en.text, /Manage subscription: https:\/\/gedo\.ai\/app\/account/);
  const zh = renderEmail('subscription_receipt', 'zh', { tier: 'ultra', interval: 'monthly' });
  assert.equal(zh.subject, '你的 Gedo 订阅已生效');
  assert.match(zh.text, /套餐: Ultra\n\n计费周期: 按月/);
  assert.ok(!zh.text.includes('下次续费'), '没给 periodEnd 就没有这一行');
  assert.ok(!zh.html.includes('<a href'), '没给 manageUrl 就没有按钮');
  const ja = renderEmail('subscription_receipt', 'ja', { tier: 'pro', interval: 'yearly' });
  assert.equal(ja.subject, 'Gedo サブスクリプションが有効になりました');
  assert.match(ja.text, /プラン: Pro\n\n請求: 年額/);
});

test('security_alert：kind 换主题与正文、phone / method 占位、kv 行按给的字段、未知 kind 回落 new_login', () => {
  const base = { name: 'Dee', device: 'iPhone', location: 'Singapore', time: 'Nov 3, 2026, 10:00 UTC', manageUrl: 'https://gedo.ai/app/settings#account' };
  const en = renderEmail('security_alert', 'en', { ...base, kind: 'new_login' });
  assert.equal(en.subject, 'New sign-in to your Gedo account');
  assert.match(en.text, /Device: iPhone\n\nLocation: Singapore\n\nTime: Nov 3, 2026, 10:00 UTC/);
  assert.match(en.text, /Review devices and security: https:\/\/gedo\.ai\/app\/settings#account/);
  assert.match(en.text, /If this was you, no action is needed\. If you didn't make this change/);
  assert.equal(renderEmail('security_alert', 'zh', { kind: 'new_login' }).subject, '你的 Gedo 账户在新设备上登录');
  assert.equal(renderEmail('security_alert', 'ja', { kind: 'new_login' }).subject, 'Gedo アカウントへの新しいログイン');

  const phone = renderEmail('security_alert', 'zh', { kind: 'phone_bound', phone: '+65 •••• 4567' });
  assert.equal(phone.subject, '你的 Gedo 账户绑定了手机号');
  assert.match(phone.text, /手机号 \+65 •••• 4567 已绑定到你的 Gedo 账户。/);
  assert.ok(!phone.text.includes('设备:'), '没给 device / location / time 就没有 kv 行');

  const mfa = renderEmail('security_alert', 'ja', { kind: 'mfa_enabled', method: '認証アプリ' });
  assert.match(mfa.text, /2 段階認証\(認証アプリ\)をオンにしました/);

  assert.equal(renderEmail('security_alert', 'en', { kind: 'bogus' }).subject, 'New sign-in to your Gedo account');
});

test('support_ack：主题带工单号、码 + 工单链接一封信、三语', () => {
  const data = { ref: 'GD-20261103-7', code: '654321', threadUrl: 'https://gedo.ai/en/support/t/tok_1', minutes: 10 };
  const en = renderEmail('support_ack', 'en', data);
  assert.equal(en.subject, 'We got your message (GD-20261103-7)');
  assert.match(en.text, /^Hi there,/, '登录外通道：不知道名字，也不该查');
  assert.match(en.text, /\n654321\n/);
  assert.match(en.text, /The code expires in 10 minutes/);
  assert.match(en.text, /Open your ticket: https:\/\/gedo\.ai\/en\/support\/t\/tok_1/);
  assert.equal(renderEmail('support_ack', 'zh', data).subject, '我们收到了你的消息（GD-20261103-7）');
  assert.match(renderEmail('support_ack', 'zh', data).text, /验证码 10 分钟内有效/);
  assert.equal(renderEmail('support_ack', 'ja', data).subject, 'ご連絡を受け取りました（GD-20261103-7）');
  assert.match(renderEmail('support_ack', 'ja', data).text, /チケットを開く: https:\/\/gedo\.ai\/en\/support\/t\/tok_1/);
});

// ── 照搬旧树 test/waitlist-confirm-email.test.mjs ─────────────────────────────
const SIGNUP = 'https://gedo.ai/auth/signup?view=register';

test('waitlist_confirm 占着名额：三语都讲「随时可以注册、满员也不影响」，并带直达注册表单的按钮', () => {
  const zh = renderEmail('waitlist_confirm', 'zh', { holdsSpot: true, signupUrl: SIGNUP });
  assert.match(zh.subject, /名额/);
  assert.match(zh.text, /随时用它注册/);
  assert.ok(!zh.text.includes('候补'));
  assert.ok(zh.html.includes(SIGNUP));
  const en = renderEmail('waitlist_confirm', 'en', { holdsSpot: true, signupUrl: SIGNUP });
  assert.match(en.subject, /reserved/);
  assert.match(en.text, /even after the spots run out/);
  assert.ok(en.html.includes(SIGNUP));
  const ja = renderEmail('waitlist_confirm', 'ja', { holdsSpot: true, signupUrl: SIGNUP });
  assert.match(ja.text, /いつでも登録/);
  assert.ok(ja.html.includes(SIGNUP));
});

test('waitlist_confirm 达量后：仍是候补名单，讲邀请码，不带注册按钮', () => {
  const zh = renderEmail('waitlist_confirm', 'zh', { holdsSpot: false });
  assert.match(zh.subject, /候补/);
  assert.match(zh.text, /邀请码/);
  assert.ok(!zh.html.includes('/auth/signup'));
  const en = renderEmail('waitlist_confirm', 'en', {});
  assert.match(en.subject, /waitlist/);
  assert.match(en.text, /invite code/);
});

test('sim_claim_nudge：占着名额（缺省即占着）讲随时可以注册；达量后才存档讲邀请码、存档保留 90 天', () => {
  const zh = renderEmail('sim_claim_nudge', 'zh', { signupUrl: SIGNUP });
  assert.match(zh.text, /随时注册/);
  assert.ok(!zh.text.includes('尽快'));
  const en = renderEmail('sim_claim_nudge', 'en', { holdsSpot: true, signupUrl: SIGNUP });
  assert.match(en.text, /even after the spots run out/);
  const late = renderEmail('sim_claim_nudge', 'zh', { holdsSpot: false, signupUrl: 'https://gedo.ai/auth/signup' });
  assert.match(late.text, /邀请码/);
  assert.match(late.text, /90 天/);
  assert.ok(!late.text.includes('随时注册'));
});

test('account_suspended / account_restored：三语主题、限期写恢复日期、申诉按钮与链接、中文用「你」无感叹号', () => {
  for (const l of LANGS) {
    const perm = renderEmail('account_suspended', l, { appealUrl: 'https://gedo.ai/support?topic=ban' });
    assert.ok(perm.html.includes('https://gedo.ai/support?topic=ban'), `${l}：申诉链接`);
    const temp = renderEmail('account_suspended', l, { appealUrl: 'https://gedo.ai/support?topic=ban', until: 'Dec 11, 2026' });
    assert.ok(temp.text.includes('Dec 11, 2026'), `${l}：限期写日期`);
    assert.ok(!perm.text.includes('Dec 11, 2026'));
    const back = renderEmail('account_restored', l, { loginUrl: 'https://gedo.ai/auth/login' });
    assert.ok(back.html.includes('https://gedo.ai/auth/login'), `${l}：登录按钮`);
    for (const r of [perm, temp, back]) {
      assert.ok(!r.text.includes('您'), `${l}：不用「您」`);
      assert.ok(!/[!！]/.test(r.subject), `${l}：主题无感叹号`);
    }
  }
  assert.equal(renderEmail('account_suspended', 'zh', {}).subject, '你的 Gedo 账号已停用');
  assert.equal(renderEmail('account_restored', 'en', {}).subject, 'Your Gedo account has been restored');
});

test('data_export_ready：三语主题、下载按钮与可粘贴的链接都指向同一个地址、写到期时间与 72 小时、不许转发、中文用「你」无感叹号', () => {
  const url = 'https://gedo.ai/api/public/v1/data-export/tok_abc';
  for (const l of LANGS) {
    const r = renderEmail('data_export_ready', l, { downloadUrl: url, expires: 'Dec 16, 2026, 10:00 AM UTC' });
    assert.ok(r.html.split(url).length - 1 >= 2, `${l}：按钮与粘贴行都有`);
    assert.ok(r.text.includes('Dec 16, 2026, 10:00 AM UTC'), `${l}：到期时间`);
    assert.ok(r.text.includes('72'), `${l}：72 小时`);
    assert.ok(r.text.includes('.gmp'), `${l}：说清是什么文件`);
    assert.ok(!r.text.includes('您'), `${l}：不用「您」`);
    assert.ok(!/[!！]/.test(r.subject + r.text), `${l}：无感叹号`);
  }
  assert.equal(renderEmail('data_export_ready', 'en', {}).subject, 'Your Gedo data export is ready');
  assert.equal(renderEmail('data_export_ready', 'zh', {}).subject, '你的 Gedo 数据导出已备好');
});

test('account_suspended：原因类别五种 × 三语都有一行（认不出的按 other）；停续订 stopped / manual 各一句，别的不提', async () => {
  const { REASON_LABELS, RENEWAL_LINES } = await import('../../comms/email/templates/account-suspended.mjs');
  const REASONS = ['security_abuse', 'spam', 'fraud', 'harmful_content', 'other'];
  for (const l of LANGS) {
    assert.deepEqual(Object.keys(REASON_LABELS[l]), REASONS, `${l}：五种原因`);
    for (const code of REASONS) {
      const r = renderEmail('account_suspended', l, { appealUrl: 'https://x', reason: code });
      assert.ok(r.text.includes(REASON_LABELS[l][code]), `${l}/${code}`);
      assert.ok(!r.text.includes('您') && !/[!！]/.test(r.text), `${l}/${code} 措辞`);
    }
    assert.ok(renderEmail('account_suspended', l, { reason: 'made_up' }).text.includes(REASON_LABELS[l].other), `${l}：认不出按 other`);
    const none = renderEmail('account_suspended', l, {}).text;
    for (const code of REASONS) assert.ok(!none.includes(REASON_LABELS[l][code]), `${l}：没给原因不写`);
    for (const state of ['stopped', 'manual']) {
      assert.ok(renderEmail('account_suspended', l, { renewal: state }).text.includes(RENEWAL_LINES[state][l]), `${l}/${state}`);
    }
    for (const state of ['none', 'already', 'skipped', 'failed', null]) {
      const t = renderEmail('account_suspended', l, { renewal: state }).text;
      assert.ok(!t.includes(RENEWAL_LINES.stopped[l]) && !t.includes(RENEWAL_LINES.manual[l]), `${l}/${state}：不提续订`);
    }
  }
  assert.ok(renderEmail('account_suspended', 'zh', { reason: 'spam' }).text.includes('原因：批量注册、群发或其他滥用。'));
  assert.ok(renderEmail('account_suspended', 'en', { reason: 'fraud' }).text.includes('Reason: Fraud or payment abuse.'));
});

test('account_deleted：停续订结果一句（stopped / manual 照抄停用信，none / already 说不会再扣费，skipped 与没给不提）；三语都写灾备快照约 56 天；中文用「你」无感叹号', async () => {
  const { RENEWAL_LINES } = await import('../../comms/email/templates/account-suspended.mjs');
  for (const l of SUPPORTED_EMAIL_LANGS) {
    for (const state of ['stopped', 'manual']) {
      assert.ok(renderEmail('account_deleted', l, { renewal: state }).text.includes(RENEWAL_LINES[state][l]), `${l}/${state}`);
    }
    const none = renderEmail('account_deleted', l, { renewal: 'none' }).text;
    const quiet = renderEmail('account_deleted', l, { renewal: 'skipped' }).text;
    const bare = renderEmail('account_deleted', l, {}).text;
    assert.ok(none.length > bare.length, `${l}：none 有一句`);
    assert.equal(quiet, bare, `${l}：skipped 不提`);
    assert.ok(renderEmail('account_deleted', l, { renewal: 'already' }).text.length > bare.length, `${l}：already 有一句`);
    assert.ok(bare.includes('56'), `${l}：灾备快照约 56 天`);
  }
  const zh = renderEmail('account_deleted', 'zh', { renewal: 'none' }).text;
  assert.ok(!zh.includes('您') && !/[!！]/.test(zh), '中文用「你」、无感叹号');
});
