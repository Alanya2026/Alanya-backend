/**
 * Version minimale de l'application (migration 127).
 *
 * L'application envoie son niveau — un entier qui ne monte qu'avec une
 * version qui l'exige, `kNiveauApp` côté Flutter — dans l'en-tête
 * `X-Alanya-Niveau` (ou `niveauApp` dans le corps, `niveau` pour la socket).
 * Les applications d'avant ce mécanisme n'envoient rien : niveau 0.
 *
 * Le contrôle se fait aux PORTES par où toute session passe — connexion,
 * inscription, réinitialisation, renouvellement du jeton, authentification de
 * la socket — et pas à chaque requête : une application arrêtée là ne garde
 * ni sa socket ni son jeton, et les appels natifs (réponse depuis une
 * notification, accusés) n'ont rien à envoyer de plus.
 *
 * Jamais bloquant par accident : réglage à 0, table ou colonne absente,
 * lecture en échec → personne n'est arrêté. Le Coffre-fort de bureau n'est
 * jamais concerné : il n'a pas de niveau, et pas de messagerie à protéger.
 */
const { getSecuritySettings } = require('./securitySettingsService');
const { canalDeRequete, lireCanal, estStore, lienStore } = require('../utils/canalApp');

const EN_TETE = 'x-alanya-niveau';
const CODE = 'APP_MISE_A_JOUR_REQUISE';
const MESSAGE = 'Mettez à jour AlanyaBox pour continuer';

/** Niveau déclaré par une valeur reçue ; 0 si absent ou illisible. */
function lireNiveau(valeur) {
  const n = Number.parseInt(String(valeur ?? ''), 10);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/** Niveau d'une requête HTTP : l'en-tête, sinon `niveauApp` du corps. */
function niveauDeRequete(req) {
  const enTete = req && req.headers ? req.headers[EN_TETE] : undefined;
  return lireNiveau(enTete ?? (req && req.body ? req.body.niveauApp : undefined));
}

/**
 * Refus à rendre, ou `null` si ce niveau passe.
 * @param {{ niveau: number, client?: string }} p
 * @returns {Promise<null|{ error: string, code: string, niveauMin: number, url: string|null }>}
 */
async function refusNiveau({ niveau, client, canal }) {
  if (client === 'coffre') return null;
  let reglages;
  try {
    reglages = await getSecuritySettings();
  } catch {
    return null;
  }
  const min = Number(reglages.app_niveau_min) || 0;
  if (min <= 0 || lireNiveau(niveau) >= min) return null;
  // Une version des stores se met à jour par son store, jamais par l'APK du site.
  const c = lireCanal(canal);
  const url = estStore(c) ? lienStore(c) : reglages.app_maj_url || null;
  return { error: MESSAGE, code: CODE, niveauMin: min, url };
}

/**
 * Pour une route HTTP : répond 426 et rend `true` si l'application est trop
 * ancienne. `client` : celui de la session (`coffre` passe toujours).
 */
async function bloquerSiTropAncienne(req, res, { client } = {}) {
  const refus = await refusNiveau({ niveau: niveauDeRequete(req), client, canal: canalDeRequete(req) });
  if (!refus) return false;
  res.status(426).json({ code: CODE, ...refus });
  return true;
}

module.exports = { EN_TETE, CODE, MESSAGE, lireNiveau, niveauDeRequete, refusNiveau, bloquerSiTropAncienne };
