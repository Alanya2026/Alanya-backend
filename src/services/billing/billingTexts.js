/**
 * Textes de l'abonnement qui annoncent une date et un prix : fonctions pures,
 * sans notification ni base, pour être testées seules.
 *
 * Le prix n'est JAMAIS écrit en dur : c'est le prix d'entrée des offres en
 * vente (`entryPrice`), que le super-admin règle. Un tarif qui change doit
 * changer ces annonces avec lui.
 */

const { BILLING_MODEL } = require('../../constants/billing');

const TZ = 'Africa/Douala';

/** « 17 novembre 2026 » (ou la langue demandée). */
function fmtDay(d, locale = 'fr-FR') {
  return new Date(d).toLocaleDateString(locale, {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: TZ,
  });
}

/** « 1 000 F » : francs CFA, groupés à la manière de la langue. */
function fmtAmount(amount, locale = 'fr-FR') {
  return `${Math.round(Number(amount)).toLocaleString(locale)} F`;
}

const LOCALES = { fr: 'fr-FR', en: 'en-GB', zh: 'zh-CN' };

/**
 * Le prix annoncé, « dès 3 800 F / an » : la moins chère des offres annuelles
 * payantes en vente. `null` sans offre de ce genre (l'appelant reprend alors
 * le prix de l'offre vendue par les codes).
 *
 * @param {Array<{ is_active: number, price_amount: number, duration_months: number }>} plans
 * @returns {number|null}
 */
function entryPrice(plans) {
  const prix = (plans || [])
    .filter((p) => Number(p.is_active) === 1
      && Number(p.duration_months) === 12
      && Number(p.price_amount) > 0)
    .map((p) => Number(p.price_amount));
  return prix.length ? Math.min(...prix) : null;
}

/**
 * L'annonce faite à tous quand le payant s'allume (compte officiel).
 *
 * @param {{ model: number, graceUntil: Date|string, price: number }} p
 * @returns {{ fr: string, en: string, zh: string }}
 */
function graceText({ model, graceUntil, price }) {
  const d = (l) => fmtDay(graceUntil, LOCALES[l]);
  const p = (l) => fmtAmount(price, LOCALES[l]);
  if (Number(model) === BILLING_MODEL.TRIAL) {
    return {
      fr: `AlanyaBox devient payant. Vous gardez tout gratuitement jusqu'au ${d('fr')}. Ensuite, vous recevrez toujours vos messages et vos appels, mais il faudra un abonnement d'un an (dès ${p('fr')}) pour envoyer des messages et appeler. Abonnez-vous sur alanyabox.com avec votre ID AlanyaBox : vous pouvez le faire dès maintenant, votre année commencera à la fin de la période gratuite.`,
      en: `AlanyaBox is becoming paid. Everything stays free until ${d('en')}. After that, you will still receive your messages and calls, but you will need a one-year subscription (from ${p('en')}) to send messages and make calls. Subscribe on alanyabox.com with your AlanyaBox ID: you can do it right now, your year will start when the free period ends.`,
      zh: `AlanyaBox 即将收费。在 ${d('zh')} 之前一切仍然免费。之后您仍可接收消息和来电，但发送消息和拨打电话需要订阅一年（${p('zh')} 起）。请在 alanyabox.com 使用您的 AlanyaBox ID 订阅：现在就可以操作，您的一年将从免费期结束时开始。`,
    };
  }
  return {
    fr: `AlanyaBox Plus arrive. Jusqu'au ${d('fr')}, traduction, sauvegarde, trajets de confiance et sonneries par liste restent gratuits. Ensuite, ils rejoignent l'offre annuelle à ${p('fr')}, qui inclut aussi la coche « Abonné AlanyaBox Plus ». Abonnez-vous dès maintenant depuis votre profil : votre première période et votre coche commencent à cette date.`,
    en: `AlanyaBox Plus is coming. Until ${d('en')}, translation, backup, trusted trips and list ringtones stay free. Then they join the yearly offer at ${p('en')}, which also includes the “AlanyaBox Plus subscriber” badge. Subscribe now from your profile: your first period and badge start on that date.`,
    zh: `AlanyaBox Plus 即将推出。在 ${d('zh')} 之前，翻译、备份、可信行程和列表铃声仍然免费。之后它们将纳入每年 ${p('zh')} 的方案，并附带「AlanyaBox Plus 订阅用户」标记。现在即可在个人资料中订阅：您的第一个周期和标记将从该日期开始。`,
  };
}

/**
 * Le rappel collectif, sept jours avant la fin de la grâce. `graceUntil` est
 * le dernier instant gratuit (23 h 59 du dernier jour, comme le règle le
 * back-office) : le payant commence APRÈS ce jour, pas à partir de lui.
 */
function graceReminderText({ model, graceUntil, price }) {
  const d = (l) => fmtDay(graceUntil, LOCALES[l]);
  const p = (l) => fmtAmount(price, LOCALES[l]);
  if (Number(model) === BILLING_MODEL.TRIAL) {
    return {
      fr: `Plus que 7 jours : après le ${d('fr')}, il faudra un abonnement (dès ${p('fr')} / an) pour envoyer des messages et appeler. Abonnez-vous sur alanyabox.com avec votre ID AlanyaBox. Vous continuerez à tout recevoir. Déjà abonné ? Rien à faire.`,
      en: `7 days left: after ${d('en')}, you will need a subscription (from ${p('en')} / year) to send messages and make calls. Subscribe on alanyabox.com with your AlanyaBox ID. You will still receive everything. Already subscribed? Nothing to do.`,
      zh: `还剩 7 天：${d('zh')} 之后，发送消息和拨打电话需要订阅（每年 ${p('zh')} 起）。请在 alanyabox.com 使用您的 AlanyaBox ID 订阅。您仍可接收一切。已经订阅？无需任何操作。`,
    };
  }
  return {
    fr: `Plus que 7 jours : à partir du ${d('fr')}, traduction, sauvegarde, trajets et sonneries par liste font partie d'AlanyaBox Plus (${p('fr')} / an, avec la coche). Déjà abonné ? Rien à faire.`,
    en: `7 days left: from ${d('en')}, translation, backup, trips and list ringtones will be part of AlanyaBox Plus (${p('en')} / year, with the badge). Already subscribed? Nothing to do.`,
    zh: `还剩 7 天：自 ${d('zh')} 起，翻译、备份、行程和列表铃声将属于 AlanyaBox Plus（每年 ${p('zh')}，含标记）。已经订阅？无需任何操作。`,
  };
}

/*
 * Les mêmes annonces pour les comptes des versions Google Play et App Store
 * (users.app_store, src/utils/canalApp.js) : les faits et la date, sans prix,
 * sans alanyabox.com et sans invitation à s'abonner — ces versions ne
 * renvoient pas au paiement. Seul le régime essai en a une : c'est le seul
 * qui fonctionne avec elles (pas d'achat dans l'application).
 */

/** L'annonce du passage au payant, version des stores. */
function graceTextStore({ graceUntil }) {
  const d = (l) => fmtDay(graceUntil, LOCALES[l]);
  return {
    fr: `AlanyaBox devient payant. Vous gardez tout gratuitement jusqu'au ${d('fr')}. Ensuite, vous recevrez toujours vos messages et vos appels, mais il faudra un abonnement pour envoyer des messages et appeler.`,
    en: `AlanyaBox is becoming paid. Everything stays free until ${d('en')}. After that, you will still receive your messages and calls, but you will need a subscription to send messages and make calls.`,
    zh: `AlanyaBox 即将收费。在 ${d('zh')} 之前一切仍然免费。之后您仍可接收消息和来电，但发送消息和拨打电话需要订阅。`,
  };
}

/** Le rappel collectif, sept jours avant la fin de la grâce, version des stores. */
function graceReminderTextStore({ graceUntil }) {
  const d = (l) => fmtDay(graceUntil, LOCALES[l]);
  return {
    fr: `Plus que 7 jours : après le ${d('fr')}, il faudra un abonnement pour envoyer des messages et appeler. Vous continuerez à tout recevoir. Déjà abonné ? Rien à faire.`,
    en: `7 days left: after ${d('en')}, you will need a subscription to send messages and make calls. You will still receive everything. Already subscribed? Nothing to do.`,
    zh: `还剩 7 天：${d('zh')} 之后，发送消息和拨打电话需要订阅。您仍可接收一切。已经订阅？无需任何操作。`,
  };
}

module.exports = {
  fmtDay, fmtAmount, entryPrice, graceText, graceReminderText, graceTextStore, graceReminderTextStore,
};
