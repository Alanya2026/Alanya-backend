/**
 * Code PIN du coffre-fort — traduction HTTP de `services/safebox/pin.js`.
 */

const { fail, failInternal } = require('../utils/apiError');
const { SafeboxError } = require('../services/safebox/errors');
const { pinService } = require('../services/safebox/pin');

const route = (tag, fn, statut = 200) => async (req, res) => {
  try {
    return res.status(statut).json(await fn(pinService(), req));
  } catch (err) {
    if (err instanceof SafeboxError) return fail(res, err.status, err.code, err.message, err.extra);
    console.error(`[safebox] ${tag} :`, err);
    return failInternal(res);
  }
};

const corps = (req) => req.body || {};

exports.status = route('pinStatus', (s, req) => s.status(req.user));
exports.enable = route('pinEnable', (s, req) => s.enable(req.user, corps(req)), 201);
exports.unlock = route('pinUnlock', (s, req) => s.unlock(req.user, corps(req)));
exports.renew = route('pinRenew', (s, req) => s.renew(req.user));
exports.change = route('pinChange', (s, req) => s.change(req.user, corps(req)));
exports.disable = route('pinDisable', (s, req) => s.disable(req.user, corps(req)));
exports.forgot = route('pinForgot', (s, req) => s.forgot(req.user));
exports.reset = route('pinReset', (s, req) => s.reset(req.user, corps(req)));
exports.requestHelp = route('pinHelp', (s, req) => s.requestHelp(req.user, corps(req)), 201);
exports.cancelHelp = route('pinHelpCancel', (s, req) => s.cancelHelp(req.user));
