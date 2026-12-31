/**
 * GET /api/site/contenu — le contenu du site alanyabox.com, sans authentification.
 *
 * Lu toutes les 30 secondes par le serveur du site, avec If-None-Match : tant
 * que rien ne change, la réponse est un 304 sans corps.
 */

const { failInternal } = require('../utils/apiError');
const { contenuPublic } = require('../services/site/contenuSite');

const getContenu = async (req, res) => {
  try {
    const { corps, etag } = await contenuPublic();
    res.set('ETag', etag);
    res.set('Cache-Control', 'no-cache');
    const demande = String(req.get('if-none-match') || '').split(',').map((e) => e.trim().replace(/^W\//, ''));
    if (demande.includes(etag)) return res.status(304).end();
    return res.type('application/json; charset=utf-8').send(corps);
  } catch (err) {
    console.error('[site] contenu :', err);
    return failInternal(res);
  }
};

module.exports = { getContenu };
