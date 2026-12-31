/**
 * CinetPay — API v1 (production api.cinetpay.co, bac à sable api.cinetpay.net).
 *
 * Écrit le 31/12/2026 d'après les SDK officiels (github.com/cinetpay :
 * cinetpay-python, cinetpay-js), sans clés : à éprouver dans le bac à sable dès
 * que le compte existe. Les clés `sk_test_…` visent le bac à sable, les clés
 * `sk_live_…` la production ; CINETPAY_BASE_URL force une adresse.
 *
 * Le parcours :
 *  1. `initiate` crée le paiement (POST /v1/payment) et rend la page de
 *     paiement de CinetPay, où l'acheteur choisit Orange Money ou MTN MoMo et
 *     tape son numéro. CinetPay rend aussi un `notify_token`, gardé dans
 *     `payment.provider_token`.
 *  2. CinetPay notifie le serveur (POST notify_url) avec ce jeton. La
 *     notification n'est qu'un signal : jeton vérifié, l'issue se lit par
 *     l'appel de statut (GET /v1/payment/{référence}) — `confirmsByStatus`.
 *  3. Si la notification se perd, la réconciliation et la page de retour
 *     demandent le statut d'elles-mêmes.
 *
 * Aucun secret dans les journaux : ni clé, ni mot de passe, ni jeton.
 */

const crypto = require('crypto');

const name = 'cinetpay';
// Rien depuis l'application : CinetPay ne sert qu'aux achats du site, par sa
// page de paiement. `preparePayment` refuse donc tout moyen de paiement.
const channels = [];
const confirmsByStatus = true;

const LIVE = 'https://api.cinetpay.co';
const SANDBOX = 'https://api.cinetpay.net';
const DELAI_MS = 10_000;
/** Le jeton vaut 24 h ; les SDK le gardent 23 h. */
const JETON_MS = 23 * 3600_000;
const MONTANT_MIN = 100;
const MONTANT_MAX = 2_500_000;
const URL_MAX = 120;
const REF_MAX = 30;

let fetchImpl = (...a) => fetch(...a);
let jeton = null;
let connexionEnCours = null;

function config(env = process.env) {
  const apiKey = String(env.CINETPAY_API_KEY || '').trim();
  const apiPassword = String(env.CINETPAY_API_PASSWORD || '').trim();
  const baseUrl = String(env.CINETPAY_BASE_URL || (apiKey.startsWith('sk_live_') ? LIVE : SANDBOX))
    .trim().replace(/\/+$/, '');
  return { apiKey, apiPassword, baseUrl };
}

const isConfigured = (env = process.env) => {
  const c = config(env);
  return Boolean(c.apiKey && c.apiPassword);
};

/** Encaisse-t-il de l'argent réel : clé de production ET adresse de production. */
function isLive(env = process.env) {
  const c = config(env);
  return isConfigured(env) && c.apiKey.startsWith('sk_live_') && c.baseUrl === LIVE;
}

async function appel(methode, chemin, corps, { bearer = null, env = process.env } = {}) {
  const { baseUrl } = config(env);
  const headers = { Accept: 'application/json' };
  if (corps !== undefined) headers['Content-Type'] = 'application/json';
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  const res = await fetchImpl(`${baseUrl}${chemin}`, {
    method: methode,
    headers,
    body: corps === undefined ? undefined : JSON.stringify(corps),
    signal: AbortSignal.timeout(DELAI_MS),
  });
  const texte = await res.text();
  let data;
  try {
    data = texte ? JSON.parse(texte) : {};
  } catch {
    data = { illisible: true };
  }
  return { http: res.status, data: data && typeof data === 'object' ? data : {} };
}

async function connexion(env) {
  const { apiKey, apiPassword } = config(env);
  const { http, data } = await appel('POST', '/v1/oauth/login', { api_key: apiKey, api_password: apiPassword }, { env });
  if (http >= 400 || typeof data.access_token !== 'string' || !data.access_token) {
    throw new Error(`CinetPay : connexion refusée (HTTP ${http}, code ${data.code ?? '?'})`);
  }
  const annonce = Number(data.expires_in) > 0 ? Number(data.expires_in) * 1000 - 3600_000 : JETON_MS;
  jeton = { valeur: data.access_token, cle: apiKey, expire: Date.now() + Math.max(60_000, Math.min(annonce, JETON_MS)) };
  return jeton.valeur;
}

async function jetonValide(env, { neuf = false } = {}) {
  const { apiKey } = config(env);
  if (!neuf && jeton && jeton.cle === apiKey && jeton.expire > Date.now()) return jeton.valeur;
  // Deux appels simultanés ne se connectent qu'une fois.
  if (!connexionEnCours) {
    connexionEnCours = connexion(env).finally(() => { connexionEnCours = null; });
  }
  return connexionEnCours;
}

const jetonRefuse = (http, data) => http === 401
  || Number(data.code) === 1003
  || ['EXPIRED_TOKEN', 'INVALID_TOKEN'].includes(String(data.status || '').toUpperCase());

/** Un appel authentifié ; un jeton expiré est renouvelé une fois. */
async function appelAuthentifie(methode, chemin, corps, env = process.env) {
  if (!isConfigured(env)) throw new Error('CinetPay : CINETPAY_API_KEY et CINETPAY_API_PASSWORD manquent');
  let r = await appel(methode, chemin, corps, { bearer: await jetonValide(env), env });
  if (jetonRefuse(r.http, r.data)) {
    jeton = null;
    r = await appel(methode, chemin, corps, { bearer: await jetonValide(env, { neuf: true }), env });
  }
  return r;
}

function pageDePaiement(url) {
  let u;
  try {
    u = new URL(String(url));
  } catch {
    return null;
  }
  return u.protocol === 'https:' && /(^|\.)cinetpay\.(co|net|com)$/i.test(u.hostname) ? u.toString() : null;
}

/**
 * Crée le paiement chez CinetPay. Seulement pour un achat du site (`checkout`) :
 * CinetPay demande lui-même le numéro, sur sa page.
 *
 * @param {object} p
 * @param {number} p.amount
 * @param {string} p.currency
 * @param {{ reference: string, description: string, email: string,
 *           successUrl: string, failedUrl: string, notifyUrl: string }} p.checkout
 */
async function initiate({ amount, currency, checkout }, env = process.env) {
  if (!checkout) throw new Error('CinetPay : seulement pour un achat par la page de paiement');
  if (!Number.isInteger(amount) || amount < MONTANT_MIN || amount > MONTANT_MAX) {
    throw new Error(`CinetPay : montant hors limites (${amount})`);
  }
  if (!checkout.reference || checkout.reference.length > REF_MAX) throw new Error('CinetPay : référence invalide');
  for (const u of [checkout.successUrl, checkout.failedUrl, checkout.notifyUrl]) {
    if (!u || String(u).length > URL_MAX) throw new Error(`CinetPay : adresse absente ou de plus de ${URL_MAX} caractères`);
  }
  const { http, data } = await appelAuthentifie('POST', '/v1/payment', {
    currency,
    merchant_transaction_id: checkout.reference,
    amount,
    lang: 'fr',
    designation: String(checkout.description || 'AlanyaBox').slice(0, 100),
    client_email: checkout.email,
    client_first_name: 'Client',
    client_last_name: 'AlanyaBox',
    success_url: checkout.successUrl,
    failed_url: checkout.failedUrl,
    notify_url: checkout.notifyUrl,
    channel: 'PUSH',
  }, env);
  const url = pageDePaiement(data.payment_url);
  if (http >= 400 || !url) {
    throw new Error(`CinetPay : paiement non créé (HTTP ${http}, code ${data.code ?? '?'}, ${String(data.status || '').slice(0, 40)})`);
  }
  return {
    providerRef: checkout.reference,
    status: 'pending',
    nextAction: { type: 'redirect', url },
    notifyToken: typeof data.notify_token === 'string' && data.notify_token ? data.notify_token : null,
    providerTxn: data.transaction_id ? String(data.transaction_id).slice(0, 120) : null,
  };
}

/**
 * Ce que dit une réponse de statut. Le libellé (`status`) fait foi ; le code
 * numérique ne sert qu'à défaut de libellé. Tout ce qui n'est ni un succès ni
 * un échec reste en attente : la réconciliation fera expirer le paiement.
 */
function lireStatut(data, providerRef) {
  const ref = data.merchant_transaction_id;
  if (ref && String(ref) !== String(providerRef)) return { outcome: 'pending', eventType: 'REFERENCE_DIFFERENTE' };
  const statut = String(data.status || '').toUpperCase();
  const code = Number(data.code);
  const nom = statut || ({ 100: 'SUCCESS', 2005: 'INSUFFICIENT_BALANCE', 2010: 'FAILED' }[code] ?? '');
  if (nom === 'SUCCESS') return { outcome: 'succeeded', eventType: 'SUCCESS' };
  if (nom === 'INSUFFICIENT_BALANCE') return { outcome: 'failed', failureCode: 'INSUFFICIENT_FUNDS', eventType: nom };
  if (nom === 'FAILED') return { outcome: 'failed', failureCode: 'PROVIDER_FAILED', eventType: nom };
  return { outcome: 'pending', eventType: (nom || String(data.code ?? 'INCONNU')).slice(0, 30) };
}

async function fetchStatus(providerRef, env = process.env) {
  const { http, data } = await appelAuthentifie('GET', `/v1/payment/${encodeURIComponent(providerRef)}`, undefined, env);
  if (http >= 400 && http !== 404) {
    throw new Error(`CinetPay : statut illisible (HTTP ${http}, code ${data.code ?? '?'})`);
  }
  // Une référence inconnue de CinetPay : le paiement n'a jamais été créé chez
  // lui, il expirera chez nous.
  const lu = http === 404 ? { outcome: 'pending', eventType: 'INCONNU' } : lireStatut(data, providerRef);
  return {
    ...lu,
    raw: {
      code: data.code ?? null,
      status: data.status ?? null,
      merchant_transaction_id: data.merchant_transaction_id ?? null,
      transaction_id: data.transaction_id ?? null,
      payeur: data.user?.phone_number ?? null,
    },
  };
}

/**
 * La notification : JSON d'après les SDK ; un formulaire est lu aussi. Le
 * jeton ne va pas au journal.
 */
function parseWebhook({ headers, rawBody }) {
  const texte = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody ?? '');
  const corps = /application\/x-www-form-urlencoded/i.test(String(headers?.['content-type'] || ''))
    ? Object.fromEntries(new URLSearchParams(texte))
    : JSON.parse(texte);
  const ref = corps.merchant_transaction_id ?? corps.merchantTransactionId ?? null;
  const notifyToken = corps.notify_token ?? corps.notifyToken ?? null;
  const { notify_token: _a, notifyToken: _b, ...visible } = corps;
  return {
    signatureOk: false,
    providerRef: ref ? String(ref) : null,
    notifyToken: notifyToken ? String(notifyToken) : null,
    eventType: 'notification',
    raw: { ...visible, notify_token: notifyToken ? '***' : null },
  };
}

/**
 * Le jeton de la notification contre celui remis à la création.
 * @returns {boolean|null} null s'il n'y a rien à comparer (paiement inconnu,
 *   ou création sans jeton) : l'appel de statut tranchera seul.
 */
function verifyNotification(parsed, payment) {
  if (!payment || !payment.provider_token) return null;
  const attendu = Buffer.from(String(payment.provider_token));
  const recu = Buffer.from(String(parsed.notifyToken || ''));
  return attendu.length === recu.length && crypto.timingSafeEqual(attendu, recu);
}

/** Pour les tests : un faux réseau, et l'oubli du jeton. */
function _setFetch(fn) {
  fetchImpl = fn;
}
function _reset() {
  jeton = null;
  connexionEnCours = null;
  fetchImpl = (...a) => fetch(...a);
}

module.exports = {
  name,
  channels,
  confirmsByStatus,
  LIVE,
  SANDBOX,
  config,
  isConfigured,
  isLive,
  initiate,
  fetchStatus,
  lireStatut,
  parseWebhook,
  verifyNotification,
  _setFetch,
  _reset,
};
