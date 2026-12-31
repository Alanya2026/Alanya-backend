/**
 * Règles pures de l'achat sur alanyabox.com : aucune base, aucun réseau.
 *
 * Testées par achatRegles.test.js. Le service (achatSite.js) ne fait
 * qu'appliquer ces fonctions.
 */

const crypto = require('crypto');
const { PAYMENT_STATUS: P } = require('../../constants/billing');

/** Base 32 de Crockford : ni I, ni L, ni O, ni U — rien qui se confonde à la lecture. */
const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const REF_PREFIXE = 'AB';
const REF_LONGUEUR = 20;
const REF = /^AB[0-9A-HJKMNP-TV-Z]{18}$/;

/**
 * Référence d'un achat : « AB » et 18 symboles tirés au hasard (90 bits).
 * Elle est dans l'adresse de la page de retour : elle ne doit pas se deviner.
 * 20 caractères, lettres et chiffres seulement : CinetPay en accepte 30.
 */
function nouvelleReference(octets = crypto.randomBytes(12)) {
  let bits = 0;
  let valeur = 0;
  let sortie = '';
  for (const o of octets) {
    valeur = (valeur << 8) | o;
    bits += 8;
    while (bits >= 5) {
      sortie += B32[(valeur >>> (bits - 5)) & 31];
      bits -= 5;
    }
    valeur &= (1 << bits) - 1;
  }
  return (REF_PREFIXE + sortie).slice(0, REF_LONGUEUR);
}

const referenceValide = (ref) => typeof ref === 'string' && REF.test(ref);

/**
 * Les formes sous lesquelles chercher l'ID AlanyaBox saisi, la forme exacte
 * d'abord.
 *
 * Comme à la connexion, seuls les chiffres comptent (« 12 34 56 78 »). Un
 * ancien ID de 5 à 7 chiffres s'affiche complété de zéros (« 00 12 34 56 »
 * pour 123456, utils/alanyaPhone.formatDisplay) : la forme sans ces zéros est
 * essayée ensuite.
 *
 * @returns {string[]} vide si la saisie ne peut pas être un ID
 */
function idCandidats(saisie) {
  const chiffres = String(saisie ?? '').replace(/\D/g, '');
  if (!/^\d{3,13}$/.test(chiffres)) return [];
  const out = [chiffres];
  if (chiffres.length === 8) {
    for (const k of [7, 6, 5]) {
      const zeros = 8 - k;
      if (chiffres.startsWith('0'.repeat(zeros))) out.push(chiffres.slice(zeros));
    }
  }
  return [...new Set(out)];
}

/** Les premières lettres d'un mot, puis « *** ». */
function masquerMot(mot, garder) {
  return `${Array.from(mot).slice(0, garder).join('')}***`;
}

/**
 * Le nom montré à qui saisit un ID : de quoi reconnaître un proche, pas de
 * quoi apprendre le nom d'un inconnu. « Chris Manuel » → « Ch*** M***. » ;
 * les mots du milieu ne paraissent pas.
 *
 * @returns {string|null}
 */
function masquerNom(nom) {
  const mots = String(nom ?? '').trim().split(/\s+/).filter(Boolean);
  if (!mots.length) return null;
  const premier = mots[0];
  const tete = masquerMot(premier, Array.from(premier).length > 3 ? 2 : 1);
  if (mots.length === 1) return tete;
  return `${tete} ${masquerMot(mots[mots.length - 1], 1)}.`;
}

const EMAIL = /^[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[a-z]{2,}$/i;

/**
 * Adresse du reçu : facultative.
 * @returns {{ ok: true, email: string|null } | { ok: false }}
 */
function emailRecu(saisie) {
  if (saisie === undefined || saisie === null) return { ok: true, email: null };
  if (typeof saisie !== 'string') return { ok: false };
  const t = saisie.trim().toLowerCase();
  if (!t) return { ok: true, email: null };
  if (t.length > 254 || !EMAIL.test(t)) return { ok: false };
  return { ok: true, email: t };
}

const STATUT_PUBLIC = Object.freeze({
  [P.CREATED]: 'en_attente',
  [P.PENDING]: 'en_attente',
  [P.SUCCEEDED]: 'reussi',
  [P.FAILED]: 'echoue',
  [P.EXPIRED]: 'expire',
  [P.REFUNDED]: 'rembourse',
});

const statutPublic = (status) => STATUT_PUBLIC[Number(status)] || 'en_attente';

const MOTIFS = Object.freeze({
  INSUFFICIENT_FUNDS: 'Solde insuffisant : rien n\'a été débité.',
  USER_DECLINED: 'Le paiement a été refusé sur le téléphone.',
  TIMEOUT: 'Aucune confirmation n\'est arrivée à temps.',
  PROVIDER_ERROR: 'Le service de paiement n\'a pas répondu.',
});

/** La phrase montrée à l'acheteur pour un paiement qui n'a pas abouti. */
const motifPublic = (failureCode) => MOTIFS[failureCode] || 'Le paiement n\'a pas abouti.';

/**
 * Le fournisseur des achats du site : CinetPay dès que ses clés sont posées,
 * le simulateur sinon. Indépendant de PAYMENT_PROVIDER, qui sert aux achats
 * faits dans l'application.
 */
function fournisseurSite(env = process.env) {
  return String(env.CINETPAY_API_KEY || '').trim() && String(env.CINETPAY_API_PASSWORD || '').trim()
    ? 'cinetpay'
    : 'simulated';
}

/**
 * Ce qui empêche un achat, ou null.
 *
 * - Achat fermé (réglage du site) : seuls les comptes testeurs achètent.
 * - En production, un achat doit encaisser de l'argent réel : ni le
 *   simulateur, ni les clés de test de CinetPay ne le font, et l'un comme
 *   l'autre confirmerait un abonnement sans paiement. Ils ne servent alors
 *   qu'aux comptes testeurs — même achat ouvert.
 *
 * @param {object} p
 * @param {boolean} p.ouvert     réglage `achat_ouvert`
 * @param {boolean} p.testeur    le compte bénéficiaire est-il testeur (BILLING_TEST_USERS)
 * @param {boolean} p.argentReel le fournisseur encaisse-t-il vraiment
 * @returns {null|'ACHAT_FERME'|'ACHAT_INDISPONIBLE'}
 */
function refusAchat({ ouvert, testeur, argentReel }, env = process.env) {
  if (testeur) return null;
  if (!ouvert) return 'ACHAT_FERME';
  if (!achatPossible({ argentReel }, env)) return 'ACHAT_INDISPONIBLE';
  return null;
}

/** Le fournisseur peut-il vendre à tous ? En production, seulement s'il encaisse vraiment. */
function achatPossible({ argentReel }, env = process.env) {
  return env.NODE_ENV !== 'production' || Boolean(argentReel);
}

/** Le fournisseur des achats du site encaisse-t-il de l'argent réel (clés de production) ? */
function argentReelSite(cinetpay, env = process.env) {
  return fournisseurSite(env) === cinetpay.name && cinetpay.isLive(env);
}

/** Adresse publique du site, sans barre finale. */
function siteUrl(env = process.env) {
  return String(env.SITE_PUBLIC_URL || 'https://alanyabox.com').trim().replace(/\/+$/, '');
}

/**
 * Les adresses données au fournisseur pour un achat. Toutes passent par le
 * site : son nginx relaie `/api/` vers le backend (lot 6).
 *
 * Le retour arrive sur l'API et non sur la page : un fournisseur peut y
 * revenir en POST, qu'un site statique refuse (405).
 */
function adressesAchat(ref, fournisseur, env = process.env) {
  const base = siteUrl(env);
  return {
    retour: `${base}/api/site/achats/${ref}/retour`,
    notification: `${base}/api/payments/webhook/${fournisseur}`,
    page: pageRetour(ref, env),
    simulateur: `${base}/api/site/simulateur/${ref}`,
  };
}

/** La page du site qui suit un achat ; sans référence valable, la page seule. */
function pageRetour(ref, env = process.env) {
  return referenceValide(ref) ? `${siteUrl(env)}/paiement?ref=${ref}` : `${siteUrl(env)}/paiement`;
}

module.exports = {
  REF,
  nouvelleReference,
  referenceValide,
  idCandidats,
  masquerNom,
  emailRecu,
  statutPublic,
  motifPublic,
  fournisseurSite,
  refusAchat,
  achatPossible,
  argentReelSite,
  siteUrl,
  adressesAchat,
  pageRetour,
};
