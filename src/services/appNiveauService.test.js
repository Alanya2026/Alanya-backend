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

  // Versions des stores : la fiche du store, jamais l'APK du site.
  reglages = { app_niveau_min: 2, app_maj_url: 'https://alanyabox.com/android' };
  assert.strictEqual((await svc.refusNiveau({ niveau: 1, canal: 'apk' })).url, 'https://alanyabox.com/android');
  assert.strictEqual((await svc.refusNiveau({ niveau: 1 })).url, 'https://alanyabox.com/android', 'sans canal : APK du site');
  assert.strictEqual(
    (await svc.refusNiveau({ niveau: 1, canal: 'play' })).url,
    'https://play.google.com/store/apps/details?id=com.alanyabox.com',
  );
  delete process.env.APPSTORE_URL;
  assert.strictEqual((await svc.refusNiveau({ niveau: 1, canal: 'appstore' })).url, null, 'fiche inconnue : l\'application ouvre la sienne');
  process.env.APPSTORE_URL = 'https://apps.apple.com/app/id123';
  assert.strictEqual((await svc.refusNiveau({ niveau: 1, canal: 'appstore' })).url, 'https://apps.apple.com/app/id123');
  const res3 = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await svc.bloquerSiTropAncienne({ headers: { 'x-alanya-canal': 'play' }, body: {} }, res3);
  assert.ok(res3.body.url.startsWith('https://play.google.com/'), 'route HTTP : canal lu dans l\'en-tête');

  // Base en panne : on laisse passer plutôt que de mettre tout le monde dehors.
  panne = true;
  assert.strictEqual(await svc.refusNiveau({ niveau: 0 }), null);

  console.log('appNiveauService.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
