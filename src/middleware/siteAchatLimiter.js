/**
 * Limites de l'achat sur alanyabox.com, sans session.
 *
 * Les navigateurs passent par le nginx du site (serveur BD), qui relaie
 * `/api/` vers le backend : vue d'ici, l'adresse de tout le monde serait
 * celle du relais. Le relais transmet donc l'adresse du visiteur
 * (X-Site-Client-IP), et prouve qu'il est le relais par un secret partagé
 * (X-Site-Relay = SITE_RELAY_SECRET, 32 caractères au moins). Sans ce secret,
 * ou s'il ne correspond pas, l'en-tête est ignoré : n'importe qui pourrait
 * l'écrire en appelant le backend en direct.
 *
 * L'ID AlanyaBox n'est pas un secret, mais la liste des comptes ne doit pas se
 * dresser en essayant les numéros : la recherche du bénéficiaire a un plafond
 * par visiteur, un plafond plus bas pour les ID inconnus, et un plafond
 * global.
 */

const crypto = require('crypto');
const net = require('net');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

const QUART = 15 * 60 * 1000;

function egal(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** L'adresse du visiteur, telle que la voit le relais du site s'il est authentifié. */
function adresseVisiteur(req, env = process.env) {
  const secret = String(env.SITE_RELAY_SECRET || '');
  const recu = req.get?.('x-site-relay');
  if (secret.length >= 32 && recu && egal(recu, secret)) {
    const ip = String(req.get('x-site-client-ip') || '').trim();
    if (net.isIP(ip)) return ip;
  }
  return req.ip ?? '';
}

const cleVisiteur = (prefixe) => (req) => `${prefixe}:${ipKeyGenerator(adresseVisiteur(req))}`;

const limite = ({ prefixe, windowMs, max, message, ...autres }) => rateLimit({
  windowMs,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: cleVisiteur(prefixe),
  message: { error: message, code: 'RATE_LIMITED' },
  ...autres,
});

const siteBeneficiaireLimiter = limite({
  prefixe: 'site-benef', windowMs: QUART, max: 30, message: 'Trop de recherches, patientez un instant',
});
// Seules les réponses d'erreur comptent : ID inconnu ou mal formé.
const siteBeneficiaireEchecLimiter = limite({
  prefixe: 'site-benef-echec', windowMs: QUART, max: 10, skipSuccessfulRequests: true,
  message: 'Trop d\'ID inconnus, patientez un instant',
});
// Tous visiteurs confondus : borne une recherche répartie sur beaucoup d'adresses.
const siteBeneficiaireGlobalLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: Number(process.env.SITE_BENEFICIAIRE_MAX_PAR_HEURE) || 600,
  standardHeaders: false,
  legacyHeaders: false,
  keyGenerator: () => 'site-benef-global',
  message: { error: 'Trop de recherches, réessayez plus tard', code: 'RATE_LIMITED' },
});
const siteAchatLimiter = limite({
  prefixe: 'site-achat', windowMs: QUART, max: 10, message: 'Trop d\'achats lancés, patientez un instant',
});
// Tous visiteurs confondus : chaque achat crée une transaction chez CinetPay.
const siteAchatGlobalLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: Number(process.env.SITE_ACHATS_MAX_PAR_HEURE) || 200,
  standardHeaders: false,
  legacyHeaders: false,
  keyGenerator: () => 'site-achat-global',
  message: { error: 'Trop d\'achats en ce moment, réessayez dans un instant', code: 'RATE_LIMITED' },
});
// La page de retour interroge le statut toutes les quelques secondes.
const siteStatutLimiter = limite({
  prefixe: 'site-statut', windowMs: QUART, max: 300, message: 'Trop de requêtes, patientez un instant',
});
const siteSimulateurLimiter = limite({
  prefixe: 'site-simul', windowMs: QUART, max: 30, message: 'Trop de requêtes, patientez un instant',
});

module.exports = {
  adresseVisiteur,
  siteBeneficiaireLimiter,
  siteBeneficiaireEchecLimiter,
  siteBeneficiaireGlobalLimiter,
  siteAchatLimiter,
  siteAchatGlobalLimiter,
  siteStatutLimiter,
  siteSimulateurLimiter,
};
