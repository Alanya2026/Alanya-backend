/**
 * Paiements : demande, webhook, confirmation, réconciliation.
 *
 * Une seule fonction donne sa contrepartie à un paiement : `settlePayment` —
 * une période d'abonnement, ou le numéro Alanya choisi. Le simulateur y
 * arrive par un job, un agrégateur par sa route de webhook, la réconciliation
 * par `fetchStatus` — toujours par elle.
 */

const crypto = require('crypto');
const pool = require('../../config/db');
const { registerJobHandler } = require('../jobQueue');
const {
  PAYMENT_STATUS: P, PAYMENT_PURPOSE, PERIOD_SOURCE, PHASE, BILLING_MODEL,
} = require('../../constants/billing');
const { BillingError } = require('../billing/errors');
const { getBillingSettings } = require('../billing/settings');
const { phaseAt, isBillingTester, billingModel } = require('../billing/rules');
const {
  appendPeriod, graceToPreserve, notifyEntitlementsChanged, emitToAccount,
} = require('../billing/subscriptions');
const { scheduleChainJobs } = require('../billing/billingSchedule');
const { pushBilling, messages } = require('../billing/billingNotify');
const providers = require('./providers');
const simulated = require('./providers/simulated');
const { PAYMENT_STATUS_NAME, normalizeMsisdn } = require('./paymentRules');
const { applyOrderForPayment, abandonOrderForPayment } = require('../alanyaPhoneOrders');
const { mailPhoneChange } = require('../phoneChangeNotify');

/** Un paiement sans réponse de l'opérateur au-delà expire. */
const PENDING_TTL_MS = 30 * 60_000;
/** Délai avant de demander au fournisseur ce qu'il en est. */
const RECONCILE_AFTER_MS = 2 * 60_000;

const FINAL = new Set([P.SUCCEEDED, P.FAILED, P.EXPIRED, P.REFUNDED]);

function emitPaymentUpdate(alanyaID, paymentId, status) {
  emitToAccount(alanyaID, 'payment:updated', {
    paymentId,
    status: PAYMENT_STATUS_NAME[status],
  });
}

/**
 * Demande un paiement. Ne confirme rien : la confirmation n'arrive que par le
 * fournisseur. Hors phase payante, l'offre n'est pas en vente — sauf pour les
 * comptes testeurs.
 */
async function checkout({ alanyaID, planCode, channel, msisdn, autoRenew, now = new Date() }) {
  const settings = await getBillingSettings();
  // Régime essai : l'abonnement se paie sur le site, puis par un code. Ce
  // chemin confirmerait un paiement fictif avec le simulateur : n'importe qui
  // obtiendrait une année gratuite. Il est fermé, pas seulement masqué.
  if (billingModel(settings) === BILLING_MODEL.TRIAL) {
    throw new BillingError('PLUS_CHECKOUT_DISABLED', 410, 'L\'abonnement se prend sur le site, avec un code');
  }
  const effective = isBillingTester(alanyaID) ? { ...settings, paid_enabled: 1, grace_until: null } : settings;
  if (phaseAt(effective, now) === PHASE.FREE) {
    throw new BillingError('BILLING_NOT_ACTIVE', 409, 'L\'offre n\'est pas encore proposée');
  }

  const [[plan]] = await pool.execute('SELECT * FROM plan WHERE code = ? AND is_active = 1', [String(planCode || '')]);
  if (!plan) throw new BillingError('PLAN_NOT_FOUND', 404, 'Plan introuvable');

  const { provider, number } = await preparePayment({ alanyaID, channel, msisdn, now });

  if (typeof autoRenew === 'boolean') {
    await pool.execute(
      `INSERT INTO subscriber (alanyaID, auto_renew) VALUES (?, ?)
       ON DUPLICATE KEY UPDATE auto_renew = VALUES(auto_renew)`,
      [alanyaID, autoRenew ? 1 : 0],
    );
  }

  return startPayment({
    alanyaID, plan, provider, channel, number, purpose: PAYMENT_PURPOSE.SUBSCRIBE,
  });
}

/**
 * Ce que vérifie toute demande de paiement, quel que soit l'achat : un moyen
 * que le fournisseur propose, un numéro mobile money valable, et aucun autre
 * paiement en attente pour ce compte — deux demandes simultanées feraient
 * composer deux codes au même utilisateur.
 */
async function preparePayment({ alanyaID, channel, msisdn, now = new Date() }) {
  const provider = providers.active();
  if (!provider.channels.includes(channel)) {
    throw new BillingError('INVALID_CHANNEL', 400, 'Moyen de paiement non proposé');
  }
  const number = normalizeMsisdn(msisdn);
  if (!number) throw new BillingError('INVALID_MSISDN', 400, 'Numéro de téléphone invalide');

  const pending = await pendingPaymentId(alanyaID, now);
  if (pending) {
    throw new BillingError('PAYMENT_PENDING', 409, 'Un paiement est déjà en attente', { paymentId: pending });
  }
  return { provider, number };
}

/**
 * Un achat du site en attente ne compte pas : il a pu être lancé par un
 * proche, ou par n'importe qui connaissant l'ID, et il ne fait rien composer
 * sur le téléphone du titulaire.
 */
async function pendingPaymentId(alanyaID, now = new Date()) {
  const [[pending]] = await pool.execute(
    `SELECT id FROM payment
      WHERE alanyaID = ? AND status IN (?, ?) AND created_at > ? AND purpose <> ?
      ORDER BY id DESC LIMIT 1`,
    [alanyaID, P.CREATED, P.PENDING, new Date(now.getTime() - PENDING_TTL_MS), PAYMENT_PURPOSE.SITE],
  );
  return pending?.id ?? null;
}

/**
 * Renouvellement automatique, la veille de l'échéance (job
 * `billing_autorenew`) : même demande qu'une souscription, sur le dernier
 * moyen de paiement confirmé et la durée choisie pour la suite. L'opérateur
 * demande son code à l'utilisateur ; rien n'est débité sans lui.
 *
 * @returns {Promise<object|null>} la demande, ou null s'il n'y a rien à faire
 */
async function initiateRenewal({ alanyaID, now = new Date() }) {
  if (billingModel(await getBillingSettings()) === BILLING_MODEL.TRIAL) return null;
  const [[sub]] = await pool.execute('SELECT * FROM subscriber WHERE alanyaID = ?', [alanyaID]);
  if (!sub || Number(sub.auto_renew) !== 1 || !sub.renew_msisdn || !sub.renew_channel) return null;
  const [[plan]] = await pool.execute(
    `SELECT * FROM plan
      WHERE is_active = 1 AND id = COALESCE(?, (
        SELECT plan_id FROM subscription_period WHERE alanyaID = ? ORDER BY ends_at DESC LIMIT 1))`,
    [sub.renew_plan_id, alanyaID],
  );
  if (!plan) return null;
  const provider = providers.active();
  if (!provider.channels.includes(sub.renew_channel)) return null;
  if (await pendingPaymentId(alanyaID, now)) return null;
  const started = await startPayment({
    alanyaID, plan, provider, channel: sub.renew_channel, number: sub.renew_msisdn,
    purpose: PAYMENT_PURPOSE.AUTO_RENEW,
  });
  return { ...started, channel: sub.renew_channel };
}

/**
 * Enregistre la demande, au statut « créé ». `conn` est la transaction de
 * l'appelant quand la demande doit naître avec autre chose — une commande de
 * numéro qu'elle rattache, par exemple.
 *
 * @param {number|null} planId  null pour un achat qui n'est pas un abonnement
 */
async function insertPayment(conn, {
  alanyaID, planId = null, provider, channel, number, amount, currency, purpose,
}) {
  const [ins] = await conn.execute(
    `INSERT INTO payment
       (alanyaID, plan_id, provider, channel, msisdn, amount, currency, purpose, status, idempotency_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [alanyaID, planId, provider.name, channel, number, amount, currency,
      purpose, P.CREATED, crypto.randomUUID()],
  );
  return ins.insertId;
}

/**
 * Confie une demande enregistrée au fournisseur. S'il ne répond pas, le
 * paiement échoue par `settlePayment`, comme toute autre issue : un seul
 * chemin vers un état final, pour que ce qui dépend du paiement (une commande
 * de numéro) se solde avec lui.
 */
async function initiatePayment({ paymentId, provider, number, amount, currency, checkout = null }) {
  try {
    const r = await provider.initiate({ paymentId, amount, currency, msisdn: number, checkout });
    await pool.execute(
      'UPDATE payment SET provider_ref = ?, status = ? WHERE id = ? AND status = ?',
      [r.providerRef, P.PENDING, paymentId, P.CREATED],
    );
    // Colonne de la migration 139 : écrite seulement par un fournisseur qui
    // remet un jeton (CinetPay). Les autres parcours ne la touchent pas.
    if (r.notifyToken) {
      await pool.execute('UPDATE payment SET provider_token = ? WHERE id = ?', [r.notifyToken, paymentId]);
    }
    return {
      paymentId,
      status: 'pending',
      amount,
      currency,
      provider: provider.name,
      nextAction: r.nextAction ?? null,
      providerTxn: r.providerTxn ?? null,
    };
  } catch (err) {
    console.error('[paiement] fournisseur injoignable :', err.message);
    await settlePayment(paymentId, { outcome: 'failed', failureCode: 'PROVIDER_ERROR' });
    throw new BillingError('PAYMENT_PROVIDER_ERROR', 502, 'Le fournisseur de paiement n\'a pas répondu');
  }
}

/** Une période d'abonnement : enregistre la demande, puis la confie au fournisseur. */
async function startPayment({ alanyaID, plan, provider, channel, number, purpose }) {
  const amount = Number(plan.price_amount);
  const paymentId = await insertPayment(pool, {
    alanyaID, planId: plan.id, provider, channel, number, amount, currency: plan.currency, purpose,
  });
  const started = await initiatePayment({ paymentId, provider, number, amount, currency: plan.currency });
  return { ...started, plan: plan.code };
}

/**
 * Le seul chemin d'un paiement vers sa contrepartie. Rejouable sans effet : le
 * verrou sérialise deux confirmations simultanées, le contrôle de statut rend
 * la seconde inopérante, et `uq_period_payment` refuserait de toute façon une
 * seconde période pour le même paiement.
 *
 * Pour un numéro, le changement se fait DANS la transaction du paiement :
 * statut du paiement, commande et `users.alanyaPhone` bougent ensemble. Un
 * échec ou une expiration abandonne la commande de la même façon, ce qui
 * rend le numéro aux autres.
 *
 * Un abonnement confirmé APRÈS l'expiration du paiement chez nous (l'acheteur
 * a validé sur son téléphone au-delà des trente minutes) est quand même
 * accordé : l'argent est encaissé, et une période ne prive personne de rien.
 * Un numéro, lui, a déjà été rendu aux autres : pas de retour en arrière.
 *
 * @param {'succeeded'|'failed'|'expired'|'pending'} outcome
 */
async function settlePayment(paymentId, { outcome, failureCode = null }, now = new Date()) {
  const conn = await pool.getConnection();
  let alanyaID = null;
  let status = null;
  let changed = false;
  let isPhone = false;
  let isSite = false;
  let plan = null;
  let appended = null;
  let phoneChange = null;
  let finalFailure = null;
  try {
    await conn.beginTransaction();
    const [[p]] = await conn.execute('SELECT * FROM payment WHERE id = ? FOR UPDATE', [paymentId]);
    if (!p) throw new BillingError('PAYMENT_NOT_FOUND', 404, 'Paiement introuvable');
    alanyaID = p.alanyaID;
    status = Number(p.status);
    isPhone = Number(p.purpose) === PAYMENT_PURPOSE.PHONE_NUMBER;
    isSite = Number(p.purpose) === PAYMENT_PURPOSE.SITE;
    const lateSuccess = status === P.EXPIRED && outcome === 'succeeded' && !isPhone;

    if (!FINAL.has(status) || lateSuccess) {
      if (outcome === 'succeeded') {
        if (isPhone) {
          phoneChange = await applyOrderForPayment(conn, { paymentId: p.id, now });
        } else {
          [[plan]] = await conn.execute('SELECT * FROM plan WHERE id = ?', [p.plan_id]);
          appended = await appendPeriod(conn, {
            alanyaID, plan, now, graceUntil: await graceToPreserve(now),
            source: PERIOD_SOURCE.PAYMENT, paymentId: p.id,
          });
          // Le moyen du prochain renouvellement automatique : un paiement fait
          // depuis l'application. Un achat du site n'a pas de numéro, et son
          // payeur n'est peut-être pas le titulaire.
          if (p.msisdn) {
            await conn.execute(
              'UPDATE subscriber SET renew_channel = ?, renew_msisdn = ? WHERE alanyaID = ?',
              [p.channel, p.msisdn, alanyaID],
            );
          }
        }
        // failure_code s'efface : un succès tardif arrive sur un paiement expiré.
        await conn.execute(
          'UPDATE payment SET status = ?, confirmed_at = ?, failure_code = NULL WHERE id = ?',
          [P.SUCCEEDED, now, p.id],
        );
        status = P.SUCCEEDED;
        changed = true;
      } else if (outcome === 'failed' || outcome === 'expired') {
        status = outcome === 'failed' ? P.FAILED : P.EXPIRED;
        finalFailure = String(failureCode || (outcome === 'expired' ? 'TIMEOUT' : 'FAILED')).slice(0, 40);
        await conn.execute(
          'UPDATE payment SET status = ?, failure_code = ? WHERE id = ?',
          [status, finalFailure, p.id],
        );
        if (isPhone) await abandonOrderForPayment(conn, { paymentId: p.id });
        changed = true;
      }
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  if (changed && isPhone) {
    emitPaymentUpdate(alanyaID, paymentId, status);
    await announcePhoneSettlement({ alanyaID, status, change: phoneChange, failureCode: finalFailure });
  } else if (changed && isSite) {
    await announceSiteSettlement({ alanyaID, paymentId, status, plan, appended, now });
  } else if (changed) {
    emitPaymentUpdate(alanyaID, paymentId, status);
    if (status === P.SUCCEEDED) {
      notifyEntitlementsChanged(alanyaID);
      try {
        await scheduleChainJobs(alanyaID, appended.end, Number(plan.reminder_days), now);
      } catch (err) {
        console.error(`[paiement] jobs d'échéance de ${alanyaID} :`, err.message);
      }
    }
    // L'écran d'attente, s'il est ouvert, dit déjà la même chose : la
    // notification sert à qui a quitté l'application (renouvellement
    // automatique, code composé plus tard).
    const message = status === P.SUCCEEDED
      ? messages.paymentSucceeded({ until: appended.end })
      : messages.paymentFailed({ failureCode: finalFailure });
    await pushBilling(alanyaID, message, { skipIfDeviceOnline: true });
  }
  return { status: PAYMENT_STATUS_NAME[status], changed };
}

/**
 * Après la transaction d'un achat de numéro : prévenir tous les appareils du
 * compte, pousser, écrire. Rien ici ne peut plus défaire le changement.
 */
async function announcePhoneSettlement({ alanyaID, status, change, failureCode }) {
  if (status !== P.SUCCEEDED) {
    await pushBilling(alanyaID, messages.paymentFailed({ failureCode, product: 'phone' }), { skipIfDeviceOnline: true });
    return;
  }
  if (!change) return;
  if (!change.applied) {
    await pushBilling(alanyaID, messages.phoneCredit(), { skipIfDeviceOnline: true });
    return;
  }
  // Chaque appareil relit son profil : le numéro affiché, le code QR, et ce
  // qu'il faudra taper à la prochaine connexion.
  emitToAccount(alanyaID, 'account:phone_changed', { phone: change.phone });
  await pushBilling(alanyaID, messages.phoneChanged({ phone: change.phone }), { skipIfDeviceOnline: true });
  try {
    const [[user]] = await pool.execute('SELECT nom, email FROM users WHERE alanyaID = ?', [alanyaID]);
    await mailPhoneChange({ user, oldPhone: change.oldPhone, newPhone: change.phone, origin: 'purchase' });
  } catch (err) {
    console.error(`[numero] e-mail de changement pour ${alanyaID} :`, err.message);
  }
}

/**
 * Après la transaction d'un achat du site. Le titulaire n'apprend que ce qui
 * lui est acquis : un essai qui échoue a pu être lancé par n'importe qui
 * connaissant son ID, il n'en est pas prévenu. Pas de `payment:updated` non
 * plus : aucun écran de l'application n'attend ce paiement. Le reçu part à
 * l'acheteur, s'il a laissé une adresse.
 */
async function announceSiteSettlement({ alanyaID, paymentId, status, plan, appended, now }) {
  if (status !== P.SUCCEEDED) return;
  notifyEntitlementsChanged(alanyaID);
  try {
    await scheduleChainJobs(alanyaID, appended.end, Number(plan.reminder_days), now);
  } catch (err) {
    console.error(`[paiement] jobs d'échéance de ${alanyaID} :`, err.message);
  }
  await pushBilling(alanyaID, messages.sitePurchaseSucceeded({ until: appended.end, plan }));
  try {
    // Chargé ici : le reçu lit le site, qui lit les paiements.
    await require('../site/recuAchat').envoyerRecu(paymentId);
  } catch (err) {
    console.error(`[achat] reçu du paiement ${paymentId} :`, err.message);
  }
}

const safeJson = (buf) => {
  try { return JSON.parse(buf.toString('utf8')); } catch { return { brut: buf.toString('utf8').slice(0, 2000) }; }
};

/**
 * Tout ce qu'un fournisseur envoie. Journalisé avant toute décision, signature
 * valide ou non : c'est la trace qu'on relit quand un paiement est contesté.
 */
async function handleWebhook(providerName, { headers, rawBody }) {
  const provider = providers.get(providerName);
  if (!provider) throw new BillingError('PAYMENT_PROVIDER_UNKNOWN', 404, 'Fournisseur inconnu');

  let parsed;
  try {
    parsed = provider.parseWebhook({ headers, rawBody });
  } catch (err) {
    parsed = { signatureOk: false, providerRef: null, eventType: 'illisible', raw: safeJson(rawBody) };
  }

  // `SELECT *` : la colonne provider_token (migration 139) n'est lue que si
  // elle existe ; les fournisseurs sans jeton n'en ont pas besoin.
  const [[payment]] = parsed.providerRef
    ? await pool.execute(
      'SELECT * FROM payment WHERE provider = ? AND provider_ref = ?',
      [providerName, parsed.providerRef],
    )
    : [[null]];

  // Un fournisseur qui authentifie sa notification par le jeton remis à la
  // création (CinetPay) : true, false, ou null s'il n'y a rien à comparer.
  let tokenCheck = null;
  if (typeof provider.verifyNotification === 'function') {
    tokenCheck = provider.verifyNotification(parsed, payment);
    parsed.signatureOk = tokenCheck === true;
  }

  await logPaymentEvent(payment?.id ?? null, providerName, parsed.eventType, parsed.signatureOk, parsed.raw);

  if (provider.confirmsByStatus) {
    if (tokenCheck === false) throw new BillingError('INVALID_SIGNATURE', 401, 'Jeton de notification invalide');
    if (!payment) return { accepted: false, reason: 'unknown_ref' };
    // La notification ne dit rien qui fasse foi : l'issue se lit chez le
    // fournisseur, par un appel authentifié.
    const settled = await confirmByStatus(payment, provider);
    return { accepted: true, status: settled.status };
  }

  if (!parsed.signatureOk) throw new BillingError('INVALID_SIGNATURE', 401, 'Signature invalide');
  // Référence inconnue : on accuse réception pour que le fournisseur cesse
  // de rejouer, la ligne de journal suffit à l'enquête.
  if (!payment) return { accepted: false, reason: 'unknown_ref' };

  const settled = await settlePayment(payment.id, parsed);
  return { accepted: true, status: settled.status };
}

async function logPaymentEvent(paymentId, providerName, eventType, signatureOk, raw) {
  await pool.execute(
    `INSERT INTO payment_event (payment_id, provider, event_type, signature_ok, payload)
     VALUES (?, ?, ?, ?, ?)`,
    [paymentId, providerName, String(eventType || 'inconnu').slice(0, 40),
      signatureOk ? 1 : 0, JSON.stringify(raw ?? {})],
  );
}

/**
 * Demande l'issue d'un paiement à son fournisseur et la règle si elle est
 * tranchée. Une réponse tranchée va au journal des événements : c'est elle qui
 * a décidé. Une attente n'y va pas (la page de retour demande toutes les
 * quinze secondes).
 *
 * @param {{ id: number, provider_ref: string, status: number }} payment
 */
async function confirmByStatus(payment, provider, now = new Date()) {
  const r = await provider.fetchStatus(payment.provider_ref);
  if (r.outcome === 'succeeded' || r.outcome === 'failed') {
    await logPaymentEvent(payment.id, provider.name, `statut:${r.eventType || r.outcome}`, true, r.raw ?? { outcome: r.outcome });
    return settlePayment(payment.id, r, now);
  }
  return { status: PAYMENT_STATUS_NAME[Number(payment.status)], changed: false };
}

/**
 * Réconciliation : un webhook peut se perdre. Au-delà de deux minutes, on
 * demande au fournisseur ; au-delà de trente, le paiement expire — sauf si le
 * fournisseur, interrogé une dernière fois, a tranché.
 */
async function reconcilePending(now = new Date()) {
  const [rows] = await pool.execute(
    `SELECT id, provider, provider_ref, status, created_at FROM payment
      WHERE status IN (?, ?) AND created_at < ?
      ORDER BY id ASC LIMIT 200`,
    [P.CREATED, P.PENDING, new Date(now.getTime() - RECONCILE_AFTER_MS)],
  );
  let settled = 0;
  for (const row of rows) {
    try {
      const provider = providers.get(row.provider);
      let r = { outcome: 'pending' };
      if (provider && row.provider_ref) {
        try {
          r = provider.confirmsByStatus
            ? await confirmByStatus(row, provider, now).then((s) => ({ outcome: s.changed ? 'settled' : 'pending' }))
            : await provider.fetchStatus(row.provider_ref);
        } catch (err) {
          // Fournisseur injoignable : l'expiration reste due.
          console.error(`[paiement] statut de ${row.id} :`, err.message);
        }
      }
      if (r.outcome === 'settled') {
        settled++;
      } else if (r.outcome === 'succeeded' || r.outcome === 'failed') {
        await settlePayment(row.id, r, now);
        settled++;
      } else if (now - new Date(row.created_at) > PENDING_TTL_MS) {
        await settlePayment(row.id, { outcome: 'expired', failureCode: 'TIMEOUT' }, now);
        settled++;
      }
    } catch (err) {
      console.error(`[paiement] réconciliation ${row.id} :`, err.message);
    }
  }
  return { examined: rows.length, settled };
}

/** Le simulateur rappelle par la file de jobs, via le chemin du webhook. */
function registerPaymentJobHandlers() {
  registerJobHandler('payment_sim_callback', async (event) => {
    const rawBody = Buffer.from(JSON.stringify(event));
    await handleWebhook(simulated.name, {
      headers: { 'x-simulator-signature': simulated.sign(rawBody) },
      rawBody,
    });
  });
}

module.exports = {
  PENDING_TTL_MS,
  checkout,
  preparePayment,
  insertPayment,
  initiatePayment,
  initiateRenewal,
  settlePayment,
  announcePhoneSettlement,
  handleWebhook,
  confirmByStatus,
  reconcilePending,
  registerPaymentJobHandlers,
};
