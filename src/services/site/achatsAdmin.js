/**
 * Les achats faits sur alanyabox.com, vus du back-office (page « Achats ») :
 * la liste filtrée, la fiche d'un achat, et une nouvelle demande d'issue au
 * fournisseur pour un paiement resté sans réponse.
 *
 * Rien ne s'écrit ici, sinon par la contre-vérification existante
 * (paymentService.confirmByStatus), celle qu'emploient déjà la page de retour
 * du site et le balayage des paiements en attente : seul le fournisseur
 * tranche, jamais l'administrateur.
 *
 * Les règles (filtres, masques, ce qui sort du journal du fournisseur) sont
 * dans achatsAdminRegles.js.
 */

const pool = require('../../config/db');
const providers = require('../payments/providers');
const cinetpay = require('../payments/providers/cinetpay');
const { confirmByStatus, PENDING_TTL_MS } = require('../payments/paymentService');
const { lireReglages } = require('./reglages');
const { GARDE_ADRESSE_MOIS } = require('./recuAchat');
const {
  referenceValide, statutPublic, fournisseurSite, achatPossible, argentReelSite,
} = require('./achatRegles');
const { SiteError } = require('./erreurs');
const R = require('./achatsAdminRegles');

const COLONNES = `sp.payment_id, sp.public_ref, sp.created_at,
       p.status, p.provider, p.amount, p.currency, p.failure_code, p.confirmed_at, p.alanyaID,
       pl.code AS plan_code, pl.name_i18n, pl.duration_months,
       u.nom, u.alanyaPhone`;

const SOURCE = `FROM site_purchase sp
       JOIN payment p ON p.id = sp.payment_id
       LEFT JOIN plan pl ON pl.id = p.plan_id
       LEFT JOIN users u ON u.alanyaID = p.alanyaID`;

const introuvable = () => new SiteError('ACHAT_INTROUVABLE', 404, 'Achat introuvable');

/**
 * L'achat est-il ouvert sur le site, et peut-il encaisser ? Ce que la page dit
 * en tête, achats ou pas — les mêmes règles que le site (achatRegles).
 */
async function etatAchat(env = process.env) {
  const reglages = await lireReglages();
  const argentReel = argentReelSite(cinetpay, env);
  return {
    ouvert: Boolean(reglages.achat_ouvert),
    fournisseur: fournisseurSite(env),
    argentReel,
    possible: achatPossible({ argentReel }, env),
  };
}

/**
 * GET /admin/site/achats : une page d'achats, les plus récents d'abord, le
 * décompte par statut et l'état de l'achat sur le site.
 */
async function listerAchats(query = {}) {
  const f = R.lireFiltres(query);
  const filtre = R.clauseFiltres(f);
  const sansStatut = R.clauseFiltres(f, { sansStatut: true });
  const [[achats], [[compte]], [parStatut], etat] = await Promise.all([
    pool.execute(
      `SELECT ${COLONNES} ${SOURCE} ${filtre.sql}
        ORDER BY sp.payment_id DESC
        LIMIT ${f.parPage} OFFSET ${(f.page - 1) * f.parPage}`,
      filtre.params,
    ),
    pool.execute(`SELECT COUNT(*) AS n ${SOURCE} ${filtre.sql}`, filtre.params),
    pool.execute(
      `SELECT p.status, COUNT(*) AS n, SUM(p.amount) AS montant, MIN(p.currency) AS devise
         ${SOURCE} ${sansStatut.sql} GROUP BY p.status`,
      sansStatut.params,
    ),
    etatAchat(),
  ]);
  return {
    achats: achats.map(R.ligneAchat),
    total: Number(compte.n),
    page: f.page,
    parPage: f.parPage,
    resume: R.resumer(parStatut),
    etat,
  };
}

async function lireLigne(ref) {
  const [[a]] = await pool.execute(
    `SELECT ${COLONNES},
            sp.receipt_email, sp.receipt_sent_at, sp.provider_txn, sp.last_check_at,
            p.provider_ref, p.created_at AS paiement_cree_le,
            per.starts_at, per.ends_at
       ${SOURCE}
       LEFT JOIN subscription_period per ON per.payment_id = p.id
      WHERE sp.public_ref = ?`,
    [ref],
  );
  return a || null;
}

async function fiche(a) {
  const [evenements] = await pool.execute(
    `SELECT id, event_type, signature_ok, payload, received_at
       FROM payment_event WHERE payment_id = ? ORDER BY id`,
    [a.payment_id],
  );
  return R.ficheAchat(a, {
    evenements,
    ttlMs: PENDING_TTL_MS,
    raison: R.raisonNonVerifiable(a, providers.get(a.provider)),
    gardeAdresseMois: GARDE_ADRESSE_MOIS,
  });
}

/** GET /admin/site/achats/:ref : la fiche d'un achat. */
async function lireAchatAdmin(ref) {
  if (!referenceValide(ref)) throw introuvable();
  const a = await lireLigne(ref);
  if (!a) throw introuvable();
  return fiche(a);
}

/**
 * POST /admin/site/achats/:ref/verifier : redemande l'issue au fournisseur.
 *
 * C'est `confirmByStatus`, sans rien d'autre : une réponse tranchée règle le
 * paiement par settlePayment (période accordée, reçu, notification) et va au
 * journal des événements ; une attente ne change rien. Rejouable sans effet.
 *
 * @returns {Promise<{ achat: object, verification: { avant: string, apres: string, change: boolean } }>}
 */
async function verifierAchatAdmin(ref, now = new Date()) {
  if (!referenceValide(ref)) throw introuvable();
  const a = await lireLigne(ref);
  if (!a) throw introuvable();
  const provider = providers.get(a.provider);
  const raison = R.raisonNonVerifiable(a, provider);
  if (raison) throw new SiteError('ACHAT_NON_VERIFIABLE', 409, raison);
  let r;
  try {
    r = await confirmByStatus({ id: a.payment_id, provider_ref: a.provider_ref, status: a.status }, provider, now);
  } catch (err) {
    console.error(`[admin/achats] statut de ${ref} :`, err.message);
    throw new SiteError('ACHAT_FOURNISSEUR_MUET', 502, 'Le fournisseur n\'a pas répondu : réessayez dans un moment');
  }
  const apres = await lireLigne(ref);
  const achat = await fiche(apres);
  return {
    achat,
    verification: { avant: statutPublic(a.status), apres: achat.statut, change: Boolean(r.changed) },
  };
}

module.exports = {
  etatAchat,
  listerAchats,
  lireAchatAdmin,
  verifierAchatAdmin,
};
