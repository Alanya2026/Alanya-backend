/**
 * `node src/services/appNiveauService.test.js`
 *
 * Version minimale : arrêter une application trop ancienne, et personne
 * d'autre — ni par défaut, ni le Coffre-fort, ni sur une base incomplète.
 */
const assert = require('assert');

const chemin = require.resolve('./securitySettingsService');
let reglages = { app_niveau_min: 0, app_maj_url: null };
let panne = false;
require.cache[chemin] = {
  id: chemin, filename: chemin, loaded: true, paths: [], children: [],
  exports: { getSecuritySettings: async () => { if (panne) throw new Error('base'); return reglages; } },
};
const svc = require('./appNiveauService');

(async () => {
  // Lecture du niveau : en-tête d'abord, corps ensuite, 0 sinon.
  assert.strictEqual(svc.niveauDeRequete({ headers: { 'x-alanya-niveau': '3' }, body: {} }), 3);
  assert.strictEqual(svc.niveauDeRequete({ headers: {}, body: { niveauApp: 2 } }), 2);
  assert.strictEqual(svc.niveauDeRequete({ headers: {}, body: {} }), 0, 'ancienne application : niveau 0');
  assert.strictEqual(svc.lireNiveau('abc'), 0);
  assert.strictEqual(svc.lireNiveau(-4), 0);

  // Réglage à 0 : personne n'est arrêté, même sans niveau.
  assert.strictEqual(await svc.refusNiveau({ niveau: 0 }), null);

  reglages = { app_niveau_min: 2, app_maj_url: 'https://alanya237.com/app' };
  const refus = await svc.refusNiveau({ niveau: 1 });
  assert.deepStrictEqual(refus, {
    error: 'Mettez à jour AlanyaBox pour continuer', code: 'APP_MISE_A_JOUR_REQUISE',
    niveauMin: 2, url: 'https://alanya237.com/app',
  });
  assert.strictEqual((await svc.refusNiveau({ niveau: undefined })).code, 'APP_MISE_A_JOUR_REQUISE', 'sans niveau = trop ancienne');
  assert.strictEqual(await svc.refusNiveau({ niveau: 2 }), null, 'au niveau : passe');
  assert.strictEqual(await svc.refusNiveau({ niveau: 5 }), null);
  assert.strictEqual(await svc.refusNiveau({ niveau: 0, client: 'coffre' }), null, 'le Coffre-fort n\'est jamais arrêté');

  // Route HTTP : 426 et `true`, rien d'écrit sinon.
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  assert.strictEqual(await svc.bloquerSiTropAncienne({ headers: {}, body: {} }, res), true);
  assert.strictEqual(res.statusCode, 426);
  assert.strictEqual(res.body.code, 'APP_MISE_A_JOUR_REQUISE');
  const res2 = { statusCode: 200, status() { throw new Error('ne doit pas répondre'); } };
  assert.strictEqual(await svc.bloquerSiTropAncienne({ headers: { 'x-alanya-niveau': '2' } }, res2), false);

  // Base en panne : on laisse passer plutôt que de mettre tout le monde dehors.
  panne = true;
  assert.strictEqual(await svc.refusNiveau({ niveau: 0 }), null);

  console.log('appNiveauService.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
