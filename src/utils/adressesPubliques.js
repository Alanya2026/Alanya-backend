/**
 * Adresses publiques d'AlanyaBox (lot 7, 31/12/2026).
 *
 * - Le site (SITE_PUBLIC_URL, https://alanyabox.com par défaut) : pages, feuille
 *   de style, images. C'est aussi lui qui sert les pages des liens partagés,
 *   par son relais nginx vers ce backend (serveur BD, alanyabox-site.conf).
 * - L'hôte des liens partagés (QR_BASE_URL, le site par défaut) : invitations de
 *   groupe (`/g/`) et codes QR (`/q/c/`, `/q/u/`, `/q/l/`). Les liens de packs de
 *   stickers (`/s/`) sont fabriqués par l'application, sur le même hôte.
 *
 * Une valeur mal formée, avec identifiants ou non https retombe sur le défaut,
 * avec un avertissement : un lien cassé partirait dans des QR et des messages
 * qu'on ne peut plus corriger. Le http n'est admis que pour le poste de
 * développement (localhost).
 *
 * Les liens déjà partagés sur l'ancien domaine (www.alanya237.com/g/…) restent
 * valables : `redirigerAncienHote` les renvoie (301) vers le même chemin sur
 * l'hôte des liens. Seulement les pages de liens : les fichiers .well-known
 * de www restent servis sur place pour les applications déjà installées.
 */

const DEFAUT = 'https://alanyabox.com';

// Anciens noms publics, relayés vers ce backend par l'ancien VPS.
const ANCIENS_HOTES = Object.freeze(['www.alanya237.com', 'alanya237.com']);

const LOCAUX = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Origine (`https://hôte[:port]`, sans chemin ni barre finale) de `valeur`,
 * ou `defaut` si elle est vide ou refusée. `avertir(message)` est appelé
 * pour une valeur posée mais refusée.
 */
function origine(valeur, defaut, { nom = 'adresse', avertir = () => {} } = {}) {
  const brut = String(valeur ?? '').trim();
  if (!brut) return defaut;
  let u = null;
  try {
    u = new URL(brut);
  } catch {
    u = null;
  }
  const admise = u && u.hostname && !u.username && !u.password
    && (u.protocol === 'https:' || (u.protocol === 'http:' && LOCAUX.has(u.hostname)));
  if (!admise) {
    avertir(`[adresses] ${nom} refusée (https://hôte attendu), défaut ${defaut} : ${brut}`);
    return defaut;
  }
  return u.origin;
}

/** `{ site, liens }` lus dans `env`. Sans QR_BASE_URL, les liens vont sur le site. */
function lireAdresses(env = process.env, avertir = () => {}) {
  const site = origine(env.SITE_PUBLIC_URL, DEFAUT, { nom: 'SITE_PUBLIC_URL', avertir });
  const liens = origine(env.QR_BASE_URL, site, { nom: 'QR_BASE_URL', avertir });
  return { site, liens };
}

const { site: SITE_URL, liens: LIENS_URL } = lireAdresses(process.env, (m) => console.warn(m));

/** Nom d'hôte demandé (en-tête Host posé par nginx), en minuscules, sans port. */
function hoteDemande(req) {
  const brut = String((req && (req.get ? req.get('host') : req.headers?.host)) || '').trim().toLowerCase();
  if (brut.startsWith('[')) return brut.slice(0, brut.indexOf(']') + 1);
  return brut.split(':')[0];
}

/**
 * Adresse vers laquelle renvoyer une page de lien demandée sur un ancien nom,
 * ou null. Jamais de boucle : si l'hôte des liens est lui-même un ancien nom
 * (retour arrière par QR_BASE_URL), rien n'est redirigé.
 */
function adresseRedirection(req, liens = LIENS_URL) {
  const hote = hoteDemande(req);
  if (!ANCIENS_HOTES.includes(hote) || hote === new URL(liens).hostname) return null;
  const cible = new URL(String(req.originalUrl || req.url || '/'), liens);
  return cible.origin === liens ? cible.href : null;
}

/** Middleware des pages de liens (`/g/`, `/s/`, `/q/c/`, `/q/u/`). */
function redirigerAncienHote(req, res, next) {
  const cible = adresseRedirection(req);
  if (!cible) return next();
  // Ni cache ni référent : l'adresse porte le jeton, et un retour arrière
  // doit se voir tout de suite.
  return res
    .set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
    .redirect(301, cible);
}

module.exports = {
  DEFAUT,
  ANCIENS_HOTES,
  SITE_URL,
  LIENS_URL,
  origine,
  lireAdresses,
  hoteDemande,
  adresseRedirection,
  redirigerAncienHote,
};
