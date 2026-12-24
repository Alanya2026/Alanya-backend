/**
 * Périodes d'abonnement : ajout seul, jamais de modification.
 *
 * Toute période naît ici — d'un paiement confirmé (paymentService), d'un
 * geste de l'administration (abonnement offert), et plus tard d'un essai ou
 * d'une compensation. La fin de la dernière période est dénormalisée sur
 * `subscriber.current_end`, que les balayages d'échéance lisent.
 */

const pool = require('../../config/db');
const { PERIOD_SOURCE, BILLING_MODEL } = require('../../constants/billing');
const { emitToUser } = require('../../utils/userSocketRegistry');
const { BillingError } = require('./errors');
const { getBillingSettings } = require('./settings');
const {
  DAY_MS, phaseAt, trialFloor, billingModel,
} = require('./rules');
const { addMonths, nextPeriodStart } = require('../payments/paymentRules');
const { scheduleChainJobs } = require('./billingSchedule');
const { invalidateOutgoing } = require('./outgoingGate');
const { invalidateUploadLimits } = require('./uploadLimits');

let _io = null;

/** Les jobs tournent hors requête : on leur donne `io` explicitement. */
function setBillingIo(io) {
  _io = io;
}

function getBillingIo() {
  return _io;
}

/** À tous les téléphones connectés (fin de grâce). */
function emitToEveryone(event, payload) {
  if (_io) _io.emit(event, payload);
}

/**
 * Les droits d'un compte viennent de changer : la coche, qui les suit, est
 * recalculée, puis son téléphone relit `/billing/me`. On n'envoie pas les
 * droits eux-mêmes — un seul chemin de calcul, celui de la route.
 */
function notifyEntitlementsChanged(alanyaID) {
  // Le verrou de l'émission retient sa réponse quelques secondes : un code tout
  // juste activé ne doit pas attendre qu'elle expire.
  invalidateOutgoing(alanyaID);
  invalidateUploadLimits(alanyaID);
  // Requis à l'appel : verification.js requiert les droits, qui requièrent
  // les réglages — pas de cycle à la charge.
  const { recomputeVerification } = require('./verification');
  recomputeVerification(alanyaID)
    .catch((err) => console.error(`[verification] recalcul de ${alanyaID} :`, err.message))
    .finally(() => {
      if (_io) emitToUser(_io, alanyaID, 'entitlements:updated', { at: new Date().toISOString() });
    });
}

function emitToAccount(alanyaID, event, payload) {
  if (_io) emitToUser(_io, alanyaID, event, payload);
}

/**
 * Verrouille la ligne `subscriber` du compte (la crée au besoin). Deux
 * confirmations simultanées pour le même compte s'y sérialisent : la seconde
 * voit la fin posée par la première et s'enchaîne après elle.
 */
async function lockSubscriber(conn, alanyaID) {
  await conn.execute('INSERT IGNORE INTO subscriber (alanyaID) VALUES (?)', [alanyaID]);
  const [[row]] = await conn.execute('SELECT * FROM subscriber WHERE alanyaID = ? FOR UPDATE', [alanyaID]);
  return row;
}

/** Fin de l'essai du compte si elle est à venir (régime TRIAL), sinon null. */
async function trialFloorFor(conn, alanyaID, now) {
  const settings = await getBillingSettings();
  // Régime Alanya Plus : pas d'essai, donc pas de lecture du compte.
  if (billingModel(settings) !== BILLING_MODEL.TRIAL) return null;
  const [[user]] = await conn.execute('SELECT created_at FROM users WHERE alanyaID = ?', [alanyaID]);
  return trialFloor({ settings, createdAt: user?.created_at, now });
}

/**
 * Ajoute une période à la suite de ce qui court déjà. À appeler dans une
 * transaction ouverte.
 *
 * @returns {Promise<{ start: Date, end: Date, periodId: number }>}
 */
async function appendPeriod(conn, {
  alanyaID, plan, now = new Date(), graceUntil = null, source,
  paymentId = null, grantedBy = null, reason = null, months = null, days = null,
  grantsBadge = true,
}) {
  const sub = await lockSubscriber(conn, alanyaID);
  // Régime TRIAL : payer, être offert ou activer un code pendant l'essai ne le
  // consomme pas. Cherché ICI et non chez chaque appelant : aucun chemin ne
  // peut l'oublier.
  const trialEnd = await trialFloorFor(conn, alanyaID, now);
  // Sans millisecondes : la colonne est un DATETIME, qui les retire. Ce que
  // nous écrivons doit être ce que nous relirons, sinon les jobs d'échéance,
  // posés sur la date calculée ici, ne reconnaissent pas la ligne.
  const start = new Date(Math.floor(nextPeriodStart({
    now, currentEnd: sub.current_end, graceUntil, trialEnd,
  }).getTime() / 1000) * 1000);
  // En jours pour une compensation (la durée d'une phase gratuite), en mois
  // sinon.
  const end = days
    ? new Date(start.getTime() + days * DAY_MS)
    : addMonths(start, months ?? Number(plan.duration_months));
  const [inserted] = await conn.execute(
    `INSERT INTO subscription_period
       (alanyaID, plan_id, starts_at, ends_at, source, grants_badge, payment_id, granted_by, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [alanyaID, plan.id, start, end, source, grantsBadge ? 1 : 0, paymentId, grantedBy, reason],
  );
  // Une nouvelle période efface l'échéance de purge : les données payantes
  // conservées depuis l'expiration redeviennent simplement actives.
  await conn.execute(
    `UPDATE subscriber
        SET current_end = ?, renew_plan_id = COALESCE(renew_plan_id, ?),
            purge_after = NULL, purged_at = NULL
      WHERE alanyaID = ?`,
    [end, plan.id, alanyaID],
  );
  return { start, end, periodId: inserted.insertId };
}

/** Grâce à ne pas consommer, si elle est en cours. */
async function graceToPreserve(now = new Date()) {
  const settings = await getBillingSettings();
  return phaseAt(settings, now) === 'grace' ? settings.grace_until : null;
}

/**
 * Une période hors paiement (offerte, compensation), dans sa propre
 * transaction, puis ses jobs d'échéance et le signal au téléphone.
 */
async function grantPeriod({
  alanyaID, plan, now = new Date(), source, grantedBy = null, reason = null,
  months = null, days = null, grantsBadge = true,
}) {
  const graceUntil = await graceToPreserve(now);
  const conn = await pool.getConnection();
  let result;
  try {
    await conn.beginTransaction();
    result = await appendPeriod(conn, {
      alanyaID, plan, now, graceUntil, source, grantedBy, reason, months, days, grantsBadge,
    });
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  try {
    await scheduleChainJobs(alanyaID, result.end, Number(plan.reminder_days), now);
  } catch (err) {
    // Le balayage rattrapera l'échéance ; la période, elle, est acquise.
    console.error(`[billing] jobs d'échéance de ${alanyaID} :`, err.message);
  }
  notifyEntitlementsChanged(alanyaID);
  return result;
}

/**
 * Abonnement offert par l'administration : une période de plus, jamais un
 * faux paiement. Le plan retenu est celui mis en avant (il porte l'offre
 * complète) ; la durée est celle choisie par l'administrateur. La coche
 * est optionnelle (`grantsBadge`).
 */
/**
 * L'offre d'un code ou d'un cadeau (24/12/2026) : celle que l'admin a choisie,
 * active ; sans choix, l'offre mise en avant (Plus), sinon la plus longue.
 */
async function resolvePlan(planId = null, executor = pool) {
  if (planId == null) {
    const [[vente]] = await executor.execute(
      'SELECT * FROM plan WHERE is_active = 1 ORDER BY is_featured DESC, duration_months DESC, id ASC LIMIT 1',
    );
    if (!vente) throw new BillingError('PLAN_NOT_FOUND', 404, 'Aucune offre active');
    return vente;
  }
  if (!Number.isInteger(planId) || planId <= 0) {
    throw new BillingError('PLAN_NOT_FOUND', 404, 'Offre introuvable');
  }
  const [[plan]] = await executor.execute('SELECT * FROM plan WHERE id = ? AND is_active = 1', [planId]);
  if (!plan) throw new BillingError('PLAN_NOT_FOUND', 404, 'Offre introuvable ou désactivée');
  return plan;
}

async function grantGift({
  alanyaID, months, reason, adminId, grantsBadge = true, planId = null, now = new Date(),
}) {
  const [[user]] = await pool.execute('SELECT alanyaID FROM users WHERE alanyaID = ?', [alanyaID]);
  if (!user) throw new BillingError('USER_NOT_FOUND', 404, 'Utilisateur introuvable');
  const plan = await resolvePlan(planId);
  return grantPeriod({
    alanyaID, plan, now, source: PERIOD_SOURCE.GIFT, grantedBy: adminId, reason, months, grantsBadge,
  });
}

module.exports = {
  resolvePlan,
  setBillingIo,
  getBillingIo,
  notifyEntitlementsChanged,
  emitToAccount,
  emitToEveryone,
  lockSubscriber,
  appendPeriod,
  graceToPreserve,
  grantPeriod,
  grantGift,
};
