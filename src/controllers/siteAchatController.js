/**
 * Achat sur alanyabox.com, sans session (services/site/achatSite.js).
 *
 *   GET  /api/site/beneficiaire?id=…      nom masqué du titulaire d'un ID
 *   POST /api/site/achats                 { id, offre, email? } → { ref, url, … }
 *   GET  /api/site/achats/:ref            statut, pour la page de retour
 *   ALL  /api/site/achats/:ref/retour     303 vers la page de retour du site
 *   GET  /api/site/simulateur/:ref        fausse page de paiement (simulateur)
 *   POST /api/site/simulateur/:ref        la réponse choisie
 */

const { fail, failInternal } = require('../utils/apiError');
const { SiteError } = require('../services/site/erreurs');
const { BillingError } = require('../services/billing/errors');
const achat = require('../services/site/achatSite');

function repondreErreur(res, err, contexte) {
  if (err instanceof SiteError || err instanceof BillingError) {
    // Un fournisseur muet : l'acheteur réessaie, rien n'a été débité.
    if (err.code === 'PAYMENT_PROVIDER_ERROR') {
      return fail(res, 502, 'ACHAT_FOURNISSEUR', 'Le service de paiement ne répond pas : réessayez dans un instant');
    }
    return fail(res, err.status, err.code, err.message);
  }
  console.error(`[achat] ${contexte} :`, err);
  return failInternal(res);
}

const sansCache = (res) => res.set('Cache-Control', 'no-store');

const getBeneficiaire = async (req, res) => {
  sansCache(res);
  try {
    return res.json(await achat.beneficiaire(req.query.id));
  } catch (err) {
    return repondreErreur(res, err, 'bénéficiaire');
  }
};

const postAchat = async (req, res) => {
  sansCache(res);
  try {
    const { id, offre, email } = req.body || {};
    return res.status(201).json(await achat.creerAchat({ id, offre, email }));
  } catch (err) {
    return repondreErreur(res, err, 'création');
  }
};

const getAchat = async (req, res) => {
  sansCache(res);
  try {
    return res.json(await achat.statutAchat(String(req.params.ref)));
  } catch (err) {
    return repondreErreur(res, err, 'statut');
  }
};

/** GET ou POST : le fournisseur peut revenir des deux façons. */
const retour = (req, res) => res.redirect(303, achat.adresseRetour(String(req.params.ref)));

const getSimulateur = async (req, res) => {
  sansCache(res);
  try {
    return res.type('html').send(await achat.pageSimulateur(String(req.params.ref)));
  } catch (err) {
    if (err instanceof SiteError) return res.status(err.status).type('text').send(err.message);
    console.error('[achat] simulateur :', err);
    return res.status(500).type('text').send('Erreur interne');
  }
};

const postSimulateur = async (req, res) => {
  try {
    return res.redirect(303, await achat.repondreSimulateur(String(req.params.ref), String(req.body?.issue || '')));
  } catch (err) {
    if (err instanceof SiteError) return res.status(err.status).type('text').send(err.message);
    console.error('[achat] simulateur :', err);
    return res.status(500).type('text').send('Erreur interne');
  }
};

module.exports = {
  getBeneficiaire, postAchat, getAchat, retour, getSimulateur, postSimulateur,
};
