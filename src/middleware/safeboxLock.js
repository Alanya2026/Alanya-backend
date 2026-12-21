/**
 * Verrou du coffre-fort (21/12/2026, migration 124) : sur un coffre protégé
 * par un code PIN, une route du coffre demande l'en-tête `X-Safebox-Unlock`
 * (jeton de `POST /api/safebox/pin/unlock`), lié au compte, à l'appareil et à
 * la version du PIN. Sans lui, ou périmé : 423 SAFEBOX_LOCKED, et
 * l'application affiche l'écran de déverrouillage. Un jeton près d'expirer
 * est renouvelé dans la réponse (même en-tête, et `X-Safebox-Unlock-Expires`).
 *
 * Restent ouverts (routes sans ce verrou) : la vue d'ensemble, les envois et
 * la sauvegarde automatique, les cartes de partage des discussions, et les
 * routes du PIN elles-mêmes.
 */

const { fail, failInternal } = require('../utils/apiError');
const { SafeboxError } = require('../services/safebox/errors');

const ENTETE = 'x-safebox-unlock';

function createSafeboxLock({ getPinService = () => require('../services/safebox/pin').pinService() } = {}) {
  return async function safeboxLock(req, res, next) {
    try {
      const r = await getPinService().check(req.user, req.get(ENTETE));
      if (r.state === 'locked') {
        return fail(res, 423, 'SAFEBOX_LOCKED', 'Coffre verrouillé : saisissez votre code PIN');
      }
      if (r.renewed) {
        res.set('X-Safebox-Unlock', r.renewed.unlockToken);
        res.set('X-Safebox-Unlock-Expires', r.renewed.expiresAt);
      }
      return next();
    } catch (err) {
      if (err instanceof SafeboxError) return fail(res, err.status, err.code, err.message, err.extra);
      console.error('[safebox] verrou :', err);
      return failInternal(res);
    }
  };
}

module.exports = { createSafeboxLock, safeboxLock: createSafeboxLock() };
