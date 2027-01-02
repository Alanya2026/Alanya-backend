/**
 * Notifications de l'abonnement : relance, échéance, purge, paiement.
 *
 * Le texte est composé ici, en français, comme pour les trajets : quand
 * l'application est tuée, personne côté client n'est là pour traduire. Aucune
 * ne passe outre « Ne pas déranger » — ce privilège reste aux alertes de
 * sûreté des trajets.
 */

const { sendToUser } = require('../notificationService');
const { buildBillingPayload } = require('../../notifications/notificationContract');
const { getBillingIo } = require('./subscriptions');
const { formatDisplay } = require('../../utils/alanyaPhone');
const { BILLING_MODEL } = require('../../constants/billing');
const { fmtDay } = require('./billingTexts');
const { compteStore } = require('../../utils/canalApp');

const isTrial = (model) => Number(model) === BILLING_MODEL.TRIAL;

/** Le nom d'une offre en français (`plan.name_i18n`), sinon son code. */
function planLabel(plan) {
  let noms = plan?.name_i18n;
  if (typeof noms === 'string') {
    try {
      noms = JSON.parse(noms);
    } catch {
      noms = null;
    }
  }
  return noms?.fr || plan?.code || 'AlanyaBox';
}

/**
 * Le texte à envoyer : celui des stores (`store`) pour un compte qui a servi
 * depuis une version Google Play ou App Store (users.app_store) — sans prix,
 * sans lien ni invitation à payer ailleurs —, sinon le texte ordinaire.
 */
async function texteDuCompte(alanyaID, message) {
  const { store, ...ordinaire } = message;
  if (!store || !(await compteStore(alanyaID))) return ordinaire;
  return { ...ordinaire, ...store };
}

/**
 * @param {number} alanyaID
 * @param {{ type: string, title: string, body: string, store?: { title?: string, body: string } }} message
 * @param {{ skipIfDeviceOnline?: boolean }} [options]  vrai quand l'écran
 *   ouvert dit déjà la même chose (l'attente d'un paiement, par ex.)
 */
async function pushBilling(alanyaID, message, { skipIfDeviceOnline = false } = {}) {
  try {
    const { type, title, body, deeplink } = await texteDuCompte(alanyaID, message);
    await sendToUser(alanyaID, buildBillingPayload({ type, title, body, deeplink }), {
      io: getBillingIo(),
      skipIfDeviceOnline,
    });
  } catch (err) {
    console.error(`[billing] notification ${type} → ${alanyaID} :`, err.message);
  }
}

const FAILURE_TEXT = {
  INSUFFICIENT_FUNDS: 'Solde insuffisant : aucun abonnement n\'a été activé.',
  USER_DECLINED: 'Le paiement a été refusé sur le téléphone.',
  TIMEOUT: 'Aucune confirmation n\'est arrivée à temps.',
};

/** Même chose pour l'achat d'un numéro : ce qui n'a pas eu lieu, c'est le changement. */
const PHONE_FAILURE_TEXT = {
  INSUFFICIENT_FUNDS: 'Solde insuffisant : votre numéro AlanyaBox n\'a pas changé.',
  USER_DECLINED: 'Le paiement a été refusé sur le téléphone. Votre numéro AlanyaBox n\'a pas changé.',
  TIMEOUT: 'Aucune confirmation n\'est arrivée à temps. Votre numéro AlanyaBox n\'a pas changé.',
};

/*
 * `store` : le texte pour un compte des stores (voir texteDuCompte). Il dit
 * les faits — une date, ce qui change — sans prix, sans alanyabox.com et sans
 * invitation à payer (« renouvelez », « abonnez-vous ») : les versions des
 * stores ne renvoient pas au paiement (src/utils/canalApp.js).
 */
const FIN_SANS_ABONNEMENT = 'Ensuite, vous recevrez toujours vos messages et vos appels, mais vous ne pourrez plus en envoyer ni appeler.';

const messages = {
  reminder: ({ daysLeft, autoRenew, model }) => (isTrial(model)
    ? {
      type: 'billing_reminder',
      title: daysLeft <= 1 ? 'Votre abonnement AlanyaBox prend fin demain' : `Votre abonnement AlanyaBox prend fin dans ${daysLeft} jours`,
      body: 'Renouvelez sur alanyabox.com avec votre ID AlanyaBox pour continuer à envoyer des messages et à appeler.',
      store: { body: FIN_SANS_ABONNEMENT },
    }
    : {
      type: 'billing_reminder',
      title: daysLeft <= 1 ? 'Votre abonnement AlanyaBox prend fin demain' : `Votre abonnement AlanyaBox prend fin dans ${daysLeft} jours`,
      body: autoRenew
        ? 'Le renouvellement automatique vous demandera de confirmer le paiement la veille.'
        : 'Renouvelez pour garder vos fonctionnalités et votre coche.',
      store: { body: FIN_SANS_ABONNEMENT },
    }),
  // Régime essai. Pas de type neuf : l'application ouvre déjà l'écran de
  // l'abonnement sur `billing_reminder` et `billing_expired`.
  trialEnding: ({ daysLeft, endsAt }) => ({
    type: 'billing_reminder',
    title: daysLeft <= 1 ? 'Votre essai gratuit se termine demain' : `Votre essai gratuit se termine dans ${daysLeft} jours`,
    body: `Après le ${fmtDay(endsAt)}, vous recevrez toujours vos messages et vos appels, mais il faudra un abonnement pour envoyer et appeler. Vous pouvez le prendre dès maintenant : il commencera à la fin de l'essai.`,
    store: {
      body: `Après le ${fmtDay(endsAt)}, vous recevrez toujours vos messages et vos appels, mais il faudra un abonnement pour envoyer et appeler.`,
    },
  }),
  trialEnded: () => ({
    type: 'billing_expired',
    title: 'Votre essai gratuit est terminé',
    body: 'Vous recevez toujours vos messages et vos appels. Pour envoyer des messages et appeler de nouveau, activez un abonnement.',
    store: {
      body: 'Vous recevez toujours vos messages et vos appels. L\'envoi de messages et les appels demandent un abonnement.',
    },
  }),
  renewalRequested: ({ brand, amount }) => ({
    type: 'billing_reminder',
    title: 'Renouvellement de votre abonnement AlanyaBox',
    body: `${brand} vous demande de confirmer ${amount} F avec votre code.`,
  }),
  expired: ({ purgeAfter, model }) => (isTrial(model)
    ? {
      type: 'billing_expired',
      title: 'Votre abonnement AlanyaBox a pris fin',
      body: `Vous recevez toujours vos messages et vos appels, mais vous ne pouvez plus envoyer ni appeler. Renouvelez sur alanyabox.com avec votre ID AlanyaBox pour reprendre. Vos réglages et votre historique sont conservés jusqu'au ${fmtDay(purgeAfter)}.`,
      store: {
        body: `Vous recevez toujours vos messages et vos appels, mais vous ne pouvez plus envoyer ni appeler. Vos réglages et votre historique sont conservés jusqu'au ${fmtDay(purgeAfter)}.`,
      },
    }
    : {
      type: 'billing_expired',
      title: 'Votre abonnement AlanyaBox a pris fin',
      body: `Vos réglages et votre historique sont conservés jusqu'au ${fmtDay(purgeAfter)}. Réabonnez-vous pour tout retrouver.`,
      store: { body: `Vos réglages et votre historique sont conservés jusqu'au ${fmtDay(purgeAfter)}.` },
    }),
  purgeWarning: ({ purgeAfter }) => ({
    type: 'billing_purge_warning',
    title: `Une partie de vos données sera effacée le ${fmtDay(purgeAfter)}`,
    body: 'Historique des trajets, sonneries par liste, anciens médias gardés sur le serveur, '
      + 'et fichiers du coffre-fort au-delà de l\'espace gratuit (les plus récents d\'abord). '
      + 'Réabonnez-vous d\'ici là pour les garder.',
    store: {
      body: 'Historique des trajets, sonneries par liste, anciens médias gardés sur le serveur, '
        + 'et fichiers du coffre-fort au-delà de l\'espace gratuit (les plus récents d\'abord).',
    },
  }),
  paymentSucceeded: ({ until }) => ({
    type: 'payment_succeeded',
    title: 'Paiement confirmé',
    body: `Votre abonnement AlanyaBox est actif jusqu'au ${fmtDay(until)}.`,
  }),
  // Achat sur alanyabox.com : payé par le titulaire ou par un proche, le texte
  // ne dit pas qui.
  sitePurchaseSucceeded: ({ until, plan }) => ({
    type: 'payment_succeeded',
    title: 'Abonnement AlanyaBox activé',
    body: `Un paiement sur alanyabox.com a activé l'offre ${planLabel(plan)} jusqu'au ${fmtDay(until)}.`,
    store: { body: `Votre offre ${planLabel(plan)} est active jusqu'au ${fmtDay(until)}.` },
  }),
  paymentFailed: ({ failureCode, product = 'plus' }) => ({
    type: 'payment_failed',
    title: 'Paiement non abouti',
    body: product === 'phone'
      ? PHONE_FAILURE_TEXT[failureCode] || 'Le paiement n\'a pas pu aboutir. Votre numéro AlanyaBox n\'a pas changé.'
      : FAILURE_TEXT[failureCode] || 'Le paiement n\'a pas pu aboutir. Vous pouvez réessayer.',
    store: product === 'phone' ? undefined : {
      body: FAILURE_TEXT[failureCode] || 'Le paiement n\'a pas pu aboutir.',
    },
  }),
  phoneChanged: ({ phone }) => ({
    type: 'payment_succeeded',
    title: 'Nouveau numéro AlanyaBox',
    body: `Votre numéro est maintenant le ${formatDisplay(phone)}. C'est lui qui sert à vous connecter.`,
  }),
  phoneCredit: () => ({
    type: 'payment_succeeded',
    title: 'Paiement confirmé',
    body: 'Le numéro choisi a été pris entre-temps. Choisissez-en un autre : rien ne vous sera redemandé.',
  }),

  // Vérification d'identité : un seul type, le texte dit la décision.
  verificationApproved: () => ({
    type: 'verification_update',
    deeplink: 'alanya://verification',
    title: 'Identité vérifiée',
    body: 'Votre coche s\'affiche désormais à côté de votre nom.',
  }),
  verificationRefused: ({ reason }) => ({
    type: 'verification_update',
    deeplink: 'alanya://verification',
    title: 'Vérification refusée',
    body: `Motif : ${reason}`,
  }),
  verificationDocumentRequested: ({ reason }) => ({
    type: 'verification_update',
    deeplink: 'alanya://verification',
    title: 'Une pièce manque à votre dossier',
    body: reason,
  }),
  verificationRevoked: ({ reason }) => ({
    type: 'verification_update',
    title: 'Votre coche a été retirée',
    body: `Motif : ${reason}`,
  }),
};

module.exports = {
  pushBilling, messages, fmtDay, texteDuCompte,
};
