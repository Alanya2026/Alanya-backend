/**
 * Routes du chiffrement des groupes. Voir `services/e2eeGroupe.js`.
 * L'appareil vient toujours du jeton, jamais du corps de la requête.
 */
const { fail } = require('../utils/apiError');
const svc = require('../services/e2eeGroupe');

function appareil(req, res) {
  const id = req.user && req.user.appareilId;
  if (id == null) {
    fail(res, 409, 'E2EE_APPAREIL_INCONNU', 'Reconnexion requise : jeton sans appareil');
    return null;
  }
  return Number(id);
}

function convId(req, res) {
  const id = parseInt(req.params.id || req.query.conversationID, 10);
  if (!id || id < 1) {
    fail(res, 400, 'VALIDATION_FAILED', 'conversationID requis');
    return null;
  }
  return id;
}

function repond(res, e, quoi) {
  if (e instanceof svc.GroupeRefus) {
    return res.status(e.status).json({
      error: e.message, code: e.code, ...(e.details ? { details: e.details } : {}),
    });
  }
  console.error(`[E2EE groupe] ${quoi}`, e);
  return fail(res, 500, 'SERVER_ERROR', 'Erreur serveur');
}

const getEtat = async (req, res) => {
  const id = convId(req, res); if (id == null) return;
  try { res.json(await svc.etat(id, req.user.alanyaID)); } catch (e) { repond(res, e, 'état'); }
};

const postActiver = async (req, res) => {
  const app = appareil(req, res); if (app == null) return;
  const id = convId(req, res); if (id == null) return;
  try {
    res.json(await svc.activer(id, req.user.alanyaID, app, { io: req.app.get('io') }));
  } catch (e) { repond(res, e, 'activation'); }
};

const postVersion = async (req, res) => {
  const app = appareil(req, res); if (app == null) return;
  const id = convId(req, res); if (id == null) return;
  try {
    res.json(await svc.nouvelleVersion(id, req.user.alanyaID, app, {
      attendue: Number(req.body && req.body.attendue),
      motif: req.body && req.body.motif,
    }, { io: req.app.get('io') }));
  } catch (e) { repond(res, e, 'version'); }
};

const putBoites = async (req, res) => {
  const app = appareil(req, res); if (app == null) return;
  const id = convId(req, res); if (id == null) return;
  try {
    res.json(await svc.deposerBoites(id, req.user.alanyaID, app, req.body && req.body.boites,
      { io: req.app.get('io') }));
  } catch (e) { repond(res, e, 'dépôt de boîtes'); }
};

const getBoites = async (req, res) => {
  const app = appareil(req, res); if (app == null) return;
  const id = req.query.conversationID ? parseInt(req.query.conversationID, 10) : null;
  try {
    res.json({ boites: await svc.mesBoites(app, req.user.alanyaID, id || null) });
  } catch (e) { repond(res, e, 'lecture des boîtes'); }
};

module.exports = { getEtat, postActiver, postVersion, putBoites, getBoites };
