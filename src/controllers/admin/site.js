/**
 * Back-office : le contenu du site alanyabox.com (réglages, questions,
 * documents). La logique est dans services/site/adminSite.js ; ici, la
 * lecture de la requête et la traduction des refus en réponses.
 */

const { fail, failInternal } = require('../../utils/apiError');
const { SiteError } = require('../../services/site/erreurs');
const site = require('../../services/site/adminSite');

function sendError(res, err, tag) {
  if (err instanceof SiteError) {
    return fail(res, err.status, err.code, err.message, err.details ? { details: err.details } : undefined);
  }
  console.error(`[admin/site] ${tag} :`, err);
  return failInternal(res);
}

const entier = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const CLE = /^[a-z][a-z0-9_-]{0,31}$/;

const getSite = async (req, res) => {
  try {
    res.json(await site.etatAdmin());
  } catch (err) {
    return sendError(res, err, 'lecture');
  }
};

const putSiteReglages = async (req, res) => {
  try {
    res.json({ reglages: await site.ecrireReglages(req.body?.reglages, req.user.alanyaID) });
  } catch (err) {
    return sendError(res, err, 'réglages');
  }
};

const postSiteQuestion = async (req, res) => {
  try {
    res.status(201).json({ question: await site.creerQuestion(req.body, req.user.alanyaID) });
  } catch (err) {
    return sendError(res, err, 'création de question');
  }
};

const putSiteQuestion = async (req, res) => {
  const id = entier(req.params.id);
  if (!id) return fail(res, 404, 'SITE_QUESTION_INTROUVABLE', 'Question introuvable');
  try {
    res.json({ question: await site.modifierQuestion(id, req.body, req.user.alanyaID) });
  } catch (err) {
    return sendError(res, err, 'modification de question');
  }
};

const deleteSiteQuestion = async (req, res) => {
  const id = entier(req.params.id);
  if (!id) return fail(res, 404, 'SITE_QUESTION_INTROUVABLE', 'Question introuvable');
  try {
    await site.supprimerQuestion(id);
    res.json({ ok: true });
  } catch (err) {
    return sendError(res, err, 'suppression de question');
  }
};

const putSiteTheme = async (req, res) => {
  if (!CLE.test(String(req.params.cle))) return fail(res, 404, 'SITE_THEME_INTROUVABLE', 'Thème introuvable');
  try {
    res.json({ theme: await site.modifierTheme(req.params.cle, req.body) });
  } catch (err) {
    return sendError(res, err, 'thème');
  }
};

const putSiteBrouillon = async (req, res) => {
  if (!CLE.test(String(req.params.cle))) return fail(res, 404, 'SITE_DOCUMENT_INTROUVABLE', 'Document introuvable');
  try {
    res.json({ brouillon: await site.enregistrerBrouillon(req.params.cle, req.body, req.user.alanyaID) });
  } catch (err) {
    return sendError(res, err, 'brouillon');
  }
};

const deleteSiteBrouillon = async (req, res) => {
  if (!CLE.test(String(req.params.cle))) return fail(res, 404, 'SITE_DOCUMENT_INTROUVABLE', 'Document introuvable');
  try {
    await site.abandonnerBrouillon(req.params.cle);
    res.json({ ok: true });
  } catch (err) {
    return sendError(res, err, 'abandon du brouillon');
  }
};

const postSitePublier = async (req, res) => {
  if (!CLE.test(String(req.params.cle))) return fail(res, 404, 'SITE_DOCUMENT_INTROUVABLE', 'Document introuvable');
  try {
    res.json(await site.publier(req.params.cle, { note: req.body?.note }, req.user.alanyaID));
  } catch (err) {
    return sendError(res, err, 'publication');
  }
};

const getSiteVersion = async (req, res) => {
  const numero = entier(req.params.numero);
  if (!CLE.test(String(req.params.cle)) || !numero) {
    return fail(res, 404, 'SITE_VERSION_INTROUVABLE', 'Version introuvable');
  }
  try {
    res.json({ version: await site.lireVersion(req.params.cle, numero) });
  } catch (err) {
    return sendError(res, err, 'version');
  }
};

/** Lecture déguisée en POST : le texte à prévisualiser voyage dans le corps. */
const postSiteApercu = async (req, res) => {
  try {
    res.json(await site.apercu(req.body || {}));
  } catch (err) {
    return sendError(res, err, 'aperçu');
  }
};

module.exports = {
  getSite,
  putSiteReglages,
  postSiteQuestion,
  putSiteQuestion,
  deleteSiteQuestion,
  putSiteTheme,
  putSiteBrouillon,
  deleteSiteBrouillon,
  postSitePublier,
  getSiteVersion,
  postSiteApercu,
};
