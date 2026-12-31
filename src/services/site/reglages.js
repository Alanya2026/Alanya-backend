/**
 * Réglages du site alanyabox.com (table site_reglage).
 *
 * La liste des clés vit ici, pas en base : une clé inconnue est refusée, et
 * une clé absente de la table prend sa valeur par défaut. Chaque clé a un type
 * qui dit comment la lire et la vérifier.
 */

const pool = require('../../config/db');
const { SUPPORT } = require('../../controllers/legalController');
const { SiteError } = require('./erreurs');

const EMAIL = /^[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[a-z]{2,}$/i;

const REGLAGES = Object.freeze({
  support_email: {
    type: 'email',
    libelle: 'Adresse de support',
    aide: 'Affichée sur toutes les pages, dans les documents ({support}) et les liens « Nous écrire » ; '
      + 'aussi sur les pages légales et de téléchargement du serveur, et dans l\'application.',
    // Les pages du serveur la lisent ici (legalController.adresseSupport) ;
    // l'application, dans GET /api/site/contenu (reglages.supportEmail).
    defaut: () => SUPPORT,
  },
  achat_ouvert: {
    type: 'booleen',
    libelle: 'Achat ouvert sur le site',
    aide: 'Fermé : les boutons d\'achat sont désactivés et un message explique que l\'achat ouvre bientôt.',
    defaut: () => false,
  },
  lien_play: {
    type: 'url',
    libelle: 'Lien Google Play',
    aide: 'Vide tant que l\'application n\'est pas publiée sur Google Play.',
    defaut: () => '',
  },
  lien_app_store: {
    type: 'url',
    libelle: 'Lien App Store',
    aide: 'Vide tant que l\'application n\'est pas publiée sur l\'App Store.',
    defaut: () => '',
  },
});

/** Valeur stockée (texte) → valeur typée. */
function lire(cle, brut) {
  const r = REGLAGES[cle];
  if (brut === undefined || brut === null) return r.defaut();
  if (r.type === 'booleen') return brut === '1';
  return String(brut);
}

/** Valeur reçue → texte à stocker, ou SiteError. */
function normaliser(cle, valeur) {
  const r = REGLAGES[cle];
  if (!r) throw new SiteError('SITE_REGLAGE_INCONNU', 400, `Réglage inconnu : ${cle}`);
  if (r.type === 'booleen') {
    if (valeur === true || valeur === 1 || valeur === '1') return '1';
    if (valeur === false || valeur === 0 || valeur === '0') return '0';
    throw new SiteError('SITE_REGLAGE_INVALIDE', 400, `${r.libelle} : vrai ou faux attendu`, { cle });
  }
  const texte = typeof valeur === 'string' ? valeur.trim() : null;
  if (texte === null) throw new SiteError('SITE_REGLAGE_INVALIDE', 400, `${r.libelle} : texte attendu`, { cle });
  if (r.type === 'email') {
    if (texte.length > 254 || !EMAIL.test(texte)) {
      throw new SiteError('SITE_REGLAGE_INVALIDE', 400, `${r.libelle} : adresse e-mail invalide`, { cle });
    }
    return texte.toLowerCase();
  }
  // url : vide, ou une adresse https.
  if (texte === '') return '';
  let u;
  try {
    u = new URL(texte);
  } catch {
    u = null;
  }
  if (!u || u.protocol !== 'https:' || texte.length > 300 || /[\s<>"'`\\]/.test(texte)) {
    throw new SiteError('SITE_REGLAGE_INVALIDE', 400, `${r.libelle} : adresse https:// attendue`, { cle });
  }
  return texte;
}

/** Toutes les lignes de la table, par clé. */
async function lignes(executor = pool) {
  const [rows] = await executor.execute('SELECT cle, valeur, updated_by, updated_at FROM site_reglage');
  return new Map(rows.map((r) => [r.cle, r]));
}

/** Valeurs typées de toutes les clés connues. */
async function lireReglages(executor = pool) {
  const stockes = await lignes(executor);
  return Object.fromEntries(Object.keys(REGLAGES).map((cle) => [cle, lire(cle, stockes.get(cle)?.valeur)]));
}

/** Pour le back-office : valeur, défaut, et qui l'a changée. */
async function detailReglages() {
  const stockes = await lignes();
  return Object.entries(REGLAGES).map(([cle, r]) => {
    const l = stockes.get(cle);
    return {
      cle,
      type: r.type,
      libelle: r.libelle,
      aide: r.aide,
      valeur: lire(cle, l?.valeur),
      defaut: r.defaut(),
      modifiePar: l?.updated_by ?? null,
      modifieLe: l?.updated_at ?? null,
    };
  });
}

/**
 * Écrit plusieurs réglages d'un coup : tout est vérifié avant la première
 * écriture, pour qu'un réglage refusé n'en laisse pas d'autres à moitié faits.
 */
async function modifierReglages(patch, adminId) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length) {
    throw new SiteError('SITE_REGLAGE_INVALIDE', 400, 'Aucun réglage à modifier');
  }
  const valeurs = Object.entries(patch).map(([cle, v]) => [cle, normaliser(cle, v)]);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (const [cle, valeur] of valeurs) {
      await conn.execute(
        `INSERT INTO site_reglage (cle, valeur, updated_by) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE valeur = VALUES(valeur), updated_by = VALUES(updated_by)`,
        [cle, valeur, adminId ?? null],
      );
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  return detailReglages();
}

module.exports = {
  REGLAGES,
  EMAIL,
  lireReglages,
  detailReglages,
  modifierReglages,
  normaliser,
};
