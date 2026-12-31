/**
 * Achat d'un abonnement sur alanyabox.com, lié au compte par l'ID AlanyaBox
 * (lot 3 du plan du 31/12/2026).
 *
 * Sans session : l'acheteur saisit l'ID du bénéficiaire (le sien ou celui d'un
 * proche), voit son nom masqué, choisit l'offre, puis paie sur la page du
 * fournisseur. Rien n'est saisi dans l'application, aucun code n'est émis.
 *
 * Le paiement est un `payment` ordinaire (purpose SITE) : sa confirmation
 * passe par settlePayment, comme toutes les autres, et la période va au
 * bénéficiaire (`appendPeriod`, sans effet si on le rejoue).
 *
 * Fermé tant que le réglage `achat_ouvert` est faux, sauf pour les comptes
 * testeurs ; en production, refusé tant que le fournisseur n'encaisse pas
 * d'argent réel (achatRegles.refusAchat).
 */

const pool = require('../../config/db');
const { PAYMENT_STATUS: P, PAYMENT_PURPOSE } = require('../../constants/billing');
const { isBillingTester } = require('../billing/rules');
const { formatDisplay } = require('../../utils/alanyaPhone');
const providers = require('../payments/providers');
const cinetpay = require('../payments/providers/cinetpay');
const simulated = require('../payments/providers/simulated');
const { insertPayment, initiatePayment, confirmByStatus } = require('../payments/paymentService');
const { lireReglages } = require('./reglages');
const { SiteError } = require('./erreurs');
const {
  nouvelleReference, referenceValide, idCandidats, masquerNom, emailRecu,
  statutPublic, motifPublic, fournisseurSite, refusAchat, adressesAchat, pageRetour, argentReelSite,
} = require('./achatRegles');

/** La page de retour demande le statut au fournisseur toutes les 15 s au plus. */
const CONTROLE_MS = 15_000;
/** …et pas avant que l'acheteur ait pu payer. */
const CONTROLE_APRES_MS = 10_000;

const REFUS = {
  ACHAT_FERME: [403, 'L\'achat sur le site ouvre bientôt'],
  ACHAT_INDISPONIBLE: [503, 'Le paiement en ligne n\'est pas encore disponible'],
};

const refus = (code) => new SiteError(code, ...REFUS[code]);

function nomOffre(plan) {
  let noms = plan.name_i18n;
  if (typeof noms === 'string') {
    try {
      noms = JSON.parse(noms);
    } catch {
      noms = null;
    }
  }
  return noms?.fr || plan.code;
}

const duree = (mois) => (Number(mois) === 12 ? '1 an' : `${Number(mois)} mois`);

/** Le compte d'un ID saisi, ou null. Un compte exclu ou en cours de suppression n'est pas trouvé. */
async function trouverCompte(saisie) {
  const candidats = idCandidats(saisie);
  if (!candidats.length) {
    throw new SiteError('ACHAT_ID_INVALIDE', 400, 'ID AlanyaBox invalide : 8 chiffres attendus');
  }
  const [rows] = await pool.execute(
    `SELECT alanyaID, nom, alanyaPhone FROM users
      WHERE alanyaPhone IN (${candidats.map(() => '?').join(', ')})
        AND COALESCE(exclus, 0) = 0 AND delete_requested_at IS NULL`,
    candidats,
  );
  for (const c of candidats) {
    const u = rows.find((r) => r.alanyaPhone === c);
    if (u) return u;
  }
  return null;
}

/** Le fournisseur des achats du site et s'il encaisse de l'argent réel. */
function fournisseur(env = process.env) {
  return { provider: providers.get(fournisseurSite(env)), argentReel: argentReelSite(cinetpay, env) };
}

/**
 * Ce que l'acheteur peut savoir avant d'acheter, ou la raison du refus.
 * Achat fermé, un ID inconnu ne se distingue pas d'un ID connu.
 */
async function verifierAchat(compte) {
  const reglages = await lireReglages();
  const { provider, argentReel } = fournisseur();
  const code = refusAchat({
    ouvert: reglages.achat_ouvert,
    testeur: Boolean(compte && isBillingTester(compte.alanyaID)),
    argentReel,
  });
  if (code) throw refus(code);
  if (!compte) throw new SiteError('ACHAT_ID_INCONNU', 404, 'Aucun compte AlanyaBox ne porte cet ID');
  return { reglages, provider };
}

/** GET /api/site/beneficiaire : le nom masqué du titulaire d'un ID. */
async function beneficiaire(saisie) {
  const compte = await trouverCompte(saisie);
  await verifierAchat(compte);
  return { id: formatDisplay(compte.alanyaPhone), nom: masquerNom(compte.nom) };
}

/**
 * POST /api/site/achats : enregistre l'achat et le confie au fournisseur.
 *
 * @returns {Promise<{ ref, url, offre, montant, devise, beneficiaire }>}
 *   `url` : la page de paiement où envoyer l'acheteur
 */
async function creerAchat({ id, offre, email } = {}) {
  const recu = emailRecu(email);
  if (!recu.ok) throw new SiteError('ACHAT_EMAIL_INVALIDE', 400, 'Adresse e-mail du reçu invalide');
  const compte = await trouverCompte(id);
  const { reglages, provider } = await verifierAchat(compte);

  const [[plan]] = await pool.execute(
    'SELECT * FROM plan WHERE code = ? AND is_active = 1 AND duration_months > 0 AND price_amount > 0',
    [String(offre ?? '').slice(0, 40)],
  );
  if (!plan) throw new SiteError('ACHAT_OFFRE_INCONNUE', 400, 'Offre inconnue');

  // Pas de plafond d'achats en attente par ID : un inconnu qui lancerait des
  // paiements sans les payer empêcherait d'acheter pour l'ID d'un autre. Les
  // plafonds par visiteur et global (siteAchatLimiter) bornent le reste, et un
  // paiement abandonné expire en trente minutes.

  const ref = nouvelleReference();
  const amount = Number(plan.price_amount);
  const adresses = adressesAchat(ref, provider.name);

  const conn = await pool.getConnection();
  let paymentId;
  try {
    await conn.beginTransaction();
    paymentId = await insertPayment(conn, {
      alanyaID: compte.alanyaID, planId: plan.id, provider, channel: 'site', number: null,
      amount, currency: plan.currency, purpose: PAYMENT_PURPOSE.SITE,
    });
    await conn.execute(
      'INSERT INTO site_purchase (payment_id, public_ref, receipt_email) VALUES (?, ?, ?)',
      [paymentId, ref, recu.email],
    );
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }

  // Un fournisseur muet fait échouer le paiement (settlePayment) et lève
  // PAYMENT_PROVIDER_ERROR : l'acheteur réessaie, rien n'a été débité.
  const started = await initiatePayment({
    paymentId, provider, number: null, amount, currency: plan.currency,
    checkout: {
      reference: ref,
      description: `Abonnement AlanyaBox ${nomOffre(plan)} (${duree(plan.duration_months)})`,
      // CinetPay veut une adresse : celle du reçu, sinon celle du support.
      email: recu.email || reglages.support_email,
      successUrl: adresses.retour,
      failedUrl: adresses.retour,
      notifyUrl: adresses.notification,
      simulatorUrl: adresses.simulateur,
    },
  });
  const url = started.nextAction?.url || null;
  await pool.execute(
    'UPDATE site_purchase SET checkout_url = ?, provider_txn = ? WHERE payment_id = ?',
    [url, started.providerTxn, paymentId],
  );
  return {
    ref,
    url,
    offre: { code: plan.code, nom: nomOffre(plan) },
    montant: amount,
    devise: plan.currency,
    beneficiaire: masquerNom(compte.nom),
  };
}

async function lireAchat(ref) {
  const [[a]] = await pool.execute(
    `SELECT sp.payment_id, sp.public_ref, sp.checkout_url, sp.last_check_at,
            p.status, p.provider, p.provider_ref, p.failure_code, p.amount, p.currency,
            p.created_at, p.confirmed_at,
            pl.code AS plan_code, pl.name_i18n, pl.duration_months,
            u.nom, per.ends_at
       FROM site_purchase sp
       JOIN payment p ON p.id = sp.payment_id
       LEFT JOIN plan pl ON pl.id = p.plan_id
       LEFT JOIN users u ON u.alanyaID = p.alanyaID
       LEFT JOIN subscription_period per ON per.payment_id = p.id
      WHERE sp.public_ref = ?`,
    [ref],
  );
  return a || null;
}

const enAttente = (a) => [P.CREATED, P.PENDING].includes(Number(a.status));

/**
 * Le fournisseur tarde à notifier : la page de retour, qui demande le statut
 * toutes les quelques secondes, le lui demande aussi — une fois toutes les
 * 15 s au plus, quel que soit le nombre de pages ouvertes.
 */
async function controlerSiBesoin(a, now) {
  if (!enAttente(a) || now - new Date(a.created_at) < CONTROLE_APRES_MS) return false;
  const provider = providers.get(a.provider);
  if (!provider?.confirmsByStatus || !a.provider_ref) return false;
  const [r] = await pool.execute(
    `UPDATE site_purchase SET last_check_at = ?
      WHERE payment_id = ? AND (last_check_at IS NULL OR last_check_at < ?)`,
    [now, a.payment_id, new Date(now.getTime() - CONTROLE_MS)],
  );
  if (r.affectedRows !== 1) return false;
  try {
    const s = await confirmByStatus({ id: a.payment_id, provider_ref: a.provider_ref, status: a.status }, provider, now);
    return s.changed;
  } catch (err) {
    console.error(`[achat] statut de ${a.public_ref} :`, err.message);
    return false;
  }
}

/** GET /api/site/achats/:ref : ce que la page de retour affiche. */
async function statutAchat(ref, now = new Date()) {
  if (!referenceValide(ref)) throw new SiteError('ACHAT_INTROUVABLE', 404, 'Achat introuvable');
  let a = await lireAchat(ref);
  if (!a) throw new SiteError('ACHAT_INTROUVABLE', 404, 'Achat introuvable');
  if (await controlerSiBesoin(a, now)) a = await lireAchat(ref);
  const statut = statutPublic(a.status);
  return {
    ref: a.public_ref,
    statut,
    offre: { code: a.plan_code, nom: nomOffre({ code: a.plan_code, name_i18n: a.name_i18n }), dureeMois: Number(a.duration_months) },
    montant: Number(a.amount),
    devise: a.currency,
    beneficiaire: masquerNom(a.nom),
    jusquau: statut === 'reussi' && a.ends_at ? new Date(a.ends_at).toISOString() : null,
    motif: statut === 'echoue' || statut === 'expire' ? motifPublic(a.failure_code) : null,
    // Pour reprendre un paiement interrompu, tant qu'il est en attente.
    reprendre: statut === 'en_attente' ? a.checkout_url : null,
    creeLe: new Date(a.created_at).toISOString(),
  };
}

/** /api/site/achats/:ref/retour : où renvoyer l'acheteur qui revient du fournisseur. */
const adresseRetour = (ref) => pageRetour(ref);

// ── Faux paiement du simulateur (développement, comptes testeurs) ────────

const echapper = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

async function achatSimule(ref) {
  if (!referenceValide(ref)) return null;
  const a = await lireAchat(ref);
  return a && a.provider === simulated.name ? a : null;
}

/** La fausse page de paiement : on y choisit la réponse de « l'opérateur ». */
async function pageSimulateur(ref) {
  const a = await achatSimule(ref);
  if (!a) throw new SiteError('ACHAT_INTROUVABLE', 404, 'Achat introuvable');
  const offre = `${nomOffre({ code: a.plan_code, name_i18n: a.name_i18n })} — ${Number(a.amount).toLocaleString('fr-FR')} ${a.currency}`;
  const boutons = enAttente(a)
    ? [
      ['succes', 'Payer (succès)'],
      ['solde', 'Solde insuffisant'],
      ['refus', 'Refuser sur le téléphone'],
      ['silence', 'Ne pas répondre'],
    ].map(([v, t]) => `<button name="issue" value="${v}">${t}</button>`).join('\n      ')
    : `<p>Ce paiement est déjà « ${echapper(statutPublic(a.status))} ».</p>`;
  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Paiement simulé — AlanyaBox</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 30rem; margin: 3rem auto; padding: 0 1rem; color: #1f2937; }
    .bandeau { background: #fef3c7; border: 1px solid #f59e0b; padding: .75rem 1rem; border-radius: .5rem; }
    form { display: grid; gap: .5rem; margin-top: 1.5rem; }
    button { font: inherit; padding: .75rem; border-radius: .5rem; border: 1px solid #9ca3af; background: #fff; cursor: pointer; }
    button[value="succes"] { background: #065f46; color: #fff; border-color: #065f46; }
  </style>
</head>
<body>
  <p class="bandeau">Simulateur : aucun argent n'est débité. Cette page remplace celle de CinetPay.</p>
  <h1>Paiement simulé</h1>
  <p>${echapper(offre)}<br>Pour ${echapper(masquerNom(a.nom) || 'ce compte')}<br>Référence ${echapper(a.public_ref)}</p>
  <form method="post">
      ${boutons}
  </form>
</body>
</html>`;
}

/**
 * La réponse choisie : elle part par la file de jobs, puis par le chemin du
 * webhook. L'acheteur est renvoyé vers la page de retour.
 */
async function repondreSimulateur(ref, issue) {
  const a = await achatSimule(ref);
  if (!a) throw new SiteError('ACHAT_INTROUVABLE', 404, 'Achat introuvable');
  if (enAttente(a) && a.provider_ref && issue !== 'silence') {
    if (!simulated.ANSWERS[issue]) throw new SiteError('ACHAT_ISSUE_INVALIDE', 400, 'Réponse inconnue');
    await simulated.answer(a.provider_ref, issue);
  }
  return adresseRetour(ref);
}

module.exports = {
  beneficiaire,
  creerAchat,
  statutAchat,
  adresseRetour,
  pageSimulateur,
  repondreSimulateur,
  fournisseur,
};
