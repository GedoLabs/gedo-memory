// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (c) 2026 GEDO PTE. LTD.
import { greeting, signoff } from './_shared.mjs';

/**
 * 反馈被采纳、奖励已入台账（FEEDBACK_REWARDS_PROGRAM §8.2）。
 * data: { ref, what, rewardText, endsAt (ISO|null), pending (bool), cards (number), conversion (bool), membershipUrl, name }
 *
 * 只在**采纳且真有奖励**时发；重复 / 已知 / 不采纳只有站内通知 + 工单线程，不发信。
 *
 * 11-11 起（QUOTA_NO_CLIFF_2026-11 §5 / §6）多两种：
 *   · `cards > 0`：采纳时你在订阅中，奖励直接换成了 N 张重置卡（不再挂起到订阅结束）；
 *   · `conversion: true`：之前挂起的奖励由运营一次转成了卡（没有工单号，主题与正文换一套）。
 * `pending` 只剩老调用方会传，保留原句。
 */
const S = {
  en: (ref) => `Your feedback was adopted (${ref})`,
  zh: (ref) => `你的反馈被采纳了（${ref}）`,
  ja: (ref) => `フィードバックが採用されました（${ref}）`,
};

const PRE = {
  en: 'Thank you. The reward is on your account.',
  zh: '谢谢你。奖励已经到账。',
  ja: 'ありがとうございます。特典を付与しました。',
};

const ADOPTED = {
  en: (what) => (what ? `We've adopted this: ${what}.` : "We've adopted the feedback you sent us."),
  zh: (what) => (what ? `这条我们采纳了：${what}。` : '你提交的反馈我们采纳了。'),
  ja: (what) => (what ? `この件を採用しました：${what}。` : 'お送りいただいたフィードバックを採用しました。'),
};

const REWARD = {
  en: (reward, until) => (until
    ? `Under the campaign rules you get ${reward}. It's active now and runs until ${until}.`
    : `Under the campaign rules you get ${reward}. It's active now.`),
  zh: (reward, until) => (until ? `按活动规则送你 ${reward}，已经生效，至 ${until}。` : `按活动规则送你 ${reward}，已经生效。`),
  ja: (reward, until) => (until
    ? `キャンペーンのルールにより ${reward} をお送りします。すでに有効で、${until} までです。`
    : `キャンペーンのルールにより ${reward} をお送りします。すでに有効です。`),
};

const PENDING = {
  en: (reward) => `Under the campaign rules you get ${reward}. It's recorded on your account and starts automatically when your current subscription ends, so no day is wasted.`,
  zh: (reward) => `按活动规则送你 ${reward}，已经记在你的账上，等你现在的订阅结束后自动开始，一天不浪费。`,
  ja: (reward) => `キャンペーンのルールにより ${reward} をお送りします。アカウントに記録済みで、現在のサブスクリプション終了後に自動で始まるため、1 日も無駄になりません。`,
};

const CARDS = {
  en: (reward, n) => `Under the campaign rules you get ${reward}. Since you're subscribed, it's now ${n} reset ${n === 1 ? 'card' : 'cards'} in the card wallet on your membership page. When a month's allowance runs out, use one to refill it.`,
  zh: (reward, n) => `按活动规则送你 ${reward}。你正在订阅中，它换成了 ${n} 张重置卡，放在会员页的卡包里：哪个月额度用完了，用一张就能回满。`,
  ja: (reward, n) => `キャンペーンのルールにより ${reward} をお送りします。サブスクリプション中のため、リセットカード ${n} 枚に替えてメンバーシップのページのカード入れに入れました。その月の利用枠がなくなったら、1 枚使うと元に戻ります。`,
};

const CONV_SUBJECT = {
  en: 'Your earlier reward is now reset cards',
  zh: '你之前的奖励换成了重置卡',
  ja: '以前の特典がリセットカードになりました',
};
const CONV_PRE = {
  en: 'They are in the card wallet on your membership page.',
  zh: '卡在会员页的卡包里。',
  ja: 'メンバーシップのページのカード入れにあります。',
};
const CONV_BODY = {
  en: (n) => `The reward we sent you earlier never started, because it was set to begin when your subscription ended. That meant you could only use it by cancelling, which isn't what we want. We've changed it into ${n} reset ${n === 1 ? 'card' : 'cards'} instead.`,
  zh: (n) => `之前送你的奖励设定成订阅结束后才开始，所以你在订阅中一直没用上——等于要先退订才能用，这不是我们想要的。现在把它换成了 ${n} 张重置卡。`,
  ja: (n) => `以前お送りした特典は、サブスクリプション終了後に始まる設定だったため、ずっと使えていませんでした。解約しないと使えない形になっていたので、リセットカード ${n} 枚に替えました。`,
};
const CONV_HOW = {
  en: "When a month's allowance runs out, use one card to refill it. The cards don't expire.",
  zh: '哪个月额度用完了，用一张卡就能回满。卡不过期。',
  ja: 'その月の利用枠がなくなったら、カードを 1 枚使うと元に戻ります。カードに期限はありません。',
};

const CTA = { en: 'See your membership', zh: '查看会员', ja: 'メンバーシップを見る' };

const MORE = {
  en: 'Keep them coming: every adopted item brings you closer to the next bonus on the ladder.',
  zh: '欢迎继续提：每多一条被采纳，离阶梯上的下一档就近一步。',
  ja: '引き続きお待ちしています。採用が 1 件増えるごとに、次の段階に近づきます。',
};

function untilLabel(iso, lang) {
  const ms = Date.parse(iso || '');
  if (!Number.isFinite(ms)) return '';
  const locale = lang === 'zh' ? 'zh-CN' : lang === 'ja' ? 'ja-JP' : 'en-US';
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeZone: 'Asia/Singapore' }).format(new Date(ms));
  } catch {
    return iso.slice(0, 10);
  }
}

export function subject(data, lang) {
  if (data.conversion) return CONV_SUBJECT[lang] || CONV_SUBJECT.en;
  return (S[lang] || S.en)(String(data.ref || ''));
}

export function content(data, lang) {
  const l = S[lang] ? lang : 'en';
  const cards = Math.max(0, Math.floor(Number(data.cards) || 0));
  if (data.conversion) {
    return {
      previewText: CONV_PRE[l],
      blocks: [
        { type: 'p', text: greeting(data.name || null, l) },
        { type: 'p', text: CONV_BODY[l](Math.max(1, cards)) },
        { type: 'p', text: CONV_HOW[l] },
        { type: 'button', label: CTA[l], href: data.membershipUrl },
        { type: 'p', text: signoff(l) },
      ],
    };
  }
  if (cards > 0) {
    return {
      previewText: PRE[l],
      blocks: [
        { type: 'p', text: greeting(data.name || null, l) },
        { type: 'p', text: ADOPTED[l](String(data.what || '').trim()) },
        { type: 'p', text: CARDS[l](data.rewardText, cards) },
        { type: 'button', label: CTA[l], href: data.membershipUrl },
        { type: 'note', text: MORE[l] },
        { type: 'p', text: signoff(l) },
      ],
    };
  }
  const until = data.pending ? '' : untilLabel(data.endsAt, l);
  return {
    previewText: PRE[l],
    blocks: [
      { type: 'p', text: greeting(data.name || null, l) },
      { type: 'p', text: ADOPTED[l](String(data.what || '').trim()) },
      { type: 'p', text: data.pending ? PENDING[l](data.rewardText) : REWARD[l](data.rewardText, until) },
      { type: 'button', label: CTA[l], href: data.membershipUrl },
      { type: 'note', text: MORE[l] },
      { type: 'p', text: signoff(l) },
    ],
  };
}
