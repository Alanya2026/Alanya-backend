/**
 * Back-office : les achats faits sur alanyabox.com (page « Achats »). La
 * logique est dans services/site/achatsAdmin.js ; ici, la lecture de la
 * requête et la traduction des refus en réponses.
 */

const { fail, failInternal } = require('../../utils/apiError');
const { SiteError } = require('../../services/site/erreurs');
const achats = require('../../services/site/achatsAdmin');

function sendError(res, err, tag) {
  if (err instanceof SiteError) {
    return fail(res, err.status, err.code, err.message, err.details ? { details: err.details } : undefined);
  }
  console.error(`[admin/achats] ${tag} :`, err);
  return failInternal(res);
}

/** GET /admin/site/achats?statut=&ref=&id=&du=&au=&page=&parPage= */
const getSiteAchats = async (req, res) => {
  try {
    res.json(await achats.listerAchats(req.query));
  } catch (err) {
    return sendError(res, err, 'liste');
  }
};

/** GET /admin/site/achats/:ref */
const getSiteAchat = async (req, res) => {
  try {
    res.json({ achat: await achats.lireAchatAdmin(String(req.params.ref)) });
  } catch (err) {
    return sendError(res, err, 'fiche');
  }
};

/** POST /admin/site/achats/:ref/verifier — journalisé (billing.purchases.verify). */
const postSiteAchatVerifier = async (req, res) => {
  try {
    res.json(await achats.verifierAchatAdmin(String(req.params.ref)));
  } catch (err) {
    return sendError(res, err, 'nouvelle vérification');
  }
};

module.exports = { getSiteAchats, getSiteAchat, postSiteAchatVerifier };
